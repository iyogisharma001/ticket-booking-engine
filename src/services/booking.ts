import { randomUUID } from 'node:crypto';
import { PoolClient } from 'pg';
import { pool } from '../db/pool';
import { config } from '../config';
import { lockSeats, unlockSeats, refreshSeatLocks } from '../infra/redis';
import { assertAdmitted } from './waitingRoom';

export class DomainError extends Error {
  constructor(public statusCode: number, message: string, public code: string) { super(message); }
}

async function reserveInDatabase(showId: string, seatIds: string[], holdId: string, userId: string, expiresAt: Date): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const rows = await client.query(
      `SELECT seat_id,status,held_until,version FROM showtime_seats WHERE show_id=$1 AND seat_id=ANY($2::text[]) ORDER BY seat_id FOR UPDATE`,
      [showId, seatIds]
    );
    if (rows.rowCount !== seatIds.length) throw new DomainError(404, 'Show or one or more seats were not found', 'SEAT_NOT_FOUND');
    const unavailable = rows.rows.filter((row) => row.status === 'BOOKED' || (row.status === 'HELD' && row.held_until && new Date(row.held_until) > new Date()));
    if (unavailable.length) throw new DomainError(409, `Seats unavailable: ${unavailable.map((row) => row.seat_id).join(', ')}`, 'SEATS_UNAVAILABLE');
    for (const row of rows.rows) {
      const reserved = await client.query(
        `UPDATE showtime_seats SET status='HELD',hold_id=$3,hold_owner=$4,held_until=$5,version=version+1,updated_at=now()
         WHERE show_id=$1 AND seat_id=$2 AND version=$6 AND (status='AVAILABLE' OR (status='HELD' AND held_until<=now())) RETURNING seat_id`,
        [showId, row.seat_id, holdId, userId, expiresAt, row.version]
      );
      if (!reserved.rowCount) throw new DomainError(409, `Seat ${row.seat_id} was just taken`, 'SEATS_UNAVAILABLE');
    }
    await client.query(
      `INSERT INTO holds (id,show_id,user_id,seat_ids,status,expires_at) VALUES ($1,$2,$3,$4,'ACTIVE',$5)`,
      [holdId, showId, userId, seatIds, expiresAt]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export async function createHold(showId: string, userId: string, seatIds: string[]): Promise<Record<string, unknown>> {
  const uniqueSeats = [...new Set(seatIds)].sort();
  if (!uniqueSeats.length || uniqueSeats.length > 8) throw new DomainError(400, 'Select between 1 and 8 unique seats', 'INVALID_SEATS');
  const show = await pool.query('SELECT id,flash_sale FROM shows WHERE id=$1', [showId]);
  if (!show.rowCount) throw new DomainError(404, 'Show not found', 'SHOW_NOT_FOUND');
  if (show.rows[0].flash_sale) {
    try { await assertAdmitted(showId, userId); }
    catch (error) {
      if ((error as Error).message.startsWith('WAITING_ROOM')) throw new DomainError(403, (error as Error).message === 'WAITING_ROOM_REQUIRED' ? 'Join the waiting room before booking this flash sale' : 'Waiting room admission is required', 'WAITING_ROOM_REQUIRED');
      throw error;
    }
  }

  const holdId = randomUUID();
  const expiresAt = new Date(Date.now() + config.holdTtlSeconds * 1000);
  let redisLocked = false;
  let redisAvailable = true;
  try { redisLocked = await lockSeats(showId, uniqueSeats, holdId, config.holdTtlSeconds); }
  catch (error) { redisAvailable = false; console.warn('Redis unavailable; using PostgreSQL seat locking fallback', (error as Error).message); }
  if (redisAvailable && !redisLocked) throw new DomainError(409, 'One or more seats are currently held', 'SEATS_UNAVAILABLE');

  try {
    await reserveInDatabase(showId, uniqueSeats, holdId, userId, expiresAt);
  } catch (error) {
    if (redisLocked) await unlockSeats(showId, uniqueSeats, holdId).catch(() => undefined);
    throw error;
  }
  return { holdId, showId, userId, seatIds: uniqueSeats, status: 'ACTIVE', expiresAt: expiresAt.toISOString(), ttlSeconds: config.holdTtlSeconds, locking: redisAvailable ? 'redis+postgres' : 'postgres-fallback' };
}

export async function getHold(holdId: string, userId?: string): Promise<Record<string, unknown>> {
  const result = await pool.query(
    `SELECT id,show_id,user_id,seat_ids,status,expires_at,created_at FROM holds WHERE id=$1 AND ($2::text IS NULL OR user_id=$2)`,
    [holdId, userId ?? null]
  );
  if (!result.rowCount) throw new DomainError(404, 'Hold not found', 'HOLD_NOT_FOUND');
  return result.rows[0] as Record<string, unknown>;
}

export async function markPaymentPending(holdId: string, userId: string): Promise<Record<string, unknown>> {
  const result = await pool.query(
    `UPDATE holds SET status='PAYMENT_PENDING',updated_at=now() WHERE id=$1 AND user_id=$2 AND status='ACTIVE' AND expires_at>now() RETURNING *`,
    [holdId, userId]
  );
  if (!result.rowCount) throw new DomainError(409, 'Hold is expired or cannot accept payment', 'HOLD_NOT_PAYABLE');
  return result.rows[0] as Record<string, unknown>;
}

export async function finalizePayment(holdId: string, paymentId: string, succeeded: boolean, reason?: string): Promise<void> {
  const client = await pool.connect();
  let showId = '';
  let seatIds: string[] = [];
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT * FROM holds WHERE id=$1 FOR UPDATE', [holdId]);
    if (!found.rowCount) throw new DomainError(404, 'Hold not found', 'HOLD_NOT_FOUND');
    const hold = found.rows[0]; showId = hold.show_id; seatIds = hold.seat_ids;
    if (hold.status === 'CONFIRMED') { await client.query('COMMIT'); return; }
    if (['EXPIRED','CANCELLED'].includes(hold.status)) {
      if (succeeded) {
        await client.query(`UPDATE payments SET status='REFUNDED',failure_reason='Reservation expired before payment completed',updated_at=now() WHERE id=$1`, [paymentId]);
        await insertOutbox(client, 'payment.refund_requested', { holdId, paymentId, showId, seatIds, userId: hold.user_id, reason: 'reservation expired before payment completed' });
      }
      await client.query('COMMIT');
      return;
    }
    if (succeeded && new Date(hold.expires_at) > new Date()) {
      const updated = await client.query(
        `UPDATE showtime_seats SET status='BOOKED',hold_id=$3,held_until=NULL,version=version+1,updated_at=now()
         WHERE show_id=$1 AND seat_id=ANY($2::text[]) AND status='HELD' AND hold_id=$3`, [showId, seatIds, holdId]
      );
      if (updated.rowCount !== seatIds.length) throw new DomainError(409, 'Seat reservation was lost before payment completed', 'RESERVATION_LOST');
      await client.query(`UPDATE holds SET status='CONFIRMED',updated_at=now() WHERE id=$1`, [holdId]);
      await insertOutbox(client, 'booking.confirmed', { holdId, paymentId, showId, seatIds, userId: hold.user_id });
    } else {
      await client.query(`UPDATE showtime_seats SET status='AVAILABLE',hold_id=NULL,hold_owner=NULL,held_until=NULL,version=version+1,updated_at=now()
        WHERE show_id=$1 AND seat_id=ANY($2::text[]) AND hold_id=$3`, [showId, seatIds, holdId]);
      await client.query(`UPDATE holds SET status='CANCELLED',updated_at=now() WHERE id=$1`, [holdId]);
      await insertOutbox(client, 'booking.payment_failed', { holdId, paymentId, showId, seatIds, userId: hold.user_id, reason: reason ?? 'payment declined' });
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  await unlockSeats(showId, seatIds, holdId).catch(() => undefined);
}

async function insertOutbox(client: PoolClient, eventType: string, payload: Record<string, unknown>): Promise<void> {
  const eventId = randomUUID();
  await client.query('INSERT INTO outbox(event_id,event_type,payload) VALUES($1,$2,$3::jsonb)', [eventId, eventType, JSON.stringify({ eventId, ...payload })]);
}

export async function extendHold(holdId: string, userId: string): Promise<Record<string, unknown>> {
  const hold = await getHold(holdId, userId) as { id: string; show_id: string; seat_ids: string[]; status: string; expires_at: Date };
  if (hold.status !== 'ACTIVE' || new Date(hold.expires_at) < new Date()) throw new DomainError(409, 'Only an active hold can be extended', 'HOLD_NOT_EXTENDABLE');
  const extended = await refreshSeatLocks(hold.show_id, hold.seat_ids, holdId, config.holdTtlSeconds).catch(() => false);
  if (!extended) throw new DomainError(409, 'Seat lock has expired or Redis is unavailable', 'LOCK_REFRESH_FAILED');
  const expiresAt = new Date(Date.now() + config.holdTtlSeconds * 1000);
  await pool.query(`UPDATE holds SET expires_at=$2,updated_at=now() WHERE id=$1`, [holdId, expiresAt]);
  await pool.query(`UPDATE showtime_seats SET held_until=$2,version=version+1,updated_at=now() WHERE show_id=$1 AND seat_id=ANY($3::text[]) AND hold_id=$4`, [hold.show_id, expiresAt, hold.seat_ids, holdId]);
  return { holdId, expiresAt: expiresAt.toISOString(), ttlSeconds: config.holdTtlSeconds };
}

export async function releaseExpiredHolds(): Promise<number> {
  const result = await pool.query(
    `WITH expired AS (UPDATE holds SET status='EXPIRED',updated_at=now() WHERE status IN ('ACTIVE','PAYMENT_PENDING') AND expires_at<=now() RETURNING id,show_id,seat_ids)
     UPDATE showtime_seats s SET status='AVAILABLE',hold_id=NULL,hold_owner=NULL,held_until=NULL,version=version+1,updated_at=now()
     FROM expired e WHERE s.show_id=e.show_id AND s.seat_id=ANY(e.seat_ids) AND s.hold_id=e.id RETURNING e.id,e.show_id,e.seat_ids`
  );
  for (const row of result.rows) await unlockSeats(row.show_id, row.seat_ids, row.id).catch(() => undefined);
  return result.rowCount ?? 0;
}

export async function listShows(): Promise<Record<string, unknown>[]> {
  const result = await pool.query(`SELECT s.id,s.title,s.venue,s.starts_at,s.flash_sale,
    count(*) FILTER (WHERE ss.status='AVAILABLE' OR (ss.status='HELD' AND ss.held_until<=now()))::int AS available_seats
    FROM shows s LEFT JOIN showtime_seats ss ON ss.show_id=s.id GROUP BY s.id ORDER BY s.starts_at`);
  return result.rows as Record<string, unknown>[];
}

export async function listSeats(showId: string): Promise<Record<string, unknown>[]> {
  const result = await pool.query(`SELECT seat_id,status,held_until FROM showtime_seats WHERE show_id=$1 ORDER BY seat_id`, [showId]);
  if (!result.rowCount) {
    const show = await pool.query('SELECT 1 FROM shows WHERE id=$1', [showId]);
    if (!show.rowCount) throw new DomainError(404, 'Show not found', 'SHOW_NOT_FOUND');
  }
  return result.rows.map((row) => ({ seatId: row.seat_id, status: row.status === 'HELD' && new Date(row.held_until) <= new Date() ? 'AVAILABLE' : row.status }));
}
