import type Stripe from "stripe"
import { ATTENDANCE_STATUS } from "@/lib/attendance-constants"
import { getSpecialClassIdempotencyKey } from "@/lib/checkout/special-class-reservation"
import { PURCHASE_STATUS } from "@/lib/payment-constants"
import { prisma } from "@/lib/prisma"
import { SALSA_MUSICALIDAD } from "@/lib/special-salsa-class/musicalidad"

/** Removes the unattended booking of a refunded purchase; safe to repeat. */
const releaseBooking = (purchaseId: string) =>
  prisma.attendance.deleteMany({
    where: {
      status: ATTENDANCE_STATUS.SCHEDULED,
      metadata: { path: ["purchaseId"], equals: purchaseId },
      session: { courseSlug: SALSA_MUSICALIDAD.courseSlug },
    },
  })

/**
 * Records a full January refund that Stripe confirmed, which frees its seat. Staff start refunds
 * in Stripe; nothing here moves money. The hold is found by its attempt, because Stripe can deliver
 * the refund before the paid Checkout Session links the PaymentIntent.
 */
export async function recordMusicalidadRefund(charge: Stripe.Charge) {
  if (charge.metadata?.specialEventKey !== SALSA_MUSICALIDAD.key || !charge.refunded) return

  const paymentIntentId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id
  const { attemptId } = charge.metadata
  if (!paymentIntentId || !attemptId || charge.amount !== SALSA_MUSICALIDAD.amountCents ||
      charge.currency !== SALSA_MUSICALIDAD.currency) {
    throw new Error("January refund payment contract mismatch")
  }

  const idempotencyKey = getSpecialClassIdempotencyKey(attemptId, SALSA_MUSICALIDAD)
  const purchase = await prisma.purchase.findUnique({ where: { idempotencyKey }, select: { id: true } })
  if (!purchase) throw new Error("January refund locked Purchase missing")
  const { count } = await prisma.purchase.updateMany({
    where: { id: purchase.id, OR: [{ stripePaymentIntentId: null }, { stripePaymentIntentId: paymentIntentId }] },
    data: { status: PURCHASE_STATUS.REFUNDED, stripePaymentIntentId: paymentIntentId },
  })
  if (!count) throw new Error("January refund belongs to another payment")

  await releaseBooking(purchase.id)
}
