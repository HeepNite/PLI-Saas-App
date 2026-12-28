import { describe, expect, it } from "vitest"

import { renderBookingConfirmation } from "@/lib/booking-email/template"
import { buildSessionStartsAt } from "@/lib/class-schedule"

describe("booking confirmation template", () => {
  it.each([
    ["winter", "2027-01-04", "Monday, January 4, 2027"],
    ["summer", "2027-07-05", "Monday, July 5, 2027"],
  ])("shows a 5 PM class as 5:00 PM in New York (%s)", (_, date, day) => {
    const startsAt = buildSessionStartsAt(date, "17:00")
    if (!startsAt) throw new Error("expected a class time")
    const email = renderBookingConfirmation({
      id: "booking_1", recipient: "student@example.com", courseTitle: "Salsa Night Beginner", startsAt, durationMinutes: 60,
    })

    for (const body of [email.text, email.html]) {
      expect(body).toContain(day)
      expect(body).toContain("5:00")
      expect(body).toMatch(/5:00\sPM/)
    }
  })
})
