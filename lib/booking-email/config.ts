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
const HOST = /^(?=.{1,253}$)[a-z\d]+(?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d]+(?:[a-z\d-]*[a-z\d])?)+$/i

/** Disabled means no delivery. Enabled but incomplete means an explicit safe failure. */
export function getBookingEmailConfig(): BookingEmailConfig | null {
  if (process.env.BOOKING_EMAIL_ENABLED !== "true") return null

  const host = process.env.BOOKING_EMAIL_SMTP_HOST ?? "mail.palladiumlatin.art"
  const port = process.env.BOOKING_EMAIL_SMTP_PORT ?? "465"
  const user = process.env.BOOKING_EMAIL_SMTP_USER ?? "institute@palladiumlatin.art"
  const password = process.env.BOOKING_EMAIL_SMTP_PASSWORD
  if (!HOST.test(host) || port !== "465" || !isEmail(user) || CONTROL.test(user) ||
      !password || CONTROL.test(password)) {
    throw new BookingEmailError("CONFIGURATION")
  }
  return { host, port: 465, user, password }
}
