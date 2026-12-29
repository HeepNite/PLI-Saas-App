import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { after, dispatch } = vi.hoisted(() => ({
  after: vi.fn<(callback: () => Promise<void>) => void>(),
  dispatch: vi.fn(),
}))
vi.mock("next/server", async (importOriginal) => ({ ...await importOriginal<typeof import("next/server")>(), after }))
vi.mock("@/lib/booking-email/dispatcher", () => ({ dispatchBookingEmails: dispatch }))

import {
  recoverPaidBookingEmail, recoverPendingPackageBookingEmails, scheduleBookingEmailDispatch,
} from "@/lib/booking-email/booking-hooks"
import { snapshotPaidBookingEmail } from "@/lib/booking-email/paid-booking"

const snapshot = { recipient: "owner@example.com", courseTitle: "Bachata", startsAt: "2026-10-06T01:10:00.000Z", durationMinutes: 60 }
const metadata = { source: "public_booking_package", other: "first", bookingEmailIntent: snapshot }

function fakeAttendance(initial: object = metadata) {
  let stored: Record<string, unknown> = { ...initial }
  const read = async () => stored.bookingEmailIntent ? [{ id: "a1", metadata: stored }] : []
  const db = {
    $queryRaw: vi.fn(read),
    attendance: {
      findMany: vi.fn(read),
      updateMany: vi.fn(async ({ where, data }: {
        where: { id: string; metadata: { equals: object } }; data: { metadata: Record<string, unknown> }
      }) => {
        if (where.id !== "a1" || JSON.stringify(where.metadata.equals) !== JSON.stringify(stored)) return { count: 0 }
        stored = data.metadata
        return { count: 1 }
      }),
    },
    bookingEmailNotification: { upsert: vi.fn() },
  }
  return { db, get stored() { return stored }, changeMetadata: (next: object) => { stored = { ...next } } }
}

beforeEach(() => {
  after.mockReset()
  dispatch.mockReset()
  vi.stubEnv("BOOKING_EMAIL_ENABLED", "true")
  vi.stubEnv("BOOKING_EMAIL_SMTP_PASSWORD", "mock-password")
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("durable booking email intents", () => {
  it("retries a failed package enqueue using the stored snapshot and only clears matching metadata", async () => {
    const initial = { ...metadata, bookingEmailLastAttemptAt: 123 }
    const state = fakeAttendance(initial)
    const { db } = state
    const error = new Error("notification table")
    db.bookingEmailNotification.upsert.mockRejectedValueOnce(error)
    await expect(recoverPendingPackageBookingEmails(db as never, "a1")).rejects.toBe(error)
    expect(state.stored).toEqual(initial)
    expect(db.attendance.updateMany).not.toHaveBeenCalled()
    expect(db.attendance.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: expect.objectContaining({ id: "a1", status: "scheduled", metadata: { path: ["source"], equals: "public_booking_package" } }),
    }))

    const edited = { ...initial, other: "concurrent" }
    db.attendance.updateMany.mockImplementationOnce(async () => {
      state.changeMetadata(edited)
      return { count: 0 }
    })
    await recoverPendingPackageBookingEmails(db as never, "a1")
    expect(state.stored).toEqual(edited)
    await recoverPendingPackageBookingEmails(db as never, "a1")
    expect(db.bookingEmailNotification.upsert).toHaveBeenCalledTimes(3)
    expect(db.bookingEmailNotification.upsert).toHaveBeenLastCalledWith({
      where: { dedupeKey: "attendance:a1" },
      create: { ...snapshot, dedupeKey: "attendance:a1", startsAt: new Date(snapshot.startsAt) },
      update: {},
    })
    expect(db.attendance.updateMany).toHaveBeenLastCalledWith({
      where: { id: "a1", metadata: { equals: edited } },
      data: { metadata: { source: "public_booking_package", other: "concurrent" } },
    })
    expect(state.stored).toEqual({ source: "public_booking_package", other: "concurrent" })
    expect(db.$queryRaw).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("fails fast on direct paid repair, then enqueues the persisted snapshot and clears only recovery metadata", async () => {
    const remaining = { purchaseId: "purchase_1", other: "preserve" }
    const initial = { ...remaining, bookingEmailLastAttemptAt: 123, bookingEmailIntent: { ...snapshot, kind: "public_paid_booking" } }
    const state = fakeAttendance(initial)
    const { db } = state
    const repair = () => recoverPaidBookingEmail(db as never, { id: "a1", metadata: state.stored as typeof initial })
    const failure = new Error("outbox unavailable")
    const log = vi.spyOn(console, "warn").mockImplementation(() => {})
    db.bookingEmailNotification.upsert.mockRejectedValueOnce(failure)
    await expect(repair()).rejects.toBe(failure)
    expect(state.stored).toEqual(initial)
    expect(db.attendance.updateMany).not.toHaveBeenCalled()

    await expect(repair()).resolves.toBe(true)
    await expect(repair()).resolves.toBe(false)
    expect(state.stored).toEqual(remaining)
    expect(db.bookingEmailNotification.upsert).toHaveBeenCalledTimes(2)
    expect(db.bookingEmailNotification.upsert).toHaveBeenLastCalledWith({
      where: { dedupeKey: "attendance:a1" },
      create: { ...snapshot, dedupeKey: "attendance:a1", startsAt: new Date(snapshot.startsAt) },
      update: {},
    })
    expect(db.attendance.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "a1", metadata: { equals: initial } }, data: { metadata: remaining },
    })
    expect(db.attendance.findMany).not.toHaveBeenCalled()
    expect(db.$queryRaw).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })

  it("queues one email for a group of assigned classes under the group's own key", async () => {
    const intent = { ...snapshot, kind: "public_paid_booking", assignmentId: "group-1" }
    const { db } = fakeAttendance({ source: "package_assignment", bookingEmailIntent: intent })
    await recoverPaidBookingEmail(db as never, { id: "a1", metadata: { source: "package_assignment", bookingEmailIntent: intent } })
    expect(db.bookingEmailNotification.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { dedupeKey: "assignment:group-1" },
    }))
  })

  it("clears an invalid package snapshot without queuing mail, and direct paid repair ignores a package row", async () => {
    const initial = { ...metadata, bookingEmailLastAttemptAt: 123,
      bookingEmailIntent: { ...snapshot, recipient: "placeholder@placeholder.pli.local" } }
    const state = fakeAttendance(initial)
    const { db } = state
    expect(await recoverPaidBookingEmail(db as never, { id: "a1", metadata: initial })).toBe(false)
    expect(db.attendance.updateMany).not.toHaveBeenCalled()
    expect(state.stored).toEqual(initial)
    await recoverPendingPackageBookingEmails(db as never)
    expect(state.stored).toEqual({ source: "public_booking_package", other: "first" })
    expect(db.bookingEmailNotification.upsert).not.toHaveBeenCalled()
  })

  it("takes a validated paid snapshot without keeping a reference to mutable session details", () => {
    const session = { title: snapshot.courseTitle, startsAt: new Date(snapshot.startsAt), durationMinutes: null }
    const intent = snapshotPaidBookingEmail(snapshot.recipient, session)
    expect(snapshotPaidBookingEmail(snapshot.recipient, session, "Ana Ruiz")).toMatchObject({ recipientName: "Ana" })
    expect(snapshotPaidBookingEmail(snapshot.recipient, session, "+1 201 555 0100")).not.toHaveProperty("recipientName")
    session.startsAt.setTime(0)
    session.title = "Changed"
    expect(intent).toEqual({ ...snapshot, kind: "public_paid_booking", durationMinutes: null })
    expect(snapshotPaidBookingEmail("placeholder@placeholder.pli.local", session)).toBeUndefined()
    expect(snapshotPaidBookingEmail(snapshot.recipient, { ...session, title: null })).toBeUndefined()
    expect(snapshotPaidBookingEmail(snapshot.recipient, { ...session, startsAt: new Date(NaN) })).toBeUndefined()
  })
})

describe("post-response booking mail", () => {
  it("does not snapshot, recover, or schedule while disabled", async () => {
    vi.stubEnv("BOOKING_EMAIL_ENABLED", "false")
    const { db } = fakeAttendance()
    expect(snapshotPaidBookingEmail(snapshot.recipient, {
      title: snapshot.courseTitle, startsAt: new Date(snapshot.startsAt), durationMinutes: 60,
    })).toBeUndefined()
    await recoverPendingPackageBookingEmails(db as never)
    scheduleBookingEmailDispatch(db as never)
    expect(after).not.toHaveBeenCalled()
    expect(db.$queryRaw).not.toHaveBeenCalled()
    expect(db.attendance.findMany).not.toHaveBeenCalled()
    expect(db.attendance.updateMany).not.toHaveBeenCalled()
    expect(db.bookingEmailNotification.upsert).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it.each(["dispatch", "recovery"] as const)("dispatches after response and sanitizes %s failures", async (failure) => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { db } = fakeAttendance()
    vi.stubEnv("BOOKING_EMAIL_SMTP_PASSWORD", undefined)
    expect(() => scheduleBookingEmailDispatch(db as never)).not.toThrow()
    expect(after).not.toHaveBeenCalled()

    vi.stubEnv("BOOKING_EMAIL_SMTP_PASSWORD", "mock-password")
    after.mockImplementationOnce(() => { throw new Error("private-registration") })
    expect(() => scheduleBookingEmailDispatch(db as never)).not.toThrow()
    if (failure === "recovery") db.$queryRaw.mockRejectedValueOnce(new Error("private-query"))
    else dispatch.mockRejectedValueOnce(new Error("private-smtp"))
    scheduleBookingEmailDispatch(db as never)
    expect(after).toHaveBeenCalledTimes(2)
    expect(db.$queryRaw).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()

    await expect(after.mock.calls[1][0]()).resolves.toBeUndefined()
    expect(db.$queryRaw).toHaveBeenCalledOnce()
    if (failure === "recovery") {
      expect(db.attendance.updateMany).not.toHaveBeenCalled()
      expect(db.bookingEmailNotification.upsert).not.toHaveBeenCalled()
    }
    expect(failure === "recovery" ? db.$queryRaw : db.attendance.updateMany).toHaveBeenCalledBefore(dispatch)
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(db)
    expect(log.mock.calls).toEqual([
      ["booking_email_dispatch_registration_failed"],
      ["booking_email_dispatch_registration_failed"],
      ["booking_email_dispatch_failed"],
    ])
  })
})
