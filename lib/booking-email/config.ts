import "server-only"

import { isEmail } from "@/lib/shared"

export type BookingEmailConfig = Readonly<{
  host: string
  port: 465
  user: string
  password: string
}>

export type BookingEmailErrorCode = "CONFIGURATION" | "INVALID_MESSAGE" | "DELIVERY_FAILED" | "RECIPIENT_REJECTED"

/** Never attach an SMTP error or configuration value as a cause. */
export class BookingEmailError extends Error {
  constructor(public readonly code: BookingEmailErrorCode) {
    super(`Booking email ${code.toLowerCase()}`)
    this.name = "BookingEmailError"
  }
}

const CONTROL = /[\x00-\x1f\x7f]/
const MAX_DOMAIN_LENGTH = 253
const NON_DOMAIN_LABEL_CHARACTER = /[^a-z\d-]/i

// SMTP hosts historically have only a total length limit; recipients cap each label too.
export function isBookingEmailDomain(domain: string, maxLabelLength = MAX_DOMAIN_LENGTH): boolean {
  if (domain.length > MAX_DOMAIN_LENGTH) return false
  const labels = domain.split(".")
  return labels.length >= 2 && labels.every((label) =>
    label.length > 0 && label.length <= maxLabelLength &&
    !label.startsWith("-") && !label.endsWith("-") && !NON_DOMAIN_LABEL_CHARACTER.test(label),
  )
}

/** Disabled means no delivery. Enabled but incomplete means an explicit safe failure. */
export function getBookingEmailConfig(): BookingEmailConfig | null {
  if (process.env.BOOKING_EMAIL_ENABLED !== "true") return null

  const host = process.env.BOOKING_EMAIL_SMTP_HOST ?? "mail.palladiumlatin.art"
  const port = process.env.BOOKING_EMAIL_SMTP_PORT ?? "465"
  const user = process.env.BOOKING_EMAIL_SMTP_USER ?? "institute@palladiumlatin.art"
  const password = process.env.BOOKING_EMAIL_SMTP_PASSWORD
  if (!isBookingEmailDomain(host) || port !== "465" || !isEmail(user) || CONTROL.test(user) ||
      !password || CONTROL.test(password)) {
    throw new BookingEmailError("CONFIGURATION")
  }
  return { host, port: 465, user, password }
}
