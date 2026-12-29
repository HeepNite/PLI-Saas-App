import { describe, expect, it } from "vitest"

import { renderBookingConfirmation } from "@/lib/booking-email/template"
import { buildSessionStartsAt } from "@/lib/class-schedule"

const startsAt = buildSessionStartsAt("2027-01-04", "17:00")!
const message = {
  id: "booking_1", recipient: "student@example.com", courseTitle: "Salsa Night Beginner", startsAt, durationMinutes: 60,
}

describe("booking confirmation template", () => {
  it.each([
    ["winter", "2027-01-04", "Monday, January 4, 2027"],
    ["summer", "2027-07-05", "Monday, July 5, 2027"],
  ])("shows a 5 PM class as 5:00 PM in New York (%s)", (_, date, day) => {
    const classStart = buildSessionStartsAt(date, "17:00")
    if (!classStart) throw new Error("expected a class time")
    const email = renderBookingConfirmation({ ...message, startsAt: classStart })

    for (const body of [email.text, email.html]) {
      expect(body).toContain(day)
      expect(body).toMatch(/5:00\sPM/)
      expect(body).toContain("New York time")
    }
  })

  it("shows the studio location in both versions and the hosted logo in HTML", () => {
    const email = renderBookingConfirmation(message)
    for (const body of [email.text, email.html]) {
      expect(body).toContain("54 Coles St")
      expect(body).toContain("Jersey City, NJ")
    }
    expect(email.html).toContain('src="https://pli.palladiumlatin.art/logo/logo-email.png"')
    expect(email.html).toContain('alt="Palladium Latin Institute"')
  })

  it("greets the student by first name", () => {
    const email = renderBookingConfirmation({ ...message, recipientName: "  María  López " })
    expect(email.text).toContain("Hi María,")
    expect(email.html).toContain("Hi María,")
    expect(email.html).not.toContain("López")
  })

  it.each([undefined, "", "   ", "student@example.com", "+1 201 555 0100", "Ana\r\nBcc: x", "www.spam.com", "x".repeat(60)])(
    "uses a neutral greeting for an unusable name (%j)", (recipientName) => {
      const email = renderBookingConfirmation({ ...message, recipientName })
      expect(email.text).toContain("Hi there,")
      expect(email.html).toContain("Hi there,")
    },
  )

  it("lists every class of a group in one email, in date order", () => {
    const later = buildSessionStartsAt("2027-01-11", "17:00")!
    const email = renderBookingConfirmation({ ...message, classDates: [later, startsAt] })
    expect(email.subject).toBe("Class bookings confirmed: Salsa Night Beginner (2 classes)")
    for (const body of [email.text, email.html]) {
      expect(body).toContain("Your classes are booked")
      expect(body).not.toContain("Your class is booked")
      expect(body.indexOf("Monday, January 4, 2027")).toBeGreaterThan(-1)
      expect(body.indexOf("Monday, January 11, 2027")).toBeGreaterThan(body.indexOf("Monday, January 4, 2027"))
    }
  })

  it("keeps the single class email for a group of one", () => {
    expect(renderBookingConfirmation({ ...message, classDates: [startsAt] })).toEqual(renderBookingConfirmation(message))
  })

  it("escapes the name and the class title in HTML", () => {
    const { html } = renderBookingConfirmation({ ...message, recipientName: "O'Neil", courseTitle: "<img src=x>" })
    expect(html).toContain("Hi O&#39;Neil,")
    expect(html).toContain("&lt;img src=x&gt;")
    expect(html).not.toContain("<img src=x>")
  })
})
