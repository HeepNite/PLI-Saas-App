import type Stripe from "stripe"
import { failSpecialClassHold } from "@/lib/checkout/special-class-reservation"

/** Releases a lapsed hold only once Stripe can no longer take its payment. */
export const closeLapsedSeatHold = async (stripe: Stripe, hold: { id: string; stripeCheckoutSessionId: string | null }) => {
  const sessionId = hold.stripeCheckoutSessionId!
  try {
    await stripe.checkout.sessions.expire(sessionId)
  } catch {
    // An earlier request may have closed it. If it was paid, or Stripe does not answer, the spot stays taken.
    const session = await stripe.checkout.sessions.retrieve(sessionId).catch(() => null)
    if (session?.status !== "expired") return false
  }
  await failSpecialClassHold(hold.id)
  return true
}
