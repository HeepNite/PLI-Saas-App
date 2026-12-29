import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { send, prisma } = vi.hoisted(() => ({
  send: vi.fn(),
  prisma: {
    bookingEmailNotification: { findMany: vi.fn(), upsert: vi.fn(), updateMany: vi.fn() },
    attendance: { updateMany: vi.fn() },
    $queryRaw: vi.fn(),
  },
}))
vi.mock("@/lib/booking-email/transport", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/booking-email/transport")>(), sendBookingConfirmation: send,
}))
vi.mock("@/lib/prisma", () => ({ prisma }))
import { dispatchBookingEmails, type DispatchDB } from "@/lib/booking-email/dispatcher"
import { GET } from "@/app/api/internal/booking-email/dispatch/route"

const keys = ["BOOKING_EMAIL_ENABLED", "BOOKING_EMAIL_SMTP_PASSWORD", "CRON_SECRET"] as const
const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
const now = new Date("2026-11-08T12:00:00Z")
type Job = { recipientName?: string;
  id: string; recipient: string; courseTitle: string; startsAt: Date; durationMinutes: number | null
  status: string; attempts: number; nextAttemptAt: Date; leaseUntil: Date | null; leaseToken: string | null
  sentAt: Date | null; lastErrorCode: string | null
}
function fakeDB(initial: Job[]) {
  const jobs = initial
  let reads = 0
  let writes = 0
  const matches = (job: Job, where: Record<string, unknown>): boolean => {
    for (const [key, value] of Object.entries(where)) {
      if (key === "OR") { if (!(value as Record<string, unknown>[]).some((branch) => matches(job, branch))) return false }
      else if (value && typeof value === "object" && !(value instanceof Date)) {
        const filter = value as Record<string, number | Date>
        if ("lt" in filter && !((job[key as keyof Job] as Date | number) < filter.lt)) return false
        if ("lte" in filter && !(job[key as keyof Job] instanceof Date && (job[key as keyof Job] as Date) <= filter.lte)) return false
        if ("gte" in filter && !(typeof job[key as keyof Job] === "number" && (job[key as keyof Job] as number) >= (filter.gte as number))) return false
      } else if (job[key as keyof Job] !== value) return false
    }
    return true
  }
  const db = { bookingEmailNotification: {
    findMany: async ({ where, take }: { where: Record<string, unknown>; take: number }) => {
      reads++
      return jobs.filter((job) => matches(job, where)).slice(0, take).map((job) => ({ ...job }))
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      writes++
      const job = jobs.find((candidate) => matches(candidate, where))
      if (!job) return { count: 0 }
      for (const [key, value] of Object.entries(data)) {
        if (key === "attempts" && value && typeof value === "object") job.attempts += (value as { increment: number }).increment
        else (job as unknown as Record<string, unknown>)[key] = value
      }
      return { count: 1 }
    },
  } }
  return { db: db as unknown as DispatchDB, jobs, get reads() { return reads }, get writes() { return writes } }
}
const job = (id = "outbox-1"): Job => ({
  id, recipient: "student@example.com", courseTitle: "Bachata", startsAt: now,
  durationMinutes: 60, status: "PENDING", attempts: 0, nextAttemptAt: now,
  leaseUntil: null, leaseToken: null, sentAt: null, lastErrorCode: null,
})
const paidSnapshot = (recipient: string) => ({ purchaseId: `purchase:${recipient}`, bookingEmailIntent: {
  kind: "public_paid_booking", recipient, courseTitle: "Bachata", startsAt: now.toISOString(), durationMinutes: 60,
} })

function mockOutbox(initial: Job[] = []) {
  const state = fakeDB(initial)
  prisma.bookingEmailNotification.findMany.mockImplementation(state.db.bookingEmailNotification.findMany)
  prisma.bookingEmailNotification.updateMany.mockImplementation(state.db.bookingEmailNotification.updateMany)
  return { state, save(create: Pick<Job, "recipient" | "courseTitle" | "startsAt" | "durationMinutes"> & { dedupeKey: string }) {
    if (!state.jobs.some(({ id }) => id === create.dedupeKey)) {
      state.jobs.push({ ...job(create.dedupeKey), ...create, nextAttemptAt: new Date(0) })
    }
  } }
}

function gate() {
  let open!: () => void
  const waiting = new Promise<void>((resolve) => { open = resolve })
  return { waiting, open }
}

beforeEach(() => {
  process.env.BOOKING_EMAIL_ENABLED = "true"
  process.env.BOOKING_EMAIL_SMTP_PASSWORD = "test-secret"
  process.env.CRON_SECRET = "test-cron-secret"
  send.mockReset().mockResolvedValue(undefined)
  prisma.bookingEmailNotification.findMany.mockReset()
  prisma.$queryRaw.mockReset().mockResolvedValue([])
  prisma.attendance.updateMany.mockReset()
  prisma.bookingEmailNotification.upsert.mockReset()
  prisma.bookingEmailNotification.updateMany.mockReset()
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const key of keys) {
    if (original[key] === undefined) delete process.env[key]
    else process.env[key] = original[key]
  }
})

describe("bounded dispatcher", () => {
  it("does not claim or acknowledge if sender is disabled or misconfigured", async () => {
    const state = fakeDB([job()])
    delete process.env.BOOKING_EMAIL_ENABLED
    expect(await dispatchBookingEmails(state.db, now)).toEqual({ claimed: 0 })
    expect(state.reads).toBe(0)
    expect(state.writes).toBe(0)
    process.env.BOOKING_EMAIL_ENABLED = "true"
    delete process.env.BOOKING_EMAIL_SMTP_PASSWORD
    await expect(dispatchBookingEmails(state.db, now)).rejects.toMatchObject({ code: "CONFIGURATION" })
    expect(state.reads).toBe(0)
    expect(state.writes).toBe(0)
    expect(send).not.toHaveBeenCalled()
    expect(state.jobs).toEqual([job()])
    process.env.BOOKING_EMAIL_SMTP_PASSWORD = "test-secret"
    expect(await dispatchBookingEmails(state.db, now)).toEqual({ claimed: 1 })
    expect(send).toHaveBeenCalledExactlyOnceWith({
      id: "outbox-1", recipient: "student@example.com", courseTitle: "Bachata", startsAt: now, durationMinutes: 60,
    })
    expect(state.jobs[0]).toMatchObject({ status: "SENT", attempts: 1 })
  })

  it("passes the stored first name to the sender", async () => {
    const state = fakeDB([{ ...job(), recipientName: "Ana" }])
    await dispatchBookingEmails(state.db, now)
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ recipientName: "Ana" }))
  })

  it("sends one email with every class still booked in an assigned group", async () => {
    const state = fakeDB([{ ...job(), dedupeKey: "assignment:group-1" } as Job])
    const later = new Date("2026-11-15T12:00:00Z")
    const findMany = vi.fn().mockResolvedValue([{ session: { startsAt: now } }, { session: { startsAt: later } }])
    await dispatchBookingEmails({ ...state.db, attendance: { findMany } } as unknown as DispatchDB, now)
    expect(findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { status: "scheduled", metadata: { path: ["assignmentId"], equals: "group-1" } },
    }))
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ classDates: [now, later] }))
    expect(state.jobs[0]).toMatchObject({ status: "SENT", attempts: 1 })
  })

  it("claims at most two concurrently and only the winning owner sends and acknowledges", async () => {
    const state = fakeDB([job(), job("outbox-2"), job("outbox-3")])
    await Promise.all([dispatchBookingEmails(state.db, now), dispatchBookingEmails(state.db, now)])
    expect(send).toHaveBeenCalledTimes(2)
    expect(state.jobs.filter((item) => item.status === "SENT")).toHaveLength(2)
    expect(state.jobs.map((item) => item.attempts)).toEqual([1, 1, 0])
  })

  it("reclaims expired processing, prevents stale owner acknowledgement, and fails expired max-attempt leases", async () => {
    const expired = { ...job(), status: "PROCESSING", attempts: 1, leaseToken: "old", leaseUntil: new Date(now.getTime() - 1) }
    const exhausted = { ...job("max"), status: "PROCESSING", attempts: 5, leaseToken: "old", leaseUntil: new Date(now.getTime() - 1) }
    const state = fakeDB([expired, exhausted])
    send.mockImplementationOnce(async () => {
      expect(state.jobs[0].leaseToken).not.toBe("old")
      const stale = await state.db.bookingEmailNotification.updateMany({
        where: { id: expired.id, status: "PROCESSING", leaseToken: "old" }, data: { status: "SENT" },
      })
      expect(stale.count).toBe(0)
    })
    await dispatchBookingEmails(state.db, now)
    expect(state.jobs[0]).toMatchObject({ status: "SENT", attempts: 2, leaseToken: null })
    expect(state.jobs[1]).toMatchObject({ status: "FAILED", attempts: 5 })
  })

  it("persists sanitized failures and exponential backoff; fifth failure is terminal", async () => {
    const state = fakeDB([job()])
    send.mockRejectedValue(new Error("private SMTP student@example.com"))
    for (let attempt = 1; attempt <= 5; attempt++) {
      const at = new Date(now.getTime() + (attempt - 1) * 3600_000)
      await dispatchBookingEmails(state.db, at)
      expect(state.jobs[0].attempts).toBe(attempt)
      expect(state.jobs[0].lastErrorCode).toBe("DELIVERY_FAILED")
      expect(state.jobs[0].status).toBe(attempt === 5 ? "FAILED" : "PENDING")
      if (attempt < 5) expect(state.jobs[0].nextAttemptAt.getTime() - at.getTime()).toBe(60_000 * 2 ** (attempt - 1))
    }
    expect(send).toHaveBeenCalledTimes(5)
  })
})

describe("internal recovery route", () => {
  const request = (authorization?: string) => new Request("http://localhost/api/internal/booking-email/dispatch", {
    headers: authorization ? { authorization } : {},
  })
  async function invoke(body: object, status = 200) {
    const response = await GET(request("Bearer test-cron-secret"))
    expect(response.status).toBe(status)
    expect(await response.json()).toEqual(body)
  }

  function mockIntents(rows: [string, Record<string, unknown>][]) {
    const pending = new Map(rows)
    // Model the two ranked lanes in memory; recovery-order.test.ts checks the SQL sent to Prisma.
    prisma.$queryRaw.mockImplementation(async () => {
      const eligible = [...pending].filter(([, metadata]) => metadata.bookingEmailIntent != null)
        .map(([id, metadata]) => ({ id, metadata })).sort((a, b) => a.id.localeCompare(b.id))
      const fresh = eligible.filter(({ metadata }) => typeof metadata.bookingEmailLastAttemptAt !== "number")
      const retries = eligible.flatMap((row) => typeof row.metadata.bookingEmailLastAttemptAt === "number"
        ? [{ ...row, attemptedAt: row.metadata.bookingEmailLastAttemptAt }] : [])
        .sort((a, b) => a.attemptedAt - b.attemptedAt || a.id.localeCompare(b.id))
      const selected: typeof eligible = []
      for (let rank = 0; selected.length < 20 && (rank < fresh.length || rank < retries.length); rank++) {
        if (fresh[rank]) selected.push(fresh[rank])
        if (retries[rank] && selected.length < 20) selected.push(retries[rank])
      }
      return selected.map(({ id, metadata }) => ({ id, metadata }))
    })
    prisma.attendance.updateMany.mockImplementation(async ({ where, data }) => {
      if (JSON.stringify(pending.get(where.id)) !== JSON.stringify(where.metadata.equals)) return { count: 0 }
      pending.set(where.id, data.metadata)
      return { count: 1 }
    })
    return pending
  }

  it("rejects absent and mismatched secrets before config or database work", async () => {
    delete process.env.BOOKING_EMAIL_SMTP_PASSWORD
    process.env.CRON_SECRET = ""
    const unset = await GET(request("Bearer test-cron-secret"))
    expect(unset.status).toBe(401)
    expect(await unset.json()).toEqual({ error: "unauthorized" })
    process.env.CRON_SECRET = "test-cron-secret"
    for (const authorization of [undefined, "Bearer wrong"]) {
      const rejected = await GET(request(authorization))
      expect(rejected.status).toBe(401)
      expect(await rejected.json()).toEqual({ error: "unauthorized" })
    }
    expect(prisma.bookingEmailNotification.findMany).not.toHaveBeenCalled()
    expect(prisma.$queryRaw).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })
  it("allows an authenticated recovery invocation with an empty queue", async () => {
    prisma.bookingEmailNotification.findMany.mockResolvedValue([])
    const response = await GET(request("Bearer test-cron-secret"))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ claimed: 0 })
    expect(prisma.bookingEmailNotification.findMany).toHaveBeenCalledOnce()
    expect(prisma.$queryRaw).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
  })

  it("advances the healthy 21st intent on the next daily sweep and recovers it only once", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const metadata = { source: "public_booking_package", bookingEmailIntent: {
      recipient: "owner@example.com", courseTitle: "Bachata", startsAt: "2026-10-06T01:10:00.000Z", durationMinutes: 60,
    } }
    const blockers = Array.from({ length: 20 }, (_, i): [string, typeof metadata] => [`failure-${String(i).padStart(2, "0")}`, metadata])
    const pending = mockIntents([...blockers, ["healthy", metadata]])
    const upsert = prisma.bookingEmailNotification.upsert
    upsert.mockImplementation(async ({ where }) => {
      if (where.dedupeKey !== "attendance:healthy") throw new Error("private enqueue failure")
    })
    prisma.bookingEmailNotification.findMany.mockResolvedValue([])
    const clock = vi.spyOn(Date, "now").mockReturnValue(now.getTime())
    const attemptedKeys = () => upsert.mock.calls.map(([{ where }]) => where.dedupeKey)
    const failedKeys = blockers.map(([id]) => `attendance:${id}`)
    await invoke({ claimed: 0 })
    expect(attemptedKeys()).toEqual(failedKeys)
    expect(pending.get("healthy")).toEqual(metadata)
    clock.mockReturnValue(now.getTime() + 1_000)
    await invoke({ claimed: 0 })
    expect(attemptedKeys().slice(20)).toEqual(["attendance:healthy", ...failedKeys.slice(0, 19)])
    expect(pending.get("healthy")).toEqual({ source: metadata.source })
    for (const [index, [id]] of blockers.entries()) expect(pending.get(id)).toEqual({
      ...metadata, bookingEmailLastAttemptAt: now.getTime() + (index === 19 ? 0 : 1_000),
    })
    clock.mockReturnValue(now.getTime() + 2_000)
    await invoke({ claimed: 0 })
    expect(attemptedKeys().slice(40)).toEqual([failedKeys[19], ...failedKeys.slice(0, 19)])
    expect(upsert.mock.calls.filter(([{ where }]) => where.dedupeKey === "attendance:healthy")).toEqual([
      [expect.objectContaining({ create: expect.objectContaining({ recipient: "owner@example.com" }) })],
    ])
  })

  it("sends healthy jobs despite one paid enqueue failure and recovers that intent once on resume", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {})
    const metadata = { purchaseId: "purchase_1", bookingEmailIntent: { kind: "public_paid_booking",
      recipient: "original@example.com", courseTitle: "Bachata", startsAt: now.toISOString(), durationMinutes: 60 } }
    const pending = mockIntents([["attendance_1", metadata], ["attendance_2", { ...metadata, purchaseId: "purchase_2",
      bookingEmailIntent: { ...metadata.bookingEmailIntent, recipient: "next@example.com" } }]])
    const alreadyQueued = { ...job("previous-job"), nextAttemptAt: new Date(0) }
    const { state, save } = mockOutbox([alreadyQueued])
    prisma.bookingEmailNotification.upsert.mockRejectedValueOnce(new Error("private outbox error"))
      .mockImplementation(async ({ create }) => save(create))
    await invoke({ claimed: 2 })
    expect(log).toHaveBeenCalledExactlyOnceWith("booking_email_intent_recovery_failed")
    const marked = { ...metadata, bookingEmailLastAttemptAt: expect.any(Number) }
    const remaining = { purchaseId: "purchase_2" }
    expect([...pending]).toEqual([["attendance_1", marked], ["attendance_2", remaining]])
    expect(alreadyQueued).toMatchObject({ status: "SENT", attempts: 1 })
    expect(send.mock.calls.map(([message]) => message.recipient)).toEqual(["student@example.com", "next@example.com"])
    const counts = [state.reads, state.writes]
    process.env.BOOKING_EMAIL_ENABLED = "false"
    await invoke({ status: "disabled" })
    expect([...pending]).toEqual([["attendance_1", marked], ["attendance_2", remaining]])
    expect([state.reads, state.writes]).toEqual(counts)
    expect(prisma.$queryRaw).toHaveBeenCalledOnce()
    expect(prisma.attendance.updateMany).toHaveBeenCalledTimes(2)
    expect(prisma.bookingEmailNotification.upsert).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenCalledTimes(2)
    process.env.BOOKING_EMAIL_ENABLED = "true"
    await invoke({ claimed: 1 })
    await invoke({ claimed: 0 })
    expect([...pending]).toEqual([["attendance_1", { purchaseId: "purchase_1" }], ["attendance_2", remaining]])
    expect(state.jobs).toMatchObject([
      { status: "SENT", attempts: 1, recipient: "student@example.com" },
      { status: "SENT", attempts: 1, recipient: "next@example.com" },
      { status: "SENT", attempts: 1, recipient: "original@example.com" },
    ])
    expect(prisma.bookingEmailNotification.upsert).toHaveBeenCalledTimes(3)
    expect(send).toHaveBeenCalledTimes(3)
    expect(send).toHaveBeenNthCalledWith(3, { id: "attendance:attendance_1", recipient: "original@example.com", courseTitle: "Bachata", startsAt: now, durationMinutes: 60 })
  })

  it("alternates fresh work and the oldest retries across three sweeps with 25 initial retries", async () => {
    const original = paidSnapshot("retry-original@example.com")
    const retryIds = Array.from({ length: 25 }, (_, i) => `retry-${String(i).padStart(2, "0")}`)
    const pending = mockIntents(retryIds.map((id, i): [string, Record<string, unknown>] => [id, {
      ...original, bookingEmailLastAttemptAt: now.getTime() - (i < 5 ? 1 : i < 15 ? 2 : 3),
    }]).reverse())
    const { state, save } = mockOutbox()
    const clock = vi.spyOn(Date, "now")
    const log = vi.spyOn(console, "warn").mockImplementation(() => {})
    const healthy = retryIds[4]
    const upsert = prisma.bookingEmailNotification.upsert.mockImplementation(async ({ where, create }) => {
      if (where.dedupeKey.startsWith("attendance:retry-") && where.dedupeKey !== `attendance:${healthy}`) {
        throw new Error("private permanent failure")
      }
      save(create)
    })
    const retryOrder = [retryIds.slice(15), retryIds.slice(5, 15), [...retryIds.slice(0, 5), ...retryIds.slice(15, 20)]]
    const freshBacklog: string[] = []
    for (const [pass, retries] of retryOrder.entries()) {
      const attemptedAt = now.getTime() + pass * 1_000
      clock.mockReturnValue(attemptedAt)
      const newIds = Array.from({ length: 20 }, (_, i) => `fresh-${pass}-${String(i).padStart(2, "0")}`)
      freshBacklog.push(...newIds)
      for (const id of [...newIds].reverse()) pending.set(id, paidSnapshot(`${id}@example.com`))
      upsert.mockClear()
      await invoke({ claimed: 2 })
      const fresh = freshBacklog.splice(0, 10)
      expect(upsert.mock.calls.map(([{ where }]) => where.dedupeKey)).toEqual(
        retries.flatMap((id, i) => [`attendance:${fresh[i]}`, `attendance:${id}`]),
      )
      for (const id of fresh) expect(pending.get(id)).toEqual({ purchaseId: `purchase:${id}@example.com` })
      for (const id of retries) expect(pending.get(id)).toEqual(id === healthy ? { purchaseId: original.purchaseId }
        : { ...original, bookingEmailLastAttemptAt: attemptedAt })
    }
    expect(state.jobs).toHaveLength(31)
    expect(state.jobs.filter(({ id }) => id === `attendance:${healthy}`)).toEqual([
      expect.objectContaining({ recipient: "retry-original@example.com", courseTitle: "Bachata", startsAt: now, durationMinutes: 60 }),
    ])
    expect(log.mock.calls).toEqual(Array.from({ length: 29 }, () => ["booking_email_intent_recovery_failed"]))
  })

  it("preserves concurrent metadata on a lost cleanup CAS, then clears only the snapshot and retry marker", async () => {
    const original = { ...paidSnapshot("original@example.com"), bookingEmailLastAttemptAt: now.getTime(), note: "before" }
    const edited = { ...original, note: "concurrent" }
    const pending = mockIntents([["edit", original]])
    const { state, save } = mockOutbox()
    const upsert = prisma.bookingEmailNotification.upsert.mockImplementationOnce(async ({ create }) => {
      save(create)
      pending.set("edit", edited)
    }).mockImplementation(async ({ create }) => save(create))

    await invoke({ claimed: 1 })
    expect(pending.get("edit")).toEqual(edited)
    await invoke({ claimed: 0 })
    expect(pending.get("edit")).toEqual({ purchaseId: original.purchaseId, note: "concurrent" })
    expect(prisma.attendance.updateMany.mock.calls.map(([{ where }]) => where)).toEqual([
      { id: "edit", metadata: { equals: original } },
      { id: "edit", metadata: { equals: edited } },
    ])
    expect(upsert.mock.calls[0]).toEqual(upsert.mock.calls[1])
    expect(upsert).toHaveBeenCalledTimes(2)
    expect(state.jobs).toMatchObject([{ id: "attendance:edit", status: "SENT", attempts: 1 }])
    expect(send).toHaveBeenCalledExactlyOnceWith({ id: "attendance:edit", recipient: "original@example.com",
      courseTitle: "Bachata", startsAt: now, durationMinutes: 60 })
  })

  it.each(["succeeds", "fails"])("does not recreate an intent or duplicate a job when a stale sweep %s", async (outcome) => {
    const original = { ...paidSnapshot("original@example.com"), note: "preserve" }
    const pending = mockIntents([["overlap", original]])
    const { state, save } = mockOutbox()
    const log = vi.spyOn(console, "warn").mockImplementation(() => {})
    const reachedUpsert = gate()
    const release = gate()
    const upsert = prisma.bookingEmailNotification.upsert.mockImplementationOnce(async ({ create }) => {
      reachedUpsert.open()
      await release.waiting
      if (outcome === "fails") throw new Error("private outbox failure")
      save(create)
    }).mockImplementation(async ({ create }) => save(create))

    const stale = invoke({ claimed: 0 })
    try {
      await Promise.race([reachedUpsert.waiting, stale.then(() => { throw new Error("sweep did not reach the blocked upsert") })])
      await invoke({ claimed: 1 })
    } finally {
      release.open()
      await stale
    }
    const remaining = { purchaseId: original.purchaseId, note: "preserve" }
    const where = { id: "overlap", metadata: { equals: original } }
    expect(prisma.attendance.updateMany.mock.calls).toEqual([
      [{ where, data: { metadata: remaining } }],
      [{ where, data: { metadata: outcome === "fails" ? { ...original, bookingEmailLastAttemptAt: expect.any(Number) } : remaining } }],
    ])
    expect(upsert.mock.calls.map(([args]) => args.where.dedupeKey)).toEqual(["attendance:overlap", "attendance:overlap"])
    expect(pending.get("overlap")).toEqual(remaining)
    expect(state.jobs).toMatchObject([{ id: "attendance:overlap", status: "SENT", attempts: 1 }])
    expect(send).toHaveBeenCalledExactlyOnceWith({ id: "attendance:overlap", recipient: "original@example.com",
      courseTitle: "Bachata", startsAt: now, durationMinutes: 60 })
    expect(log.mock.calls).toEqual(outcome === "fails" ? [["booking_email_intent_recovery_failed"]] : [])
  })

  it("sends a queued job but returns sanitized 503 when the recovery read fails", async () => {
    prisma.bookingEmailNotification.findMany.mockResolvedValueOnce([job()])
    prisma.bookingEmailNotification.updateMany.mockResolvedValue({ count: 1 })
    prisma.$queryRaw.mockRejectedValueOnce(new Error("private storage error"))
    await invoke({ error: "unavailable" }, 503)
    expect(prisma.attendance.updateMany).not.toHaveBeenCalled()
    expect(prisma.bookingEmailNotification.upsert).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "outbox-1", recipient: "student@example.com" }))
    expect(prisma.bookingEmailNotification.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "SENT" }) }))
  })

  it("returns disabled with no database call, and sanitized 503 on enabled missing config", async () => {
    delete process.env.BOOKING_EMAIL_ENABLED
    const off = await GET(request("Bearer test-cron-secret"))
    expect(off.status).toBe(200)
    expect(await off.json()).toEqual({ status: "disabled" })
    process.env.BOOKING_EMAIL_ENABLED = "true"
    delete process.env.BOOKING_EMAIL_SMTP_PASSWORD
    const missing = await GET(request("Bearer test-cron-secret"))
    expect(missing.status).toBe(503)
    expect(await missing.json()).toEqual({ error: "unavailable" })
    expect(prisma.$queryRaw).not.toHaveBeenCalled()
    expect(prisma.bookingEmailNotification.findMany).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })
})
