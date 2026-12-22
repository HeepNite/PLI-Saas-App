import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  getUser: vi.fn(),
  upsertUser: vi.fn(),
  reserve: vi.fn(),
  getCatalogFrontData: vi.fn(),
  schedule: vi.fn(),
}))

vi.mock("@clerk/nextjs/server", () => ({
  auth: mocks.auth,
  clerkClient: vi.fn(async () => ({ users: { getUser: mocks.getUser } })),
}))
vi.mock("@/lib/prisma", () => ({ prisma: {} }))
vi.mock("@/lib/users", () => ({ upsertUserByIdentifiers: mocks.upsertUser }))
vi.mock("@/lib/bookings/public-package-booking", () => ({ reservePublicPackageBooking: mocks.reserve }))
vi.mock("@/lib/catalog-courses", () => ({ getCatalogFrontData: mocks.getCatalogFrontData }))
vi.mock("@/lib/booking-email/booking-hooks", () => ({ scheduleBookingEmailDispatch: mocks.schedule }))

const slot = { courseSlug: "salsa-night-beginner", date: "2026-10-05", time: "21:10" }
const reserved = {
  kind: "reserved", attendanceId: "attendance_1", packagePurchaseId: "package_1",
  remainingCredits: 4, replayed: false,
}

describe("public package reservation route", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "false")
    mocks.auth.mockResolvedValue({ userId: "clerk_1" })
    mocks.getUser.mockResolvedValue({
      firstName: "Demo",
      lastName: "Student",
      primaryEmailAddress: { emailAddress: "demo@example.com" },
      primaryPhoneNumber: { phoneNumber: "+15555550103" },
    })
    mocks.upsertUser.mockResolvedValue({ id: "db_user_1", clerkId: "clerk_1" })
    mocks.getCatalogFrontData.mockResolvedValue({
      courses: [{
        slug: "salsa-night-beginner",
        title: "Salsa Beginner",
        schedule: { availableWeekdays: [0], availableTimes: ["21:10"] },
        scheduleRules: null,
      }],
    })
  })

  afterEach(() => vi.unstubAllEnvs())

  const request = (body: unknown) => new Request("http://localhost/api/profile/bookings/reserve-package", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })

  it("rejects unauthenticated callers", async () => {
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    mocks.auth.mockResolvedValue({ userId: null })
    const { POST } = await import("@/app/api/profile/bookings/reserve-package/route")

    const response = await POST(request({ courseSlug: "salsa-night-beginner", date: "2026-10-05", time: "21:10" }))

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: "Unauthorized" })
    expect(mocks.reserve).not.toHaveBeenCalled()
    expect(mocks.schedule).not.toHaveBeenCalled()
  })

  it("returns a package reservation without accepting a client package id", async () => {
    mocks.reserve.mockResolvedValue(reserved)
    const { POST } = await import("@/app/api/profile/bookings/reserve-package/route")

    const response = await POST(request({
      courseSlug: "salsa-night-beginner",
      date: "2026-10-05",
      time: "21:10",
      packagePurchaseId: "forged_package",
    }))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ ok: true, ...reserved })
    expect(mocks.schedule).not.toHaveBeenCalled()
    expect(mocks.reserve).toHaveBeenCalledWith(expect.anything(), {
      userId: "db_user_1",
      courseSlug: "salsa-night-beginner",
      date: "2026-10-05",
      time: "21:10",
      authoritativeCourse: expect.objectContaining({ slug: "salsa-night-beginner" }),
    })
  })

  it.each([
    { email: "stored@example.com", clerkId: "clerk_1", expected: "stored@example.com" },
    { email: null, clerkId: "clerk_1", expected: "demo@example.com" },
    { email: "unrelated@example.com", clerkId: "another_clerk", expected: undefined },
  ])("only uses the authenticated owner for email ($expected)", async ({ email, clerkId, expected }) => {
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    mocks.upsertUser.mockResolvedValue({ id: "db_user_1", clerkId, email })
    mocks.reserve.mockResolvedValue(reserved)
    const { POST } = await import("@/app/api/profile/bookings/reserve-package/route")

    const response = await POST(request({ ...slot, recipientEmail: "forged@example.com", bookingSource: "public_booking" }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, ...reserved })
    expect(mocks.reserve).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      ...slot, userId: "db_user_1", authoritativeCourse: expect.objectContaining({ slug: slot.courseSlug }),
      ...(expected ? { recipientEmail: expected } : {}),
    })
    if (expected) {
      expect(mocks.schedule).toHaveBeenCalledExactlyOnceWith(mocks.reserve.mock.calls[0][0])
      expect(mocks.reserve).toHaveBeenCalledBefore(mocks.schedule)
    } else {
      expect(mocks.schedule).not.toHaveBeenCalled()
    }
  })

  it("rejects a course absent from the authoritative advertised catalog", async () => {
    mocks.getCatalogFrontData.mockResolvedValue({ courses: [] })
    const { POST } = await import("@/app/api/profile/bookings/reserve-package/route")

    const response = await POST(request({ courseSlug: "salsa-night-beginner", date: "2026-10-05", time: "21:10" }))

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "The selected class is not available." })
    expect(mocks.reserve).not.toHaveBeenCalled()
  })

  it.each(["no_package", "no_credits"])("preserves checkout fallback for %s", async (kind) => {
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
    mocks.reserve.mockResolvedValue({ kind })
    const { POST } = await import("@/app/api/profile/bookings/reserve-package/route")

    const response = await POST(request(slot))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: false, reason: kind })
    expect(mocks.schedule).not.toHaveBeenCalled()
  })
})
