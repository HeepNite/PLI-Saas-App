import type { Prisma } from "@prisma/client"
import Stripe from "stripe"
import { writeStudentDataAudit } from "@/lib/audit/student-data-audit"
import { ATTENDANCE_STATUS } from "@/lib/attendance-constants"
import {
  buildSpecialClassInventoryWhere, findLapsedSeatHolds, getSpecialClassIdempotencyKey, runSpecialClassSerializableTransaction, upsertSpecialClassSession,
} from "@/lib/checkout/special-class-reservation"
import { closeLapsedSeatHold } from "@/lib/checkout/special-class-seat-release"
import { PAYMENT_CHANNEL, PURCHASE_SOURCE, PURCHASE_STATUS, SETTLEMENT_STATUS } from "@/lib/payment-constants"
import { prisma } from "@/lib/prisma"
import { asObject } from "@/lib/shared"
import { getSpecialClassHoldCutoff } from "@/lib/special-salsa-class/config"
import { SALSA_MUSICALIDAD as event } from "@/lib/special-salsa-class/musicalidad"

const ENTRY_START = event.startsAt.getTime() - 15 * 60_000
const ENTRY_END = event.startsAt.getTime() + event.durationMinutes * 60_000
const SOURCE = "staff_january_cash_receipt"
const SOLD_OUT = "This class is sold out."
const STRIPE_READS_AT_ONCE = 20
const NEW_HOLDS_MARGIN = 5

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

async function readPaymentRisks(db: Pick<Prisma.TransactionClient, "purchase">, now: Date) {
  // Hosted Checkout exposes the payment URL only after persisting its session ID.
  const linked = await db.purchase.findMany({
    where: {
      courseSlug: event.courseSlug,
      status: { in: [PURCHASE_STATUS.PENDING, "expired", PURCHASE_STATUS.FAILED] },
      OR: [{ stripeCheckoutSessionId: { not: null } }, { stripePaymentIntentId: { not: null } }],
    },
    select: { userId: true, status: true, createdAt: true, stripeCheckoutSessionId: true, stripePaymentIntentId: true },
  })
  const cutoff = getSpecialClassHoldCutoff(now)
  return linked.filter(hold => hold.status !== PURCHASE_STATUS.PENDING || hold.createdAt <= cutoff)
}

function getStripe() {
  const secret = process.env.STRIPE_SECRET_KEY
  return secret ? new Stripe(secret, { apiVersion: "2026-01-28.clover", timeout: 3000, maxNetworkRetries: 0 }) : null
}

// An expired checkout cannot be completed, so after a declined card its intent can never get the new card it needs.
const UNPAID_INTENTS = ["canceled", "requires_payment_method"]

/** Adds to `released` the ended checkouts that Stripe confirms were never paid. */
async function readReleasedSessions(stripe: Stripe, userId: string, now: Date, released: Map<string, string | null>) {
  const [risks, taken] = await Promise.all([
    readPaymentRisks(prisma, now), prisma.purchase.count({ where: buildSpecialClassInventoryWhere(event, now) }),
  ])
  // With room for every unresolved checkout, only this student's own ones can change the answer.
  // The margin covers online holds created while Stripe answers.
  const mayBeFull = taken + risks.length + NEW_HOLDS_MARGIN >= event.capacity
  const ids = risks.filter(hold => mayBeFull || hold.userId === userId)
    .flatMap(({ stripeCheckoutSessionId: id }) => id && !released.has(id) ? [id] : [])
  for (let start = 0; start < ids.length; start += STRIPE_READS_AT_ONCE) {
    await Promise.all(ids.slice(start, start + STRIPE_READS_AT_ONCE).map(async id => {
      try {
        const session = await stripe.checkout.sessions.retrieve(id, { expand: ["payment_intent"] })
        const intent = session.payment_intent
        if (session.id === id && session.metadata?.specialEventKey === event.key && session.status === "expired" &&
            session.payment_status === "unpaid" &&
            (intent === null || (typeof intent === "object" && UNPAID_INTENTS.includes(intent.status) && intent.amount_received === 0))) {
          released.set(id, intent?.id ?? null)
        }
      } catch {
        // Unavailable Stripe state still occupies a seat until it is resolved.
      }
    }))
  }
}

type Staff = { userId: string; staffName: string | null }

export async function recordJanuaryReceipt(userId: string, staff: Staff, ipAddress: string) {
  try {
    readEntryTime()
    const stripe = getStripe()
    const released = new Map<string, string | null>()
    const record = async () => {
      if (stripe) await readReleasedSessions(stripe, userId, readEntryTime(), released)
      await commitReceipt(userId, staff, ipAddress, released)
    }
    // Like the online checkout: an unpaid spot is given up after 3 minutes, but only once Stripe cannot charge for it.
    if (stripe) for (const hold of await findLapsedSeatHolds({ userId })) await closeLapsedSeatHold(stripe, hold)
    try {
      await record()
    } catch (error) {
      if (!stripe || !isSoldOut(error)) throw error
      await recordInAbandonedSpot(stripe, record, error)
    }
    return { ok: true } as const
  } catch (error) {
    if (error instanceof ReceiptRejected) return { error: error.message, status: error.status }
    return { error: "Unable to record the January cash receipt. Please try again.", status: 500 }
  }
}

const isSoldOut = (error: unknown) => error instanceof ReceiptRejected && error.message === SOLD_OUT

async function recordInAbandonedSpot(stripe: Stripe, record: () => Promise<void>, soldOut: unknown) {
  for (const hold of await findLapsedSeatHolds()) {
    if (!await closeLapsedSeatHold(stripe, hold)) continue
    try {
      return await record()
    } catch (error) {
      if (!isSoldOut(error)) throw error
    }
  }
  throw soldOut
}

function commitReceipt(userId: string, staff: Staff, ipAddress: string, released: ReadonlyMap<string, string | null>) {
  return runSpecialClassSerializableTransaction(options => prisma.$transaction(async tx => {
    readEntryTime()
    const user = await tx.user.findUnique({ where: { id: userId } })
    if (!user) throw new ReceiptRejected("User not found", 404)

    // Recheck local inventory and linkage on every attempt; only terminal Stripe reads can release a linked hold.
    const now = readEntryTime()
    const where = buildSpecialClassInventoryWhere(event, now)
    const unresolved = (await readPaymentRisks(tx, now)).filter(({ stripeCheckoutSessionId: id, stripePaymentIntentId: intentId }) =>
      !id || !released.has(id) || (intentId !== null && released.get(id) !== intentId))
    if (unresolved.some(hold => hold.userId === userId) || await tx.purchase.findFirst({ where: { ...where, userId }, select: { id: true } })) {
      throw new ReceiptRejected("This student already has a paid spot or a live Stripe reservation for this class.")
    }
    if (await tx.purchase.count({ where }) + unresolved.length >= event.capacity) throw new ReceiptRejected(SOLD_OUT)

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
}
