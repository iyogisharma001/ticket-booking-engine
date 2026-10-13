import { pool } from './db/pool';
import { connectRedis, redis } from './infra/redis';
import { getChannel, publishEvent } from './infra/rabbit';
import { releaseExpiredHolds } from './services/booking';

async function dispatchOutbox(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const batch = await client.query(`SELECT id,event_id,event_type,payload FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED`);
    for (const row of batch.rows) {
      await publishEvent({ ...(row.payload as Record<string, unknown>), eventId: row.event_id, type: row.event_type });
      await client.query('UPDATE outbox SET published_at=now() WHERE id=$1', [row.id]);
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

async function start(): Promise<void> {
  await connectRedis();
  const channel = await getChannel();
  await channel.prefetch(20);
  await channel.consume('booking.events', async (message) => {
    if (!message) return;
    try {
      const event = JSON.parse(message.content.toString()) as Record<string, unknown>;
      // Replace this log adapter with an email/SMS provider. The durable queue provides at-least-once delivery.
      console.log(`[notification] ${event.type} ${JSON.stringify(event)}`);
      channel.ack(message);
    } catch (error) {
      console.error('Could not process booking event', error);
      channel.nack(message, false, true);
    }
  });
  console.log('Booking event worker started');
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await releaseExpiredHolds(); await dispatchOutbox(); }
    catch (error) { console.error('Outbox/expiry processing failed', error); }
    finally { busy = false; }
  }, 1000);
  const shutdown = async (): Promise<void> => { clearInterval(timer); await Promise.all([pool.end(), redis.quit()]); process.exit(0); };
  process.on('SIGINT', () => void shutdown()); process.on('SIGTERM', () => void shutdown());
}

start().catch((error) => { console.error('Worker startup failed', error); process.exit(1); });
