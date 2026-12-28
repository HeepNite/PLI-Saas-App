import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "@/app/api/staff/students/fast-class-action/route"
import { admitSpecialClassReservation, getSpecialClassAvailability } from "@/lib/checkout/special-class-reservation"
import { SALSA_MUSICALIDAD as event } from "@/lib/special-salsa-class/musicalidad"

const { authorize, rateLimit } = vi.hoisted(() => ({ authorize: vi.fn(), rateLimit: vi.fn() }))
vi.mock("@/lib/security/staff-portal-auth", () => ({ authorizeStudentOperationalRequest: authorize }))
vi.mock("@/lib/security/rate-limit", () => ({
  consumeRateLimit: rateLimit, buildRateLimitKey: (scope: string) => scope, getClientIp: () => "127.0.0.1",
}))
vi.mock("@/lib/packages", () => ({ reservePackageCreditForAttendanceTx: vi.fn() }))
vi.mock("@/lib/purchase-attendance", () => ({ ensureAttendancePackagePurchase: vi.fn() }))
vi.mock("@/lib/course-links", () => ({ findConsecutiveLinkBetween: vi.fn() }))
vi.mock("@/lib/prisma", () => ({ get prisma() { return db } }))

const at = (time: string) => new Date(`2027-01-10T${time}Z`)
const payload = { userId: "student", cashReceivedFor: "salsa-musicalidad-2027-01-10" }
const student = { id: "student", email: "student@example.com", name: "Student", phone: null }
const staff = { ok: true, userId: "clerk_staff", role: "staff", category: "front_desk", staffName: "Desk" }
const errors = {
  invalid: "Invalid January cash receipt request.", window: "January cash receipts are only accepted at school from 3:45 PM to 5:30 PM New York time.",
  duplicate: "This student already has a paid spot or a live Stripe reservation for this class.", soldOut: "This class is sold out.",
  conflict: "This student's attendance is already linked or checked out.", failed: "Unable to record the January cash receipt. Please try again.",
}
type Row = Record<string, unknown>
type Purchase = Row & { id: string; userId: string; courseSlug: string; status: string; createdAt: Date; amount?: number }
type InventoryWhere = { userId?: string; courseSlug: string; OR: [{ status: { in: string[] } }, { status: string; createdAt: { gt: Date } }] }
const select = (rows: Purchase[], { courseSlug, userId, OR: [paid, live] }: InventoryWhere) => rows.filter(row =>
  row.courseSlug === courseSlug && (!userId || userId === row.userId) &&
  (paid.status.in.includes(row.status) || row.status === live.status && row.createdAt > live.createdAt.gt))
const empty = () => ({ purchases: [] as Purchase[], attendance: [] as Row[], sessions: [] as Row[], audits: [] as Row[] })
let state = empty(), revision = 0, beforeCommit: (() => Promise<unknown>) | undefined
const audit = vi.fn<(record: Row) => void>()
const conflict = () => Object.assign(new Error("Serialization failure"), { code: "P2034" })
const db = {
  user: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => where.id === student.id ? student : null) },
  // Leave ordinary Fast Pay executable in RED, but never let it write anything.
  courseCatalog: { findMany: vi.fn(async () => []) },
  purchase: { count: async ({ where }: { where: InventoryWhere }) => select(state.purchases, where).length },
  $transaction: vi.fn(async (callback, options) => {
    expect(options).toEqual({ isolationLevel: "Serializable" })
    const staged = structuredClone(state), observed = revision
    const tx = {
      user: db.user,
      classSession: { upsert: async ({ create }: { create: Row }) => {
        staged.sessions[0] ??= { id: "session", ...create }
        return staged.sessions[0]
      } },
      attendance: {
        findUnique: async () => staged.attendance[0] ?? null,
        create: async ({ data }: { data: Row }) => { const row = { id: "attendance", ...data }; staged.attendance.push(row); return row },
        update: async ({ data }: { data: Row }) => Object.assign(staged.attendance[0], data),
      },
      purchase: {
        findUnique: async () => null,
        findFirst: async ({ where }: { where: InventoryWhere }) => select(staged.purchases, where)[0] ?? null,
        count: async ({ where }: { where: InventoryWhere }) => select(staged.purchases, where).length,
        create: async ({ data }: { data: Omit<Purchase, "id" | "createdAt"> & { createdAt?: Date } }) => {
          const row = { createdAt: new Date(), ...data, id: `purchase_${staged.purchases.length + 1}` } as Purchase
          staged.purchases.push(row)
          return row
        },
      },
      studentDataAudit: { create: async ({ data }: { data: Row }) => { audit(data); staged.audits.push(data) } },
    }
    const result = await callback(tx)
    const hook = beforeCommit
    beforeCommit = undefined
    await hook?.()
    if (observed !== revision) throw conflict()
    state = staged
    revision++
    return result
  }),
}

const post = (body: unknown = payload) => POST(new Request("http://localhost/api/staff/students/fast-class-action", { method: "POST", body: JSON.stringify(body) }))
const expectResponse = async (response: Promise<Response>, status: number, json: Row) => {
  const res = await response
  expect(res.status).toBe(status)
  await expect(res.json()).resolves.toEqual(json)
}
const rejectWithoutChanges = async (status: number, error: string, body: unknown = payload) => {
  const previous = structuredClone(state)
  await expectResponse(post(body), status, { error })
  expect(state).toEqual(previous)
  expect(db.courseCatalog.findMany).not.toHaveBeenCalled()
}
const seed = (status: string, userId = `other_${state.purchases.length}`, createdAt = at("20:45:00"), courseSlug: string = event.courseSlug) => {
  state.purchases.push({ id: userId, userId, status, createdAt, courseSlug })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(at("20:45:00"))
  state = empty(); revision = 0; beforeCommit = undefined
  authorize.mockResolvedValue(staff)
  rateLimit.mockReturnValue({ ok: true })
})
afterEach(() => vi.useRealTimers())

describe("January cash receipt via Fast Class Action", () => {
  it.each(["20:45:00", "22:29:59.999"])("records USD 30 and actual admission atomically at %s", async (time) => {
    vi.setSystemTime(at(time))
    await expectResponse(post(), 200, { ok: true })
    expect(db.courseCatalog.findMany).not.toHaveBeenCalled()
    expect(state.sessions).toEqual([expect.objectContaining({ courseSlug: event.courseSlug, startsAt: at("21:00:00"), capacity: 40 })])
    expect(state.purchases).toEqual([expect.objectContaining({ userId: student.id, courseSlug: event.courseSlug, email: student.email,
      amount: 3000, currency: "usd", participants: 1, status: "paid", metadata: expect.objectContaining({ specialEventKey: event.key,
        paymentChannel: "cash", settlementStatus: "paid", settlementUpdatedBy: staff.userId, attendanceId: "attendance" }) })])
    expect(state.attendance).toEqual([expect.objectContaining({ userId: student.id, sessionId: "session", status: "checked_in_no_package",
      checkedInAt: at(time), metadata: expect.objectContaining({ purchaseId: "purchase_1" }) })])
    expect(state.audits).toEqual([expect.objectContaining({ targetUserId: student.id, staffClerkId: staff.userId, entity: "payment", entityId: "purchase_1" })])
    await expect(getSpecialClassAvailability(new Date(), event)).resolves.toEqual({ remaining: 39, soldOut: false })
    await rejectWithoutChanges(409, errors.duplicate)
  })

  it.each(["20:44:59.999", "22:30:00"])("rejects a receipt at %s", async (time) => {
    vi.setSystemTime(at(time))
    await rejectWithoutChanges(409, errors.window)
  })

  it.each([null, false, {}, "", "other", ` ${payload.cashReceivedFor}`])("does not fall through on invalid event %j", async (cashReceivedFor) => {
    await rejectWithoutChanges(400, errors.invalid, { ...payload, cashReceivedFor })
  })

  it.each([{ amountCents: 1 }, { previewOnly: true }, { acceptConsecutive: true }, { includeConsecutive: false }, { userId: 7 }, { userId: " " }])(
    "does not fall through on invalid fields %j", async fields => rejectWithoutChanges(400, errors.invalid, { ...payload, ...fields }),
  )

  it("requires the staff guard, payment access, and the same rate limit", async () => {
    authorize.mockResolvedValueOnce({ ok: false, status: 401, error: "Unauthorized" })
    await rejectWithoutChanges(401, "Unauthorized")
    authorize.mockResolvedValueOnce({ ...staff, category: "teacher" })
    await rejectWithoutChanges(403, "Insufficient role")
    rateLimit.mockReturnValueOnce({ ok: false, retryAfterSec: 5 })
    await rejectWithoutChanges(429, "Too many requests. Please try again in a moment.")
    expect(rateLimit).toHaveBeenLastCalledWith({ key: "staff:students:fast-class-action", limit: 60, windowMs: 60_000 })
    expect(db.$transaction).not.toHaveBeenCalled()
  })

  it("rejects an unknown student", async () => rejectWithoutChanges(404, "User not found", { ...payload, userId: "missing" }))

  it.each(["paid", "pending"])("rejects an existing %s Stripe spot for the same student", async status => {
    seed(status, student.id)
    await rejectWithoutChanges(409, errors.duplicate)
  })

  it("fills the last seat only when the hold expires, independently of August and refunded spots", async () => {
    for (let i = 0; i < 39; i++) seed(["paid", "succeeded", "completed"][i % 3])
    seed("paid", "august", at("20:45:00"), "special-salsa-calena-2026-08-30")
    seed("refunded")
    seed("pending", student.id, at("20:15:00.001"))
    await rejectWithoutChanges(409, errors.duplicate)
    state.purchases.at(-1)!.userId = "live_hold"
    await rejectWithoutChanges(409, errors.soldOut)
    vi.setSystemTime(at("20:45:00.001"))
    await expectResponse(post(), 200, { ok: true })
    await expect(getSpecialClassAvailability(new Date(), event)).resolves.toEqual({ remaining: 0, soldOut: true })
  })

  it("links unlinked attendance and refuses to overwrite a conflicting link", async () => {
    state.attendance.push({ id: "existing", status: "scheduled", metadata: { purchaseId: "other" } })
    await rejectWithoutChanges(409, errors.conflict)
    state.attendance[0].metadata = { previous: true }
    await expectResponse(post(), 200, { ok: true })
    expect(state.attendance).toEqual([expect.objectContaining({ id: "existing", status: "checked_in_no_package", checkedInAt: at("20:45:00"), metadata: expect.objectContaining({ previous: true, purchaseId: "purchase_1" }) })])
    expect(state.purchases[0].metadata).toMatchObject({ attendanceId: "existing" })
  })

  it("rolls back seat and attendance if the audit fails", async () => {
    audit.mockImplementationOnce(() => { throw new Error("Audit failed") })
    await rejectWithoutChanges(500, errors.failed)
    expect(audit).toHaveBeenCalledOnce()
  })

  it("rechecks the window on retry after a serialization conflict", async () => {
    beforeCommit = async () => { vi.setSystemTime(at("22:30:00")); throw conflict() }
    await rejectWithoutChanges(409, errors.window)
    expect(db.$transaction).toHaveBeenCalledTimes(2)
  })

  it("loses the final-seat race to a Stripe hold and rolls back the tentative receipt", async () => {
    for (let i = 0; i < 39; i++) seed("paid")
    beforeCommit = async () => {
      await expect(admitSpecialClassReservation({ attemptId: "stripe-attempt", dbUserId: "stripe-student", email: "stripe@example.com",
        name: "Stripe Student", phone: "+12015550123", holdExpiresAt: at("21:15:00") }, { event })).resolves.toMatchObject({ ok: true, kind: "created" })
    }
    await expectResponse(post(), 409, { error: errors.soldOut })
    expect(db.$transaction).toHaveBeenCalledTimes(3)
    expect(state.purchases).toHaveLength(40)
    expect(state.purchases.at(-1)).toMatchObject({ userId: "stripe-student", status: "pending" })
    expect(state.attendance).toEqual([])
    expect(state.audits).toEqual([])
  })
})
