# Integration plan for DEV

Start with a draft integration PR against codex/develop. Review changes against their immediate parent, each with tests. Integrate only after checking the combined result.

1. Add server-only SMTP configuration, template and transport with delivery disabled by default.
2. Add the outbox schema, enqueue logic, dispatcher, protected endpoint and fallback schedule. Do not run migrations.
3. Mark trusted public checkout provenance without changing kiosk, QR or native flows.
4. Connect durable recovery and post-response scheduling, including fresh/retry rotation within the 20-attempt limit (#919).
5. Add offline regression coverage for the combined sweep against DEV’s step 4 SQL ranking. Do not change recovery behavior in this step.
6. Connect package-credit reservations after successful commit.
7. Capture the first eligible paid confirmation from the owner profile.
8. Connect paid webhook confirmations while retaining DEV's payment guards.
9. Repair notification failures on duplicate events without repeating fulfillment.

Before merging: validate the complete offline suite, types and build, inspect the final diff and required checks, and keep delivery disabled. Verify the preview only; no production release.
