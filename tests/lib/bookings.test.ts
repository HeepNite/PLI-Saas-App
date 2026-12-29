import { beforeEach, describe, expect, it, vi } from "vitest"

const mockReservePackageCreditForAttendanceTx = vi.fn()
const mockAttendanceFindFirst = vi.fn()
const mockClassSessionUpsert = vi.fn()
const mockAttendanceFindUnique = vi.fn()
const mockAttendanceCreate = vi.fn()
const mockAttendanceUpdate = vi.fn()

const mockTx = {
  attendance: {
    findFirst: (...args: unknown[]) => mockAttendanceFindFirst(...args),
    findUnique: (...args: unknown[]) => mockAttendanceFindUnique(...args),
    create: (...args: unknown[]) => mockAttendanceCreate(...args),
    update: (...args: unknown[]) => mockAttendanceUpdate(...args),
  },
  classSession: {
    upsert: (...args: unknown[]) => mockClassSessionUpsert(...args),
  },
  packageUsageLedger: {
    findUnique: vi.fn(),
    create: vi.fn(),
  },
  packagePurchase: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    updateMany: vi.fn(),
    update: vi.fn(),
  },
}

const mockPrisma = {
  $transaction: vi.fn(async (callback: (tx: typeof mockTx) => Promise<unknown>) => callback(mockTx)),
}

vi.mock("@/lib/prisma", () => ({
  prisma: mockPrisma,
}))

vi.mock("@/lib/class-schedule", () => ({
  buildSessionStartsAt: vi.fn(() => new Date("2026-05-09T00:10:00.000Z")),
  getCourseBySlug: vi.fn(() => ({ title: "Salsa Beginner / Open Level" })),
}))

vi.mock("@/lib/packages", () => ({
  reservePackageCreditForAttendanceTx: (...args: unknown[]) => mockReservePackageCreditForAttendanceTx(...args),
}))

describe("syncScheduledAttendanceFromPurchase", () => {
  beforeEach(() => {
    vi.resetModules()
    mockAttendanceFindFirst.mockReset()
    mockClassSessionUpsert.mockReset()
    mockAttendanceFindUnique.mockReset()
    mockAttendanceCreate.mockReset()
    mockAttendanceUpdate.mockReset()
    mockReservePackageCreditForAttendanceTx.mockReset()
  })

  it("upgrades existing purchase-linked scheduled attendance to checked_in", async () => {
    mockAttendanceFindFirst.mockResolvedValue({
      id: "att_1",
      status: "scheduled",
      metadata: { source: "purchase_booking", purchaseId: "purchase_1" },
    })

    const { syncScheduledAttendanceFromPurchase } = await import("@/lib/bookings")
    await syncScheduledAttendanceFromPurchase({
      userId: "user_1",
      purchaseId: "purchase_1",
      courseSlug: "salsa-night-beginner",
      date: "2026-05-08",
      time: "20:10",
      preferredStatus: "checked_in",
      source: "stripe_webhook_checkout",
    })

    expect(mockAttendanceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "att_1" },
        data: expect.objectContaining({ status: "checked_in" }),
      })
    )
    expect(mockAttendanceCreate).not.toHaveBeenCalled()
  })

  it("reuses a booking saved with the legacy UTC wall clock instead of booking it twice", async () => {
    mockAttendanceFindFirst.mockResolvedValue({ id: "att_legacy", status: "scheduled", metadata: { purchaseId: "purchase_1" } })

    const { syncScheduledAttendanceFromPurchase } = await import("@/lib/bookings")
    await syncScheduledAttendanceFromPurchase({
      userId: "user_1",
      purchaseId: "purchase_1",
      courseSlug: "salsa-night-beginner",
      date: "2026-05-08",
      time: "20:10",
    })

    expect(mockAttendanceFindFirst.mock.calls[0][0].where.session.startsAt).toEqual({
      in: [new Date("2026-05-09T00:10:00.000Z"), new Date("2026-05-08T20:10:00.000Z")],
    })
    expect(mockClassSessionUpsert).not.toHaveBeenCalled()
    expect(mockAttendanceCreate).not.toHaveBeenCalled()
  })

  it("reuses existing session attendance and links purchase metadata instead of duplicating", async () => {
    mockAttendanceFindFirst.mockResolvedValue(null)
    mockClassSessionUpsert.mockResolvedValue({ id: "session_1" })
    mockAttendanceFindUnique.mockResolvedValue({
      id: "att_existing",
      status: "scheduled",
      metadata: { source: "manual" },
    })

    const { syncScheduledAttendanceFromPurchase } = await import("@/lib/bookings")
    await syncScheduledAttendanceFromPurchase({
      userId: "user_1",
      purchaseId: "purchase_1",
      courseSlug: "salsa-night-beginner",
      date: "2026-05-08",
      time: "20:10",
      preferredStatus: "checked_in",
      source: "stripe_webhook_checkout",
    })

    expect(mockAttendanceCreate).not.toHaveBeenCalled()
    expect(mockAttendanceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "att_existing" },
        data: expect.objectContaining({
          status: "checked_in",
          metadata: expect.objectContaining({
            purchaseId: "purchase_1",
            source: "stripe_webhook_checkout",
          }),
        }),
      })
    )
  })

  it.each([
    {
      courseSlug: "special-salsa-calena-2026-08-30",
      startsAt: new Date("2026-08-30T20:00:00.000Z"),
      title: "Special Salsa Caleña Class", durationMinutes: 60, capacity: 40, location: "54 Coles St, Jersey City",
    },
    {
      courseSlug: "special-salsa-musicalidad-2027-01-10",
      startsAt: new Date("2027-01-10T21:00:00.000Z"),
      title: "Salsa & Musicalidad with Nikolas Heredia", durationMinutes: 90, capacity: 40,
      location: "54 Coles St, Jersey City, NJ 07302",
    },
  ])("persists the fixed session and one scheduled attendance for $courseSlug", async ({ courseSlug, startsAt, ...details }) => {
    const session = { id: "special_session_1" }
    const attendance = { id: "attendance_1", status: "scheduled" }
    mockAttendanceFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(attendance)
    mockClassSessionUpsert.mockResolvedValue(session)
    mockAttendanceFindUnique.mockResolvedValue(null)
    mockAttendanceCreate.mockResolvedValue(attendance)

    const { buildSessionStartsAt } = await import("@/lib/class-schedule")
    const { syncScheduledAttendanceFromPurchase } = await import("@/lib/bookings")
    vi.mocked(buildSessionStartsAt).mockClear()
    const purchase = {
      userId: "user_1",
      purchaseId: "purchase_1",
      courseSlug,
      courseTitle: "Browser-authored title",
      date: "2030-01-01",
      time: "01:00",
      source: "stripe_webhook_checkout",
    }
    expect(await syncScheduledAttendanceFromPurchase(purchase)).toEqual({ session, attendance })
    expect(mockClassSessionUpsert).toHaveBeenCalledWith({
      where: { courseSlug_startsAt: { courseSlug, startsAt } },
      update: details,
      create: { courseSlug, startsAt, ...details },
    })
    expect(buildSessionStartsAt).not.toHaveBeenCalled()
    expect(mockAttendanceFindFirst).toHaveBeenCalledWith({
      where: { userId: "user_1", metadata: { path: ["purchaseId"], equals: "purchase_1" }, session: { courseSlug, startsAt } },
    })
    expect(mockAttendanceCreate).toHaveBeenCalledWith({
      data: {
        userId: "user_1", sessionId: "special_session_1", status: "scheduled", checkedInAt: startsAt,
        metadata: { source: "stripe_webhook_checkout", purchaseId: "purchase_1" },
      },
    })
    expect(await syncScheduledAttendanceFromPurchase(purchase)).toEqual({ session: null, attendance })
    expect(mockClassSessionUpsert).toHaveBeenCalledTimes(1)
    expect(mockAttendanceCreate).toHaveBeenCalledTimes(1)
    expect(mockAttendanceUpdate).not.toHaveBeenCalled()
  })

  it.each([
    { when: "an upcoming class", now: "2026-05-08T12:00:00.000Z", moved: null, emails: true },
    { when: "a class that already started", now: "2026-05-09T00:20:00.000Z", moved: null, emails: false },
    { when: "a purchase whose class was moved to another date", now: "2026-05-08T12:00:00.000Z", moved: { id: "att_moved" }, emails: false },
  ])("records a confirmation email only when it is still right: $when", async ({ now, moved, emails }) => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(now))
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    try {
      mockAttendanceFindFirst.mockResolvedValueOnce(null).mockResolvedValue(moved)
      mockAttendanceFindUnique.mockResolvedValue(null)
      mockClassSessionUpsert.mockResolvedValue({
        id: "session_1", title: "Salsa", startsAt: new Date("2026-05-09T00:10:00.000Z"), durationMinutes: 60,
      })
      mockAttendanceCreate.mockResolvedValue({ id: "att_new" })

      const { syncScheduledAttendanceFromPurchase } = await import("@/lib/bookings")
      await syncScheduledAttendanceFromPurchase({
        userId: "user_1", purchaseId: "purchase_1", courseSlug: "salsa-night-beginner",
        date: "2026-05-08", time: "20:10", publicBookingEmail: { recipient: "ana@example.com" },
      })

      const { metadata } = mockAttendanceCreate.mock.calls[0][0].data
      expect(metadata.purchaseId).toBe("purchase_1")
      expect(Boolean(metadata.bookingEmailIntent)).toBe(emails)
    } finally {
      vi.useRealTimers()
      vi.unstubAllEnvs()
    }
  })

  it("keeps the ordinary course schedule, title, and defaults", async () => {
    mockAttendanceFindFirst.mockResolvedValue(null)
    mockClassSessionUpsert.mockResolvedValue({ id: "session_1" })
    mockAttendanceFindUnique.mockResolvedValue(null)
    mockAttendanceCreate.mockResolvedValue({ id: "attendance_1", status: "scheduled" })

    const { buildSessionStartsAt } = await import("@/lib/class-schedule")
    const { syncScheduledAttendanceFromPurchase } = await import("@/lib/bookings")
    vi.mocked(buildSessionStartsAt).mockClear()
    const courseSlug = "salsa-night-beginner"
    await syncScheduledAttendanceFromPurchase({ userId: "user_1", purchaseId: "purchase_1", courseSlug, date: "2026-05-08", time: "20:10" })

    const startsAt = new Date("2026-05-09T00:10:00.000Z")
    const details = { title: "Salsa Beginner / Open Level", durationMinutes: 60, capacity: 12 }
    expect(buildSessionStartsAt).toHaveBeenCalledWith("2026-05-08", "20:10")
    expect(mockClassSessionUpsert).toHaveBeenCalledWith({
      where: { courseSlug_startsAt: { courseSlug, startsAt } },
      update: details,
      create: { courseSlug, startsAt, ...details },
    })
  })
})
