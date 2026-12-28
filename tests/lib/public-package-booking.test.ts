import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/class-schedule", () => ({
  buildSessionStartsAt: vi.fn(() => new Date("2026-10-06T01:10:00.000Z")),
  getCourseBySlug: vi.fn(() => ({ slug: "salsa-night-beginner", title: "Salsa Beginner" })),
  getAvailableTimesForCourseDateFromCourse: vi.fn(() => ["21:10"]),
  isTimeAllowedForCourseDate: vi.fn(() => true),
}))

import { reservePublicPackageBooking } from "@/lib/bookings/public-package-booking"

const input = {
  userId: "user_1",
  courseSlug: "salsa-night-beginner",
  date: "2026-10-05",
  time: "21:10",
  now: new Date("2026-10-01T12:00:00.000Z"),
}

const ownedPackage = {
  id: "package_1", packageId: "first-groove", packageLabel: "First Groove", status: "active",
  courseSlug: input.courseSlug, packagePlanId: null, packagePlan: null, isUnlimited: false,
  remainingCredits: 4, expiresAt: null,
}
const recipientEmail = "owner@example.com"
const bookingMetadata = {
  source: "public_booking_package", packagePurchaseId: "package_1", date: input.date, time: input.time,
}
const firstReservation = {
  kind: "reserved", attendanceId: "attendance_1", packagePurchaseId: "package_1",
  remainingCredits: 4, replayed: false,
}
const replayedReservation = { ...firstReservation, remainingCredits: null, replayed: true }

const createDb = () => {
  const session = {
    id: "session_1", capacity: 12, title: "Scheduled Salsa", durationMinutes: 75,
    startsAt: new Date("2026-10-06T01:10:00.000Z"),
  }
  type Metadata = Record<string, unknown>
  let committedMetadata: Metadata | undefined
  const tx = {
    packagePurchase: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
    },
    classSession: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue(session),
    },
    attendance: {
      findUnique: vi.fn().mockResolvedValue(null),
      count: vi.fn().mockResolvedValue(0),
      create: vi.fn<(args: { data: { metadata: Metadata } }) => Promise<{ id: string; status: string }>>()
        .mockResolvedValue({ id: "attendance_1", status: "scheduled" }),
    },
    packageUsageLedger: {
      findUnique: vi.fn().mockResolvedValue(null),
      count: vi.fn().mockResolvedValue(0),
      create: vi.fn().mockResolvedValue({ id: "usage_1", delta: 0 }),
    },
  }
  const db = {
    attendance: {
      findMany: vi.fn(async () => committedMetadata?.bookingEmailIntent
        ? [{ id: "attendance_1", metadata: committedMetadata }]
        : []),
      updateMany: vi.fn(async ({ data }: { data: { metadata: Metadata } }) => {
        committedMetadata = data.metadata
        return { count: 1 }
      }),
    },
    bookingEmailNotification: { upsert: vi.fn() },
    $transaction: vi.fn(async (operation: (value: typeof tx) => unknown) => {
      const createCount = tx.attendance.create.mock.calls.length
      const result = await operation(tx)
      if (tx.attendance.create.mock.calls.length > createCount) {
        committedMetadata = tx.attendance.create.mock.lastCall?.[0].data.metadata
      }
      return result
    }),
  }
  const ownPackage = () => {
    tx.packagePurchase.findMany.mockResolvedValue([ownedPackage])
    tx.packagePurchase.findFirst.mockResolvedValue(ownedPackage)
  }
  const useExistingAttendance = (status = "scheduled") => {
    tx.classSession.findUnique.mockResolvedValue(session)
    tx.attendance.findUnique.mockResolvedValue({
      id: "attendance_1", status, packageUsage: { packagePurchaseId: "package_1", delta: 0 },
    })
  }
  return { db, tx, session, ownPackage, useExistingAttendance }
}

describe("public package booking", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "false")
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it("keeps the committed snapshot on an outbox failure and repairs it on replay without changing the recipient", async () => {
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    const { db, tx, session, ownPackage, useExistingAttendance } = createDb()
    ownPackage()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    db.bookingEmailNotification.upsert.mockRejectedValueOnce(new Error("outbox unavailable"))
    const snapshot = { recipient: recipientEmail, recipientName: "Ana", courseTitle: session.title,
      startsAt: session.startsAt.toISOString(), durationMinutes: session.durationMinutes }

    expect(await reservePublicPackageBooking(db as never, { ...input, recipientEmail, recipientName: "Ana Ruiz" })).toEqual(firstReservation)
    expect(warn).toHaveBeenCalledExactlyOnceWith("booking_email_package_enqueue_failed")
    expect(tx.attendance.create.mock.lastCall?.[0].data.metadata).toEqual({ ...bookingMetadata, bookingEmailIntent: snapshot })
    expect(tx.packageUsageLedger.create).toHaveBeenCalledBefore(db.attendance.findMany)
    expect(db.attendance.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: expect.objectContaining({ id: "attendance_1", status: "scheduled", metadata: { path: ["source"], equals: "public_booking_package" } }),
    }))
    expect(db.attendance.updateMany).not.toHaveBeenCalled()

    useExistingAttendance()
    session.title = "Updated title"
    session.startsAt.setTime(0)
    session.durationMinutes = 90
    expect(await reservePublicPackageBooking(db as never, { ...input, recipientEmail: "changed@example.com" })).toEqual(replayedReservation)
    expect(await reservePublicPackageBooking(db as never, input)).toEqual(replayedReservation)
    expect(tx.attendance.create).toHaveBeenCalledOnce()
    expect(tx.packageUsageLedger.create).toHaveBeenCalledOnce()
    expect(db.bookingEmailNotification.upsert.mock.calls).toEqual(Array.from({ length: 2 }, () => [{
      where: { dedupeKey: "attendance:attendance_1" },
      create: { ...snapshot, dedupeKey: "attendance:attendance_1", startsAt: new Date(snapshot.startsAt) }, update: {},
    }]))
    expect(db.attendance.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "attendance_1", metadata: { equals: { ...bookingMetadata, bookingEmailIntent: snapshot } } },
      data: { metadata: bookingMetadata },
    })
  })

  it.each([
    { reason: "paused", enabled: "false", recipient: recipientEmail },
    { reason: "missing recipient", enabled: "true", recipient: undefined },
    { reason: "malformed recipient", enabled: "true", recipient: "not-an-address" },
    { reason: "placeholder recipient", enabled: "true", recipient: "phone@placeholder.pli.local" },
  ])("does not backfill a first reservation without an eligible intent ($reason)", async ({ enabled, recipient }) => {
    vi.stubEnv("BOOKING_EMAIL_ENABLED", enabled)
    const { db, tx, ownPackage, useExistingAttendance } = createDb()
    ownPackage()

    expect(await reservePublicPackageBooking(db as never, { ...input, recipientEmail: recipient })).toEqual(firstReservation)
    expect(tx.attendance.create.mock.lastCall?.[0].data.metadata).toEqual(bookingMetadata)
    if (enabled === "false") expect(db.attendance.findMany).not.toHaveBeenCalled()

    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    useExistingAttendance()
    expect(await reservePublicPackageBooking(db as never, { ...input, recipientEmail })).toEqual(replayedReservation)
    expect(tx.attendance.create).toHaveBeenCalledOnce()
    expect(tx.packageUsageLedger.create).toHaveBeenCalledOnce()
    expect(db.attendance.updateMany).not.toHaveBeenCalled()
    expect(db.bookingEmailNotification.upsert).not.toHaveBeenCalled()
  })

  it("does not recover when the reservation transaction rejects", async () => {
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    const { db, tx, ownPackage } = createDb()
    ownPackage()
    const failure = new Error("commit failed")
    db.$transaction.mockImplementationOnce(async (operation) => {
      await operation(tx)
      throw failure
    })

    await expect(reservePublicPackageBooking(db as never, { ...input, recipientEmail })).rejects.toBe(failure)
    expect(tx.packageUsageLedger.create).toHaveBeenCalledOnce()
    expect(db.attendance.findMany).not.toHaveBeenCalled()
    expect(db.attendance.updateMany).not.toHaveBeenCalled()
    expect(db.bookingEmailNotification.upsert).not.toHaveBeenCalled()
  })

  it("does not write mail, attendance or credits for an invalid slot or existing checked-in booking", async () => {
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    const { db, tx, useExistingAttendance } = createDb()
    const withRecipient = { ...input, recipientEmail }
    expect(await reservePublicPackageBooking(db as never, { ...withRecipient, now: new Date("2026-10-06T01:10:00.000Z") })).toEqual({ kind: "invalid_slot" })
    expect(db.$transaction).not.toHaveBeenCalled()
    useExistingAttendance("checked_in")
    expect(await reservePublicPackageBooking(db as never, withRecipient)).toEqual({ kind: "booking_exists" })
    expect(tx.attendance.create).not.toHaveBeenCalled()
    expect(tx.packageUsageLedger.create).not.toHaveBeenCalled()
    expect(db.attendance.findMany).not.toHaveBeenCalled()
    expect(db.bookingEmailNotification.upsert).not.toHaveBeenCalled()
  })

  it("falls back to regular checkout when no applicable owned package exists", async () => {
    const { db, tx } = createDb()
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    tx.packagePurchase.findMany.mockResolvedValue([])

    const result = await reservePublicPackageBooking(db as never, { ...input, recipientEmail })

    expect(result).toEqual({ kind: "no_package" })
    expect(tx.attendance.create).not.toHaveBeenCalled()
    expect(tx.packageUsageLedger.create).not.toHaveBeenCalled()
    expect(db.attendance.findMany).not.toHaveBeenCalled()
    expect(db.bookingEmailNotification.upsert).not.toHaveBeenCalled()
  })

  it("creates one scheduled attendance and a zero-delta package hold", async () => {
    const { db, tx } = createDb()
    const ownedPackage = {
      id: "package_1",
      packageId: "first-groove",
      packageLabel: "First Groove",
      courseSlug: "salsa-night-beginner",
      packagePlanId: null,
      packagePlan: null,
      status: "active",
      isUnlimited: false,
      remainingCredits: 4,
      expiresAt: new Date("2027-01-01T00:00:00.000Z"),
    }
    tx.packagePurchase.findMany.mockResolvedValue([ownedPackage])
    tx.packagePurchase.findFirst.mockResolvedValue(ownedPackage)

    const result = await reservePublicPackageBooking(db as never, input)

    expect(result).toMatchObject({
      kind: "reserved",
      attendanceId: "attendance_1",
      packagePurchaseId: "package_1",
      remainingCredits: 4,
    })
    expect(tx.classSession.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: { title: "Salsa Beginner" },
    }))
    expect(tx.attendance.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ status: "scheduled", userId: "user_1" }),
    })
    expect(tx.packageUsageLedger.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        packagePurchaseId: "package_1",
        attendanceId: "attendance_1",
        delta: 0,
        reason: "PUBLIC_BOOKING_HOLD",
      }),
    })
  })

  it("uses the trusted catalog title and schedule for a package reservation", async () => {
    const { db, tx } = createDb()
    const ownedPackage = {
      id: "package_1", packageId: "first-groove", packageLabel: "First Groove",
      courseSlug: "salsa-night-beginner", packagePlanId: null, packagePlan: null,
      status: "active", isUnlimited: false, remainingCredits: 4,
      expiresAt: new Date("2027-01-01T00:00:00.000Z"),
    }
    tx.packagePurchase.findMany.mockResolvedValue([ownedPackage])
    tx.packagePurchase.findFirst.mockResolvedValue(ownedPackage)
    const authoritativeCourse = {
      slug: "salsa-night-beginner", title: "Catalog Salsa Beginner",
      schedule: { day: "Mon", time: "21:10", starts: "Ongoing", availableWeekdays: [0], availableTimes: ["21:10"] },
    }

    const result = await reservePublicPackageBooking(db as never, { ...input, authoritativeCourse })

    expect(result.kind).toBe("reserved")
    expect(tx.classSession.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: { title: "Catalog Salsa Beginner" },
      create: expect.objectContaining({ title: "Catalog Salsa Beginner" }),
    }))
  })

  it("rejects a trusted course that does not match the claimed slug without writes", async () => {
    const { db, tx } = createDb()
    const authoritativeCourse = {
      slug: "different-course", title: "Other",
      schedule: { day: "Mon", time: "21:10", starts: "Ongoing", availableWeekdays: [0], availableTimes: ["21:10"] },
    }

    expect(await reservePublicPackageBooking(db as never, { ...input, authoritativeCourse })).toEqual({ kind: "invalid_slot" })
    expect(db.$transaction).not.toHaveBeenCalled()
    expect(tx.classSession.upsert).not.toHaveBeenCalled()
    expect(tx.attendance.create).not.toHaveBeenCalled()
    expect(tx.packageUsageLedger.create).not.toHaveBeenCalled()
  })

  it("preserves an existing session capacity when checking whether the class is full", async () => {
    const { db, tx } = createDb()
    tx.classSession.findUnique.mockResolvedValue({ id: "session_1", capacity: 4 })
    tx.packagePurchase.findMany.mockResolvedValue([{
      id: "package_1",
      packageId: "first-groove",
      packageLabel: "First Groove",
      courseSlug: "salsa-night-beginner",
      packagePlanId: null,
      packagePlan: null,
      status: "active",
      isUnlimited: false,
      remainingCredits: 4,
      expiresAt: null,
    }])
    tx.attendance.count.mockResolvedValue(4)

    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    const result = await reservePublicPackageBooking(db as never, { ...input, recipientEmail })

    expect(result).toEqual({ kind: "class_full" })
    expect(tx.classSession.upsert).not.toHaveBeenCalled()
    expect(tx.attendance.create).not.toHaveBeenCalled()
    expect(tx.packageUsageLedger.create).not.toHaveBeenCalled()
    expect(db.attendance.findMany).not.toHaveBeenCalled()
    expect(db.bookingEmailNotification.upsert).not.toHaveBeenCalled()
  })

  it("rejects finite package oversubscription before creating attendance", async () => {
    const { db, tx } = createDb()
    tx.packagePurchase.findMany.mockResolvedValue([
      {
        id: "package_1",
        packageId: "first-groove",
        packageLabel: "First Groove",
        courseSlug: "salsa-night-beginner",
        packagePlanId: null,
        packagePlan: null,
        status: "active",
        isUnlimited: false,
        remainingCredits: 1,
        expiresAt: null,
      },
    ])
    tx.packageUsageLedger.count.mockResolvedValue(1)

    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    const result = await reservePublicPackageBooking(db as never, { ...input, recipientEmail })

    expect(result).toEqual({ kind: "no_credits" })
    expect(tx.attendance.create).not.toHaveBeenCalled()
    expect(tx.packageUsageLedger.create).not.toHaveBeenCalled()
    expect(db.attendance.findMany).not.toHaveBeenCalled()
    expect(db.bookingEmailNotification.upsert).not.toHaveBeenCalled()
  })

  it("replays a final-credit reservation before reevaluating package availability", async () => {
    const { db, tx } = createDb()
    tx.classSession.findUnique.mockResolvedValue({ id: "session_1", capacity: 12 })
    tx.attendance.findUnique.mockResolvedValue({
      id: "attendance_existing",
      status: "scheduled",
      packageUsage: { packagePurchaseId: "package_1", delta: 0 },
    })

    const result = await reservePublicPackageBooking(db as never, input)

    expect(result).toMatchObject({ kind: "reserved", attendanceId: "attendance_existing", replayed: true })
    expect(tx.packagePurchase.findMany).not.toHaveBeenCalled()
    expect(tx.packageUsageLedger.count).not.toHaveBeenCalled()
    expect(tx.attendance.create).not.toHaveBeenCalled()
    expect(tx.packageUsageLedger.create).not.toHaveBeenCalled()
  })
})
