# System design notes

## Requirements and invariants

The service accepts a request to reserve a small set of seats for one show, holds those seats for a short payment window, and confirms the booking only after a successful payment. The main correctness invariant is:

> A seat is confirmed for at most one hold, and a compensation action can only modify seats still owned by that hold.

PostgreSQL owns the durable booking state. Redis provides fast coordination and automatic expiry. Redis alone is not the source of truth: final seat updates are guarded by PostgreSQL transactions, row state, hold ownership, and a version predicate.

## Components

```mermaid
flowchart LR
  Client --> API[Booking API]
  API --> RL[Redis rate limits]
  API --> WR[Redis waiting room]
  API --> LK[Redis atomic seat locks]
  API --> DB[(PostgreSQL)]
  DB --> OB[Transactional outbox]
  Worker --> OB
  Worker --> MQ[(RabbitMQ durable queue)]
  MQ --> Notify[Notification consumer]
  API --> PG[Mock payment gateway]
  PG --> WH[Payment webhook handler]
  WH --> DB
```

## Seat reservation protocol

1. Validate show, seat count, and flash-sale admission.
2. Use one Lua script to check all `seat-lock:<show>:<seat>` keys and set the whole set with one hold owner and TTL. It either acquires every seat or none.
3. In PostgreSQL, select requested seat rows in stable order `FOR UPDATE`, reject booked or unexpired held seats, and update each row only if its version still matches and the seat remains available (or its previous hold expired).
4. Insert the hold in the same transaction.
5. If PostgreSQL rejects or fails, release only Redis locks owned by this hold. If Redis is unavailable, skip its optimization and rely on the database transaction and conditional updates.

PostgreSQL row locking makes multi-seat inspection and mutation atomic, while the version predicate is a final compare-and-set guard. Stable seat order reduces deadlock risk. Limit each request to eight seats so one client cannot lock a large portion of a show.

## Payment saga

The payment row is created as `PROCESSING` with a unique idempotency key while the hold changes to `PAYMENT_PENDING`. The mock gateway then returns success or failure and the webhook applies that result idempotently.

| Event | Durable action |
|---|---|
| Payment success before expiry | Mark matching held seats `BOOKED`, confirm hold, write `booking.confirmed` to outbox |
| Payment decline | Release seats still owned by hold, cancel hold, write `booking.payment_failed` |
| Hold expires | Mark hold expired and release seats still owned by hold |
| Late gateway success | Mark payment `REFUNDED`, write `payment.refund_requested` |

The outbox makes the database commit and intent to notify atomic. The worker publishes durable queue messages and marks the outbox record published. A crash after publish but before marking can cause duplicate delivery, so consumers must deduplicate using `eventId` before calling a non-idempotent provider.

## Flash-sale waiting room

Each show's Redis sorted set assigns FIFO sequence numbers atomically. The API admits the first configured number of queue members, and hold creation checks admission again. This controls origin pressure before seat-lock contention. At higher scale, move admission to expiring leases, use a signed admission token, rotate batches, and avoid polling with long-poll or server-sent events.

## Rate limiting

Two independent Redis fixed-window counters are applied to every request: one for the caller identity and one for the client IP. Redis outages use a process-local limiter as a degraded fallback; it does not coordinate across API replicas. A production design should fail according to endpoint sensitivity or use a dedicated distributed rate-limit backend. Trust forwarded IP headers only behind a known proxy.

## Scaling and failure discussion

- **API replicas:** stateless; scale horizontally behind a load balancer. Keep user identity sourced from verified auth claims.
- **Hot shows:** queue admission reduces burst fan-in. Keep seat sets small and use atomic Lua acquisition. Partition Redis keys by show if a cluster layout is needed.
- **PostgreSQL:** the correctness boundary can become the bottleneck. Use connection pool limits, partition large seat tables by show/date, keep transactions short, and inspect lock wait metrics before adding shards.
- **Redis outage:** booking stays correct through PostgreSQL fallback but throughput falls and waiting-room/rate-limit behavior degrades. Alert on fallback use.
- **Queue outage:** committed outbox events remain for retry. Monitor oldest unpublished event age and use dead-letter handling for poison messages.
- **Payment timeout:** payment remains `PROCESSING` until webhook/reconciliation. A production gateway adapter needs timeouts, webhook signature checks, reconciliation jobs, and a refund retry queue.
- **Expired holds:** Redis TTL clears locks automatically; the worker also releases durable seat state and cleans matching keys. Database expiry is authoritative for whether payment can confirm.

## Useful interview tradeoffs

- **Redis lock vs. database-only:** Redis reduces hot-row contention and gives cheap expiry; PostgreSQL still arbitrates correctness. Database-only is a viable first version with fewer moving parts.
- **Pessimistic vs. optimistic locking:** row locks simplify multi-seat all-or-nothing updates. The version predicate catches stale writes and supports a database fallback. At very high contention, short row locks can be preferable to retry-heavy optimistic-only writes.
- **Polling vs. push waiting room:** polling is simple, but creates traffic proportional to queue size. Long polling or SSE cuts request volume; admission leases preserve control.
- **Outbox vs. direct publish:** direct publishing can lose notifications between commit and send. The outbox adds polling and duplicate delivery, which the consumer must handle.
