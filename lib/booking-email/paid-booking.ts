import "server-only"

import { toFirstName } from "./first-name"
import { isValidBookingConfirmation } from "./outbox"

export const PUBLIC_PAID_BOOKING_EMAIL = "public_paid_booking"

/** Only called while creating the first attendance, never when linking or replaying a row. */
export function snapshotPaidBookingEmail(recipient: string, session: {
  title: string | null; startsAt: Date; durationMinutes: number | null
}, name?: string | null) {
  if (process.env.BOOKING_EMAIL_ENABLED !== "true" || !session.title) return undefined
  const { startsAt, durationMinutes } = session
  if (!isValidBookingConfirmation({ dedupeKey: "attendance", recipient, courseTitle: session.title,
    startsAt, durationMinutes: durationMinutes ?? undefined })) return undefined
  const recipientName = toFirstName(name)
  return { kind: PUBLIC_PAID_BOOKING_EMAIL, recipient, ...(recipientName ? { recipientName } : {}), courseTitle: session.title,
    startsAt: startsAt.toISOString(), durationMinutes }
}
