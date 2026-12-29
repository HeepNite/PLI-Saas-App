import "server-only"

import type { Prisma } from "@prisma/client"
import { snapshotPaidBookingEmail } from "./paid-booking"

type ProfileOwner = { clerkId?: string | null; email?: string | null; name?: string | null }
type BookedSession = { title: string | null; startsAt: Date; durationMinutes: number | null }

const ASSIGNMENT_KEY = "assignment:"

/**
 * Email intent for a class the signed-in student books from their profile. Only upcoming classes of
 * the signed-in account qualify: identity resolution can return a row linked to another account.
 */
export function snapshotProfileBookingEmail(
  owner: ProfileOwner | null, signedInUserId: string | null | undefined, session: BookedSession, assignmentId?: string,
) {
  if (!owner?.email || !signedInUserId || owner.clerkId !== signedInUserId) return undefined
  if (process.env.BOOKING_EMAIL_ENABLED !== "true" || session.startsAt.getTime() <= Date.now()) return undefined
  const intent = snapshotPaidBookingEmail(owner.email, session, owner.name)
  return intent && assignmentId ? { ...intent, assignmentId } : intent
}

/** Classes assigned together share one queued email; any other booking has its own. */
export function bookingEmailDedupeKey(attendanceId: string, assignmentId: unknown): string {
  return typeof assignmentId === "string" && assignmentId ? `${ASSIGNMENT_KEY}${assignmentId}` : `attendance:${attendanceId}`
}

/** Dates of the classes assigned together, or undefined for a single booking. */
export async function readAssignedClassDates(
  db: Pick<Prisma.TransactionClient, "attendance">, dedupeKey: string,
): Promise<Date[] | undefined> {
  if (!dedupeKey?.startsWith(ASSIGNMENT_KEY)) return undefined
  const rows = await db.attendance.findMany({
    where: { status: "scheduled", metadata: { path: ["assignmentId"], equals: dedupeKey.slice(ASSIGNMENT_KEY.length) } },
    select: { session: { select: { startsAt: true } } },
  })
  return rows.length ? rows.map((row) => row.session.startsAt) : undefined
}
