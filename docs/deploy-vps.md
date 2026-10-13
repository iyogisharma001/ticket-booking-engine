# VPS deployment

This deployment runs the API, worker, PostgreSQL, Redis, and RabbitMQ on one Linux VPS with Caddy in front for HTTPS. Only ports 80 and 443 are published; data services remain on the private Compose network. It is suitable as a learning deployment, not as a hardened payment service.

## Before you deploy

- A Linux VPS with Docker Engine and the Docker Compose plugin installed.
- A DNS name such as `api.example.com` with an A record pointing to the VPS IPv4 address (and an AAAA record only if IPv6 is configured).
- Inbound TCP ports 80 and 443 allowed by both the VPS firewall and provider firewall.
- SSH access to the VPS.

The app now has email/password project accounts and production disables the development `x-user-id` shortcut. Accounts do not have email verification or password recovery. Without Stripe test credentials, payments use the mock gateway. Do not accept real money or treat the account flow as a fully managed identity provider.

The app can optionally use **Stripe test mode only** by setting `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` in `.env.production`; live keys are rejected. Point `PUBLIC_APP_URL` at the public HTTPS site. Configure a Stripe webhook for `checkout.session.completed`, `checkout.session.expired`, and `checkout.session.async_payment_failed` at `https://YOUR_DOMAIN/api/v1/webhooks/stripe`. Keep the endpoint signing secret private. The mock gateway remains active when no Stripe test key is set. This project does not yet support QR/UPI or real-money payments.

## Prepare the VPS

1. Copy this project to the VPS using your preferred private Git repository or secure file transfer. Do not copy `node_modules` or `.env.production` from a shared/public location.
2. In the project directory, create the production environment file:

   ```bash
   cp .env.production.example .env.production
   ```

3. Generate strong random secrets on the VPS and put distinct values in `DB_PASSWORD`, `REDIS_PASSWORD`, and `RABBIT_PASSWORD`:

   ```bash
   openssl rand -hex 32
   ```

   Set `DOMAIN` to the DNS name pointing at this VPS. Keep `.env.production` private; it is ignored by Git.

## Start and verify

```bash
docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build
docker compose --env-file .env.production -f docker-compose.prod.yml ps
docker compose --env-file .env.production -f docker-compose.prod.yml logs -f api worker caddy
```

Once Caddy obtains a certificate, check `https://YOUR_DOMAIN/health`. It should report healthy PostgreSQL and Redis connections. The production config does not seed the demo show. Create real shows through an admin workflow or a separate seed process before using the API.

To update after changing code:

```bash
git pull
docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build
```

To stop the application without deleting its data:

```bash
docker compose --env-file .env.production -f docker-compose.prod.yml down
```

Do not add `-v` to `down` unless you intend to delete all database, Redis, RabbitMQ, and certificate volumes. Set up off-host encrypted backups for PostgreSQL before treating the deployment as persistent production data.

## Before public use

The compose file keeps service ports private and enables TLS, but it does not make the demo a production ticketing business. Add email verification/account recovery, admin-only show management, gateway signature validation, real payment/reconciliation and refund handling, consumer deduplication, backups/restore drills, monitoring/alerts, resource limits, a firewall, and an update/rollback plan.
