import 'dotenv/config';

function int(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

export const config = {
  port: int('PORT', 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://booking:booking@localhost:5432/booking',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  amqpUrl: process.env.AMQP_URL ?? 'amqp://booking:booking@localhost:5672',
  holdTtlSeconds: int('HOLD_TTL_SECONDS', 300),
  waitingRoomCapacity: int('WAITING_ROOM_CAPACITY', 100),
  userRateMax: int('RATE_LIMIT_USER_MAX', 30),
  ipRateMax: int('RATE_LIMIT_IP_MAX', 100),
  rateWindowSeconds: int('RATE_LIMIT_WINDOW_SECONDS', 60),
  paymentFailureRate: Math.min(1, Math.max(0, Number(process.env.MOCK_PAYMENT_FAILURE_RATE ?? 0.1))),
  stripeSecretKey: process.env.STRIPE_SECRET_KEY ?? '',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? '',
  publicAppUrl: (process.env.PUBLIC_APP_URL ?? 'http://localhost:3000').replace(/\/$/, ''),
  trustProxy: process.env.TRUST_PROXY === 'true',
  seedDemoData: process.env.SEED_DEMO_DATA === undefined ? process.env.NODE_ENV !== 'production' : process.env.SEED_DEMO_DATA === 'true',
  demoIdentityEnabled: process.env.DEMO_IDENTITY_ENABLED === undefined ? process.env.NODE_ENV !== 'production' : process.env.DEMO_IDENTITY_ENABLED === 'true',
  sessionTtlSeconds: 60 * 60 * 24 * 7,
  isProduction: process.env.NODE_ENV === 'production'
};
