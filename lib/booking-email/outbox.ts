import "server-only"

import type { Prisma } from "@prisma/client"
import { BookingEmailError } from "./config"
import { toFirstName } from "./first-name"
import { validateBookingEmailMessage, type BookingEmailMessage } from "./transport"

export type BookingEmailDB = Pick<Prisma.TransactionClient, "bookingEmailNotification">
export type BookingEmailInput = Omit<BookingEmailMessage, "id"> & { dedupeKey: string }

export function isValidBookingConfirmation(input: BookingEmailInput): boolean {
  try {
    validateBookingEmailMessage({ ...input, id: input.dedupeKey })
    return true
  } catch (error) {
    if (error instanceof BookingEmailError && error.code === "INVALID_MESSAGE") return false
    throw error
  }
}

/** Call only with server-resolved booking snapshots, never directly from a request body. */
export async function enqueueBookingConfirmation(
  db: BookingEmailDB, input: BookingEmailInput,
): Promise<"disabled" | "skipped" | "enqueued"> {
  if (process.env.BOOKING_EMAIL_ENABLED !== "true") return "disabled"
  if (!isValidBookingConfirmation(input)) return "skipped"
  const recipientName = toFirstName(input.recipientName)
  await db.bookingEmailNotification.upsert({
    where: { dedupeKey: input.dedupeKey },
    create: {
      dedupeKey: input.dedupeKey, recipient: input.recipient, courseTitle: input.courseTitle,
      startsAt: input.startsAt, durationMinutes: input.durationMinutes,
      ...(recipientName ? { recipientName } : {}),
    },
    update: {},
  })
  return "enqueued"
}
