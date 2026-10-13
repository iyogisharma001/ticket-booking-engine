import { randomUUID } from 'node:crypto';
import { pool } from '../db/pool';
import { config } from '../config';
import { DomainError, finalizePayment, getHold } from './booking';
import Stripe from 'stripe';
import { createStripeCheckout, expireStripeSession, retrieveStripeSession, stripeClient } from './stripeCheckout';

type GatewayStatus = 'SUCCEEDED' | 'FAILED';

export async function chargeHold(holdId: string, userId: string, idempotencyKey: string): Promise<Record<string, unknown>> {
  if (idempotencyKey.length < 8 || idempotencyKey.length > 128) throw new DomainError(400, 'Idempotency-Key must be 8 to 128 characters', 'INVALID_IDEMPOTENCY_KEY');
  const hold = await getHold(holdId, userId) as { id: string; show_id: string; seat_ids: string[]; status: string; expires_at: Date };
  const existing = await pool.query('SELECT * FROM payments WHERE idempotency_key=$1', [idempotencyKey]);
  if (existing.rowCount) {
    if (existing.rows[0].hold_id !== holdId) throw new DomainError(409, 'Idempotency key was used for another hold', 'IDEMPOTENCY_KEY_REUSED');
    return paymentResponse(existing.rows[0]);
  }
  if (hold.status !== 'ACTIVE' || new Date(hold.expires_at) <= new Date()) throw new DomainError(409, 'Hold is expired or already being paid', 'HOLD_NOT_PAYABLE');

  const price = await pool.query('SELECT price_cents FROM shows WHERE id=$1', [hold.show_id]);
  const amount = Number(price.rows[0]?.price_cents ?? 2500) * hold.seat_ids.length;
  const paymentId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lockedHold = await client.query(`SELECT status,expires_at FROM holds WHERE id=$1 AND user_id=$2 FOR UPDATE`, [holdId, userId]);
    if (lockedHold.rowCount && lockedHold.rows[0].status === 'PAYMENT_PENDING') {
      const retry = await client.query('SELECT * FROM payments WHERE idempotency_key=$1', [idempotencyKey]);
      if (retry.rowCount && retry.rows[0].hold_id === holdId) {
        await client.query('COMMIT');
        return paymentResponse(retry.rows[0]);
      }
    }
    if (!lockedHold.rowCount || lockedHold.rows[0].status !== 'ACTIVE' || new Date(lockedHold.rows[0].expires_at) <= new Date()) {
      throw new DomainError(409, 'Hold is expired or already being paid', 'HOLD_NOT_PAYABLE');
    }
    await client.query(`UPDATE holds SET status='PAYMENT_PENDING',updated_at=now() WHERE id=$1`, [holdId]);
    await client.query(`INSERT INTO payments(id,hold_id,idempotency_key,status,amount_cents) VALUES($1,$2,$3,'PROCESSING',$4)`, [paymentId, holdId, idempotencyKey, amount]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    if ((error as { code?: string }).code === '23505') {
      const raced = await pool.query('SELECT * FROM payments WHERE idempotency_key=$1', [idempotencyKey]);
      if (raced.rowCount && raced.rows[0].hold_id === holdId) return paymentResponse(raced.rows[0]);
    }
    throw error;
  } finally { client.release(); }

  let stripeEnabled = false;
  try { stripeEnabled = Boolean(stripeClient()); }
  catch {
    await applyGatewayWebhook({ paymentId, status: 'FAILED', gatewayRef: 'stripe_config_error', failureReason: 'Invalid Stripe test key configuration' });
    throw new DomainError(500, 'Only a Stripe test-mode key can be used in this project.', 'STRIPE_TEST_KEY_REQUIRED');
  }
  if (stripeEnabled) {
    try {
      const session = await createStripeCheckout({ id: paymentId, holdId, amountCents: amount, seatLabel: hold.seat_ids.join(', ') }, idempotencyKey);
      await pool.query('UPDATE payments SET gateway_ref=$2,checkout_url=$3,updated_at=now() WHERE id=$1', [paymentId, session.id, session.url]);
      const created = await pool.query('SELECT * FROM payments WHERE id=$1', [paymentId]);
      return paymentResponse(created.rows[0]);
    } catch (error) {
      await applyGatewayWebhook({ paymentId, status: 'FAILED', gatewayRef: 'stripe_checkout_error', failureReason: 'Could not start secure Stripe Checkout' });
      throw new DomainError(502, 'Could not start Stripe Checkout. Your seat hold has been released.', 'PAYMENT_GATEWAY_UNAVAILABLE');
    }
  }

  // The mock gateway auto-verifies its result. Repeating an API call with this key never charges twice.
  await new Promise((resolve) => setTimeout(resolve, 150));
  const status: GatewayStatus = Math.random() < config.paymentFailureRate ? 'FAILED' : 'SUCCEEDED';
  const gatewayRef = `mock_${randomUUID()}`;
  const failureReason = status === 'FAILED' ? 'Mock gateway declined the payment' : undefined;
  await applyGatewayWebhook({ paymentId, status, gatewayRef, failureReason });
  const result = await pool.query('SELECT * FROM payments WHERE id=$1', [paymentId]);
  return paymentResponse(result.rows[0]);
}

export async function applyGatewayWebhook(input: { paymentId: string; status: GatewayStatus; gatewayRef: string; failureReason?: string }): Promise<void> {
  const client = await pool.connect();
  let holdId: string | undefined;
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT * FROM payments WHERE id=$1 FOR UPDATE', [input.paymentId]);
    if (!found.rowCount) throw new DomainError(404, 'Payment not found', 'PAYMENT_NOT_FOUND');
    const payment = found.rows[0]; holdId = payment.hold_id;
    if (payment.status !== 'PROCESSING') { await client.query('COMMIT'); return; }
    await client.query(`UPDATE payments SET status=$2,gateway_ref=$3,failure_reason=$4,updated_at=now() WHERE id=$1`, [input.paymentId, input.status, input.gatewayRef, input.failureReason ?? null]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  if (holdId) await finalizePayment(holdId, input.paymentId, input.status === 'SUCCEEDED', input.failureReason);
}

export async function applyStripeEvent(event: Stripe.Event): Promise<void> {
  if (!event.type.startsWith('checkout.session.')) return;
  const session = event.data.object as Stripe.Checkout.Session;
  const paymentId = session.metadata?.paymentId;
  if (!paymentId) return;
  const found = await pool.query('SELECT id,hold_id,amount_cents,gateway_ref FROM payments WHERE id=$1', [paymentId]);
  if (!found.rowCount) return;
  const payment = found.rows[0];
  if (payment.gateway_ref && payment.gateway_ref !== session.id) throw new Error('Stripe session does not match the payment record');
  if (session.metadata?.holdId !== payment.hold_id) throw new Error('Stripe session does not match the reservation');
  if (session.amount_total !== Number(payment.amount_cents) || session.currency?.toLowerCase() !== 'inr') throw new Error('Stripe session amount does not match the booking');
  if ((event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') && session.payment_status === 'paid') {
    await applyGatewayWebhook({ paymentId, status: 'SUCCEEDED', gatewayRef: session.id });
  } else if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
    await applyGatewayWebhook({ paymentId, status: 'FAILED', gatewayRef: session.id, failureReason: 'Stripe checkout was not completed' });
  }
}

async function refreshStripePayment(payment: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (payment.status !== 'PROCESSING' || !String(payment.gateway_ref ?? '').startsWith('cs_')) return payment;
  const session = await retrieveStripeSession(String(payment.gateway_ref));
  const eventType = session.status === 'expired' ? 'checkout.session.expired' : 'checkout.session.completed';
  if (session.status === 'complete' || session.status === 'expired') {
    await applyStripeEvent({ type: eventType, data: { object: session } } as Stripe.Event);
    const refreshed = await pool.query('SELECT * FROM payments WHERE id=$1', [payment.id]);
    return refreshed.rows[0];
  }
  return payment;
}

export async function cancelStripeCheckout(paymentId: string, userId: string): Promise<Record<string, unknown>> {
  const result = await pool.query(`SELECT p.* FROM payments p JOIN holds h ON h.id=p.hold_id WHERE p.id=$1 AND h.user_id=$2`, [paymentId, userId]);
  if (!result.rowCount) throw new DomainError(404, 'Payment not found', 'PAYMENT_NOT_FOUND');
  let payment = result.rows[0];
  if (payment.status === 'PROCESSING' && String(payment.gateway_ref ?? '').startsWith('cs_')) {
    let session = await retrieveStripeSession(String(payment.gateway_ref));
    if (session.status === 'open') session = await expireStripeSession(String(payment.gateway_ref));
    await applyStripeEvent({ type: session.status === 'expired' ? 'checkout.session.expired' : 'checkout.session.completed', data: { object: session } } as Stripe.Event);
    const refreshed = await pool.query('SELECT * FROM payments WHERE id=$1', [paymentId]);
    payment = refreshed.rows[0];
  }
  return paymentResponse(payment);
}

function paymentResponse(payment: Record<string, unknown>): Record<string, unknown> {
  return { paymentId: payment.id, holdId: payment.hold_id, status: payment.status, amountCents: payment.amount_cents, currency: 'INR', gatewayRef: payment.gateway_ref, gateway: String(payment.gateway_ref ?? '').startsWith('cs_') ? 'stripe' : 'mock', checkoutUrl: payment.checkout_url, failureReason: payment.failure_reason };
}

export async function getPayment(paymentId: string, userId: string): Promise<Record<string, unknown>> {
  const result = await pool.query(`SELECT p.* FROM payments p JOIN holds h ON h.id=p.hold_id WHERE p.id=$1 AND h.user_id=$2`, [paymentId, userId]);
  if (!result.rowCount) throw new DomainError(404, 'Payment not found', 'PAYMENT_NOT_FOUND');
  return paymentResponse(await refreshStripePayment(result.rows[0]));
}
