import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mockValidate = vi.fn()
const mockResolveCheckoutPreparation = vi.fn()
const mockEnforceNewStudent = vi.fn()
const mockEnrollStudentPin = vi.fn()
const mockCreateCheckoutSession = vi.fn()
const mockRetrieveCheckoutSession = vi.fn()
const mockExpireCheckoutSession = vi.fn()
const mockClearPreparedCheckout = vi.fn()
const mockResolveSpecialClassIdentity = vi.fn()
const mockAdmitSpecialClassReservation = vi.fn()
const mockUpdateSpecialClassPurchaseSession = vi.fn()
const mockFailSpecialClassHold = vi.fn()
const mockPreserveSpecialClassHold = vi.fn()
const mockFindHeritagePinEntitlement = vi.fn()
const mockFindSpecialClassPurchase = vi.fn()

const mockFindLapsedSeatHolds = vi.fn()
vi.mock("@/lib/prisma", () => ({ prisma: { purchase: {
  findUnique: (...args: unknown[]) => mockFindSpecialClassPurchase(...args),
  findMany: (...args: unknown[]) => mockFindLapsedSeatHolds(...args),
} } }))

vi.mock("@/lib/checkout", () => ({
  resolveCheckoutPreparation: (...args: unknown[]) => mockResolveCheckoutPreparation(...args),
  enforceNewStudentRules: (...args: unknown[]) => mockEnforceNewStudent(...args),
  enrollStudentPinForCheckout: (...args: unknown[]) => mockEnrollStudentPin(...args),
  clearPreparedCheckoutAfterSuccess: (...args: unknown[]) => mockClearPreparedCheckout(...args),
}))

vi.mock("@/lib/checkout/validation", () => ({
  validateCheckoutPayload: (...args: unknown[]) => mockValidate(...args),
}))

vi.mock("@/lib/checkout/special-class-identity", () => ({
  resolveSpecialClassIdentity: (...args: unknown[]) => mockResolveSpecialClassIdentity(...args),
}))

vi.mock("@/lib/campaigns/heritage-pin-entitlement", () => ({
  findHeritagePinEntitlementForIdentity: (...args: unknown[]) => mockFindHeritagePinEntitlement(...args),
}))

vi.mock("@/lib/checkout/special-class-reservation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/checkout/special-class-reservation")>(),
  admitSpecialClassReservation: (...args: unknown[]) => mockAdmitSpecialClassReservation(...args),
  updateSpecialClassPurchaseSession: (...args: unknown[]) => mockUpdateSpecialClassPurchaseSession(...args),
  failSpecialClassHold: (...args: unknown[]) => mockFailSpecialClassHold(...args),
  preserveSpecialClassHold: (...args: unknown[]) => mockPreserveSpecialClassHold(...args),
}))

vi.mock("stripe", () => ({
  default: class Stripe {
    checkout = {
      sessions: {
        create: (...args: unknown[]) => mockCreateCheckoutSession(...args),
        retrieve: (...args: unknown[]) => mockRetrieveCheckoutSession(...args),
        expire: (...args: unknown[]) => mockExpireCheckoutSession(...args),
      },
    }
    constructor() {}
  },
}))

describe("checkout session route", () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useRealTimers()
    process.env.STRIPE_SECRET_KEY = "sk_test"
    process.env.NEXT_PUBLIC_SITE_URL = "http://localhost:3000"

    mockValidate.mockReset()
    mockResolveCheckoutPreparation.mockReset()
    mockEnforceNewStudent.mockReset()
    mockEnrollStudentPin.mockReset()
    mockCreateCheckoutSession.mockReset()
    mockRetrieveCheckoutSession.mockReset()
    mockExpireCheckoutSession.mockReset()
    mockClearPreparedCheckout.mockReset()
    mockResolveSpecialClassIdentity.mockReset()
    mockAdmitSpecialClassReservation.mockReset()
    mockUpdateSpecialClassPurchaseSession.mockReset()
    mockFailSpecialClassHold.mockReset()
    mockPreserveSpecialClassHold.mockReset()
    mockFindSpecialClassPurchase.mockReset().mockResolvedValue(null)
    mockFindLapsedSeatHolds.mockReset().mockResolvedValue([])
    mockFindHeritagePinEntitlement.mockReset()
    mockFindHeritagePinEntitlement.mockResolvedValue(null)

    mockValidate.mockResolvedValue({
      courseSlug: "salsa-femenina-matutina",
      courseTitle: "Course booking",
      amountInt: 2000,
      currency: "usd",
      date: "2026-02-10",
      time: "11:00",
      packageId: "",
      serviceId: "dropin",
      addons: [],
      safeParticipants: 1,
      coupon: "",
      pkg: null,
      packageTotalCredits: null,
      packageIsUnlimited: false,
      packageCadence: "",
      packageMakeUps: 0,
      packageValidDays: 180,
      consecutivePriceCents: null,
      consecutiveAddOnOnly: false,
      course: {
        scheduleRules: { promotions: [] },
        enrollment: { services: [{ id: "dropin", price: 20 }] },
      },
    })
    mockResolveCheckoutPreparation.mockResolvedValue({
      source: "prepared",
      terminalAuth: {
        ok: true,
        sessionId: "terminal_session_1",
        terminal: {
          id: "terminal_1",
          slug: "terminal-1",
          name: "Terminal 1",
          location: null,
          defaultCourseSlug: null,
          active: true,
        },
      },
      verification: { hasVerifiedPhone: true },
      preparedAccount: {
        userId: "user_123",
        clerkUser: null,
        resolvedUserId: "user_123",
        identity: {
          resolvedEmail: "test@example.com",
          phoneRaw: "+1 9293876584",
          phoneNormalized: "9293876584",
        },
        account: {
          clerkUserId: "user_123",
          created: false,
          requiresSignIn: false,
          hasAvatar: false,
        },
      },
    })
    mockEnforceNewStudent.mockResolvedValue(null)
    mockEnrollStudentPin.mockResolvedValue({ ok: true, dbUserId: null })
    mockCreateCheckoutSession.mockResolvedValue({
      id: "cs_test_123",
      url: "https://stripe.test/session",
      expires_at: 1_775_958_000,
    })
    mockResolveSpecialClassIdentity.mockResolvedValue({
      ok: true,
      clerkUserId: "clerk_special_1",
      dbUserId: "db_special_1",
      stripeCustomerId: null,
      email: "ada@example.com",
      phone: "+12015550123",
      name: "Ada Lovelace",
    })
    mockAdmitSpecialClassReservation.mockResolvedValue({
      ok: true,
      kind: "created",
      idempotencyKey: "special-salsa-class-2026-08-30:c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
      holdExpiresAt: new Date(1_775_958_000 * 1000),
      purchase: { id: "purchase_special_1", amount: 2000, status: "pending", stripeCheckoutSessionId: null },
    })
    mockUpdateSpecialClassPurchaseSession.mockResolvedValue({})
    mockFailSpecialClassHold.mockResolvedValue({ count: 1 })
    mockPreserveSpecialClassHold.mockResolvedValue({ count: 1 })
    mockExpireCheckoutSession.mockResolvedValue({ status: "expired" })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("returns checkout session url, sessionId, and expiresAt", async () => {
    const { POST } = await import("@/app/api/checkout/session/route")
    const req = new Request("http://localhost/api/checkout/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    })

    const res = await POST(req)

    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data).toEqual({
      url: "https://stripe.test/session",
      sessionId: "cs_test_123",
      expiresAt: "2026-04-12T01:40:00.000Z",
    })
  })

  it.each([
    ["external_web", "web_checkout"],
    ["qr_phone", "hosted_checkout"],
  ])("does not accept a forged email source through generic hosted checkout (%s)", async (photoContext, paymentSurface) => {
    const { POST } = await import("@/app/api/checkout/session/route")
    const response = await POST(new Request("http://localhost/api/checkout/session?bookingEmailSource=public_booking", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-booking-email-source": "public_booking" },
      body: JSON.stringify({
        bookingEmailSource: "public_booking",
        bookingSource: "public_booking",
        metadata: { bookingEmailSource: "public_booking" },
        heritagePinCountryCode: "MX",
        photoContext,
        checkInBooking: true,
      }),
    }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      url: "https://stripe.test/session", sessionId: "cs_test_123", expiresAt: "2026-04-12T01:40:00.000Z",
    })
    expect(mockCreateCheckoutSession).toHaveBeenCalledTimes(1)
    const args = mockCreateCheckoutSession.mock.calls[0][0]
    expect(args.metadata).not.toHaveProperty("bookingEmailSource")
    expect(args.metadata).toMatchObject({ flowContext: photoContext, paymentSurface })
    expect(args).not.toHaveProperty("payment_intent_data")
  })

  it("does not authorize Heritage acquisition from caller-provided provenance", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-10-03T16:00:00.000Z"))
    const { POST } = await import("@/app/api/checkout/session/route")
    const response = await POST(new Request("http://localhost/api/checkout/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bookingSource: "public_booking", heritagePinCountryCode: "mx" }),
    }))

    expect(response.status).toBe(200)
    expect(mockCreateCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.not.objectContaining({
        heritagePinIntent: expect.any(String),
        heritagePinSource: "public_booking",
      }),
    }))
  })

  it("allows public booking without a Heritage country outside acquisition", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-11-05T16:00:00.000Z"))
    const { POST } = await import("@/app/api/checkout/session/route")
    const response = await POST(new Request("http://localhost/api/checkout/session", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bookingSource: "public_booking" }),
    }))

    expect(response.status).toBe(200)
  })

  it("keeps regular pricing when no bounded promotion is configured", async () => {
    mockValidate.mockResolvedValueOnce({
      courseSlug: "salsa-femenina-matutina",
      courseTitle: "Course booking",
      amountInt: 2000,
      currency: "usd",
      date: "2026-10-04",
      time: "11:00",
      packageId: "",
      serviceId: "dropin",
      addons: [],
      safeParticipants: 1,
      coupon: "",
      pkg: null,
      packageTotalCredits: null,
      packageIsUnlimited: false,
      packageCadence: "",
      packageMakeUps: 0,
      packageValidDays: 180,
      consecutivePriceCents: null,
      consecutiveLinkedCourseSlug: null,
      consecutiveCourseTitle: null,
      consecutiveLinkedCourseTime: null,
      consecutiveAddOnOnly: false,
      linkedFromCourseSlug: null,
    })
    mockFindHeritagePinEntitlement.mockResolvedValueOnce({
      campaign: "latin-heritage-2026",
      sourcePurchaseId: "pin_purchase_1",
      countryCode: "CO",
      countryName: "Colombia",
      status: "delivered",
      earnedAt: "2026-10-01T12:00:00.000Z",
      deliveredAt: "2026-10-02T12:00:00.000Z",
      deliveredBy: "staff_1",
      source: "public_booking",
    })

    const { POST } = await import("@/app/api/checkout/session/route")
    const response = await POST(new Request("http://localhost/api/checkout/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }))

    expect(response.status).toBe(200)
    const checkout = mockCreateCheckoutSession.mock.calls.at(-1)?.[0]
    expect(checkout?.line_items?.[0]?.price_data?.unit_amount).toBe(2000)
    expect(checkout?.metadata).not.toHaveProperty("heritagePinPriceApplied")
    expect(checkout?.metadata).not.toHaveProperty("heritagePinEntitlementPurchaseId")
  })

  it("does not trust a direct public_booking body value for promotion pricing", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-10-03T16:00:00.000Z"))
    mockValidate.mockResolvedValueOnce({
      courseSlug: "bachata-beginners", courseTitle: "Bachata Beginners", amountInt: 2000, currency: "usd",
      date: "2026-10-08", time: "21:10", packageId: "", serviceId: "dropin", addons: [], safeParticipants: 1,
      coupon: "", pkg: null, packageTotalCredits: null, packageIsUnlimited: false, packageCadence: "",
      packageMakeUps: 0, packageValidDays: 180, consecutivePriceCents: null, consecutiveAddOnOnly: false,
      course: {
        enrollment: { services: [{ id: "dropin", price: 20 }] },
        scheduleRules: { promotions: [{
          id: "heritage-october", label: "Heritage pin benefit", active: true,
          pricing: { kind: "fixed", amountCents: 1500 },
          window: { basis: "class_date", startDate: "2026-10-01", endDate: "2026-10-31" },
          audience: "heritage_pin_delivered", channels: ["public_booking", "profile"],
        }] },
      },
    })
    mockFindHeritagePinEntitlement.mockResolvedValueOnce({ status: "delivered", sourcePurchaseId: "pin_purchase_1" })

    const { POST } = await import("@/app/api/checkout/session/route")
    const response = await POST(new Request("http://localhost/api/checkout/session?bookingSource=public_booking", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bookingSource: "public_booking", heritagePinCountryCode: "MX" }),
    }))

    expect(response.status).toBe(200)
    expect(mockCreateCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
      line_items: [expect.objectContaining({ price_data: expect.objectContaining({ unit_amount: 2000 }) })],
      metadata: expect.not.objectContaining({ coursePromotionId: expect.any(String) }),
    }))
  })

  it("applies a configured delivered-Heritage promotion to the trusted profile channel", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-10-03T16:00:00.000Z"))
    mockValidate.mockResolvedValue({
      courseSlug: "bachata-beginners", courseTitle: "Bachata Beginners", amountInt: 2000, currency: "usd",
      date: "2026-10-08", time: "21:10", packageId: "", serviceId: "dropin", addons: [], safeParticipants: 1,
      coupon: "", pkg: null, packageTotalCredits: null, packageIsUnlimited: false, packageCadence: "",
      packageMakeUps: 0, packageValidDays: 180, consecutivePriceCents: null, consecutiveAddOnOnly: false,
      course: {
        schedule: { availableWeekdays: [3], availableTimes: ["21:10"] },
        enrollment: { services: [{ id: "dropin", price: 20 }] },
        scheduleRules: { promotions: [{
          id: "heritage-october", label: "Heritage pin benefit", active: true,
          pricing: { kind: "fixed", amountCents: 1500 },
          window: { basis: "class_date", startDate: "2026-10-01", endDate: "2026-10-31" },
          audience: "heritage_pin_delivered", channels: ["public_booking", "profile"],
        }] },
      },
    })
    mockFindHeritagePinEntitlement.mockResolvedValueOnce({ status: "delivered", sourcePurchaseId: "pin_purchase_1" })

    const { POST } = await import("@/app/api/checkout/session/route")
    const { runWithTrustedCheckoutChannel } = await import("@/lib/checkout/trusted-checkout-channel")
    const response = await runWithTrustedCheckoutChannel("profile", () => POST(new Request("http://localhost/api/checkout/session", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}),
    })))

    expect(response.status).toBe(200)
    expect(mockCreateCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
      line_items: [expect.objectContaining({ price_data: expect.objectContaining({ unit_amount: 1500 }) })],
      metadata: expect.objectContaining({
        coursePromotionId: "heritage-october",
        coursePromotionPriceCents: "1500",
        coursePromotionAudience: "heritage_pin_delivered",
      }),
    }))
  })

  it("uses shared account preparation and kiosk checkout metadata", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-03-24T12:00:00.000Z"))

    const { POST } = await import("@/app/api/checkout/session/route")
    const req = new Request("http://localhost/api/checkout/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        photoContext: "kiosk_terminal",
        firstName: "Test",
        lastName: "User",
        name: "Test User",
        phone: "+1 9293876584",
        email: "test@example.com",
      }),
    })

    const res = await POST(req)

    expect(res.status).toBe(200)
    expect(mockResolveCheckoutPreparation).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({
        email: "test@example.com",
        firstName: "Test",
        lastName: "User",
        name: "Test User",
        phone: "+1 9293876584",
      }),
      expect.objectContaining({
        photoContext: "kiosk_terminal",
        allowExistingAccountLookup: true,
      })
    )

    expect(mockCreateCheckoutSession).toHaveBeenCalledTimes(1)
    expect(mockCreateCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        client_reference_id: "user_123",
        expires_at: 1_774_355_400,
        metadata: expect.objectContaining({
          flowContext: "kiosk_terminal",
          paymentSurface: "hosted_checkout",
        }),
      })
    )
    expect(mockCreateCheckoutSession.mock.calls[0][0].metadata).not.toHaveProperty("bookingEmailSource")
    expect(mockClearPreparedCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        terminalAuth: expect.objectContaining({ ok: true }),
      })
    )
  })

  it("uses authoritative kiosk current-course date/time in checkout session metadata", async () => {
    mockValidate.mockResolvedValue({
      courseSlug: "salsa-timba-ny",
      courseTitle: "Salsa timba in New York",
      amountInt: 2000,
      currency: "usd",
      date: "2026-05-13",
      time: "22:00",
      packageId: "",
      serviceId: "dropin",
      addons: [],
      safeParticipants: 1,
      coupon: "",
      pkg: null,
      packageTotalCredits: null,
      packageIsUnlimited: false,
      packageCadence: "",
      packageMakeUps: 0,
      packageValidDays: 180,
      kioskCurrentCourseDate: "2026-05-06",
      kioskCurrentCourseTime: "22:00",
    })

    const { POST } = await import("@/app/api/checkout/session/route")
    const req = new Request("http://localhost/api/checkout/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ photoContext: "kiosk_terminal" }),
    })

    const res = await POST(req)
    expect(res.status).toBe(200)
    expect(mockCreateCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          date: "2026-05-06",
          time: "22:00",
        }),
      })
    )
  })

  // Student PIN enrollment was removed from all student-facing checkout flows
  // (commit 8edb5ca). Even when a studentPin is supplied for a new-student
  // service, the checkout route must NOT enroll a PIN.
  it("does not enroll a student PIN for new-student service (student PIN removed)", async () => {
    mockValidate.mockResolvedValueOnce({
      courseSlug: "salsa-femenina-matutina",
      courseTitle: "Course booking",
      amountInt: 2000,
      currency: "usd",
      date: "2026-02-10",
      time: "11:00",
      packageId: "",
      serviceId: "new-student",
      addons: [],
      safeParticipants: 1,
      coupon: "",
      pkg: null,
      packageTotalCredits: null,
      packageIsUnlimited: false,
      packageCadence: "",
      packageMakeUps: 0,
      packageValidDays: 180,
    })

    const { POST } = await import("@/app/api/checkout/session/route")
    const res = await POST(
      new Request("http://localhost/api/checkout/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ studentPin: "1234", studentPinConfirm: "1234" }),
      })
    )

    expect(res.status).toBe(200)
    expect(mockEnrollStudentPin).not.toHaveBeenCalled()
    expect(mockCreateCheckoutSession).toHaveBeenCalledTimes(1)
  })

  it("falls back silently when prepared context is expired and still logs card latency", async () => {
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => {})
    const dateNow = vi.spyOn(Date, "now")
      .mockReturnValueOnce(10_000)
      .mockReturnValueOnce(10_000)
      .mockReturnValueOnce(11_200)

    mockResolveCheckoutPreparation.mockResolvedValueOnce({
      source: "fallback",
      fallbackReason: "expired_prepared_context",
      terminalAuth: {
        ok: true,
        sessionId: "terminal_session_1",
        terminal: {
          id: "terminal_1",
          slug: "terminal-1",
          name: "Terminal 1",
          location: null,
          defaultCourseSlug: null,
          active: true,
        },
      },
      verification: { hasVerifiedPhone: true },
      preparedAccount: {
        userId: "user_123",
        clerkUser: null,
        resolvedUserId: "user_123",
        identity: {
          resolvedEmail: "test@example.com",
          phoneRaw: "+1 9293876584",
          phoneNormalized: "9293876584",
        },
        account: {
          clerkUserId: "user_123",
          created: false,
          requiresSignIn: false,
          hasAvatar: false,
        },
      },
    })

    const { POST } = await import("@/app/api/checkout/session/route")
    const res = await POST(
      new Request("http://localhost/api/checkout/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ photoContext: "kiosk_terminal", kioskSessionToken: "kiosk_session_1" }),
      })
    )

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ url: "https://stripe.test/session" })
    expect(consoleInfo).toHaveBeenCalledWith(
      "[staff-terminal-checkout-latency] checkout-session",
      expect.objectContaining({
        segment: "card_next_step",
        source: "fallback",
        fallbackReason: "expired_prepared_context",
        durationMs: 1_200,
      })
    )

    consoleInfo.mockRestore()
    dateNow.mockRestore()
  })

  it("creates a server-authoritative special class checkout and ignores tampered event fields", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-23T20:00:00.987Z"))
    mockAdmitSpecialClassReservation.mockResolvedValueOnce({
      ok: true,
      kind: "created",
      idempotencyKey: "special-salsa-class-2026-08-30:c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
      holdExpiresAt: new Date("2026-08-23T20:30:01.000Z"),
      purchase: { id: "purchase_special_1", amount: 2000, status: "pending", stripeCheckoutSessionId: null },
    })
    mockCreateCheckoutSession.mockResolvedValueOnce({
      id: "cs_test_123",
      url: "https://stripe.test/session",
      expires_at: 1_787_517_001,
    })
    const { POST } = await import("@/app/api/checkout/session/route")
    const res = await POST(new Request("http://localhost/api/checkout/session", {
      method: "POST",
      body: JSON.stringify({
        checkoutKind: "special-salsa-class",
        attemptId: "c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
        name: "Ada Lovelace",
        email: "ada@example.com",
        phone: "+12015550123",
        amount: 1,
        currency: "eur",
        capacity: 999,
        date: "2030-01-01",
      }),
    }))

    expect(res.status).toBe(200)
    expect(mockValidate).not.toHaveBeenCalled()
    expect(mockAdmitSpecialClassReservation).toHaveBeenCalledWith(
      expect.objectContaining({ holdExpiresAt: new Date("2026-08-23T20:30:01.000Z") }),
      expect.objectContaining({ now: expect.any(Function) }),
    )
    expect(mockCreateCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "payment",
        customer_creation: "always",
        success_url: "http://localhost:3000/special-salsa-class/confirmation?session_id={CHECKOUT_SESSION_ID}",
        cancel_url: "http://localhost:3000/special-salsa-class?checkout=cancelled&attempt=c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
        expires_at: 1_787_517_001,
        payment_intent_data: {
          metadata: {
            specialEventKey: "special-salsa-class-2026-08-30",
            attemptId: "c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
            lockedAmountCents: "2000",
          },
        },
        line_items: [{
          quantity: 1,
          price_data: expect.objectContaining({ currency: "usd", unit_amount: 2000 }),
        }],
        metadata: expect.objectContaining({
          specialEventKey: "special-salsa-class-2026-08-30",
          lockedAmountCents: "2000",
          courseSlug: "special-salsa-calena-2026-08-30",
          date: "2026-08-30",
          time: "16:00",
        }),
      }),
      { idempotencyKey: "special-salsa-class-2026-08-30:c6c05f53-2cc6-4a78-a35e-61daf6f13cb2" },
    )
    expect(mockUpdateSpecialClassPurchaseSession).toHaveBeenCalledWith("purchase_special_1", "cs_test_123")
  })

  it("releases the special class hold when Stripe does not return a checkout URL", async () => {
    mockCreateCheckoutSession.mockResolvedValueOnce({
      id: "cs_test_without_url",
      url: null,
      expires_at: 1_775_958_000,
    })
    const { POST } = await import("@/app/api/checkout/session/route")
    const res = await POST(new Request("http://localhost/api/checkout/session", {
      method: "POST",
      body: JSON.stringify({
        checkoutKind: "special-salsa-class",
        attemptId: "c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
        name: "Ada Lovelace",
        email: "ada@example.com",
        phone: "+12015550123",
      }),
    }))

    expect(res.status).toBe(500)
    await expect(res.json()).resolves.toMatchObject({ code: "CHECKOUT_UNAVAILABLE" })
    expect(mockFailSpecialClassHold).toHaveBeenCalledWith("purchase_special_1")
    expect(mockUpdateSpecialClassPurchaseSession).not.toHaveBeenCalled()
  })

  it("reuses the open Stripe Session for a repeated special checkout attempt", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-30T14:00:00.000Z"))
    const recoveredExpiry = Math.floor(new Date("2026-08-30T14:29:59.000Z").getTime() / 1000)
    mockAdmitSpecialClassReservation.mockResolvedValueOnce({
      ok: true,
      kind: "existing",
      idempotencyKey: "special-key",
      holdExpiresAt: new Date(recoveredExpiry * 1000),
      purchase: { id: "purchase_special_1", amount: 2000, status: "pending", stripeCheckoutSessionId: "cs_existing" },
    })
    mockRetrieveCheckoutSession.mockResolvedValueOnce({
      id: "cs_existing",
      url: "https://stripe.test/existing",
      status: "open",
      expires_at: recoveredExpiry,
      amount_total: 2000,
      currency: "usd",
    })
    const { POST } = await import("@/app/api/checkout/session/route")
    const res = await POST(new Request("http://localhost/api/checkout/session", {
      method: "POST",
      body: JSON.stringify({
        checkoutKind: "special-salsa-class",
        attemptId: "c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
        name: "Ada Lovelace",
        email: "ada@example.com",
        phone: "+12015550123",
      }),
    }))

    await expect(res.json()).resolves.toMatchObject({ sessionId: "cs_existing", url: "https://stripe.test/existing" })
    expect(mockCreateCheckoutSession).not.toHaveBeenCalled()
  })

  it("expires and releases a recovered Stripe Session whose expiry differs from the persisted hold", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date((1_777_146_200 - 60) * 1000))
    mockAdmitSpecialClassReservation.mockResolvedValueOnce({
      ok: true,
      kind: "existing",
      idempotencyKey: "special-key",
      holdExpiresAt: new Date(1_777_146_200 * 1000),
      purchase: { id: "purchase_special_1", amount: 2000, status: "pending", stripeCheckoutSessionId: "cs_mismatched" },
    })
    mockRetrieveCheckoutSession.mockResolvedValueOnce({
      id: "cs_mismatched",
      url: "https://stripe.test/mismatched",
      status: "open",
      expires_at: 1_777_146_201,
    })
    const { POST } = await import("@/app/api/checkout/session/route")
    const res = await POST(new Request("http://localhost/api/checkout/session", {
      method: "POST",
      body: JSON.stringify({
        checkoutKind: "special-salsa-class",
        attemptId: "c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
        name: "Ada Lovelace",
        email: "ada@example.com",
        phone: "+12015550123",
      }),
    }))

    expect(res.status).toBe(409)
    expect(mockExpireCheckoutSession).toHaveBeenCalledWith("cs_mismatched")
    expect(mockFailSpecialClassHold).toHaveBeenCalledWith("purchase_special_1")
  })

  it("preserves capacity through the later Stripe expiry when a recovered mismatched Session cannot be expired", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date((1_777_146_200 - 60) * 1000))
    mockAdmitSpecialClassReservation.mockResolvedValueOnce({
      ok: true,
      kind: "existing",
      idempotencyKey: "special-key",
      holdExpiresAt: new Date(1_777_146_200 * 1000),
      purchase: {
        id: "purchase_special_1",
        amount: 2000,
        status: "pending",
        stripeCheckoutSessionId: "cs_mismatched",
        metadata: { attemptId: "attempt_1", holdExpiresAt: new Date(1_777_146_200 * 1000).toISOString() },
      },
    })
    mockRetrieveCheckoutSession.mockResolvedValueOnce({
      id: "cs_mismatched",
      url: "https://stripe.test/mismatched",
      status: "open",
      expires_at: 1_777_146_260,
    })
    mockExpireCheckoutSession.mockRejectedValueOnce(new Error("Stripe unavailable"))
    const { POST } = await import("@/app/api/checkout/session/route")
    const res = await POST(new Request("http://localhost/api/checkout/session", {
      method: "POST",
      body: JSON.stringify({
        checkoutKind: "special-salsa-class",
        attemptId: "c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
        name: "Ada Lovelace",
        email: "ada@example.com",
        phone: "+12015550123",
      }),
    }))

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({ code: "CHECKOUT_IN_PROGRESS" })
    expect(mockFailSpecialClassHold).not.toHaveBeenCalled()
    expect(mockPreserveSpecialClassHold).toHaveBeenCalledWith({
      purchaseId: "purchase_special_1",
      sessionId: "cs_mismatched",
      currentMetadata: { attemptId: "attempt_1", holdExpiresAt: new Date(1_777_146_200 * 1000).toISOString() },
      holdExpiresAt: new Date(1_777_146_260 * 1000),
    })
  })

  it("preserves capacity through the later Stripe expiry when a new mismatched Session cannot be expired", async () => {
    mockAdmitSpecialClassReservation.mockResolvedValueOnce({
      ok: true,
      kind: "created",
      idempotencyKey: "special-key",
      holdExpiresAt: new Date(1_775_958_000 * 1000),
      purchase: {
        id: "purchase_special_1",
        amount: 2000,
        status: "pending",
        stripeCheckoutSessionId: null,
        metadata: { attemptId: "attempt_1", holdExpiresAt: new Date(1_775_958_000 * 1000).toISOString() },
      },
    })
    mockCreateCheckoutSession.mockResolvedValueOnce({
      id: "cs_new_mismatched",
      url: "https://stripe.test/new-mismatched",
      expires_at: 1_775_958_060,
    })
    mockExpireCheckoutSession.mockRejectedValueOnce(new Error("Stripe unavailable"))
    const { POST } = await import("@/app/api/checkout/session/route")
    const res = await POST(new Request("http://localhost/api/checkout/session", {
      method: "POST",
      body: JSON.stringify({
        checkoutKind: "special-salsa-class",
        attemptId: "c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
        name: "Ada Lovelace",
        email: "ada@example.com",
        phone: "+12015550123",
      }),
    }))

    expect(res.status).toBe(500)
    await expect(res.json()).resolves.toMatchObject({ code: "CHECKOUT_UNAVAILABLE" })
    expect(mockFailSpecialClassHold).not.toHaveBeenCalled()
    expect(mockPreserveSpecialClassHold).toHaveBeenCalledWith({
      purchaseId: "purchase_special_1",
      sessionId: "cs_new_mismatched",
      currentMetadata: { attemptId: "attempt_1", holdExpiresAt: new Date(1_775_958_000 * 1000).toISOString() },
      holdExpiresAt: new Date(1_775_958_060 * 1000),
    })
  })

  it("returns an expired-attempt response without creating a Stripe Session", async () => {
    mockAdmitSpecialClassReservation.mockResolvedValueOnce({ ok: false, code: "CHECKOUT_EXPIRED" })
    const { POST } = await import("@/app/api/checkout/session/route")
    const res = await POST(new Request("http://localhost/api/checkout/session", {
      method: "POST",
      body: JSON.stringify({
        checkoutKind: "special-salsa-class",
        attemptId: "c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
        name: "Ada Lovelace",
        email: "ada@example.com",
        phone: "+12015550123",
      }),
    }))

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({ code: "CHECKOUT_EXPIRED" })
    expect(mockCreateCheckoutSession).not.toHaveBeenCalled()
  })

  it("reuses a durable Stripe Customer instead of requesting another", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date((1_775_958_000 - 60) * 1000))
    mockResolveSpecialClassIdentity.mockResolvedValueOnce({
      ok: true,
      clerkUserId: "clerk_special_1",
      dbUserId: "db_special_1",
      stripeCustomerId: "cus_existing",
      email: "ada@example.com",
      phone: "+12015550123",
      name: "Ada Lovelace",
    })
    const { POST } = await import("@/app/api/checkout/session/route")
    const res = await POST(new Request("http://localhost/api/checkout/session", {
      method: "POST",
      body: JSON.stringify({
        checkoutKind: "special-salsa-class",
        attemptId: "c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
        name: "Ada Lovelace",
        email: "ada@example.com",
        phone: "+12015550123",
      }),
    }))

    expect(res.status).toBe(200)
    const params = mockCreateCheckoutSession.mock.calls[0]?.[0]
    expect(params).toMatchObject({ customer: "cus_existing" })
    expect(params).not.toHaveProperty("customer_creation")
    expect(params).not.toHaveProperty("customer_email")
  })

  it("maps special capacity and identity conflicts to generic public errors", async () => {
    mockResolveSpecialClassIdentity.mockResolvedValueOnce({ ok: false, code: "CONTACT_DETAILS_UNAVAILABLE" })
    const { POST } = await import("@/app/api/checkout/session/route")
    const request = () => new Request("http://localhost/api/checkout/session", {
      method: "POST",
      body: JSON.stringify({
        checkoutKind: "special-salsa-class",
        attemptId: "c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
        name: "Ada Lovelace",
        email: "ada@example.com",
        phone: "+12015550123",
      }),
    })
    const conflict = await POST(request())
    expect(conflict.status).toBe(409)
    await expect(conflict.json()).resolves.toEqual({
      code: "CONTACT_DETAILS_UNAVAILABLE",
      error: "We could not use those contact details. Please verify them and try again.",
    })

    mockResolveSpecialClassIdentity.mockResolvedValueOnce({
      ok: true,
      clerkUserId: "clerk_special_1",
      dbUserId: "db_special_1",
      stripeCustomerId: null,
      email: "ada@example.com",
      phone: "+12015550123",
      name: "Ada Lovelace",
    })
    mockAdmitSpecialClassReservation.mockResolvedValueOnce({ ok: false, code: "SOLD_OUT" })
    const soldOut = await POST(request())
    expect(soldOut.status).toBe(409)
    await expect(soldOut.json()).resolves.toMatchObject({ code: "SOLD_OUT" })
  })

  describe("Salsa & Musicalidad checkout", () => {
    const attemptId = "c6c05f53-2cc6-4a78-a35e-61daf6f13cb2"
    const holdExpiresAt = new Date("2027-01-10T21:29:00.000Z")
    const expiresAt = holdExpiresAt.getTime() / 1000
    const idempotencyKey = `salsa-musicalidad-2027-01-10:${attemptId}`
    const submit = async (extra: Record<string, unknown> = {}) => {
      const { POST } = await import("@/app/api/checkout/session/route")
      return POST(new Request("http://localhost/api/checkout/session", {
        method: "POST",
        body: JSON.stringify({
          checkoutKind: "salsa-musicalidad",
          attemptId,
          name: "Ada Lovelace",
          email: "ada@example.com",
          phone: "+12015550123",
          ...extra,
        }),
      }))
    }

    const queueAdmissionUntil = async (resumeAt: string, existing = false) => {
      const { admitSpecialClassReservation } = await vi.importActual<typeof import("@/lib/checkout/special-class-reservation")>("@/lib/checkout/special-class-reservation")
      const purchase = {
        findUnique: vi.fn().mockResolvedValue(existing ? {
          id: "purchase_january", amount: 3000, status: "pending", stripeCheckoutSessionId: "cs_january",
          userId: "db_special_1", courseSlug: "special-salsa-musicalidad-2027-01-10",
          metadata: { holdExpiresAt: holdExpiresAt.toISOString() },
        } : null),
        findFirst: vi.fn().mockResolvedValue(null),
        count: vi.fn().mockResolvedValue(0),
        create: vi.fn().mockResolvedValue({ id: "purchase_january", amount: 3000, status: "pending", stripeCheckoutSessionId: null }),
        updateMany: vi.fn(),
      }
      mockAdmitSpecialClassReservation.mockImplementationOnce((
        input: Parameters<typeof admitSpecialClassReservation>[0],
        options: Parameters<typeof admitSpecialClassReservation>[1],
      ) => admitSpecialClassReservation(input, {
        ...options,
        db: { $transaction: async (run) => {
          await Promise.resolve()
          vi.setSystemTime(new Date(resumeAt))
          return run({ purchase, classSession: { upsert: vi.fn() } })
        } },
      }))
      return purchase
    }

    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2027-01-10T20:59:00.000Z"))
      mockAdmitSpecialClassReservation.mockResolvedValue({
        ok: true,
        kind: "created",
        holdExpiresAt,
        idempotencyKey,
        purchase: { id: "purchase_january", amount: 3000, status: "pending", stripeCheckoutSessionId: null },
      })
      mockCreateCheckoutSession.mockResolvedValue({
        id: "cs_january", url: "https://stripe.test/january", expires_at: expiresAt,
      })
    })

    it("starts a $30 card checkout at 3:59 with a full hold, January URLs and production metadata", async () => {
      const response = await submit({ courseSlug: "forged", date: "2030-01-01", participants: 5 })
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({
        url: "https://stripe.test/january",
        sessionId: "cs_january",
        expiresAt: holdExpiresAt.toISOString(),
      })
      expect(mockValidate).not.toHaveBeenCalled()
      expect(mockResolveSpecialClassIdentity).toHaveBeenCalledOnce()
      expect(mockAdmitSpecialClassReservation).toHaveBeenCalledWith(
        expect.objectContaining({ attemptId, dbUserId: "db_special_1", holdExpiresAt }),
        expect.objectContaining({ event: expect.objectContaining({ capacity: 40, key: "salsa-musicalidad-2027-01-10" }) }),
      )
      const signedFields = { specialEventKey: "salsa-musicalidad-2027-01-10", attemptId, lockedAmountCents: "3000" }
      expect(mockCreateCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
        mode: "payment",
        payment_method_types: ["card"],
        client_reference_id: "clerk_special_1",
        customer_creation: "always",
        customer_email: "ada@example.com",
        line_items: [{ quantity: 1, price_data: expect.objectContaining({ unit_amount: 3000, currency: "usd" }) }],
        expires_at: expiresAt,
        success_url: "http://localhost:3000/salsa-musicalidad/confirmation?session_id={CHECKOUT_SESSION_ID}",
        cancel_url: `http://localhost:3000/salsa-musicalidad?reserve=1&checkout=cancelled&attempt=${attemptId}`,
        payment_intent_data: { metadata: signedFields },
        custom_text: { submit: { message: "Your spot is held for 3 minutes while you pay. After that, someone else can reserve it." } },
        metadata: {
          ...signedFields,
          courseSlug: "special-salsa-musicalidad-2027-01-10",
          courseTitle: "Salsa & Musicalidad with Nikolas Heredia",
          date: "2027-01-10",
          time: "16:00",
          serviceId: "salsa-musicalidad",
          bookingEmailSource: "public_booking",
          userId: "clerk_special_1",
          participants: "1",
          name: "Ada Lovelace",
          email: "ada@example.com",
          phone: "+12015550123",
          flowContext: "external_web",
          paymentSurface: "web_checkout",
        },
      }), { idempotencyKey })
      expect(mockUpdateSpecialClassPurchaseSession).toHaveBeenCalledWith("purchase_january", "cs_january")
    })

    it.each([
      [{ amount: 2000 }, "INVALID_PRICE", "The price for this class is US$30."],
      [{ currency: "eur" }, "INVALID_PRICE", "The price for this class is US$30."],
      [{ paymentMethod: "cash" }, "INVALID_PAYMENT_METHOD", "This class can only be reserved online by card."],
    ] as const)("rejects %j before identity, admission or Stripe", async (extra, code, error) => {
      const response = await submit(extra)
      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({ code, error })
      expect(mockResolveSpecialClassIdentity).not.toHaveBeenCalled()
      expect(mockAdmitSpecialClassReservation).not.toHaveBeenCalled()
      expect(mockCreateCheckoutSession).not.toHaveBeenCalled()
      expect(mockUpdateSpecialClassPurchaseSession).not.toHaveBeenCalled()
    })

    describe("when an unpaid spot is past its 3 minutes", () => {
      const lapsed = (id: string) => ({ id: `purchase_${id}`, stripeCheckoutSessionId: `cs_${id}` })

      it("closes its Stripe checkout first, then gives the spot to the next person", async () => {
        mockAdmitSpecialClassReservation.mockResolvedValueOnce({ ok: false, code: "SOLD_OUT" })
        mockFindLapsedSeatHolds.mockResolvedValue([lapsed("old"), lapsed("other")])
        const response = await submit()
        expect(response.status).toBe(200)
        expect(mockFindLapsedSeatHolds.mock.calls[0][0].where).not.toHaveProperty("userId")
        expect(mockExpireCheckoutSession.mock.calls).toEqual([["cs_old"]])
        expect(mockFailSpecialClassHold.mock.calls).toEqual([["purchase_old"]])
        expect(mockExpireCheckoutSession.mock.invocationCallOrder[0]).toBeLessThan(mockFailSpecialClassHold.mock.invocationCallOrder[0])
        expect(mockFailSpecialClassHold.mock.invocationCallOrder[0]).toBeLessThan(mockAdmitSpecialClassReservation.mock.invocationCallOrder[1])
      })

      it("keeps the spot when Stripe cannot close the checkout, because it may be paid", async () => {
        mockAdmitSpecialClassReservation.mockResolvedValue({ ok: false, code: "SOLD_OUT" })
        mockFindLapsedSeatHolds.mockResolvedValue([lapsed("paid")])
        mockExpireCheckoutSession.mockRejectedValue(new Error("This Checkout Session is complete"))
        mockRetrieveCheckoutSession.mockResolvedValue({ status: "complete" })
        const response = await submit()
        expect(response.status).toBe(409)
        await expect(response.json()).resolves.toEqual({ code: "SOLD_OUT", error: "This class is sold out." })
        expect(mockFailSpecialClassHold).not.toHaveBeenCalled()
        expect(mockAdmitSpecialClassReservation).toHaveBeenCalledOnce()
        expect(mockCreateCheckoutSession).not.toHaveBeenCalled()
      })

      it("looks past checkouts that are already paid until one can be closed", async () => {
        const paid = ["1", "2", "3", "4", "5", "6"].map(lapsed)
        mockAdmitSpecialClassReservation.mockResolvedValueOnce({ ok: false, code: "SOLD_OUT" })
        mockFindLapsedSeatHolds.mockImplementation(async ({ take }: { take?: number }) => [...paid, lapsed("open")].slice(0, take))
        mockExpireCheckoutSession.mockImplementation(async (id: string) => {
          if (id !== "cs_open") throw new Error("This Checkout Session is complete")
        })
        mockRetrieveCheckoutSession.mockResolvedValue({ status: "complete" })
        expect((await submit()).status).toBe(200)
        expect(mockFailSpecialClassHold.mock.calls).toEqual([["purchase_open"]])
      })

      it("releases the spot when Stripe had already closed the checkout", async () => {
        mockAdmitSpecialClassReservation.mockResolvedValueOnce({ ok: false, code: "SOLD_OUT" })
        mockFindLapsedSeatHolds.mockResolvedValue([lapsed("closed")])
        mockExpireCheckoutSession.mockRejectedValue(new Error("timeout"))
        mockRetrieveCheckoutSession.mockResolvedValue({ status: "expired" })
        expect((await submit()).status).toBe(200)
        expect(mockRetrieveCheckoutSession).toHaveBeenCalledWith("cs_closed")
        expect(mockFailSpecialClassHold.mock.calls).toEqual([["purchase_closed"]])
      })

      it("lets the same person start again by closing only their own old checkout", async () => {
        mockAdmitSpecialClassReservation.mockResolvedValueOnce({ ok: false, code: "CHECKOUT_IN_PROGRESS" })
        mockFindLapsedSeatHolds.mockResolvedValue([lapsed("mine")])
        const response = await submit()
        expect(response.status).toBe(200)
        expect(mockFindLapsedSeatHolds.mock.calls[0][0].where).toMatchObject({ userId: "db_special_1" })
        expect(mockExpireCheckoutSession.mock.calls).toEqual([["cs_mine"]])
      })

      it.each(["ALREADY_REGISTERED", "CHECKOUT_CLOSED", "CHECKOUT_EXPIRED"])("does not touch other checkouts on %s", async (code) => {
        mockAdmitSpecialClassReservation.mockResolvedValue({ ok: false, code })
        expect((await submit()).status).toBe(409)
        expect(mockFindLapsedSeatHolds).not.toHaveBeenCalled()
        expect(mockExpireCheckoutSession).not.toHaveBeenCalled()
      })

      it("does not release August holds early", async () => {
        mockAdmitSpecialClassReservation.mockResolvedValue({ ok: false, code: "SOLD_OUT" })
        expect((await submit({ checkoutKind: "special-salsa-class" })).status).toBe(409)
        expect(mockFindLapsedSeatHolds).not.toHaveBeenCalled()
      })
    })

    it("rejects an existing hold with a non-January locked amount without touching it", async () => {
      mockAdmitSpecialClassReservation.mockResolvedValueOnce({
        ok: true,
        kind: "existing",
        holdExpiresAt,
        idempotencyKey,
        purchase: { id: "purchase_january", amount: 2500, status: "pending", stripeCheckoutSessionId: "cs_january" },
      })
      const response = await submit()
      expect(response.status).toBe(500)
      await expect(response.json()).resolves.toEqual({
        code: "CHECKOUT_UNAVAILABLE",
        error: "Unable to start checkout. Please try again.",
      })
      expect(mockCreateCheckoutSession).not.toHaveBeenCalled()
      expect(mockRetrieveCheckoutSession).not.toHaveBeenCalled()
      expect(mockFailSpecialClassHold).not.toHaveBeenCalled()
      expect(mockUpdateSpecialClassPurchaseSession).not.toHaveBeenCalled()
    })

    it("closes new checkout attempts at 4:00 before resolving or creating an identity", async () => {
      vi.setSystemTime(new Date("2027-01-10T21:00:00.000Z"))
      const response = await submit()
      expect(response.status).toBe(409)
      await expect(response.json()).resolves.toEqual({ code: "CHECKOUT_CLOSED", error: "Presale for this class has closed." })
      expect(mockFindSpecialClassPurchase).toHaveBeenCalledWith(expect.objectContaining({ where: { idempotencyKey } }))
      expect(mockResolveSpecialClassIdentity).not.toHaveBeenCalled()
      expect(mockAdmitSpecialClassReservation).not.toHaveBeenCalled()
      expect(mockCreateCheckoutSession).not.toHaveBeenCalled()
      expect(mockUpdateSpecialClassPurchaseSession).not.toHaveBeenCalled()
    })

    it("rejects a new checkout queued at 3:59 when its reservation transaction starts at 4:00", async () => {
      const purchase = await queueAdmissionUntil("2027-01-10T21:00:00.000Z")
      const response = await submit()
      expect(response.status).toBe(409)
      await expect(response.json()).resolves.toEqual({ code: "CHECKOUT_CLOSED", error: "Presale for this class has closed." })
      expect(purchase.create).not.toHaveBeenCalled()
      expect(purchase.updateMany).not.toHaveBeenCalled()
      expect(mockCreateCheckoutSession).not.toHaveBeenCalled()
      expect(mockUpdateSpecialClassPurchaseSession).not.toHaveBeenCalled()
    })

    it("returns the same open 3:59 Stripe checkout after waiting until 4:05, without extending the hold", async () => {
      vi.setSystemTime(new Date("2027-01-10T21:00:00.000Z"))
      mockFindSpecialClassPurchase.mockResolvedValueOnce({ id: "purchase_january" })
      const purchase = await queueAdmissionUntil("2027-01-10T21:05:00.000Z", true)
      mockRetrieveCheckoutSession.mockResolvedValueOnce({
        id: "cs_january", url: "https://stripe.test/january", status: "open", expires_at: expiresAt, amount_total: 3000, currency: "usd",
      })
      const response = await submit()
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({
        url: "https://stripe.test/january", sessionId: "cs_january", expiresAt: holdExpiresAt.toISOString(),
      })
      expect(mockRetrieveCheckoutSession).toHaveBeenCalledWith("cs_january")
      expect(purchase.create).not.toHaveBeenCalled()
      expect(purchase.updateMany).not.toHaveBeenCalled()
      expect(mockCreateCheckoutSession).not.toHaveBeenCalled()
      expect(mockUpdateSpecialClassPurchaseSession).not.toHaveBeenCalled()
    })
  })

  describe("mobile QR cancel_url kiosk cash grant", () => {
    const SECRET = "test-terminal-secret"
    const qrBody = (extra: Record<string, unknown> = {}) => ({
      photoContext: "qr_phone",
      checkInBooking: true,
      ...extra,
    })
    const mintGrant = async (overrides: Partial<{ courseSlug: string; date: string; time: string; ttlSeconds: number; now: Date }> = {}) => {
      const { createKioskQrCashGrant } = await import("@/lib/checkin/kiosk-qr-cash-grant")
      return createKioskQrCashGrant(
        {
          terminalId: "terminal_1",
          courseSlug: overrides.courseSlug ?? "salsa-femenina-matutina",
          date: overrides.date ?? "2026-02-10",
          time: overrides.time ?? "11:00",
        },
        { secret: SECRET, ttlSeconds: overrides.ttlSeconds, now: overrides.now },
      )
    }
    const cancelUrlFor = async (body: Record<string, unknown>) => {
      const { POST } = await import("@/app/api/checkout/session/route")
      const response = await POST(new Request("http://localhost/api/checkout/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }))
      expect(response.status).toBe(200)
      const args = mockCreateCheckoutSession.mock.calls[0][0] as { cancel_url: string }
      return new URL(args.cancel_url)
    }

    beforeEach(() => {
      process.env.STAFF_TERMINAL_SECRET = SECRET
    })

    afterEach(() => {
      delete process.env.STAFF_TERMINAL_SECRET
    })

    it("keeps a valid kiosk QR cash grant in the cancel_url", async () => {
      const grant = await mintGrant()
      const cancel = await cancelUrlFor(qrBody({ kioskQrCashGrant: grant }))

      expect(cancel.pathname).toBe("/courses/salsa-femenina-matutina")
      expect(cancel.searchParams.get("qrBooking")).toBe("1")
      expect(cancel.searchParams.get("kioskQrCashGrant")).toBe(grant)
      expect(cancel.searchParams.get("status")).toBe("cancel")
    })

    it("keeps the grant alongside newStudent for a new-student QR booking", async () => {
      const defaultValidation = await mockValidate()
      mockValidate.mockResolvedValue({ ...defaultValidation, serviceId: "new-student" })
      const grant = await mintGrant()
      const cancel = await cancelUrlFor(qrBody({ kioskQrCashGrant: grant }))

      expect(cancel.searchParams.get("newStudent")).toBe("1")
      expect(cancel.searchParams.get("kioskQrCashGrant")).toBe(grant)
      expect(cancel.searchParams.get("status")).toBe("cancel")
    })

    it.each([
      ["tampered", async () => "tampered.grant"],
      ["expired", async () => mintGrant({ now: new Date(Date.now() - 2 * 60 * 60 * 1000) })],
      ["for another class", async () => mintGrant({ time: "19:00" })],
    ])("omits a %s grant from the cancel_url", async (_label, makeGrant) => {
      const cancel = await cancelUrlFor(qrBody({ kioskQrCashGrant: await makeGrant() }))

      expect(cancel.searchParams.get("qrBooking")).toBe("1")
      expect(cancel.searchParams.has("kioskQrCashGrant")).toBe(false)
    })

    it("never carries a grant on a public booking", async () => {
      const grant = await mintGrant()
      const cancel = await cancelUrlFor(qrBody({ kioskQrCashGrant: grant, bookingSource: "public_booking" }))

      expect(cancel.searchParams.has("kioskQrCashGrant")).toBe(false)
    })
  })
})
