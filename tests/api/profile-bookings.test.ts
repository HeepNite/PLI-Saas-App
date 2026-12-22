import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Attendance, ClassSession, Prisma } from "@prisma/client"

type AttendanceWithSession = Attendance & { session: ClassSession; packageUsage: null }

const mockAuth = vi.fn()
const mockClerkClient = vi.fn()
const mockUpsertUser = vi.fn()
const mockSyncScheduled = vi.fn()
const mockRetrieve = vi.fn()
const mockSchedule = vi.fn()

const mockPrisma = {
  purchase: {
    findMany: vi.fn(),
    upsert: vi.fn(),
  },
  attendance: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  packagePurchase: {
    findMany: vi.fn(),
  },
  bookingEmailNotification: { upsert: vi.fn() },
  $transaction: vi.fn(),
}

vi.mock("stripe", () => ({ default: class {
  paymentIntents = { retrieve: mockRetrieve }
} }))

vi.mock("@/lib/clerk-users", () => ({ getCachedClerkUser: async () => ({}) }))

vi.mock("@/lib/catalog-courses", () => ({ getCatalogFrontData: async () => ({ courses: [] }) }))

vi.mock("@/lib/booking-email/booking-hooks", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/booking-email/booking-hooks")>(),
  scheduleBookingEmailDispatch: (...args: unknown[]) => mockSchedule(...args),
}))

vi.mock("@/lib/prisma", () => ({
  prisma: mockPrisma,
}))

vi.mock("@/lib/users", () => ({
  upsertUserByIdentifiers: (...args: unknown[]) => mockUpsertUser(...args),
}))

vi.mock("@/lib/bookings", () => ({
  syncScheduledAttendanceFromPurchase: (...args: unknown[]) => mockSyncScheduled(...args),
}))

vi.mock("@clerk/nextjs/server", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
  clerkClient: (...args: unknown[]) => mockClerkClient(...args),
}))

describe("profile bookings route", () => {
  const usersApi = { getUser: vi.fn() }

  beforeEach(() => {
    mockAuth.mockReset()
    mockClerkClient.mockReset()
    mockUpsertUser.mockReset()
    mockSyncScheduled.mockReset()
    usersApi.getUser.mockReset()
    mockPrisma.purchase.findMany.mockReset()
    mockPrisma.purchase.upsert.mockReset()
    mockPrisma.attendance.findMany.mockReset()
    mockPrisma.attendance.updateMany.mockReset()
    mockPrisma.packagePurchase.findMany.mockReset()
    mockPrisma.bookingEmailNotification.upsert.mockReset()
    mockPrisma.$transaction.mockReset()
    mockRetrieve.mockReset()
    mockSchedule.mockReset()
    mockClerkClient.mockResolvedValue({ users: usersApi })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const paidProfile = async (options: {
    marker?: string; stripeOwner?: string; clerkId?: string; purchaseOwner?: string;
    purchaseEmail?: string; year?: number; status?: string;
  } = {}) => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-10-23T22:00:00.000Z"))
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    let attendance: AttendanceWithSession | null = null
    let session: ClassSession
    const year = options.year ?? 2099
    const startsAt = new Date(`${year}-10-23T22:00:00.000Z`)
    const purchase = {
      id: "purchase_1", userId: options.purchaseOwner ?? "db_user", status: options.status ?? "paid",
      email: options.purchaseEmail ?? null, courseSlug: "bachata", courseTitle: "Bachata", packagePurchases: [],
      metadata: { bookingEmailSource: options.marker ?? "public_booking", userId: options.stripeOwner ?? "user_123",
        date: `${year}-10-23`, time: "18:00" },
    }
    const tx = {
      attendance: {
        findFirst: vi.fn(async () => attendance),
        findUnique: vi.fn(async () => attendance),
        create: vi.fn(async ({ data }: { data: Prisma.AttendanceUncheckedCreateInput }) => {
          attendance = { ...data, id: "att_paid", session, packageUsage: null } as AttendanceWithSession
          return attendance
        }),
      },
      classSession: { upsert: vi.fn(async ({ create }: { create: Prisma.ClassSessionUncheckedCreateInput }) => {
        session ??= { ...create, id: "session_paid" } as ClassSession
        return session
      }) },
    }
    const upsert = mockPrisma.bookingEmailNotification.upsert
    mockPrisma.attendance.updateMany.mockImplementation(async ({ where, data }) => {
      if (!attendance || attendance.id !== where.id || attendance.metadata !== where.metadata.equals) return { count: 0 }
      attendance = { ...attendance, metadata: data.metadata }
      return { count: 1 }
    })
    mockPrisma.$transaction.mockImplementation(async (callback) => callback(tx))
    mockAuth.mockResolvedValue({ userId: "user_123" })
    usersApi.getUser.mockResolvedValue({ primaryEmailAddress: { emailAddress: "first@example.com" } })
    mockUpsertUser.mockResolvedValue({ id: "db_user", clerkId: options.clerkId ?? "user_123", email: "stored@example.com" })
    mockPrisma.purchase.findMany.mockImplementation(async ({ where }) => where.status.in.includes(purchase.status) ? [purchase] : [])
    mockPrisma.attendance.findMany.mockImplementation(async ({ where }) =>
      attendance && attendance.session.startsAt >= where.session.startsAt.gte ? [attendance] : [])
    mockPrisma.packagePurchase.findMany.mockResolvedValue([])
    mockSyncScheduled.mockImplementation((await vi.importActual<typeof import("@/lib/bookings")>("@/lib/bookings")).syncScheduledAttendanceFromPurchase)

    const { GET } = await import("@/app/api/profile/bookings/route")
    const read = async (visible = year >= 2026) => {
      const response = await GET(new Request("http://localhost?bookingEmailSource=public_booking&email=attacker@example.com"))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ bookings: visible ? [{
        id: "att_paid", status: "scheduled", sessionId: "session_paid", courseSlug: "bachata", courseTitle: "Bachata",
        startsAt: startsAt.toISOString(), packagePurchaseId: null, packageLabel: null,
      }] : [], packages: [] })
    }
    const expectQueued = (recipient: string) => {
      expect(upsert).toHaveBeenCalledExactlyOnceWith({
        where: { dedupeKey: "attendance:att_paid" },
        create: { dedupeKey: "attendance:att_paid", recipient, courseTitle: "Bachata", startsAt, durationMinutes: 60 },
        update: {},
      })
      expect(mockSchedule).toHaveBeenCalledOnce()
    }
    return { purchase, read, tx, upsert, expectQueued }
  }

  it("persists Stripe provenance at finalize but queues only on the first eligible profile booking", async () => {
    const { purchase, read, tx, upsert, expectQueued } = await paidProfile({ status: "pending", marker: "" })
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "false")
    await read(false)
    vi.stubEnv("STRIPE_SECRET_KEY", "stripe-test-fixture")
    const metadata = { ...purchase.metadata, bookingEmailSource: "public_booking", email: "original@example.com",
      courseSlug: purchase.courseSlug, courseTitle: purchase.courseTitle }
    mockRetrieve.mockResolvedValue({ id: "pi_paid", object: "payment_intent", status: "succeeded", amount: 2000, metadata })
    mockPrisma.purchase.upsert.mockImplementation(async ({ update }) => Object.assign(purchase, update))
    const { POST } = await import("@/app/api/checkout/finalize/route")
    const response = await POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ paymentIntentId: "pi_paid" }) }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, purchaseId: purchase.id, packagePurchaseId: null })
    expect(mockPrisma.purchase.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      create: expect.objectContaining({ status: "paid", email: "original@example.com", metadata }),
      update: expect.objectContaining({ status: "paid", email: "original@example.com", metadata }),
    }))
    expect(tx.attendance.create).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
    expect(mockSchedule).not.toHaveBeenCalled()

    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    await read()
    purchase.email = "changed@example.com"
    await read()
    expect(tx.attendance.create).toHaveBeenCalledOnce()
    expectQueued("original@example.com")
  })

  it.each([
    [undefined, "stored@example.com"], ["", "stored@example.com"], ["clerk@example.com", "clerk@example.com"],
  ])("uses the linked owner fallback for a null purchase email and Clerk primary %s", async (primary, recipient) => {
    const { read, tx, expectQueued } = await paidProfile()
    usersApi.getUser.mockResolvedValue(primary === undefined ? {} : { primaryEmailAddress: { emailAddress: primary } })
    await read()
    await read()
    expect(tx.attendance.create).toHaveBeenCalledOnce()
    expectQueued(recipient)
  })

  it.each([
    { marker: "" }, { stripeOwner: "" }, { stripeOwner: "guest" }, { stripeOwner: "other" },
    { clerkId: "other" }, { purchaseOwner: "other" }, { purchaseEmail: "phone-123@placeholder.pli.local" },
    { year: 2000 }, { year: 2026 },
  ])("preserves attendance without enqueueing an ineligible booking %j", async (options) => {
    const { read, tx, upsert } = await paidProfile(options)
    await read()
    await read()
    expect(tx.attendance.create).toHaveBeenCalledOnce()
    expect(upsert).not.toHaveBeenCalled()
    expect(mockSchedule).not.toHaveBeenCalled()
  })

  it.each(["failed", "canceled"])("does not book or queue a %s purchase", async (status) => {
    const { read, tx, upsert } = await paidProfile({ status })
    await read(false)
    expect(tx.attendance.create).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
    expect(mockSchedule).not.toHaveBeenCalled()
  })

  it("does not use an invalid stored fallback", async () => {
    const { read, tx, upsert } = await paidProfile()
    usersApi.getUser.mockResolvedValue({})
    mockUpsertUser.mockResolvedValue({ id: "db_user", clerkId: "user_123", email: "phone-123@placeholder.pli.local" })
    await read()
    expect(tx.attendance.create).toHaveBeenCalledOnce()
    expect(upsert).not.toHaveBeenCalled()
    expect(mockSchedule).not.toHaveBeenCalled()
  })

  it.each(["unmarked", "paused"])("does not backfill a previously confirmed %s booking", async (kind) => {
    const { purchase, read, tx, upsert } = await paidProfile()
    if (kind === "unmarked") purchase.metadata.bookingEmailSource = ""
    if (kind === "paused") vi.stubEnv("BOOKING_EMAIL_ENABLED", "false")
    await read()
    purchase.metadata.bookingEmailSource = "public_booking"
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    await read()
    expect(tx.attendance.create).toHaveBeenCalledOnce()
    expect(upsert).not.toHaveBeenCalled()
    expect(mockSchedule).not.toHaveBeenCalled()
  })

  it("keeps the first confirmed snapshot when two profile calls overlap", async () => {
    const { purchase, read, tx, upsert, expectQueued } = await paidProfile({ purchaseEmail: "earlier-read@example.com" })
    const upsertSession = tx.classSession.upsert.getMockImplementation()!
    tx.classSession.upsert.mockImplementationOnce(async (args) => {
      // The outer call read no attendance. Another call commits before it acquires the session row.
      expect(upsert).not.toHaveBeenCalled()
      purchase.email = "first-confirmed@example.com"
      await read()
      return upsertSession(args)
    })
    await read()
    expect(tx.attendance.findUnique).toHaveBeenCalledTimes(2)
    expect(tx.attendance.create).toHaveBeenCalledOnce()
    expectQueued("first-confirmed@example.com")
  })

  it("recovers the original snapshot after outbox failure and pause despite mutable purchase data", async () => {
    const { purchase, read, tx, upsert, expectQueued } = await paidProfile()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    upsert.mockRejectedValueOnce(new Error("outbox unavailable"))
    await read()
    expect(upsert).toHaveBeenCalledOnce()
    expect(mockSchedule).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledExactlyOnceWith("booking_email_paid_enqueue_failed")

    const failedCall = upsert.mock.calls[0]
    upsert.mockClear()
    purchase.metadata.bookingEmailSource = ""
    purchase.email = "different@example.com"
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "false")
    await read()
    expect(upsert).not.toHaveBeenCalled()
    expect(mockSchedule).not.toHaveBeenCalled()

    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    await read()
    await read()
    expect(tx.attendance.create).toHaveBeenCalledOnce()
    expect(upsert.mock.calls[0]).toEqual(failedCall)
    expectQueued("first@example.com")
  })

  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValue({ userId: null })
    const { GET } = await import("@/app/api/profile/bookings/route")
    const res = await GET(new Request("http://localhost"))
    expect(res.status).toBe(401)
  })

  it("returns bookings and packages", async () => {
    mockAuth.mockResolvedValue({ userId: "user_123" })
    usersApi.getUser.mockResolvedValue({
      firstName: "Test",
      lastName: "User",
      primaryEmailAddress: { emailAddress: "test@example.com" },
      primaryPhoneNumber: { phoneNumber: "+1 555 555 5555" },
    })
    mockUpsertUser.mockResolvedValue({ id: "db_user" })
    mockPrisma.purchase.findMany.mockResolvedValue([])
    mockPrisma.attendance.findMany.mockResolvedValue([
      {
        id: "att_1",
        status: "scheduled",
        sessionId: "session_1",
        session: {
          courseSlug: "musica-bebes",
          title: "Musical stimulation for babies",
          startsAt: new Date("2026-03-10T15:00:00.000Z"),
        },
        packageUsage: null,
      },
    ])
    mockPrisma.packagePurchase.findMany.mockResolvedValue([
      {
        id: "pkg_1",
        packageId: "babies-2-week",
        packageLabel: "Babies 2-week pack",
        courseSlug: "musica-bebes",
        remainingCredits: 4,
        totalCredits: 10,
        isUnlimited: false,
        expiresAt: new Date("2026-08-01T00:00:00.000Z"),
        packagePlan: { courseSlugs: ["musica-bebes"], label: "Babies 2-week pack" },
      },
    ])

    const { GET } = await import("@/app/api/profile/bookings/route")
    const res = await GET(new Request("http://localhost"))
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.bookings).toHaveLength(1)
    expect(data.packages).toHaveLength(1)
  })
})
