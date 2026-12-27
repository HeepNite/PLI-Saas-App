import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import SalsaMusicalidadConfirmationPage from "@/app/salsa-musicalidad/confirmation/page"
import { SpecialSalsaClassConfirmation } from "@/components/front/special-salsa-class/SpecialSalsaClassConfirmation"
import { resolveSpecialClassConfirmation } from "@/lib/checkout/special-class-confirmation"
import { PURCHASE_STATUS } from "@/lib/payment-constants"
import { SALSA_MUSICALIDAD } from "@/lib/special-salsa-class/musicalidad"

const { mockRetrieve, mockFindPurchase, mockPurchaseWrite } = vi.hoisted(() => ({
  mockRetrieve: vi.fn(),
  mockFindPurchase: vi.fn(),
  mockPurchaseWrite: vi.fn(),
}))

vi.mock("stripe", () => ({
  default: class Stripe {
    checkout = { sessions: { retrieve: mockRetrieve } }
  },
}))
vi.mock("@/lib/prisma", () => ({
  prisma: {
    purchase: {
      findUnique: mockFindPurchase,
      create: mockPurchaseWrite,
      update: mockPurchaseWrite,
      upsert: mockPurchaseWrite,
    },
  },
}))
vi.mock("@/components/layouts/PublicLayout", () => ({
  default: ({ children }: { children: ReactNode }) => children,
}))

const januarySession = {
  id: "cs_january_123",
  payment_status: "paid",
  status: "complete",
  amount_total: 3000,
  currency: "usd",
  metadata: {
    specialEventKey: "salsa-musicalidad-2027-01-10",
    serviceId: "salsa-musicalidad",
    courseSlug: "special-salsa-musicalidad-2027-01-10",
    lockedAmountCents: "3000",
    email: "private@example.com",
  },
}
const januaryPurchase = {
  status: "paid",
  amount: 3000,
  currency: "usd",
  serviceId: "salsa-musicalidad",
  courseSlug: "special-salsa-musicalidad-2027-01-10",
}

describe("Salsa & Musicalidad public confirmation", () => {
  beforeEach(() => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test")
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://studio.example")
    mockRetrieve.mockReset().mockResolvedValue(januarySession)
    mockFindPurchase.mockReset().mockResolvedValue(januaryPurchase)
    mockPurchaseWrite.mockReset()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    expect(mockPurchaseWrite).not.toHaveBeenCalled()
  })

  it("confirms only a durable January purchase and leaves the August default isolated", async () => {
    await expect(resolveSpecialClassConfirmation(januarySession.id, SALSA_MUSICALIDAD)).resolves.toEqual({ state: "confirmed" })
    await expect(resolveSpecialClassConfirmation(januarySession.id)).resolves.toEqual({ state: "unavailable" })
    expect(mockFindPurchase).toHaveBeenCalledTimes(1)
    expect(mockFindPurchase).toHaveBeenCalledWith(expect.objectContaining({ where: { stripeCheckoutSessionId: januarySession.id } }))
  })

  it.each([
    ["August event", { metadata: { ...januarySession.metadata, specialEventKey: "special-salsa-class-2026-08-30" } }],
    ["different course", { metadata: { ...januarySession.metadata, courseSlug: "other-course" } }],
    ["different checkout kind", { metadata: { ...januarySession.metadata, serviceId: "special-salsa-class" } }],
    ["different total", { amount_total: 2500 }],
    ["different currency", { currency: "cad" }],
    ["different locked amount", { metadata: { ...januarySession.metadata, lockedAmountCents: "3000.00" } }],
  ] as const)("rejects a session with %s before looking up a purchase", async (_, overrides) => {
    mockRetrieve.mockResolvedValue({ ...januarySession, ...overrides })
    await expect(resolveSpecialClassConfirmation(januarySession.id, SALSA_MUSICALIDAD)).resolves.toEqual({ state: "unavailable" })
    expect(mockFindPurchase).not.toHaveBeenCalled()
  })

  it.each([
    ["August course", { courseSlug: "special-salsa-calena-2026-08-30" }],
    ["different checkout kind", { serviceId: "special-salsa-class" }],
    ["different amount", { amount: 2500 }],
    ["different currency", { currency: "cad" }],
  ] as const)("rejects a linked paid purchase with %s", async (_, overrides) => {
    mockFindPurchase.mockResolvedValue({ ...januaryPurchase, ...overrides })
    await expect(resolveSpecialClassConfirmation(januarySession.id, SALSA_MUSICALIDAD)).resolves.toEqual({ state: "unavailable" })
  })

  it("does not confirm paid Stripe state before webhook persistence", async () => {
    mockFindPurchase.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...januaryPurchase, status: "pending" })
    await expect(resolveSpecialClassConfirmation(januarySession.id, SALSA_MUSICALIDAD)).resolves.toEqual({ state: "finalizing" })
    await expect(resolveSpecialClassConfirmation(januarySession.id, SALSA_MUSICALIDAD)).resolves.toEqual({ state: "finalizing" })
  })

  it("renders the neutral January return page after a persisted refund despite a paid Checkout Session", async () => {
    mockFindPurchase.mockResolvedValue({ ...januaryPurchase, status: PURCHASE_STATUS.REFUNDED })
    const page = await SalsaMusicalidadConfirmationPage({
      searchParams: Promise.resolve({ session_id: januarySession.id }),
    })
    const html = renderToStaticMarkup(page)

    expect(html).toContain("Unable to confirm this reservation")
    expect(html).toContain("We could not confirm a paid reservation from this link.")
    expect(html).toMatch(/<a\b[^>]*\bhref="\/salsa-musicalidad"[^>]*>Return to class details<\/a>/)
    expect(html).not.toContain("Payment received")
    expect(html).not.toContain("We are finalizing your reservation")
    expect(html).not.toContain("Reservation confirmed")
    expect(html).not.toContain("Add to calendar")
    expect(html).not.toContain("data:text/calendar")
  })

  it("does not confirm an open, unpaid January session", async () => {
    mockRetrieve.mockResolvedValue({ ...januarySession, payment_status: "unpaid", status: "open" })
    await expect(resolveSpecialClassConfirmation(januarySession.id, SALSA_MUSICALIDAD)).resolves.toEqual({ state: "not-confirmed" })
    expect(mockFindPurchase).not.toHaveBeenCalled()
  })

  it.each([
    { kind: "missing", sessionId: undefined },
    { kind: "repeated", sessionId: [januarySession.id, januarySession.id] },
  ])(
    "ignores forged paid and test state queries with a $kind session ID",
    async ({ sessionId }) => {
      vi.stubEnv("PLAYWRIGHT_SPECIAL_CLASS_MOCKS", "1")
      const page = await SalsaMusicalidadConfirmationPage({
        searchParams: Promise.resolve({ session_id: sessionId, test_state: "confirmed", status: "success", paid: "true" }),
      })
      const html = renderToStaticMarkup(page)
      expect(html).toContain("Unable to confirm this reservation")
      expect(html).not.toContain("Reservation confirmed")
      expect(html).not.toContain("Add to calendar")
      expect(mockRetrieve).not.toHaveBeenCalled()
      expect(mockFindPurchase).not.toHaveBeenCalled()
    },
  )

  it("renders January details and a calendar only after durable confirmation", async () => {
    const page = await SalsaMusicalidadConfirmationPage({
      searchParams: Promise.resolve({ session_id: januarySession.id }),
    })
    const html = renderToStaticMarkup(page)
    expect(html).toContain("Reservation confirmed")
    expect(html).toContain("Salsa &amp; Musicalidad")
    expect(html).toContain("Sunday, January 10, 2027 at 4:00 PM")
    expect(html).toContain("90 minutes · 54 Coles St, Jersey City, NJ 07302")
    expect(html).toContain("Refund requests are accepted until Friday, January 8, 2027 at 4:00 PM.")
    expect(html).toContain('href="/salsa-musicalidad"')
    expect(html).toContain('download="salsa-musicalidad.ics"')
    expect(html).not.toContain("Salsa de Cali")
    expect(html).not.toContain("/special-salsa-class")
    expect(html).not.toContain(januarySession.id)
    expect(html).not.toContain(januarySession.metadata.email)

    const calendar = decodeURIComponent(html.match(/data:text\/calendar;charset=utf-8,([^"]+)"/)?.[1] ?? "")
    expect(calendar.split("\r\n")).toEqual(expect.arrayContaining([
      "UID:salsa-musicalidad-2027-01-10@pli",
      "SUMMARY:Salsa & Musicalidad",
      "DTSTART;TZID=America/New_York:20270110T160000",
      "DTEND;TZID=America/New_York:20270110T173000",
      "LOCATION:54 Coles St\\, Jersey City\\, NJ 07302",
      "URL:https://studio.example/salsa-musicalidad",
    ]))

    for (const state of ["finalizing", "not-confirmed", "unavailable"] as const) {
      const unconfirmed = renderToStaticMarkup(<SpecialSalsaClassConfirmation state={state} event={SALSA_MUSICALIDAD} />)
      expect(unconfirmed).not.toContain("Add to calendar")
      expect(unconfirmed).not.toContain("data:text/calendar")
    }
  })
})
