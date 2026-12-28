import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "@/app/api/staff/students/fast-class-action/route"
import { admitSpecialClassReservation, getSpecialClassAvailability } from "@/lib/checkout/special-class-reservation"
import { SALSA_MUSICALIDAD as event } from "@/lib/special-salsa-class/musicalidad"

const { authorize, rateLimit, retrieve, expire } = vi.hoisted(() => ({ authorize: vi.fn(), rateLimit: vi.fn(), retrieve: vi.fn(), expire: vi.fn() }))
vi.mock("stripe", () => ({ default: class { checkout = { sessions: { retrieve, expire } } } }))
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
type Purchase = Row & { id: string; userId: string; courseSlug: string; status: string; createdAt: Date; amount?: number;
  stripeCheckoutSessionId?: string | null; stripePaymentIntentId?: string | null }
const linkedPurchases = async (rows: Purchase[], { where }: { where: { courseSlug: string; status: { in: string[] } } }) =>
  rows.filter(row => row.courseSlug === where.courseSlug && where.status.in.includes(row.status) &&
    (row.stripeCheckoutSessionId != null || row.stripePaymentIntentId != null)).map(row => ({
    ...row, stripeCheckoutSessionId: row.stripeCheckoutSessionId ?? null, stripePaymentIntentId: row.stripePaymentIntentId ?? null,
  }))
type LapsedWhere = { userId?: string; courseSlug: string; status: "pending"; createdAt: { gt: Date; lte: Date } }
const lapsedHolds = (rows: Purchase[], { userId, courseSlug, createdAt }: LapsedWhere) => rows.filter(row =>
  row.courseSlug === courseSlug && row.status === "pending" && row.stripeCheckoutSessionId && (!userId || userId === row.userId) &&
  row.createdAt > createdAt.gt && row.createdAt <= createdAt.lte)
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
  purchase: {
    findMany: async (input: { where: LapsedWhere } | Parameters<typeof linkedPurchases>[1]) => "createdAt" in input.where
      ? lapsedHolds(state.purchases, input.where)
      : linkedPurchases(state.purchases, input as Parameters<typeof linkedPurchases>[1]),
    updateMany: async ({ where, data }: { where: { id: string; status: string }; data: Row }) => {
      const rows = state.purchases.filter(row => row.id === where.id && row.status === where.status)
      rows.forEach(row => Object.assign(row, data))
      revision++
      return { count: rows.length }
    },
    count: async ({ where }: { where: InventoryWhere }) => select(state.purchases, where).length,
  },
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
        findMany: (input: Parameters<typeof linkedPurchases>[1]) => linkedPurchases(staged.purchases, input),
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
  const row: Purchase = { id: userId, userId, status, createdAt, courseSlug }
  state.purchases.push(row)
  return row
}
const lastStripeSpot = (userId = "stripe-student", status = "pending") => {
  for (let i = 0; i < 39; i++) seed("paid")
  const hold = seed(status, userId, at("20:50:00"))
  hold.stripeCheckoutSessionId = "cs_january"
  vi.setSystemTime(at("21:20:01"))
  return hold
}
const stripeHold = (userId: string, time: string, status = "pending") => {
  const hold = seed(status, userId, at(time))
  hold.stripeCheckoutSessionId = `cs_${userId}`
  return hold
}
const closedSession = async (id: string) => ({ id, metadata: { specialEventKey: event.key }, status: "expired", payment_status: "unpaid", payment_intent: null })
const session = { id: "cs_january", metadata: { specialEventKey: event.key } }

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv("STRIPE_SECRET_KEY", "mock-january-receipt")
  retrieve.mockReset().mockRejectedValue(new Error("Unexpected Stripe read"))
  expire.mockReset().mockRejectedValue(new Error("Unexpected Stripe expiry"))
  vi.useFakeTimers()
  vi.setSystemTime(at("20:45:00"))
  state = empty(); revision = 0; beforeCommit = undefined
  authorize.mockResolvedValue(staff)
  rateLimit.mockReturnValue({ ok: true })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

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
    expect(retrieve).not.toHaveBeenCalled()
  })

  it.each([["stripe-student", "pending", errors.soldOut], [student.id, "pending", errors.duplicate],
    ["stripe-student", "expired", errors.soldOut]])("protects the last spot paid just before expiry by %s (%s locally)", async (userId, status, message) => {
    lastStripeSpot(userId, status)
    retrieve.mockImplementationOnce(async () => {
      expect(db.$transaction).not.toHaveBeenCalled()
      return { ...session, status: "complete", payment_status: "paid", payment_intent: { status: "succeeded", created: at("21:19:59").getTime() / 1000 } }
    })
    await rejectWithoutChanges(409, message)
    expect(retrieve).toHaveBeenCalledOnce()
  })

  it.each(["unavailable", "open", "processing", "wrong event"])("keeps the last Stripe spot when payment is unresolved: %s", async kind => {
    lastStripeSpot()
    if (kind !== "unavailable") retrieve.mockResolvedValueOnce({ ...session, status: kind === "open" ? "open" : "expired", payment_status: "unpaid",
      metadata: kind === "wrong event" ? {} : session.metadata, payment_intent: kind === "processing" ? { status: "processing" } : null })
    await rejectWithoutChanges(409, errors.soldOut)
    expect(retrieve).toHaveBeenCalledOnce()
  })

  it("fills the last seat after Stripe confirms expiry without payment, ignoring August", async () => {
    lastStripeSpot()
    seed("pending", "august", at("20:50:00"), "special-salsa-calena-2026-08-30").stripeCheckoutSessionId = "cs_august"
    retrieve.mockResolvedValueOnce({ ...session, status: "expired", payment_status: "unpaid", payment_intent: null })
    await expectResponse(post(), 200, { ok: true })
    expect(retrieve.mock.calls.map(([id]) => id)).toEqual(["cs_january"])
    await expect(getSpecialClassAvailability(new Date(), event)).resolves.toEqual({ remaining: 0, soldOut: true })
  })

  it("rechecks new Stripe linkage on retry and discards a tentative receipt", async () => {
    const hold = lastStripeSpot()
    hold.stripeCheckoutSessionId = null
    const previous = structuredClone(state)
    beforeCommit = async () => { hold.stripeCheckoutSessionId = "cs_january"; revision++ }
    await expectResponse(post(), 409, { error: errors.soldOut })
    previous.purchases.at(-1)!.stripeCheckoutSessionId = "cs_january"
    expect(state).toEqual(previous)
    expect(db.$transaction).toHaveBeenCalledTimes(2)
    expect(retrieve).not.toHaveBeenCalled()
  })

  it("takes cash from a student whose own online checkout passed its 3 minutes", async () => {
    const hold = stripeHold(student.id, "20:42:00")
    const other = stripeHold("other-student", "20:42:00")
    expire.mockResolvedValueOnce({})
    retrieve.mockImplementation(closedSession)
    await expectResponse(post(), 200, { ok: true })
    expect(expire.mock.calls).toEqual([[hold.stripeCheckoutSessionId]])
    expect(state.purchases.map(({ userId, status }) => [userId, status])).toEqual([[student.id, "failed"], [other.userId, "pending"], [student.id, "paid"]])
  })

  it("takes cash after the student's card was declined online", async () => {
    stripeHold(student.id, "20:30:00")
    expire.mockResolvedValueOnce({})
    retrieve.mockImplementation(async (id: string) => ({ ...await closedSession(id),
      payment_intent: { id: "pi_declined", status: "requires_payment_method", amount_received: 0 } }))
    await expectResponse(post(), 200, { ok: true })
  })

  it("still finds the last spot when online buyers reserve while Stripe answers", async () => {
    for (let i = 0; i < 30; i++) seed("paid")
    stripeHold(student.id, "20:00:00", "failed")
    for (let i = 0; i < 8; i++) stripeHold(`abandoned_${i}`, "20:00:00", "failed")
    retrieve.mockImplementationOnce(async (id: string) => {
      stripeHold("new-buyer-1", "20:45:00"); stripeHold("new-buyer-2", "20:45:00")
      revision++
      return closedSession(id)
    }).mockImplementation(closedSession)
    await expectResponse(post(), 200, { ok: true })
  })

  it("does not close the student's online checkout during its 3 minutes", async () => {
    stripeHold(student.id, "20:42:00.001")
    await rejectWithoutChanges(409, errors.duplicate)
    expect(expire).not.toHaveBeenCalled()
  })

  it("frees one abandoned online spot when the class is full", async () => {
    for (let i = 0; i < 37; i++) seed("paid")
    stripeHold("oldest", "20:35:00")
    stripeHold("abandoned", "20:40:00")
    stripeHold("paying-now", "20:44:00")
    expire.mockResolvedValueOnce({})
    retrieve.mockImplementation(closedSession)
    await expectResponse(post(), 200, { ok: true })
    expect(expire.mock.calls).toEqual([["cs_oldest"]])
    expect(state.purchases.filter(row => ["paid", "pending"].includes(row.status))).toHaveLength(40)
  })

  it("keeps a full class full when the abandoned checkout was paid at the last moment", async () => {
    for (let i = 0; i < 39; i++) seed("paid")
    stripeHold("late-payer", "20:35:00")
    retrieve.mockResolvedValue({ id: "cs_late-payer", status: "complete", payment_status: "paid" })
    await rejectWithoutChanges(409, errors.soldOut)
    expect(expire).toHaveBeenCalledOnce()
  })

  it("does not depend on Stripe for other students while there is room", async () => {
    for (let i = 0; i < 30; i++) stripeHold(`abandoned_${i}`, "20:00:00", "failed")
    await expectResponse(post(), 200, { ok: true })
    expect(retrieve).not.toHaveBeenCalled()
  })

  it("checks many abandoned checkouts in small groups when they could fill the class", async () => {
    for (let i = 0; i < 90; i++) stripeHold(`abandoned_${i}`, "20:00:00", "failed")
    let open = 0, most = 0
    retrieve.mockImplementation(async (id: string) => {
      most = Math.max(most, ++open)
      await Promise.resolve()
      open--
      return closedSession(id)
    })
    await expectResponse(post(), 200, { ok: true })
    expect(retrieve).toHaveBeenCalledTimes(90)
    expect(most).toBeLessThanOrEqual(20)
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
