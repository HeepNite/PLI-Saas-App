import "server-only"

import { createHash } from "node:crypto"
import nodemailer from "nodemailer"
import { isEmail } from "@/lib/shared"
import { BookingEmailError, getBookingEmailConfig, isBookingEmailDomain } from "./config"
import { renderBookingConfirmation } from "./template"

export type BookingEmailMessage = {
  id: string
  recipient: string
  recipientName?: string
  courseTitle: string
  startsAt: Date
  durationMinutes?: number
  /** Every class booked together; without it the email covers only `startsAt`. */
  classDates?: Date[]
}

const CONTROL = /[\x00-\x1f\x7f]/
// isEmail provides the shared baseline; this additionally forbids Nodemailer's
// address-list/display-name syntax from changing the intended SMTP recipient.
const LOCAL_PART = /^[a-z\d!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z\d!#$%&'*+/=?^_`{|}~-]+)*$/i

function isSingleAddress(recipient: string): boolean {
  const separator = recipient.indexOf("@")
  return separator > 0 && separator <= 64 &&
    LOCAL_PART.test(recipient.slice(0, separator)) && isBookingEmailDomain(recipient.slice(separator + 1), 63)
}

export function validateBookingEmailMessage(message: BookingEmailMessage): void {
  const { id, recipient, courseTitle, startsAt, durationMinutes } = message
  if (typeof id !== "string" || !id.trim() || id.length > 512 || CONTROL.test(id) ||
      typeof recipient !== "string" || recipient.length > 254 || !isEmail(recipient) || CONTROL.test(recipient) || !isSingleAddress(recipient) ||
      recipient.toLowerCase().endsWith("@placeholder.pli.local") ||
      typeof courseTitle !== "string" || !courseTitle.trim() || courseTitle.length > 200 || CONTROL.test(courseTitle) ||
      !(startsAt instanceof Date) || !Number.isFinite(startsAt.getTime()) ||
      (durationMinutes !== undefined && (!Number.isSafeInteger(durationMinutes) || durationMinutes <= 0))) {
    throw new BookingEmailError("INVALID_MESSAGE")
  }
}

/** One bounded SMTP attempt. The outbox owns retries and persistence. */
export async function sendBookingConfirmation(message: BookingEmailMessage): Promise<void> {
  const config = getBookingEmailConfig()
  if (!config) return
  validateBookingEmailMessage(message)

  const content = renderBookingConfirmation(message)
  const messageId = `<${createHash("sha256").update(message.id).digest("hex")}@palladiumlatin.art>`
  let transport: ReturnType<typeof nodemailer.createTransport> | undefined
  try {
    transport = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: true,
      auth: { user: config.user, pass: config.password },
      tls: { minVersion: "TLSv1.2" },
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 10000,
    })
    const result = await transport.sendMail({
      from: '"Palladium Latin Institute" <institute@palladiumlatin.art>',
      to: message.recipient,
      messageId,
      ...content,
    })
    if (!result.accepted?.some((address: string) => address.toLowerCase() === message.recipient.toLowerCase())) {
      throw new BookingEmailError("RECIPIENT_REJECTED")
    }
  } catch (error) {
    if (error instanceof BookingEmailError) throw error
    throw new BookingEmailError("DELIVERY_FAILED")
  } finally {
    try {
      transport?.close()
    } catch {
      // A close failure must never surface raw transport details or mask SMTP acceptance.
    }
  }
}
