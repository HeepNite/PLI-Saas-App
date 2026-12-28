# Booking confirmation email design

## Decision
Use a minimal durable database outbox with one stable key per booking, a SiteGround SMTP transport, and bounded dispatcher invocations. Keep notification delivery separate from booking success.

## Boundaries
- Add an independent notification table and additive migration; never rewrite existing booking/payment data.
- Reuse Nodemailer for authenticated TLS SMTP rather than implement SMTP/TLS manually. This new dependency is justified by the accepted SiteGround requirement; credentials remain server-only.
- A server-owned optional notification provenance field may be added to Stripe metadata only from the trusted public checkout route context. Do not reuse untrusted body fields or infer public provenance from QR-shaped presentation/flowContext.
- Record a durable notification intent with a successful package booking transaction; write the independent outbox only after that transaction commits. A notification-table failure must not undo attendance or held credits. Prompt and scheduled dispatch recover persisted intents. Preserve purchase/Stripe replay behavior and repair enqueue on retry before returning from existing-purchase fast paths; failures remain retryable.
- Reuse the existing schedule and paid-fulfillment helpers; do not change timestamps, purchase status, credits or attendance status to implement mail.
- Persist a validated paid-email snapshot on the newly created attendance, in the same transaction as confirmation. Existing or concurrently created attendance is never given a retroactive intent. Use the stored attendance intent for repair, not mutable purchase metadata or the currently resolved owner address. Profile sync must verify the Stripe public marker and Stripe owner against the authenticated Clerk user, and only future first reservations qualify.
- After webhook fulfillment, complete the business event before attempting outbox enqueue. A queue failure can request redelivery, but duplicate delivery only repairs persisted mail. A genuinely incomplete paid operation, including first paid delivery against an unpaid hosted purchase, still goes through its existing fulfillment path. Profile and protected dispatch can also recover lost enqueue attempts; cleanup uses a metadata CAS and the attendance dedupe key.
- The combined SQL scan reads scheduled package rows with a non-null intent and rows with a paid intent marker in one statement. A numeric last-attempt marker places a row in the retry lane. `row_number()` ranks each lane: fresh by attendance ID, retries by ascending last-attempt time then ID. The outer order sorts by rank, then attempt time (nulls first), then ID, and takes 20. This alternates fresh and retry rows, starting with fresh, and lets either lane fill unused slots.
- An isolated recovery failure records a last-attempt marker alongside the untouched intent via full metadata CAS. Successful cleanup removes the marker with the intent, including direct repairs. No attendance status/timestamp or schema change is needed.
- Notifications contain immutable, minimal booking snapshots. Do not log email addresses, credentials, bodies or SMTP error objects containing secrets.
- Claims use an atomic conditional update/lease. Bound each dispatch batch, retry attempts and SMTP connection/socket timeouts. Persist success and sanitized failure codes; expired leases can be reclaimed.
- SMTP cannot guarantee exactly-once delivery after a server accepts DATA and the connection drops; use a stable Message-ID and document this limitation rather than claiming a guarantee.

## Activation and recovery
- Delivery defaults off behind an explicit server-side enable flag, so source deployment without SMTP configuration or migration does not disrupt existing booking flows.
- Schedule immediate post-response dispatch only with valid configuration. A protected scheduled dispatcher provides retry/restart recovery.
- Use a daily Vercel fallback schedule compatible with all tiers; more frequent scheduling is an operator choice subject to the verified Vercel plan. Healthy initial delivery must not wait for the daily fallback.
- A missing/invalid dispatcher bearer secret denies invocation without querying/claiming jobs or sending SMTP.
- No existing endpoint can send an arbitrary email supplied by a caller.

## Verification on DEV
Use mocked Stripe, Clerk, SMTP and database boundaries. Recovery tests inspect the SQL sent to Prisma and exercise the sweep in memory; they do not execute PostgreSQL. Confirm the disabled dispatcher does not touch the outbox and existing public, kiosk and native behavior is preserved. Verify the preview commit and the DEV alias after integration. A real PostgreSQL exercise requires a verified isolated target.
