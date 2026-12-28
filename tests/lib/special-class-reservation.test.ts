import { beforeEach, describe, expect, it, vi } from "vitest"
import { admitSpecialClassReservation, findLapsedSeatHolds, getSpecialClassAvailability } from "@/lib/checkout/special-class-reservation"
import { SALSA_MUSICALIDAD } from "@/lib/special-salsa-class/musicalidad"

const { count, findMany } = vi.hoisted(() => ({ count: vi.fn(), findMany: vi.fn() }))
vi.mock("@/lib/prisma", () => ({ prisma: { purchase: { count, findMany } } }))

const beforeKickoff = new Date("2027-01-10T20:59:00.000Z")
const input = {
  attemptId: "c6c05f53-2cc6-4a78-a35e-61daf6f13cb2",
  dbUserId: "db_user_1",
  email: "ada@example.com",
  name: "Ada Lovelace",
  phone: "+12015550123",
  holdExpiresAt: new Date("2027-01-10T21:29:00.000Z"),
}
const januaryIdempotencyKey = `salsa-musicalidad-2027-01-10:${input.attemptId}`
const januarySlug = "special-salsa-musicalidad-2027-01-10"

const makeReservation = (initialCount = 0) => {
  let spots = initialCount
  const purchase = {
    findUnique: vi.fn().mockResolvedValue(null),
    findFirst: vi.fn().mockResolvedValue(null),
    count: vi.fn(async (_args: unknown) => spots),
    create: vi.fn(async ({ data }: { data: { amount: number } }) => {
      spots += 1
      return { id: "hold_1", status: "pending", amount: data.amount, stripeCheckoutSessionId: null }
    }),
    updateMany: vi.fn(),
  }
  const tx = { classSession: { upsert: vi.fn() }, purchase }
  const transaction = vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx))
  return { tx, db: { $transaction: transaction } as never, transaction, countedSpots: () => spots }
}

describe("Salsa & Musicalidad reservations", () => {
  beforeEach(() => {
    count.mockReset()
  })

  it("admits the 40th January spot with the January class, then rejects the next attempt", async () => {
    const { db, tx, countedSpots } = makeReservation(39)
    const options = { db, now: () => beforeKickoff, event: SALSA_MUSICALIDAD }
    await expect(admitSpecialClassReservation(input, options)).resolves.toEqual({
      ok: true,
      kind: "created",
      purchase: { id: "hold_1", amount: 3000, status: "pending", stripeCheckoutSessionId: null },
      idempotencyKey: januaryIdempotencyKey,
      holdExpiresAt: input.holdExpiresAt,
    })
    await expect(admitSpecialClassReservation({ ...input, attemptId: "other" }, options))
      .resolves.toEqual({ ok: false, code: "SOLD_OUT" })
    expect(countedSpots()).toBe(40)
    expect(tx.purchase.create).toHaveBeenCalledOnce()
    expect(tx.classSession.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { courseSlug_startsAt: { courseSlug: januarySlug, startsAt: SALSA_MUSICALIDAD.startsAt } },
      create: expect.objectContaining({ courseSlug: januarySlug, capacity: 40, durationMinutes: 90 }),
    }))
    expect(tx.purchase.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ userId: input.dbUserId, courseSlug: januarySlug }),
    }))
    expect(tx.purchase.count).toHaveBeenCalledWith({
      where: { courseSlug: januarySlug, OR: [
        { status: { in: ["paid", "succeeded", "completed"] } },
        { status: "pending", createdAt: { gt: new Date("2027-01-10T20:29:00.000Z") } },
      ] },
    })
    expect(tx.purchase.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      courseSlug: januarySlug,
      currency: "usd",
      participants: 1,
      serviceId: "salsa-musicalidad",
      idempotencyKey: januaryIdempotencyKey,
      metadata: {
        specialEventKey: "salsa-musicalidad-2027-01-10",
        attemptId: input.attemptId,
        lockedAmountCents: "3000",
        holdExpiresAt: input.holdExpiresAt.toISOString(),
      },
    }) })
  })

  it.each(["transaction queue", "attempt lookup", "duplicate lookup", "capacity count"])(
    "closes admission when the %s crosses kickoff",
    async (stage) => {
      const { db, tx, transaction, countedSpots } = makeReservation(7)
      let now = beforeKickoff
      const crossKickoff = async <T>(result: T) => {
        await Promise.resolve()
        now = SALSA_MUSICALIDAD.startsAt
        return result
      }
      if (stage === "transaction queue") transaction.mockImplementationOnce(async (callback) => callback(await crossKickoff(tx)))
      if (stage === "attempt lookup") tx.purchase.findUnique.mockImplementationOnce(() => crossKickoff(null))
      if (stage === "duplicate lookup") tx.purchase.findFirst.mockImplementationOnce(() => crossKickoff(null))
      if (stage === "capacity count") tx.purchase.count.mockImplementationOnce(() => crossKickoff(7))

      await expect(admitSpecialClassReservation(input, { db, now: () => now, event: SALSA_MUSICALIDAD }))
        .resolves.toEqual({ ok: false, code: "CHECKOUT_CLOSED" })
      expect(tx.purchase.count).toHaveBeenCalledTimes(stage === "capacity count" ? 1 : 0)
      expect(tx.purchase.create).not.toHaveBeenCalled()
      expect(tx.purchase.updateMany).not.toHaveBeenCalled()
      expect(countedSpots()).toBe(7)
    },
  )

  it("does not recreate a rolled-back hold when a P2034 retry starts at kickoff", async () => {
    const first = makeReservation(7)
    const { db, tx, transaction, countedSpots } = makeReservation(7)
    let now = beforeKickoff
    transaction.mockImplementationOnce(async (callback) => {
      await callback(first.tx)
      now = SALSA_MUSICALIDAD.startsAt
      throw Object.assign(new Error("Serialization failure"), { code: "P2034" })
    })

    await expect(admitSpecialClassReservation(input, { db, now: () => now, event: SALSA_MUSICALIDAD }))
      .resolves.toEqual({ ok: false, code: "CHECKOUT_CLOSED" })
    expect(first.tx.purchase.create).toHaveBeenCalledOnce()
    expect(transaction).toHaveBeenCalledTimes(2)
    expect(tx.purchase.create).not.toHaveBeenCalled()
    expect(tx.purchase.updateMany).not.toHaveBeenCalled()
    expect(countedSpots()).toBe(7)
  })

  it("closes only new admission at 4:00, preserving a committed hold after queueing until 4:05", async () => {
    const { db, tx, transaction, countedSpots } = makeReservation(1)
    const options = { db, now: () => SALSA_MUSICALIDAD.startsAt, event: SALSA_MUSICALIDAD }
    await expect(admitSpecialClassReservation(input, options)).resolves.toEqual({ ok: false, code: "CHECKOUT_CLOSED" })

    const purchase = {
      id: "held_before_kickoff", userId: input.dbUserId, courseSlug: januarySlug, status: "pending", amount: 3000,
      stripeCheckoutSessionId: "cs_existing", metadata: { holdExpiresAt: input.holdExpiresAt.toISOString() },
    }
    tx.purchase.findUnique.mockResolvedValueOnce(purchase)
    let now = beforeKickoff
    transaction.mockImplementationOnce(async (callback) => {
      now = new Date("2027-01-10T21:05:00.000Z")
      return callback(tx)
    })
    await expect(admitSpecialClassReservation({ ...input, holdExpiresAt: new Date("2027-01-10T21:35:00.000Z") }, {
      ...options,
      now: () => now,
    })).resolves.toEqual({
      ok: true, kind: "existing", purchase, idempotencyKey: januaryIdempotencyKey, holdExpiresAt: input.holdExpiresAt,
    })
    expect(countedSpots()).toBe(1)
    expect(tx.classSession.upsert).not.toHaveBeenCalled()
    expect(tx.purchase.create).not.toHaveBeenCalled()
    expect(tx.purchase.updateMany).not.toHaveBeenCalled()
  })

  it("keeps the August idempotency namespace, price and admission behavior when no event is supplied", async () => {
    const { db } = makeReservation()
    await expect(admitSpecialClassReservation(input, { db, now: () => SALSA_MUSICALIDAD.startsAt })).resolves.toMatchObject({
      ok: true,
      kind: "created",
      purchase: { amount: 2500 },
      idempotencyKey: `special-salsa-class-2026-08-30:${input.attemptId}`,
    })
  })

  it("reads independent January and default August inventories, excluding expired holds and refunds", async () => {
    const augustSlug = "special-salsa-calena-2026-08-30"
    const rows = [
      ...Array.from({ length: 39 }, () => ({ courseSlug: januarySlug, status: "paid", createdAt: beforeKickoff })),
      { courseSlug: januarySlug, status: "pending", createdAt: new Date("2027-01-10T20:29:00.000Z") },
      { courseSlug: januarySlug, status: "refunded", createdAt: beforeKickoff },
      { courseSlug: augustSlug, status: "paid", createdAt: beforeKickoff },
    ]
    count.mockImplementation(async ({ where: { courseSlug, OR } }) =>
      rows.filter((row) => row.courseSlug === courseSlug && (
        OR[0].status.in.includes(row.status) ||
        (row.status === OR[1].status && row.createdAt > OR[1].createdAt.gt)
      )).length,
    )
    await expect(getSpecialClassAvailability(beforeKickoff, SALSA_MUSICALIDAD)).resolves.toEqual({ remaining: 1, soldOut: false })
    rows.push({ courseSlug: januarySlug, status: "pending", createdAt: beforeKickoff })
    await expect(getSpecialClassAvailability(beforeKickoff, SALSA_MUSICALIDAD)).resolves.toEqual({ remaining: 0, soldOut: true })
    await expect(getSpecialClassAvailability(beforeKickoff)).resolves.toEqual({ remaining: 39, soldOut: false })
  })

  it("shows an unpaid January spot as available again after 3 minutes, and an August one after 30", async () => {
    count.mockResolvedValue(0)
    await getSpecialClassAvailability(beforeKickoff, SALSA_MUSICALIDAD)
    await getSpecialClassAvailability(beforeKickoff)
    expect(count.mock.calls.map(([{ where }]) => where.OR[1])).toEqual([
      { status: "pending", createdAt: { gt: new Date("2027-01-10T20:56:00.000Z") } },
      { status: "pending", createdAt: { gt: new Date("2027-01-10T20:29:00.000Z") } },
    ])
  })

  it("finds only January holds past their 3 minutes whose checkout can still be paid, oldest first", async () => {
    findMany.mockResolvedValue([])
    await findLapsedSeatHolds({ now: beforeKickoff })
    await findLapsedSeatHolds({ now: beforeKickoff, userId: "db_user_1" })
    const where = {
      courseSlug: januarySlug,
      status: "pending",
      stripeCheckoutSessionId: { not: null },
      createdAt: { gt: new Date("2027-01-10T20:29:00.000Z"), lte: new Date("2027-01-10T20:56:00.000Z") },
    }
    expect(findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({ where, orderBy: { createdAt: "asc" } }))
    expect(findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: { ...where, userId: "db_user_1" } }))
  })

  it.each(["failed", "expired"])("asks for a new attempt when the January one is %s, unlike August", async (status) => {
    const { db, tx } = makeReservation()
    tx.purchase.findUnique.mockResolvedValue({ id: "hold_1", status, amount: 3000, stripeCheckoutSessionId: "cs_1" })
    await expect(admitSpecialClassReservation(input, { db, now: () => beforeKickoff, event: SALSA_MUSICALIDAD }))
      .resolves.toEqual({ ok: false, code: "CHECKOUT_EXPIRED" })
    await expect(admitSpecialClassReservation(input, { db, now: () => beforeKickoff }))
      .resolves.toEqual({ ok: false, code: "CHECKOUT_IN_PROGRESS" })
  })
})
