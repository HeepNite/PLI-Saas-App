# Booking confirmation email requirements

## Outcome
Public web class bookings receive a confirmation from **Palladium Latin Institute <institute@palladiumlatin.art>**, using SiteGround SMTP. This capability is missing in the inspected application.

## Accepted behavior
1. After a public web class booking is durably confirmed, persist a notification for the booking owner. This includes paid class fulfillment and public package-credit reservation.
2. Failed/canceled payments, rejected reservations, and untrusted client-provided channel flags must not create a confirmation.
3. Repeated Stripe events and repeated package-reservation requests must not create distinct notifications for the same booking.
4. SMTP failure must not undo a successful booking. Pending notifications survive process restarts and have bounded persisted retries.
5. Emails identify the class and its scheduled date/time in America/New_York, not a successful-payment claim for package-credit bookings. Use server-resolved booking information and recipient, never arbitrary request-supplied email headers or links.
6. Missing/invalid recipient addresses must not trigger SMTP sends or break reservation. Exclude synthetic/placeholder addresses according to existing application conventions.
7. Existing kiosk, native Android/iOS, QR navigation, payment, attendance status, credit, capacity, and authentication contracts remain unchanged.
8. Paid confirmation happens at the first durable, valid public reservation, including the profile booking sync after finalize when public provenance and the signed-in owner are verified. Payment by itself, preexisting attendance and historical profile backfills do not qualify.
9. Snapshot the recipient and class details at confirmation; if the purchase email is null, use the verified owner's valid address. Replays must never infer a new recipient or queue a booking confirmed during a pause. Already pending notices survive a pause, and delivery sends no mail while disabled.
10. Configuration uses server-only secrets. Enabling production delivery requires the mailbox password configured in Vercel and the additive migration applied; source implementation alone does not satisfy either prerequisite.
11. A combined intent recovery sweep attempts at most 20 pending intents. Never-attempted intents and retries both advance, with the least recently attempted retries first and unused slots available to the other group. If 20 permanently failing intents fill the first sweep, the valid 21st intent advances in the next sweep. A failed attempt leaves the original booking and recipient snapshot pending; recovery never creates a second notification for the same booking.
12. Online card purchases of the January 10, 2027 Salsa & Musicalidad class also receive the confirmation. A reservation refunded before its notice is queued does not. School cash receipts and the August special class stay excluded.

## Scope
Public-web notification provenance is server-owned. Stripe receipt and Clerk authentication settings are not this feature. Existing and historical bookings are not backfilled. No account, domain, mailbox, payment, or booking is created as a live test.

## DEV scope — issue #898
Port only public booking notifications to the existing preview. Keep delivery off. Do not change production, migrate any database, provision credentials, send mail, or charge a customer. Deployment alone is not evidence of delivery.
