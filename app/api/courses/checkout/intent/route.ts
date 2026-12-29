import { POST as createCheckoutIntent } from "@/app/api/checkout/intent/route"
import { runWithTrustedCheckoutChannel } from "@/lib/checkout/trusted-checkout-channel"

export const runtime = "nodejs"

/** Card bookings from the course page and the home page. */
export async function POST(req: Request) {
  return runWithTrustedCheckoutChannel("course_page", () => createCheckoutIntent(req))
}
