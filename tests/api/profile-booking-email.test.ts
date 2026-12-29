import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { prisma, schedule, upsertUser, reserveCredit, holdCredit } = vi.hoisted(() => ({
  prisma: {
    packagePurchase: { findFirst: vi.fn(), findUnique: vi.fn() },
    courseCatalog: { findFirst: vi.fn() },
    classSession: { upsert: vi.fn() },
    attendance: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), count: vi.fn() },
    $transaction: vi.fn(),
  },
  schedule: vi.fn(),
  upsertUser: vi.fn(),
  reserveCredit: vi.fn(),
  holdCredit: vi.fn(),
}))
vi.mock("@/lib/prisma", () => ({ prisma }))
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: "clerk_1" }),
  clerkClient: async () => ({ users: { getUser: async () => ({
    firstName: "Ana", lastName: "Ruiz", primaryEmailAddress: { emailAddress: "ana@example.com" }, primaryPhoneNumber: null,
  }) } }),
}))
vi.mock("@/lib/users", () => ({ upsertUserByIdentifiers: upsertUser }))
vi.mock("@/lib/packages", () => ({
  reservePackageCreditForAttendanceTx: reserveCredit, holdPackageCreditForAttendanceTx: holdCredit,
}))
vi.mock("@/lib/purchase-attendance", () => ({ ensureAttendancePackagePurchase: vi.fn() }))
vi.mock("@/lib/points/service", () => ({ awardPointsFromRule: async () => ({ awarded: false }) }))
vi.mock("@/lib/booking-email/booking-hooks", () => ({ scheduleBookingEmailDispatch: schedule }))
vi.mock("@/lib/class-schedule", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/class-schedule")>(), isTimeAllowedForCourseDate: () => true,
}))

import { POST as bookWithCredit } from "@/app/api/profile/bookings/use-credit/route"
import { POST as assign } from "@/app/api/profile/bookings/assign/route"

const owner = { id: "user_1", clerkId: "clerk_1", email: "ana@example.com", name: "Ana Ruiz", phone: null }
const post = (body: object) => new Request("http://localhost", { method: "POST", body: JSON.stringify(body) })
const bookTonight = () => bookWithCredit(post({ courseSlug: "salsa", date: "2026-12-28", time: "21:10" }))
const assignTwo = () => assign(post({ packagePurchaseId: "pkg_1", assignments: [
  { date: "2027-01-04", time: "21:10" }, { date: "2027-01-11", time: "21:10" },
] }))
const createdMetadata = () => prisma.attendance.create.mock.calls.map(([args]) => args.data.metadata)

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-12-28T22:22:00.000Z"))
  vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
  upsertUser.mockResolvedValue(owner)
  prisma.$transaction.mockImplementation(async (run: (tx: typeof prisma) => unknown) => run(prisma))
  prisma.packagePurchase.findFirst.mockResolvedValue({
    id: "pkg_1", packageId: "ten", packageLabel: "10 Classes", courseSlug: "salsa", isUnlimited: false, remainingCredits: 5,
  })
  prisma.packagePurchase.findUnique.mockResolvedValue({ id: "pkg_1" })
  prisma.courseCatalog.findFirst.mockResolvedValue({ title: "Salsa Beginner" })
  prisma.classSession.upsert.mockImplementation(async ({ create }) => ({ id: `s-${create.startsAt.toISOString()}`, ...create }))
  prisma.attendance.findUnique.mockResolvedValue(null)
  prisma.attendance.count.mockResolvedValue(0)
  prisma.attendance.create.mockImplementation(async ({ data }) => ({ id: `a-${data.sessionId}`, ...data }))
  prisma.attendance.update.mockImplementation(async ({ where, data }) => ({ id: where.id, ...data }))
  reserveCredit.mockResolvedValue({ packagePurchase: null })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe("booking one class from the profile with a package", () => {
  it("records the confirmation email with the booking and sends it after the response", async () => {
    const response = await bookTonight()
    expect(await response.json()).toMatchObject({ ok: true, attendanceId: "a-s-2026-12-29T02:10:00.000Z" })
    expect(createdMetadata()).toEqual([{
      source: "profile_booking", date: "2026-12-28", time: "21:10",
      bookingEmailIntent: {
        kind: "public_paid_booking", recipient: "ana@example.com", recipientName: "Ana",
        courseTitle: "Salsa Beginner", startsAt: "2026-12-29T02:10:00.000Z", durationMinutes: 60,
      },
    }])
    expect(schedule).toHaveBeenCalledExactlyOnceWith(prisma)
  })

  it.each([
    ["delivery is off", () => vi.stubEnv("BOOKING_EMAIL_ENABLED", "false")],
    ["the class already started", () => vi.setSystemTime(new Date("2026-12-29T02:30:00.000Z"))],
    ["the profile belongs to another account", () => upsertUser.mockResolvedValue({ ...owner, clerkId: "clerk_2" })],
  ])("books without an email when %s", async (_, arrange) => {
    arrange()
    expect(await (await bookTonight()).json()).toMatchObject({ ok: true })
    expect(createdMetadata()).toEqual([{ source: "profile_booking", date: "2026-12-28", time: "21:10" }])
    expect(schedule).not.toHaveBeenCalled()
  })

  it("does not email again for a class that was already booked", async () => {
    prisma.attendance.findUnique.mockResolvedValue({ id: "a1", status: "scheduled" })
    expect(await (await bookTonight()).json()).toMatchObject({ ok: true, attendanceId: "a1" })
    expect(prisma.attendance.create).not.toHaveBeenCalled()
    expect(schedule).not.toHaveBeenCalled()
  })

  it("sends nothing when the package credit cannot be used", async () => {
    reserveCredit.mockRejectedValue(new Error("PACKAGE_NO_CREDITS"))
    expect(await (await bookTonight()).json()).toEqual({ ok: false, reason: "no_credits" })
    expect(schedule).not.toHaveBeenCalled()
  })
})

describe("assigning several package classes from the profile", () => {
  it("records one email for the whole group", async () => {
    const response = await assignTwo()
    expect(response.status).toBe(200)
    expect((await response.json()).created).toHaveLength(2)
    const [first, second] = createdMetadata()
    expect(first).toEqual({
      source: "package_assignment", packagePurchaseId: "pkg_1", assignmentId: expect.any(String),
      bookingEmailIntent: expect.objectContaining({
        kind: "public_paid_booking", recipient: "ana@example.com", startsAt: "2027-01-05T02:10:00.000Z",
        assignmentId: first.assignmentId,
      }),
    })
    expect(second).toEqual({ source: "package_assignment", packagePurchaseId: "pkg_1", assignmentId: first.assignmentId })
    expect(schedule).toHaveBeenCalledExactlyOnceWith(prisma)
  })

  it("keeps assigning classes without an email when delivery is off", async () => {
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "false")
    expect((await assignTwo()).status).toBe(200)
    for (const metadata of createdMetadata()) expect(metadata).not.toHaveProperty("bookingEmailIntent")
    expect(schedule).not.toHaveBeenCalled()
  })

  it("sends nothing when one of the classes is full", async () => {
    prisma.attendance.count.mockResolvedValueOnce(0).mockResolvedValueOnce(12)
    expect((await assignTwo()).status).toBe(409)
    expect(schedule).not.toHaveBeenCalled()
  })
})
