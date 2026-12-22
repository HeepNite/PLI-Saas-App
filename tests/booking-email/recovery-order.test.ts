import type { Prisma } from "@prisma/client"
import { expect, it, vi } from "vitest"
import { recoverAndDispatchBookingEmails } from "@/lib/booking-email/booking-hooks"

vi.mock("@/lib/booking-email/dispatcher", () => ({
  dispatchBookingEmails: vi.fn().mockResolvedValue({ claimed: 0 }),
}))

it("submits one bounded SQL scan with eligible intents ranked in two lanes", async () => {
  vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
  try {
    const queryRaw = vi.fn<(query: Prisma.Sql) => Promise<never[]>>().mockResolvedValue([])
    await expect(recoverAndDispatchBookingEmails({ $queryRaw: queryRaw } as never)).resolves.toEqual({ claimed: 0 })
    expect(queryRaw).toHaveBeenCalledOnce()
    const [query] = queryRaw.mock.calls[0]
    expect(query.values).toEqual(["bookingEmailLastAttemptAt", "bookingEmailLastAttemptAt", "public_paid_booking"])
    expect(query.text.replace(/\s+/g, " ").trim()).toBe([
      "SELECT id, metadata FROM (",
      "SELECT id, metadata, CASE WHEN jsonb_typeof(metadata -> $1::text) = 'number'",
      "THEN (metadata ->> $2::text)::numeric END AS attempted_at",
      'FROM "Attendance"',
      "WHERE (status = 'scheduled' AND metadata ->> 'source' = 'public_booking_package'",
      "AND jsonb_typeof(metadata -> 'bookingEmailIntent') <> 'null')",
      "OR metadata -> 'bookingEmailIntent' ->> 'kind' = $3",
      ") AS eligible",
      "ORDER BY row_number() OVER (PARTITION BY attempted_at IS NULL ORDER BY attempted_at, id),",
      "attempted_at NULLS FIRST, id LIMIT 20",
    ].join(" "))
  } finally {
    vi.unstubAllEnvs()
  }
})
