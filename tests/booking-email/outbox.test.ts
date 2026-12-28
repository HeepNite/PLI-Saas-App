import { afterEach, describe, expect, it } from "vitest"
import { enqueueBookingConfirmation, type BookingEmailDB } from "@/lib/booking-email/outbox"

const original = process.env.BOOKING_EMAIL_ENABLED
afterEach(() => {
  if (original === undefined) delete process.env.BOOKING_EMAIL_ENABLED
  else process.env.BOOKING_EMAIL_ENABLED = original
})

const input = {
  dedupeKey: "class:booking-1", recipient: "student@example.com",
  courseTitle: "Bachata", startsAt: new Date("2026-11-08T16:00:00Z"), durationMinutes: 60,
}

describe("booking outbox", () => {
  it("does not access absent table when disabled or recipient is invalid/placeholder", async () => {
    delete process.env.BOOKING_EMAIL_ENABLED
    const db = { bookingEmailNotification: { upsert: () => { throw Error("unexpected write") } } }
    expect(await enqueueBookingConfirmation(db as unknown as BookingEmailDB, input)).toBe("disabled")
    process.env.BOOKING_EMAIL_ENABLED = "true"
    for (const recipient of ["", "bad", "student.@example.com", "phone-1@placeholder.pli.local"]) {
      expect(await enqueueBookingConfirmation(db as unknown as BookingEmailDB, { ...input, recipient })).toBe("skipped")
    }
    for (const dedupeKey of ["", " ", "x".repeat(513), "booking\n1"]) {
      expect(await enqueueBookingConfirmation(db as unknown as BookingEmailDB, { ...input, dedupeKey })).toBe("skipped")
    }
  })

  it("upserts by key without replacing the original snapshot or resetting SENT", async () => {
    process.env.BOOKING_EMAIL_ENABLED = "true"
    let saved: Record<string, unknown> | undefined
    let writes = 0
    const db = { bookingEmailNotification: { upsert: async ({ where, create, update }: {
      where: { dedupeKey: string }; create: Record<string, unknown>; update: Record<string, unknown>
    }) => {
      writes++
      expect(where.dedupeKey).toBe(input.dedupeKey)
      expect(update).toEqual({})
      saved ??= { ...create, status: "SENT" }
      return saved
    } } }
    expect(await enqueueBookingConfirmation(db as unknown as BookingEmailDB, { ...input, recipientName: "Ana Ruiz" })).toBe("enqueued")
    expect(await enqueueBookingConfirmation(db as unknown as BookingEmailDB, {
      ...input, recipientName: "Other", recipient: "other@example.com", courseTitle: "Other",
    })).toBe("enqueued")
    expect(saved).toMatchObject({ ...input, recipientName: "Ana", status: "SENT" })
    expect(writes).toBe(2)
  })
})
