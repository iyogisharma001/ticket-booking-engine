import Stripe from 'stripe';
import { config } from '../config';

let client: Stripe | null = null;

export function stripeClient(): Stripe | null {
  if (!config.stripeSecretKey) return null;
  if (!config.stripeSecretKey.startsWith('sk_test_')) {
    throw new Error('This project accepts Stripe test-mode keys only. Live charges are disabled.');
  }
  if (!client) client = new Stripe(config.stripeSecretKey);
  return client;
}

export async function createStripeCheckout(payment: {
  id: string;
  holdId: string;
  amountCents: number;
  seatLabel: string;
}, idempotencyKey: string): Promise<{ id: string; url: string }> {
  const stripe = stripeClient();
  if (!stripe) throw new Error('Stripe test mode is not configured');
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    client_reference_id: payment.id,
    metadata: { paymentId: payment.id, holdId: payment.holdId },
    line_items: [{
      quantity: 1,
      price_data: {
        currency: 'inr',
        unit_amount: payment.amountCents,
        product_data: { name: `Seatline event tickets · ${payment.seatLabel}` }
      }
    }],
    success_url: `${config.publicAppUrl}/?stripe_payment=${encodeURIComponent(payment.id)}`,
    cancel_url: `${config.publicAppUrl}/?stripe_cancelled=${encodeURIComponent(payment.id)}`,
    expires_at: Math.floor(Date.now() / 1000) + 30 * 60
  }, { idempotencyKey });
  if (!session.url) throw new Error('Stripe did not return a Checkout URL');
  return { id: session.id, url: session.url };
}

export function verifyStripeWebhook(rawBody: Buffer, signature: string): Stripe.Event {
  const stripe = stripeClient();
  if (!stripe || !config.stripeWebhookSecret) throw new Error('Stripe webhook is not configured');
  return stripe.webhooks.constructEvent(rawBody, signature, config.stripeWebhookSecret);
}

export async function retrieveStripeSession(sessionId: string): Promise<Stripe.Checkout.Session> {
  const stripe = stripeClient();
  if (!stripe) throw new Error('Stripe test mode is not configured');
  return stripe.checkout.sessions.retrieve(sessionId);
}

export async function expireStripeSession(sessionId: string): Promise<Stripe.Checkout.Session> {
  const stripe = stripeClient();
  if (!stripe) throw new Error('Stripe test mode is not configured');
  return stripe.checkout.sessions.expire(sessionId);
}
