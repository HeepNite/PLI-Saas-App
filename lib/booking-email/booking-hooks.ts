import "server-only"

import { after } from "next/server"
import { Prisma, type PrismaClient } from "@prisma/client"
import { getBookingEmailConfig } from "./config"
import { dispatchBookingEmails, type DispatchDB } from "./dispatcher"
import { enqueueBookingConfirmation } from "./outbox"
import { PUBLIC_PAID_BOOKING_EMAIL } from "./paid-booking"

type PendingDB = Pick<PrismaClient, "attendance" | "bookingEmailNotification">
type AttendanceIntent = { id: string; metadata: Prisma.JsonValue }

export const paidBookingIntentFilter = {
  path: ["bookingEmailIntent", "kind"], equals: PUBLIC_PAID_BOOKING_EMAIL,
}
const packageIntentWhere: Prisma.AttendanceWhereInput = {
  status: "scheduled",
  metadata: { path: ["source"], equals: "public_booking_package" },
  AND: [{ metadata: { path: ["bookingEmailIntent"], not: Prisma.JsonNull } }],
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
    dedupeKey: `attendance:${row.id}`,
    recipient: intent?.recipient as string,
    courseTitle: intent?.courseTitle as string,
    startsAt: new Date(typeof intent?.startsAt === "string" ? intent.startsAt : NaN),
    durationMinutes: (intent?.durationMinutes ?? undefined) as number | undefined,
  })
  if (result === "disabled") return false
  const remaining = { ...metadata }
  delete remaining.bookingEmailIntent
  await db.attendance.updateMany({ where: { id: row.id, metadata: { equals: metadata as Prisma.InputJsonValue } },
    data: { metadata: remaining as Prisma.InputJsonValue } })
  return result === "enqueued"
}

export async function recoverPaidBookingEmail(db: PendingDB, attendance: AttendanceIntent | null | undefined): Promise<boolean> {
  return attendance ? recoverBookingEmailIntent(db, attendance) : false
}

async function recoverPendingBookingEmailRows(db: PendingDB, where: Prisma.AttendanceWhereInput, isolateRowFailures = false): Promise<void> {
  if (process.env.BOOKING_EMAIL_ENABLED !== "true") return
  const rows = await db.attendance.findMany({
    where, orderBy: { id: "asc" }, take: 20, select: { id: true, metadata: true },
  })
  for (const row of rows) {
    try {
      await recoverBookingEmailIntent(db, row, true)
    } catch (error) {
      if (!isolateRowFailures) throw error
      console.warn("booking_email_intent_recovery_failed")
    }
  }
}

export function recoverPendingPackageBookingEmails(db: PendingDB, attendanceId?: string): Promise<void> {
  return recoverPendingBookingEmailRows(db, { ...packageIntentWhere, ...(attendanceId ? { id: attendanceId } : {}) })
}

export function recoverPendingBookingEmails(db: PendingDB): Promise<void> {
  return recoverPendingBookingEmailRows(db, { OR: [packageIntentWhere, { metadata: paidBookingIntentFilter }] }, true)
}

/** A failed registration or delivery cannot roll back a committed booking. The daily dispatcher recovers queued jobs and intents. */
export function scheduleBookingEmailDispatch(db: DispatchDB & PendingDB): void {
  try {
    if (!getBookingEmailConfig()) return
    after(async () => {
      try {
        await recoverPendingBookingEmails(db)
        await dispatchBookingEmails(db)
      } catch {
        console.warn("booking_email_dispatch_failed")
      }
    })
  } catch {
    console.warn("booking_email_dispatch_registration_failed")
  }
}
