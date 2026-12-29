import "server-only"

import { after } from "next/server"
import { Prisma, type PrismaClient } from "@prisma/client"
import { getBookingEmailConfig } from "./config"
import { dispatchBookingEmails, type DispatchDB } from "./dispatcher"
import { enqueueBookingConfirmation } from "./outbox"
import { PUBLIC_PAID_BOOKING_EMAIL } from "./paid-booking"
import { bookingEmailDedupeKey } from "./profile-booking"

type PendingDB = Pick<PrismaClient, "attendance" | "bookingEmailNotification">
type SweepDB = PendingDB & Pick<PrismaClient, "$queryRaw">
type AttendanceIntent = { id: string; metadata: Prisma.JsonValue }
const LAST_ATTEMPT = "bookingEmailLastAttemptAt"

export const paidBookingIntentFilter = {
  path: ["bookingEmailIntent", "kind"], equals: PUBLIC_PAID_BOOKING_EMAIL,
}
const packageIntentWhere: Prisma.AttendanceWhereInput = {
  status: "scheduled",
  metadata: { path: ["source"], equals: "public_booking_package" },
  AND: [{ metadata: { path: ["bookingEmailIntent"], not: Prisma.JsonNull } }],
}

async function replaceMetadata(db: PendingDB, row: AttendanceIntent, metadata: Prisma.JsonObject) {
  return db.attendance.updateMany({ where: { id: row.id, metadata: { equals: row.metadata as Prisma.InputJsonValue } },
    data: { metadata: metadata as Prisma.InputJsonValue } })
}

/** Enqueue from the confirmation-time snapshot only; CAS preserves concurrent metadata edits. */
async function recoverBookingEmailIntent(db: PendingDB, row: AttendanceIntent, allowPackage = false): Promise<boolean> {
  if (process.env.BOOKING_EMAIL_ENABLED !== "true") return false
  const { metadata } = row
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false
  const value = metadata.bookingEmailIntent
  const intent = value && typeof value === "object" && !Array.isArray(value) ? value : null
  if (intent?.kind !== PUBLIC_PAID_BOOKING_EMAIL && (!allowPackage || metadata.source !== "public_booking_package")) return false

  const result = await enqueueBookingConfirmation(db, {
    dedupeKey: bookingEmailDedupeKey(row.id, intent?.assignmentId),
    recipient: intent?.recipient as string,
    ...(typeof intent?.recipientName === "string" ? { recipientName: intent.recipientName } : {}),
    courseTitle: intent?.courseTitle as string,
    startsAt: new Date(typeof intent?.startsAt === "string" ? intent.startsAt : NaN),
    durationMinutes: (intent?.durationMinutes ?? undefined) as number | undefined,
  })
  if (result === "disabled") return false
  const remaining = { ...metadata }
  delete remaining.bookingEmailIntent
  delete remaining[LAST_ATTEMPT]
  await replaceMetadata(db, row, remaining)
  return result === "enqueued"
}

export async function recoverPaidBookingEmail(db: PendingDB, attendance: AttendanceIntent | null | undefined): Promise<boolean> {
  return attendance ? recoverBookingEmailIntent(db, attendance) : false
}

async function recoverPendingBookingEmailRows(db: PendingDB, read: () => Promise<AttendanceIntent[]>, isolateRowFailures = false): Promise<void> {
  if (process.env.BOOKING_EMAIL_ENABLED !== "true") return
  for (const row of await read()) {
    try {
      await recoverBookingEmailIntent(db, row, true)
    } catch (error) {
      if (!isolateRowFailures) throw error
      const { metadata } = row
      if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
        await replaceMetadata(db, row, { ...metadata, [LAST_ATTEMPT]: Date.now() }).catch(() => {})
      }
      console.warn("booking_email_intent_recovery_failed")
    }
  }
}

export function recoverPendingPackageBookingEmails(db: PendingDB, attendanceId?: string): Promise<void> {
  return recoverPendingBookingEmailRows(db, () => db.attendance.findMany({
    where: { ...packageIntentWhere, ...(attendanceId ? { id: attendanceId } : {}) },
    orderBy: { id: "asc" }, take: 20, select: { id: true, metadata: true },
  }))
}

export async function recoverAndDispatchBookingEmails(db: SweepDB) {
  const recovered = await recoverPendingBookingEmailRows(db, () => db.$queryRaw<AttendanceIntent[]>(Prisma.sql`
    SELECT id, metadata FROM (
      SELECT id, metadata, CASE WHEN jsonb_typeof(metadata -> ${LAST_ATTEMPT}::text) = 'number'
        THEN (metadata ->> ${LAST_ATTEMPT}::text)::numeric END AS attempted_at
      FROM "Attendance"
      WHERE (status = 'scheduled' AND metadata ->> 'source' = 'public_booking_package'
        AND jsonb_typeof(metadata -> 'bookingEmailIntent') <> 'null')
        OR metadata -> 'bookingEmailIntent' ->> 'kind' = ${PUBLIC_PAID_BOOKING_EMAIL}
    ) AS eligible
    ORDER BY row_number() OVER (PARTITION BY attempted_at IS NULL ORDER BY attempted_at, id),
      attempted_at NULLS FIRST, id LIMIT 20
  `), true).then(() => true, () => false)
  const result = await dispatchBookingEmails(db)
  if (!recovered) throw new Error("booking_email_intent_recovery_failed")
  return result
}

/** A failed registration or delivery cannot roll back a committed booking. The daily dispatcher recovers queued jobs and intents. */
export function scheduleBookingEmailDispatch(db: DispatchDB & SweepDB): void {
  try {
    if (!getBookingEmailConfig()) return
    after(async () => {
      try {
        await recoverAndDispatchBookingEmails(db)
      } catch {
        console.warn("booking_email_dispatch_failed")
      }
    })
  } catch {
    console.warn("booking_email_dispatch_registration_failed")
  }
}
