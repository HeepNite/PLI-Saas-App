import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { send, prisma } = vi.hoisted(() => ({ send: vi.fn(), prisma: { bookingEmailNotification: { findMany: vi.fn() } } }))
vi.mock("@/lib/booking-email/transport", () => ({ sendBookingConfirmation: send }))
vi.mock("@/lib/prisma", () => ({ prisma }))
import { dispatchBookingEmails, type DispatchDB } from "@/lib/booking-email/dispatcher"
import { GET } from "@/app/api/internal/booking-email/dispatch/route"

const keys = ["BOOKING_EMAIL_ENABLED", "BOOKING_EMAIL_SMTP_PASSWORD", "CRON_SECRET"] as const
const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
const now = new Date("2026-11-08T12:00:00Z")
type Job = {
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
beforeEach(() => {
  process.env.BOOKING_EMAIL_ENABLED = "true"
  process.env.BOOKING_EMAIL_SMTP_PASSWORD = "test-secret"
  process.env.CRON_SECRET = "test-cron-secret"
  send.mockReset().mockResolvedValue(undefined)
  prisma.bookingEmailNotification.findMany.mockReset()
})
afterEach(() => {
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
    expect(send).not.toHaveBeenCalled()
  })
  it("allows an authenticated recovery invocation with an empty queue", async () => {
    prisma.bookingEmailNotification.findMany.mockResolvedValue([])
    const response = await GET(request("Bearer test-cron-secret"))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ claimed: 0 })
    expect(prisma.bookingEmailNotification.findMany).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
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
    expect(prisma.bookingEmailNotification.findMany).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })
})
