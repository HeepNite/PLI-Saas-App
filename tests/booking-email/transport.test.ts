import { createHash } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { createTransport, sendMail, close } = vi.hoisted(() => ({
  createTransport: vi.fn(),
  sendMail: vi.fn(),
  close: vi.fn(),
}))
vi.mock("nodemailer", () => ({ default: { createTransport } }))

import { getBookingEmailConfig } from "@/lib/booking-email/config"
import { sendBookingConfirmation, type BookingEmailMessage } from "@/lib/booking-email/transport"

const keys = [
  "BOOKING_EMAIL_ENABLED", "BOOKING_EMAIL_SMTP_HOST", "BOOKING_EMAIL_SMTP_PORT",
  "BOOKING_EMAIL_SMTP_USER", "BOOKING_EMAIL_SMTP_PASSWORD",
] as const
const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
const message: BookingEmailMessage = {
  id: "booking-private-id-1",
  recipient: "student@example.com",
  courseTitle: "Salsa & <Bachata> \"Basics\"",
  startsAt: new Date("2025-01-11T00:30:00.000Z"),
  durationMinutes: 75,
}

beforeEach(() => {
  for (const key of keys) delete process.env[key]
  createTransport.mockReset()
  sendMail.mockReset().mockResolvedValue({ accepted: [message.recipient], rejected: [] })
  close.mockReset()
  createTransport.mockReturnValue({ sendMail, close })
})
afterEach(() => {
  for (const key of keys) {
    if (original[key] === undefined) delete process.env[key]
    else process.env[key] = original[key]
  }
})

const enable = () => {
  process.env.BOOKING_EMAIL_ENABLED = "true"
  process.env.BOOKING_EMAIL_SMTP_PASSWORD = "mock-secret-never-log"
}

const invalidDomains = [
  "localhost", ".example.org", "example..org", "example.org.",
  "-mail.example.org", "mail-.example.org", "mail_box.example.org",
]
const smtpHostAtLimit = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`
const longRecipientDomain = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.org`

const rejectsWithoutSMTP = async (input: BookingEmailMessage) => {
  await expect(sendBookingConfirmation(input)).rejects.toMatchObject({
    name: "BookingEmailError", code: "INVALID_MESSAGE", message: "Booking email invalid_message",
  })
  expect(createTransport).not.toHaveBeenCalled()
  expect(sendMail).not.toHaveBeenCalled()
}

describe("booking confirmation transport", () => {
  it("defaults off and requires exactly true without contacting SMTP", async () => {
    expect(getBookingEmailConfig()).toBeNull()
    await sendBookingConfirmation(message)
    process.env.BOOKING_EMAIL_ENABLED = "TRUE"
    expect(getBookingEmailConfig()).toBeNull()
    await sendBookingConfirmation(message)
    expect(createTransport).not.toHaveBeenCalled()
  })

  it("fails closed on missing or invalid enabled configuration without SMTP or leaking values", async () => {
    process.env.BOOKING_EMAIL_ENABLED = "true"
    await expect(sendBookingConfirmation(message)).rejects.toMatchObject({ code: "CONFIGURATION" })
    enable()
    process.env.BOOKING_EMAIL_SMTP_PORT = "587"
    await expect(sendBookingConfirmation(message)).rejects.toMatchObject({ code: "CONFIGURATION" })
    process.env.BOOKING_EMAIL_SMTP_PORT = "465"
    process.env.BOOKING_EMAIL_SMTP_HOST = "host\r\nsecret.invalid"
    let failure: unknown
    try { await sendBookingConfirmation(message) } catch (error) { failure = error }
    expect(failure).toMatchObject({ code: "CONFIGURATION" })
    expect(String(failure)).not.toMatch(/secret.invalid|mock-secret-never-log/)
    expect(createTransport).not.toHaveBeenCalled()
  })

  it.each(["MaIl-02.Example.ORG", `${"a".repeat(64)}.org`, smtpHostAtLimit])(
    "keeps the configured SMTP host %s unchanged",
    (host) => {
      enable()
      process.env.BOOKING_EMAIL_SMTP_HOST = host
      expect(getBookingEmailConfig()).toEqual({
        host, port: 465, user: "institute@palladiumlatin.art", password: "mock-secret-never-log",
      })
    },
  )

  it.each([...invalidDomains, `${smtpHostAtLimit}e`])(
    "rejects the SMTP host %s without contacting SMTP",
    async (host) => {
      enable()
      process.env.BOOKING_EMAIL_SMTP_HOST = host
      await expect(sendBookingConfirmation(message)).rejects.toMatchObject({
        name: "BookingEmailError", code: "CONFIGURATION", message: "Booking email configuration",
      })
      expect(createTransport).not.toHaveBeenCalled()
      expect(sendMail).not.toHaveBeenCalled()
    },
  )

  it("uses fixed sender and secure TLS with bounded timeouts and closes after accepted delivery", async () => {
    enable()
    expect(getBookingEmailConfig()).toMatchObject({
      host: "mail.palladiumlatin.art", port: 465, user: "institute@palladiumlatin.art",
    })
    await expect(sendBookingConfirmation(message)).resolves.toBeUndefined()
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: "mail.palladiumlatin.art", port: 465, secure: true,
      auth: { user: "institute@palladiumlatin.art", pass: "mock-secret-never-log" },
      tls: expect.objectContaining({ minVersion: "TLSv1.2" }),
      connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000,
    }))
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: '"Palladium Latin Institute" <institute@palladiumlatin.art>', to: message.recipient,
    }))
    expect(close).toHaveBeenCalledOnce()
  })

  it("rejects invalid and synthetic recipients and header injection before SMTP", async () => {
    enable()
    for (const recipient of ["", "not-an-email", "phone-123@placeholder.pli.local", "PHONE-123@PLACEHOLDER.PLI.LOCAL", "x@example.com\r\nBcc: bad@example.com", "x@exam\u0000ple.com", "x<y>@example.com", "student@example.com,other@example.com"]) {
      await rejectsWithoutSMTP({ ...message, recipient })
    }
  })

  it.each([".student@example.com", "student.@example.com", "student..name@example.com"])(
    "rejects malformed local-part recipient %s before SMTP",
    async (recipient) => {
      enable()
      sendMail.mockResolvedValue({ accepted: [recipient], rejected: [] })
      await rejectsWithoutSMTP({ ...message, recipient })
    },
  )

  it.each(invalidDomains)("rejects the recipient domain %s before SMTP", async (domain) => {
    enable()
    await rejectsWithoutSMTP({ ...message, recipient: `student@${domain}` })
  })

  it.each([
    ["65-character local part", `${"a".repeat(65)}@example.org`],
    ["64-character first DNS label", `a@${"b".repeat(64)}.org`],
    ["64-character interior DNS label", `a@example.${"b".repeat(64)}.org`],
    ["255-character address", `${"a".repeat(59)}@${longRecipientDomain}`],
  ])("rejects a %s before SMTP", async (_description, recipient) => {
    enable()
    sendMail.mockResolvedValue({ accepted: [recipient], rejected: [] })
    await rejectsWithoutSMTP({ ...message, recipient })
  })

  it("accepts a 64-character local part and 63-character DNS labels", async () => {
    enable()
    const label = "b".repeat(63)
    const recipient = `${"a".repeat(64)}@${label}.${label}.org`
    sendMail.mockResolvedValue({ accepted: [recipient], rejected: [] })
    await expect(sendBookingConfirmation({ ...message, recipient })).resolves.toBeUndefined()
    expect(sendMail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: recipient }))
    expect(close).toHaveBeenCalledOnce()
  })

  it.each([
    ["plus and dot atoms", "student.name+classes@example.com"],
    ["mixed-case domain with a hyphen and digits", "student@MaIl-02.Example.ORG"],
    ["254-character address", `${"a".repeat(58)}@${longRecipientDomain}`],
  ])("preserves a valid recipient with %s", async (_description, recipient) => {
    enable()
    sendMail.mockResolvedValue({ accepted: [recipient], rejected: [] })
    await expect(sendBookingConfirmation({ ...message, recipient })).resolves.toBeUndefined()
    expect(sendMail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: recipient }))
    expect(close).toHaveBeenCalledOnce()
  })

  it("renders stable opaque Message-ID, NY local time, escaped HTML and optional duration", async () => {
    enable()
    await sendBookingConfirmation(message)
    const first = sendMail.mock.calls[0][0]
    expect(first.messageId).toBe(`<${createHash("sha256").update(message.id).digest("hex")}@palladiumlatin.art>`)
    expect(first.messageId).not.toContain(message.id)
    expect(first.subject).toContain(message.courseTitle)
    expect(first.text).toContain("Friday, January 10, 2025 at 7:30 PM (America/New_York)")
    expect(first.text).toContain("75 minutes")
    expect(first.html).toContain("Salsa &amp; &lt;Bachata&gt; &quot;Basics&quot;")
    expect(first.html).toContain("America/New_York")
    expect(first.html).not.toContain("<Bachata>")
    expect(first.text).not.toMatch(/receipt|payment|address/i)
    await sendBookingConfirmation({ ...message, durationMinutes: undefined })
    expect(sendMail.mock.calls[1][0].messageId).toBe(first.messageId)
    expect(sendMail.mock.calls[1][0].text).not.toContain("minutes")
    expect(close).toHaveBeenCalledTimes(2)
  })

  it("does not trust malformed class or date input as headers or rendered content", async () => {
    enable()
    await rejectsWithoutSMTP({ ...message, courseTitle: "Salsa\r\nBcc: injected@example.com" })
    await rejectsWithoutSMTP({ ...message, id: "booking\nBcc: injected@example.com" })
    await rejectsWithoutSMTP({ ...message, startsAt: new Date(NaN) })
    await rejectsWithoutSMTP({ ...message, durationMinutes: -1 })
  })

  it("requires the requested recipient in SMTP acceptance and always closes", async () => {
    enable()
    sendMail.mockResolvedValueOnce({ accepted: ["other@example.com"], rejected: [message.recipient] })
    await expect(sendBookingConfirmation(message)).rejects.toMatchObject({ code: "RECIPIENT_REJECTED" })
    expect(close).toHaveBeenCalledOnce()
  })

  it("sanitizes SMTP errors without exposing the cause and closes even on failure", async () => {
    enable()
    sendMail.mockRejectedValueOnce(new Error("mock-secret-never-log student@example.com raw SMTP body"))
    let failure: unknown
    try { await sendBookingConfirmation(message) } catch (error) { failure = error }
    expect(failure).toMatchObject({ code: "DELIVERY_FAILED" })
    expect(String(failure)).not.toMatch(/mock-secret|student@example.com|raw SMTP body/)
    expect(close).toHaveBeenCalledOnce()
  })
})
