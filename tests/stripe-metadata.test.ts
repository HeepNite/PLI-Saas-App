import { describe, expect, it } from "vitest"
import { pickStripeMetadata } from "@/lib/stripe-metadata"

describe("pickStripeMetadata booking email provenance", () => {
  it("parses the optional public booking marker without altering other metadata", () => {
    const existing = pickStripeMetadata({ courseSlug: "salsa", flowContext: "qr_phone" })
    const marked = pickStripeMetadata({ courseSlug: "salsa", flowContext: "qr_phone", bookingEmailSource: "public_booking" })

    expect(existing).not.toHaveProperty("bookingEmailSource")
    expect(marked).toEqual({ ...existing, bookingEmailSource: "public_booking" })
  })

  it("omits blank optional provenance instead of changing the non-public shape", () => {
    const existing = pickStripeMetadata({ courseSlug: "salsa" })
    expect(pickStripeMetadata({ courseSlug: "salsa", bookingEmailSource: "  " })).toEqual(existing)
    expect(pickStripeMetadata(null)).not.toHaveProperty("bookingEmailSource")
  })
})
