import type { SPECIAL_SALSA_CLASS } from "@/lib/special-salsa-class/config"

export const SALSA_MUSICALIDAD = Object.freeze({
  key: "salsa-musicalidad-2027-01-10",
  checkoutKind: "salsa-musicalidad",
  courseSlug: "special-salsa-musicalidad-2027-01-10",
  path: "/salsa-musicalidad",
  title: "Salsa & Musicalidad with Nikolas Heredia",
  displayTitle: "Salsa & Musicalidad",
  videoSrc: "/Videos/salsa-musicalidad.mp4",
  videoPosterSrc: "/images/salsa-musicalidad-nikolas-heredia.jpg",
  timeZone: "America/New_York",
  localDate: "2027-01-10",
  localTime: "16:00",
  startsAt: new Date("2027-01-10T21:00:00.000Z"),
  refundDeadline: new Date("2027-01-08T21:00:00.000Z"),
  durationMinutes: 90,
  amountCents: 3000,
  currency: "usd",
  capacity: 40,
  address: "54 Coles St, Jersey City, NJ 07302",
  holdMinutes: 30,
})

export const MUSICALIDAD_REFUND_POLICY =
  "Refund requests are accepted until Friday, January 8, 2027 at 4:00 PM. Eligible refunds are handled manually by PLI staff."

export type SalsaEvent = typeof SPECIAL_SALSA_CLASS | typeof SALSA_MUSICALIDAD
