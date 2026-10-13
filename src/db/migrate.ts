import { pool } from './pool';

export async function runMigrations(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS shows (
      id UUID PRIMARY KEY,
      title TEXT NOT NULL,
      venue TEXT NOT NULL,
      starts_at TIMESTAMPTZ NOT NULL,
      flash_sale BOOLEAN NOT NULL DEFAULT FALSE,
      price_cents INTEGER NOT NULL DEFAULT 2500,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS showtime_seats (
      show_id UUID NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
      seat_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE','HELD','BOOKED')),
      hold_id UUID,
      hold_owner TEXT,
      held_until TIMESTAMPTZ,
      version BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (show_id, seat_id)
    );
    CREATE INDEX IF NOT EXISTS showtime_seats_status_idx ON showtime_seats(show_id, status);
    CREATE INDEX IF NOT EXISTS showtime_seats_expiry_idx ON showtime_seats(held_until) WHERE status = 'HELD';
    CREATE TABLE IF NOT EXISTS holds (
      id UUID PRIMARY KEY,
      show_id UUID NOT NULL REFERENCES shows(id),
      user_id TEXT NOT NULL,
      seat_ids TEXT[] NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('ACTIVE','PAYMENT_PENDING','CONFIRMED','EXPIRED','CANCELLED')),
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS holds_user_idx ON holds(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS payments (
      id UUID PRIMARY KEY,
      hold_id UUID NOT NULL REFERENCES holds(id),
      idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('PROCESSING','SUCCEEDED','FAILED','REFUNDED')),
      amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
      gateway_ref TEXT,
      checkout_url TEXT,
      failure_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS outbox (
      id BIGSERIAL PRIMARY KEY,
      event_id UUID NOT NULL UNIQUE,
      event_type TEXT NOT NULL,
      payload JSONB NOT NULL,
      published_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS outbox_unpublished_idx ON outbox(id) WHERE published_at IS NULL;
    ALTER TABLE shows ADD COLUMN IF NOT EXISTS price_cents INTEGER NOT NULL DEFAULT 2500;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS checkout_url TEXT;
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY,
      email TEXT NOT NULL,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_idx ON users(lower(email));
    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS auth_sessions_expiry_idx ON auth_sessions(expires_at);
  `);
  console.log('Database migrations complete');
}

if (require.main === module) runMigrations().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
