import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import path from 'node:path';
import { z } from 'zod';
import { config } from './config';
import { pool } from './db/pool';
import { runMigrations } from './db/migrate';
import { seed } from './db/seed';
import { connectRedis, redis } from './infra/redis';
import { rateLimit } from './middleware/rateLimit';
import { createHold, DomainError, extendHold, getHold, listSeats, listShows } from './services/booking';
import { applyGatewayWebhook, applyStripeEvent, cancelStripeCheckout, chargeHold, getPayment } from './services/payments';
import { verifyStripeWebhook } from './services/stripeCheckout';
import { checkWaitingRoom, joinWaitingRoom } from './services/waitingRoom';
import { login, logout, register, resolveSession } from './services/auth';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy);
app.use(cors());
app.post('/api/v1/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  const signature = req.header('stripe-signature');
  if (!signature) { res.status(400).json({ error: { code: 'STRIPE_SIGNATURE_REQUIRED', message: 'Stripe-Signature header required' } }); return; }
  let event: ReturnType<typeof verifyStripeWebhook>;
  try {
    event = verifyStripeWebhook(req.body as Buffer, signature);
  } catch (error) {
    console.warn('Stripe webhook signature rejected:', (error as Error).message);
    res.status(400).json({ error: { code: 'INVALID_STRIPE_WEBHOOK', message: 'Webhook signature or payment details were invalid' } });
    return;
  }
  try { await applyStripeEvent(event); res.json({ received: true }); }
  catch (error) { console.error('Stripe webhook processing failed:', error); res.status(500).json({ error: { code: 'STRIPE_WEBHOOK_PROCESSING_FAILED', message: 'Stripe webhook will be retried' } }); }
});
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use(resolveSession);
app.use(rateLimit);

const userIdFrom = (req: Request): string => String(req.authUser?.id ?? req.header('x-user-id') ?? req.body?.userId ?? '').trim();
function requireUser(req: Request, res: Response, next: NextFunction): void {
  if (req.authUser) { req.userId = req.authUser.id; next(); return; }
  if (!config.demoIdentityEnabled) { res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue' } }); return; }
  const userId = userIdFrom(req);
  if (!userId || userId.length > 128) { res.status(400).json({ error: { code: 'USER_REQUIRED', message: 'Provide x-user-id header or userId' } }); return; }
  req.userId = userId;
  next();
}

app.get('/health', async (_req, res) => {
  const checks: Record<string, string> = { api: 'ok' };
  try { await pool.query('SELECT 1'); checks.postgres = 'ok'; } catch { checks.postgres = 'error'; }
  try { await redis.ping(); checks.redis = 'ok'; } catch { checks.redis = 'error'; }
  const healthy = checks.postgres === 'ok' && checks.redis === 'ok';
  res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'degraded', checks });
});

const loginBody = z.object({ email: z.string().email().max(120), password: z.string().min(1).max(128) });
const registerBody = z.object({ displayName: z.string().trim().min(2).max(60), email: z.string().email().max(120), password: z.string().min(10).max(128) });
app.post('/api/v1/auth/register', async (req, res, next) => {
  const parsed = registerBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message } }); return; }
  try { res.status(201).json({ data: { user: await register(parsed.data.email, parsed.data.displayName, parsed.data.password, res) } }); } catch (e) { next(e); }
});
app.post('/api/v1/auth/login', async (req, res, next) => {
  const parsed = loginBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message } }); return; }
  try { res.json({ data: { user: await login(parsed.data.email, parsed.data.password, res) } }); } catch (e) { next(e); }
});
app.get('/api/v1/auth/me', (req, res) => {
  if (!req.authUser) { res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'No signed-in account' } }); return; }
  res.json({ data: { user: req.authUser } });
});
app.post('/api/v1/auth/logout', async (req, res, next) => {
  try { await logout(req, res); res.status(204).end(); } catch (e) { next(e); }
});

app.get('/api/v1/shows', async (_req, res, next) => { try { res.json({ data: await listShows() }); } catch (e) { next(e); } });
app.get('/api/v1/shows/:showId/seats', async (req, res, next) => { try { res.json({ data: await listSeats(String(req.params.showId)) }); } catch (e) { next(e); } });

const showIdSchema = z.string().uuid();
const holdBody = z.object({ showId: showIdSchema, seatIds: z.array(z.string().min(1).max(8)).min(1).max(8) });
app.post('/api/v1/holds', requireUser, async (req, res, next) => {
  const parsed = holdBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message } }); return; }
  try { res.status(201).json({ data: await createHold(parsed.data.showId, req.userId!, parsed.data.seatIds) }); } catch (e) { next(e); }
});

app.get('/api/v1/holds/:holdId', requireUser, async (req, res, next) => {
  try { res.json({ data: await getHold(String(req.params.holdId), req.userId) }); } catch (e) { next(e); }
});
app.post('/api/v1/holds/:holdId/extend', requireUser, async (req, res, next) => {
  try { res.json({ data: await extendHold(String(req.params.holdId), req.userId!) }); } catch (e) { next(e); }
});

app.post('/api/v1/holds/:holdId/payments', requireUser, async (req, res, next) => {
  const key = req.header('Idempotency-Key');
  if (!key) { res.status(400).json({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'Send an Idempotency-Key header' } }); return; }
  try { res.status(200).json({ data: await chargeHold(String(req.params.holdId), req.userId!, key) }); } catch (e) { next(e); }
});
app.get('/api/v1/payments/:paymentId', requireUser, async (req, res, next) => {
  try { res.json({ data: await getPayment(String(req.params.paymentId), req.userId!) }); } catch (e) { next(e); }
});
app.post('/api/v1/payments/:paymentId/cancel', requireUser, async (req, res, next) => {
  try { res.json({ data: await cancelStripeCheckout(String(req.params.paymentId), req.userId!) }); } catch (e) { next(e); }
});

// In production, authenticate this route with a gateway-specific signature and secret rotation.
const webhookBody = z.object({ paymentId: z.string().uuid(), status: z.enum(['SUCCEEDED', 'FAILED']), gatewayRef: z.string().min(1), failureReason: z.string().optional() });
app.post('/api/v1/webhooks/mock-payment', async (req, res, next) => {
  const parsed = webhookBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: { code: 'INVALID_WEBHOOK', message: 'Invalid webhook payload' } }); return; }
  try { await applyGatewayWebhook(parsed.data); res.status(202).json({ accepted: true }); } catch (e) { next(e); }
});

app.post('/api/v1/shows/:showId/waiting-room', requireUser, async (req, res, next) => {
  try { res.status(201).json({ data: await joinWaitingRoom(String(req.params.showId), req.userId!) }); } catch (e) { next(e); }
});
app.get('/api/v1/shows/:showId/waiting-room', requireUser, async (req, res, next) => {
  try { res.json({ data: await checkWaitingRoom(String(req.params.showId), req.userId!) }); } catch (e) { next(e); }
});

app.use((_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof DomainError) { res.status(error.statusCode).json({ error: { code: error.code, message: error.message } }); return; }
  const publicError = error as { statusCode?: number; code?: string; message?: string };
  if (publicError.statusCode && publicError.code && publicError.message) {
    res.status(publicError.statusCode).json({ error: { code: publicError.code, message: publicError.message } });
    return;
  }
  console.error(error);
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' } });
});

async function start(): Promise<void> {
  await connectRedis();
  await runMigrations();
  if (config.seedDemoData) await seed();
  const server = app.listen(config.port, () => console.log(`Ticket booking API listening on :${config.port}`));
  const shutdown = (): void => { server.close(() => { void Promise.all([pool.end(), redis.quit()]).finally(() => process.exit(0)); }); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
}

start().catch((error) => { console.error('API startup failed', error); process.exit(1); });
