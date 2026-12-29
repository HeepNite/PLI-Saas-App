import "server-only"

import { randomUUID } from "node:crypto"
import type { Prisma } from "@prisma/client"
import { BookingEmailError, getBookingEmailConfig } from "./config"
import { readAssignedClassDates } from "./profile-booking"
import { sendBookingConfirmation } from "./transport"

export type DispatchDB = Pick<Prisma.TransactionClient, "bookingEmailNotification" | "attendance">
const MAX_ATTEMPTS = 5
const BATCH_SIZE = 2
const LEASE_MS = 120_000

/** Safe for concurrent invocations: every state transition is conditional on lease ownership. */
export async function dispatchBookingEmails(db: DispatchDB, now = new Date()): Promise<{ claimed: number }> {
  // Disabled transport is a no-op; never acknowledge a job without an enabled sender.
  if (!getBookingEmailConfig()) return { claimed: 0 }
  const due = { OR: [
    { status: "PENDING", nextAttemptAt: { lte: now } },
    { status: "PROCESSING", leaseUntil: { lt: now } },
  ] }
  const candidates = await db.bookingEmailNotification.findMany({
    where: due, orderBy: { createdAt: "asc" }, take: BATCH_SIZE,
  })
  let claimed = 0
  for (const candidate of candidates) {
    const guard = candidate.status === "PENDING"
      ? { status: "PENDING", nextAttemptAt: { lte: now } }
      : { status: "PROCESSING", leaseUntil: { lt: now } }
    if (candidate.attempts >= MAX_ATTEMPTS) {
      await db.bookingEmailNotification.updateMany({
        where: { id: candidate.id, ...guard, attempts: { gte: MAX_ATTEMPTS } },
        data: { status: "FAILED", leaseToken: null, leaseUntil: null, lastErrorCode: "ATTEMPTS_EXHAUSTED" },
      })
      continue
    }
    const token = randomUUID()
    const won = await db.bookingEmailNotification.updateMany({
      where: { id: candidate.id, ...guard, attempts: { lt: MAX_ATTEMPTS } },
      data: { status: "PROCESSING", leaseToken: token,
        leaseUntil: new Date(now.getTime() + LEASE_MS), attempts: { increment: 1 } },
    })
    if (won.count !== 1) continue
    claimed++
    const owner = { id: candidate.id, status: "PROCESSING", leaseToken: token }
    try {
      const classDates = await readAssignedClassDates(db, candidate.dedupeKey)
      await sendBookingConfirmation({ id: candidate.id, recipient: candidate.recipient,
        ...(candidate.recipientName ? { recipientName: candidate.recipientName } : {}),
        courseTitle: candidate.courseTitle, startsAt: candidate.startsAt,
        durationMinutes: candidate.durationMinutes ?? undefined, ...(classDates ? { classDates } : {}) })
      await db.bookingEmailNotification.updateMany({
        where: owner,
        data: { status: "SENT", sentAt: new Date(), leaseToken: null, leaseUntil: null, lastErrorCode: null },
      })
    } catch (error) {
      const code = error instanceof BookingEmailError ? error.code : "DELIVERY_FAILED"
      const attempts = candidate.attempts + 1
      await db.bookingEmailNotification.updateMany({
        where: owner,
        data: { status: attempts >= MAX_ATTEMPTS ? "FAILED" : "PENDING",
          nextAttemptAt: new Date(now.getTime() + Math.min(3600, 60 * 2 ** (attempts - 1)) * 1000),
          leaseToken: null, leaseUntil: null, lastErrorCode: code },
      })
    }
  }
  return { claimed }
}
