import Stripe from "stripe"
import { PURCHASE_STATUS } from "@/lib/payment-constants"
import { prisma } from "@/lib/prisma"
import { SUCCESSFUL_PURCHASE_STATUSES } from "@/lib/purchase-status"
import { SPECIAL_SALSA_CLASS } from "@/lib/special-salsa-class/config"
import { SALSA_MUSICALIDAD, type SalsaEvent } from "@/lib/special-salsa-class/musicalidad"

export type SpecialClassConfirmationState =
  | "confirmed"
  | "finalizing"
  | "not-confirmed"
  | "unavailable"

const SESSION_ID_PATTERN = /^cs_[A-Za-z0-9_]{3,200}$/

export async function resolveSpecialClassConfirmation(
  sessionId: string | undefined,
  event: SalsaEvent = SPECIAL_SALSA_CLASS,
): Promise<{ state: SpecialClassConfirmationState }> {
  if (!sessionId || !SESSION_ID_PATTERN.test(sessionId)) return { state: "unavailable" }
  const secret = process.env.STRIPE_SECRET_KEY
  if (!secret) return { state: "unavailable" }

  try {
    const stripe = new Stripe(secret, { apiVersion: "2026-01-28.clover" })
    const session = await stripe.checkout.sessions.retrieve(sessionId)
    const metadata = session.metadata
    if (metadata?.specialEventKey !== event.key) return { state: "unavailable" }

    const isMusicalidad = event.key === SALSA_MUSICALIDAD.key
    if (isMusicalidad && (
      metadata.courseSlug !== event.courseSlug || metadata.serviceId !== event.checkoutKind ||
      metadata.lockedAmountCents !== String(event.amountCents) ||
      session.amount_total !== event.amountCents || session.currency !== event.currency
    )) return { state: "unavailable" }

    if (session.payment_status !== "paid") {
      return { state: session.status === "open" ? "not-confirmed" : "unavailable" }
    }

    const purchase = await prisma.purchase.findUnique({
      where: { stripeCheckoutSessionId: session.id },
      select: {
        status: true,
        ...(isMusicalidad && { courseSlug: true, serviceId: true, amount: true, currency: true }),
      },
    })
    if (isMusicalidad && purchase && (
      purchase.courseSlug !== event.courseSlug || purchase.serviceId !== event.checkoutKind ||
      purchase.amount !== event.amountCents || purchase.currency !== event.currency
    )) return { state: "unavailable" }

    if (isMusicalidad && purchase?.status === PURCHASE_STATUS.REFUNDED) return { state: "unavailable" }

    return purchase && SUCCESSFUL_PURCHASE_STATUSES.includes(purchase.status)
      ? { state: "confirmed" }
      : { state: "finalizing" }
  } catch {
    return { state: "unavailable" }
  }
}
