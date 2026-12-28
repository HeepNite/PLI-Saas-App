import { writeStudentDataAudit } from "@/lib/audit/student-data-audit"
import { ATTENDANCE_STATUS } from "@/lib/attendance-constants"
import {
  buildSpecialClassInventoryWhere, getSpecialClassIdempotencyKey, runSpecialClassSerializableTransaction, upsertSpecialClassSession,
} from "@/lib/checkout/special-class-reservation"
import { PAYMENT_CHANNEL, PURCHASE_SOURCE, PURCHASE_STATUS, SETTLEMENT_STATUS } from "@/lib/payment-constants"
import { prisma } from "@/lib/prisma"
import { asObject } from "@/lib/shared"
import { SALSA_MUSICALIDAD as event } from "@/lib/special-salsa-class/musicalidad"

const ENTRY_START = event.startsAt.getTime() - 15 * 60_000
const ENTRY_END = event.startsAt.getTime() + event.durationMinutes * 60_000
const SOURCE = "staff_january_cash_receipt"

class ReceiptRejected extends Error {
  constructor(message: string, readonly status = 409) { super(message) }
}

function readEntryTime() {
  const now = new Date()
  if (now.getTime() < ENTRY_START || now.getTime() >= ENTRY_END) {
    throw new ReceiptRejected("January cash receipts are only accepted at school from 3:45 PM to 5:30 PM New York time.")
  }
  return now
}

export async function recordJanuaryReceipt(userId: string, staff: { userId: string; staffName: string | null }, ipAddress: string) {
  try {
    await runSpecialClassSerializableTransaction(options => prisma.$transaction(async tx => {
      readEntryTime()
      const user = await tx.user.findUnique({ where: { id: userId } })
      if (!user) throw new ReceiptRejected("User not found", 404)

      // Use the online reservation predicate with a fresh hold cutoff on every attempt.
      const where = buildSpecialClassInventoryWhere(event, readEntryTime())
      if (await tx.purchase.findFirst({ where: { ...where, userId }, select: { id: true } })) {
        throw new ReceiptRejected("This student already has a paid spot or a live Stripe reservation for this class.")
      }
      if (await tx.purchase.count({ where }) >= event.capacity) throw new ReceiptRejected("This class is sold out.")

      const session = await upsertSpecialClassSession(tx, event)
      const existing = await tx.attendance.findUnique({
        where: { userId_sessionId: { userId, sessionId: session.id } },
        include: { packageUsage: { select: { id: true } } },
      })
      const existingMetadata = asObject(existing?.metadata)
      if (existingMetadata.purchaseId || existing?.packageUsage || existing?.checkedOutAt || existing?.status === ATTENDANCE_STATUS.CHECKED_OUT) {
        throw new ReceiptRejected("This student's attendance is already linked or checked out.")
      }

      const checkedInAt = readEntryTime()
      const checkIn = { status: ATTENDANCE_STATUS.CHECKED_IN_NO_PACKAGE, checkedInAt }
      const slot = { date: event.localDate, time: event.localTime }
      const attendance = existing ?? await tx.attendance.create({ data: { userId, sessionId: session.id, ...checkIn } })
      const purchase = await tx.purchase.create({
        data: {
          userId, email: user.email, name: user.name, phone: user.phone, courseSlug: event.courseSlug, courseTitle: event.title,
          amount: event.amountCents, currency: event.currency, status: PURCHASE_STATUS.PAID, participants: 1,
          serviceId: event.checkoutKind, idempotencyKey: getSpecialClassIdempotencyKey(`cash:${userId}`, event),
          metadata: {
            ...slot, source: SOURCE, specialEventKey: event.key, attendanceId: attendance.id,
            paymentChannel: PAYMENT_CHANNEL.CASH, purchaseSource: PURCHASE_SOURCE.FRONT_DESK,
            settlementStatus: SETTLEMENT_STATUS.PAID, settledAt: checkedInAt.toISOString(), settlementUpdatedBy: staff.userId,
          },
        },
      })
      await tx.attendance.update({ where: { id: attendance.id }, data: {
        ...checkIn, metadata: { ...existingMetadata, ...slot, source: SOURCE, purchaseId: purchase.id },
      } })
      await writeStudentDataAudit({
        targetUserId: userId, staffClerkId: staff.userId, staffName: staff.staffName, entity: "payment", entityId: purchase.id,
        field: "purchase", valueAfter: { amount: event.amountCents, currency: event.currency, attendanceId: attendance.id },
        reason: "Cash received in person at January class entry.", ipAddress,
      }, tx)
      readEntryTime()
    }, options))
    return { ok: true } as const
  } catch (error) {
    if (error instanceof ReceiptRejected) return { error: error.message, status: error.status }
    return { error: "Unable to record the January cash receipt. Please try again.", status: 500 }
  }
}
