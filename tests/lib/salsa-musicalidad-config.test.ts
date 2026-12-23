import { describe, expect, it } from "vitest"
import { SPECIAL_SALSA_CLASS } from "@/lib/special-salsa-class/config"
import {
  MUSICALIDAD_REFUND_POLICY,
  SALSA_MUSICALIDAD,
} from "@/lib/special-salsa-class/musicalidad"

describe("Salsa & Musicalidad config", () => {
  it("publishes a distinct January identity and flyer without August media or promotion", () => {
    expect(SALSA_MUSICALIDAD).toMatchObject({
      key: "salsa-musicalidad-2027-01-10",
      checkoutKind: "salsa-musicalidad",
      courseSlug: "special-salsa-musicalidad-2027-01-10",
      path: "/salsa-musicalidad",
      displayTitle: "Salsa & Musicalidad",
      title: expect.stringContaining("Nikolas Heredia"),
      flyerSrc: "/images/salsa-musicalidad-nikolas-heredia.jpg",
    })
    expect(SALSA_MUSICALIDAD).not.toHaveProperty("promotion")
    expect(SALSA_MUSICALIDAD).not.toHaveProperty("videoSrc")
    expect(SALSA_MUSICALIDAD).not.toHaveProperty("videoPosterSrc")
  })

  it("fixes the New York event time, venue, price, capacity and full hold duration", () => {
    expect(SALSA_MUSICALIDAD).toMatchObject({
      timeZone: "America/New_York",
      localDate: "2027-01-10",
      localTime: "16:00",
      startsAt: new Date("2027-01-10T21:00:00.000Z"),
      durationMinutes: 90,
      address: "54 Coles St, Jersey City, NJ 07302",
      amountCents: 3000,
      currency: "usd",
      capacity: 40,
      holdMinutes: 30,
    })
  })

  it("publishes the manual refund request deadline without exposing the internal timezone", () => {
    expect(SALSA_MUSICALIDAD.refundDeadline.toISOString()).toBe("2027-01-08T21:00:00.000Z")
    expect(MUSICALIDAD_REFUND_POLICY).toContain("Friday, January 8, 2027 at 4:00 PM")
    expect(MUSICALIDAD_REFUND_POLICY).toContain("handled manually by PLI staff")
    expect(MUSICALIDAD_REFUND_POLICY).not.toContain(SALSA_MUSICALIDAD.timeZone)
  })

  it("leaves the August event identity, time and promotional prices intact", () => {
    expect(SPECIAL_SALSA_CLASS).toMatchObject({
      key: "special-salsa-class-2026-08-30",
      checkoutKind: "special-salsa-class",
      courseSlug: "special-salsa-calena-2026-08-30",
      startsAt: new Date("2026-08-30T20:00:00.000Z"),
      amountCents: 2500,
      promotion: { amountCents: 2000, deadline: new Date("2026-08-30T14:00:00.000Z") },
    })
  })
})
