import { createHash, timingSafeEqual } from "node:crypto"
import { NextResponse } from "next/server"
import { getBookingEmailConfig } from "@/lib/booking-email/config"
import { dispatchBookingEmails } from "@/lib/booking-email/dispatcher"
import { recoverPendingBookingEmails } from "@/lib/booking-email/booking-hooks"
import { prisma } from "@/lib/prisma"

export const runtime = "nodejs"
export const maxDuration = 60

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  const header = request.headers.get("authorization")
  const supplied = header?.startsWith("Bearer ") ? header.slice(7) : ""
  // Equal-length digests avoid variable-length secret comparisons.
  const expectedHash = createHash("sha256").update(secret || "").digest()
  const suppliedHash = createHash("sha256").update(supplied).digest()
  if (!secret || !supplied || !timingSafeEqual(expectedHash, suppliedHash)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  }
  try {
    if (!getBookingEmailConfig()) return NextResponse.json({ status: "disabled" })
    await recoverPendingBookingEmails(prisma)
    const result = await dispatchBookingEmails(prisma)
    return NextResponse.json(result)
  } catch {
    // Neither configuration nor database error details belong in the response.
    return NextResponse.json({ error: "unavailable" }, { status: 503 })
  }
}
