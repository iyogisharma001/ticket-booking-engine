# Ticket Booking Engine

A runnable high-concurrency ticket booking backend built with Node.js, TypeScript, Express, PostgreSQL, Redis, and RabbitMQ. It models the key system design concerns: short-lived seat holds, idempotent payments, compensation, a flash-sale waiting room, rate limits, and async booking notifications.

## Run locally with Docker

Requirements: Docker Desktop with Compose.

```bash
docker compose up --build
```

The website starts at `http://localhost:3000`; create an account at `/login.html`, then browse events, join the waiting room, select seats, and use the mock checkout. Startup runs idempotent schema migrations and seeds a demo flash-sale show with 100 seats. The seed show ID is `c46d41d5-c343-4ec1-9987-1f05a6743b83`. RabbitMQ management is at `http://localhost:15672` (user `booking`, password `booking`).

Check service health:

```bash
curl http://localhost:3000/health
curl http://localhost:3000/api/v1/shows
```

For deployment, see [docs/deploy-vps.md](docs/deploy-vps.md) and [docker-compose.prod.yml](docker-compose.prod.yml). The production compose file keeps data services private and uses Caddy for HTTPS. It disables demo seeding and the development identity shortcut.

Stop the stack with `Ctrl+C`; `docker compose down -v` also removes local database and Redis data.

## Booking walkthrough

The demo show is configured as a flash sale, so users first join its virtual waiting room. Admission is FIFO up to `WAITING_ROOM_CAPACITY` (default 100); each poll returns a position and a rough wait estimate. For production use, add signed waiting-room tokens and admission leases so clients cannot forge or reuse admission.

The UI creates a real project account with an email and password (minimum 10 characters), then keeps the session in an HttpOnly, SameSite cookie. Passwords use Node scrypt with a random salt. For command-line API walkthroughs, development mode also permits the `x-user-id` shortcut; production disables it. The user store has no email verification or password reset yet.

```bash
curl -X POST http://localhost:3000/api/v1/shows/c46d41d5-c343-4ec1-9987-1f05a6743b83/waiting-room \
  -H 'x-user-id: user-123'

curl http://localhost:3000/api/v1/shows/c46d41d5-c343-4ec1-9987-1f05a6743b83/waiting-room \
  -H 'x-user-id: user-123'

curl -X POST http://localhost:3000/api/v1/holds \
  -H 'content-type: application/json' -H 'x-user-id: user-123' \
  -d '{"showId":"c46d41d5-c343-4ec1-9987-1f05a6743b83","seatIds":["A1","A2"]}'
```

The booking page completes the mock payment automatically and verifies the result in about 150 ms; no manual webhook step is needed. If Stripe test credentials are configured, checkout redirects to Stripe-hosted Checkout and the app verifies completion from a signed webhook or by retrieving the Checkout Session when the browser returns. This project rejects Stripe live-mode keys and cannot collect real money. Test Checkout can take longer because the user enters a test card and Stripe redirects back.

To turn on Stripe test mode, copy `.env.example` to `.env`, add an `sk_test_...` key from your Stripe test dashboard, and restart the API. For signed local webhook verification, install the [Stripe CLI](https://docs.stripe.com/cli), run `stripe listen --forward-to localhost:3000/api/v1/webhooks/stripe`, copy its `whsec_...` value into `STRIPE_WEBHOOK_SECRET`, then restart the API. In Stripe Checkout use the test card `4242 4242 4242 4242` with any future expiry and any CVC. Stripe test cards simulate payments and move no money. Details: [Stripe testing docs](https://docs.stripe.com/testing?numbers-or-method-or-token=tokens).

The Stripe-hosted card flow needs your own Stripe test account and keys; never paste secret keys into chat or source files. A static personal QR code cannot provide trustworthy automatic payment verification. UPI/QR collection requires a payment provider that generates transaction-specific QR instructions and sends signed payment status webhooks.

The mock gateway randomly declines according to `MOCK_PAYMENT_FAILURE_RATE` (default 10%). Set it to `0` for a successful demo or `1` to force the compensation path when Stripe test mode is not configured.

```bash
curl -X POST http://localhost:3000/api/v1/holds/HOLD_ID/payments \
  -H 'x-user-id: user-123' -H 'Idempotency-Key: demo-payment-0001'

curl http://localhost:3000/api/v1/holds/HOLD_ID -H 'x-user-id: user-123'
curl http://localhost:3000/api/v1/payments/PAYMENT_ID -H 'x-user-id: user-123'
```

Payment failure releases the held seats and emits `booking.payment_failed`. If a gateway success arrives after the hold expires, the payment is marked `REFUNDED` and `payment.refund_requested` is queued for a real refund adapter. The mock webhook endpoint is `POST /api/v1/webhooks/mock-payment`; production deployments must authenticate gateway signatures and handle secret rotation.

## API overview

All endpoints are under `/api/v1`. The browser uses the signed-in account cookie. Development API examples may use `x-user-id`; this shortcut is disabled in production.

| Method | Path | Purpose |
|---|---|---|
| POST | `/auth/register` | Create account and start session |
| POST | `/auth/login` | Sign in and start session |
| GET | `/auth/me` | Read current account |
| POST | `/auth/logout` | End current session |
| GET | `/shows` | List shows and available seat counts |
| GET | `/shows/:showId/seats` | List seat states |
| POST | `/shows/:showId/waiting-room` | Join (or resume) the flash-sale queue |
| GET | `/shows/:showId/waiting-room` | Read queue position and admission |
| POST | `/holds` | Hold 1–8 seats (five minute default TTL) |
| GET | `/holds/:holdId` | Read own hold |
| POST | `/holds/:holdId/extend` | Extend an active hold by one TTL window |
| POST | `/holds/:holdId/payments` | Charge a hold; requires `Idempotency-Key` |
| GET | `/payments/:paymentId` | Read own payment |
| POST | `/webhooks/mock-payment` | Simulated payment gateway webhook |
| POST | `/webhooks/stripe` | Signed Stripe Checkout webhook |
| POST | `/payments/:paymentId/cancel` | Expire and compensate a cancelled Stripe Checkout |

Every request is rate limited by user and IP. Defaults: 30 requests/user/minute and 100 requests/IP/minute. Configure proxy trust carefully (`TRUST_PROXY=true` only behind a trusted proxy), otherwise forwarded IP headers can be spoofed.

## Concurrency and consistency model

- Redis Lua scripts acquire every requested seat key atomically and attach the hold ID as the owner. Redis TTL automatically clears abandoned locks.
- PostgreSQL is authoritative. Seat rows are reserved in one transaction after checking all rows, with row locks plus version-checked conditional updates. If Redis is unavailable, the API takes the same database reservation path as a fallback.
- A failed database reservation releases any Redis locks acquired for that attempt. Payment failure and hold expiry release only seats whose `hold_id` still matches, preventing an old compensation from clearing a newer reservation.
- Payments are keyed by a unique idempotency key. The mock gateway result is applied through an idempotent webhook handler.
- Booking changes and notification events are committed together to a PostgreSQL outbox. The worker publishes outbox events to durable RabbitMQ and logs them as the notification adapter. Delivery is at least once; consumers should deduplicate on `eventId` before performing non-idempotent external work.
- The waiting room uses a Redis sorted set and an atomic per-show sequence for FIFO ordering. Admission is deliberately simple and should be replaced by short admission leases for a large production system.

## Configuration

See `.env.example`. Docker Compose supplies the defaults directly. For a local non-Docker run, use localhost service URLs and start PostgreSQL, Redis, and RabbitMQ separately.

```bash
npm install
npm run dev       # API with automatic migrations and demo seed
npm run worker    # In another terminal
```

## Production notes

This is a system-design project, not a production ticketing or payment service. Before deploying publicly, add email verification and account recovery, admin-only show management, webhook signature verification, real payment reconciliation/refunds, durable consumer deduplication, dead-letter queues, structured logs/metrics/tracing, backups/restore drills, and migration release management. Scale the API horizontally; keep the worker independently scalable. Redis remains a coordination optimization while the PostgreSQL transaction and unique constraints provide the final correctness boundary.
