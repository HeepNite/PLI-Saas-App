import type { Prisma } from "@prisma/client"
import { prisma } from "@/lib/prisma"
import {
  SPECIAL_SALSA_CLASS,
  getSpecialClassHoldCreatedAt,
  getSpecialClassHoldCutoff,
  resolveSpecialClassPricing,
} from "@/lib/special-salsa-class/config"
import { SALSA_MUSICALIDAD, type SalsaEvent } from "@/lib/special-salsa-class/musicalidad"

type PurchaseRecord = {
  id: string
  userId?: string
  courseSlug?: string
  amount: number
  status: string
  stripeCheckoutSessionId: string | null
  createdAt?: Date
  metadata?: unknown
}

type SpecialClassSessionClient = { classSession: Pick<Prisma.TransactionClient["classSession"], "upsert"> }
type TransactionClient = SpecialClassSessionClient & {
  purchase: {
    findUnique: (input: unknown) => Promise<PurchaseRecord | null>
    findFirst: (input: unknown) => Promise<PurchaseRecord | null>
    count: (input: unknown) => Promise<number>
    create: (input: unknown) => Promise<PurchaseRecord>
    updateMany: (input: unknown) => Promise<{ count: number }>
  }
}

type ReservationDatabase = {
  $transaction: <T>(callback: (tx: TransactionClient) => Promise<T>, options: { isolationLevel: "Serializable" }) => Promise<T>
}

type HoldDatabase = {
  purchase: {
    updateMany: (input: unknown) => Promise<{ count: number }>
  }
}

type ReservationInput = {
  attemptId: string
  dbUserId: string
  email: string
  name: string
  phone: string
  holdExpiresAt: Date
}

export type ReservationResult =
  | {
      ok: true
      kind: "created" | "existing"
      purchase: PurchaseRecord
      idempotencyKey: string
      holdExpiresAt: Date
    }
  | { ok: false; code: "CHECKOUT_EXPIRED" | "CHECKOUT_IN_PROGRESS" | "CHECKOUT_CLOSED" | "ALREADY_REGISTERED" | "SOLD_OUT" }

const SUCCESSFUL_STATUSES = ["paid", "succeeded", "completed"]
const MAX_SERIALIZABLE_ATTEMPTS = 3

export const getSpecialClassIdempotencyKey = (attemptId: string, event: SalsaEvent = SPECIAL_SALSA_CLASS) =>
  `${event.key}:${attemptId}`

export const isSpecialClassAdmissionClosed = (now: Date, event: SalsaEvent) =>
  event.checkoutKind === SALSA_MUSICALIDAD.checkoutKind && now >= event.startsAt

const getSeatHoldCutoff = (now: Date, event: SalsaEvent) =>
  "seatHoldMinutes" in event
    ? new Date(now.getTime() - event.seatHoldMinutes * 60_000)
    : getSpecialClassHoldCutoff(now)

const isRetryableReservationConflict = (error: unknown) => {
  if (!error || typeof error !== "object" || !Object.hasOwn(error, "code")) return false
  const code = (error as { code?: unknown }).code
  return code === "P2002" || code === "P2034"
}

export async function runSpecialClassSerializableTransaction<T>(
  runAttempt: (options: { isolationLevel: "Serializable" }) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; attempt <= MAX_SERIALIZABLE_ATTEMPTS; attempt += 1) {
    try {
      return await runAttempt({ isolationLevel: "Serializable" })
    } catch (error) {
      if (!isRetryableReservationConflict(error) || attempt === MAX_SERIALIZABLE_ATTEMPTS) throw error
    }
  }
  throw new Error("Unable to admit special class reservation")
}

/** Spots that nobody else may take: settled purchases, plus every hold whose Stripe checkout can still be paid. */
export const buildSpecialClassInventoryWhere = (event: SalsaEvent, now: Date) => ({
  courseSlug: event.courseSlug,
  OR: [
    { status: { in: SUCCESSFUL_STATUSES } },
    { status: "pending", createdAt: { gt: getSpecialClassHoldCutoff(now) } },
  ],
})

export const upsertSpecialClassSession = (tx: SpecialClassSessionClient, event: SalsaEvent) => {
  const slot = { courseSlug: event.courseSlug, startsAt: event.startsAt }
  const details = { title: event.title, durationMinutes: event.durationMinutes, capacity: event.capacity, location: event.address }
  return tx.classSession.upsert({ where: { courseSlug_startsAt: slot }, update: details, create: { ...slot, ...details } })
}

const readHoldExpiresAt = (purchase: PurchaseRecord) => {
  if (!purchase.metadata || typeof purchase.metadata !== "object" || Array.isArray(purchase.metadata)) return null
  const metadata = purchase.metadata as Record<string, unknown>
  if (typeof metadata.holdExpiresAt !== "string") return null
  const holdExpiresAt = new Date(metadata.holdExpiresAt)
  if (!Number.isFinite(holdExpiresAt.getTime())) return null
  return new Date(Math.floor(holdExpiresAt.getTime() / 1000) * 1000)
}

export async function admitSpecialClassReservation(
  input: ReservationInput,
  options: { db?: ReservationDatabase; now?: () => Date; event?: SalsaEvent } = {},
): Promise<ReservationResult> {
  const db = options.db || (prisma as unknown as ReservationDatabase)
  const readNow = () => options.now?.() || new Date()
  const now = readNow()
  const event = options.event ?? SPECIAL_SALSA_CLASS
  const isMusicalidad = event.checkoutKind === SALSA_MUSICALIDAD.checkoutKind
  const readAdmissionTime = () => isMusicalidad ? readNow() : now
  const admissionClosed = () => isSpecialClassAdmissionClosed(readAdmissionTime(), event)
  const amountCents = isMusicalidad
    ? event.amountCents
    : resolveSpecialClassPricing(now).amountCents
  const idempotencyKey = getSpecialClassIdempotencyKey(input.attemptId, event)
  const holdExpiresAt = new Date(Math.floor(input.holdExpiresAt.getTime() / 1000) * 1000)
  if (!Number.isFinite(holdExpiresAt.getTime()) || holdExpiresAt <= now) {
    return { ok: false, code: "CHECKOUT_EXPIRED" }
  }
  const holdCreatedAt = getSpecialClassHoldCreatedAt(holdExpiresAt)

  return runSpecialClassSerializableTransaction<ReservationResult>((options) => db.$transaction(
      async (tx) => {
        if (!admissionClosed()) await upsertSpecialClassSession(tx, event)

        const sameAttempt = await tx.purchase.findUnique({ where: { idempotencyKey } })
        if (sameAttempt) {
          const belongsToCustomer = sameAttempt.userId === undefined || sameAttempt.userId === input.dbUserId
          const belongsToEvent = sameAttempt.courseSlug === undefined || sameAttempt.courseSlug === event.courseSlug
          if (!belongsToCustomer || !belongsToEvent) return { ok: false, code: "CHECKOUT_IN_PROGRESS" }
          if (SUCCESSFUL_STATUSES.includes(sameAttempt.status)) return { ok: false, code: "ALREADY_REGISTERED" }
          if (sameAttempt.status === "pending") {
            const persistedExpiry = readHoldExpiresAt(sameAttempt)
            if (persistedExpiry && persistedExpiry > readAdmissionTime()) {
              return {
                ok: true,
                kind: "existing",
                purchase: sameAttempt,
                idempotencyKey,
                holdExpiresAt: persistedExpiry,
              }
            }
            await tx.purchase.updateMany({
              where: { id: sameAttempt.id, status: "pending" },
              data: { status: "expired" },
            })
            return { ok: false, code: "CHECKOUT_EXPIRED" }
          }
          if (isMusicalidad && ["failed", "expired"].includes(sameAttempt.status)) {
            return { ok: false, code: "CHECKOUT_EXPIRED" }
          }
          return { ok: false, code: "CHECKOUT_IN_PROGRESS" }
        }

        if (admissionClosed()) return { ok: false, code: "CHECKOUT_CLOSED" }

        const existingReservation = await tx.purchase.findFirst({
          where: { userId: input.dbUserId, ...buildSpecialClassInventoryWhere(event, now) },
          orderBy: { createdAt: "desc" },
        })
        if (admissionClosed()) return { ok: false, code: "CHECKOUT_CLOSED" }
        if (existingReservation) {
          return SUCCESSFUL_STATUSES.includes(existingReservation.status)
            ? { ok: false, code: "ALREADY_REGISTERED" }
            : { ok: false, code: "CHECKOUT_IN_PROGRESS" }
        }

        const countedSpots = await tx.purchase.count({ where: buildSpecialClassInventoryWhere(event, now) })
        if (admissionClosed()) return { ok: false, code: "CHECKOUT_CLOSED" }
        if (countedSpots >= event.capacity) return { ok: false, code: "SOLD_OUT" }

        const purchase = await tx.purchase.create({
          data: {
            userId: input.dbUserId,
            courseSlug: event.courseSlug,
            courseTitle: event.title,
            amount: amountCents,
            currency: event.currency,
            status: "pending",
            email: input.email,
            name: input.name,
            phone: input.phone,
            participants: 1,
            serviceId: event.checkoutKind,
            idempotencyKey,
            createdAt: holdCreatedAt,
            metadata: {
              specialEventKey: event.key,
              attemptId: input.attemptId,
              lockedAmountCents: String(amountCents),
              holdExpiresAt: holdExpiresAt.toISOString(),
            },
          },
        })
        return { ok: true, kind: "created", purchase, idempotencyKey, holdExpiresAt }
      },
      options,
    ))
}

export const updateSpecialClassPurchaseSession = (purchaseId: string, sessionId: string) =>
  prisma.purchase.update({ where: { id: purchaseId }, data: { stripeCheckoutSessionId: sessionId } })

export const preserveSpecialClassHold = (
  input: {
    purchaseId: string
    sessionId: string
    currentMetadata: unknown
    holdExpiresAt: Date
  },
  options: { db?: HoldDatabase } = {},
) => {
  const db = options.db || (prisma as unknown as HoldDatabase)
  const holdExpiresAt = new Date(Math.floor(input.holdExpiresAt.getTime() / 1000) * 1000)
  const currentMetadata = input.currentMetadata && typeof input.currentMetadata === "object" && !Array.isArray(input.currentMetadata)
    ? input.currentMetadata as Record<string, unknown>
    : {}

  return db.purchase.updateMany({
    where: { id: input.purchaseId, status: "pending" },
    data: {
      stripeCheckoutSessionId: input.sessionId,
      createdAt: getSpecialClassHoldCreatedAt(holdExpiresAt),
      metadata: { ...currentMetadata, holdExpiresAt: holdExpiresAt.toISOString() },
    },
  })
}

export const failSpecialClassHold = (purchaseId: string) =>
  prisma.purchase.updateMany({ where: { id: purchaseId, status: "pending" }, data: { status: "failed" } })

/**
 * January holds that are past their 3 minutes but whose Stripe checkout can still be paid. Admission
 * keeps counting them, so close the checkout in Stripe before giving the spot to somebody else.
 */
export const findLapsedSeatHolds = ({ userId, now = new Date() }: { userId?: string; now?: Date } = {}) =>
  prisma.purchase.findMany({
    where: {
      courseSlug: SALSA_MUSICALIDAD.courseSlug,
      status: "pending",
      stripeCheckoutSessionId: { not: null },
      createdAt: { gt: getSpecialClassHoldCutoff(now), lte: getSeatHoldCutoff(now, SALSA_MUSICALIDAD) },
      ...(userId ? { userId } : {}),
    },
    orderBy: { createdAt: "asc" },
    select: { id: true, stripeCheckoutSessionId: true },
  })

export const getSpecialClassAvailability = async (now = new Date(), event: SalsaEvent = SPECIAL_SALSA_CLASS) => {
  const counted = await prisma.purchase.count({
    where: {
      courseSlug: event.courseSlug,
      OR: [
        { status: { in: SUCCESSFUL_STATUSES } },
        { status: "pending", createdAt: { gt: getSeatHoldCutoff(now, event) } },
      ],
    },
  })
  return { remaining: Math.max(event.capacity - counted, 0), soldOut: counted >= event.capacity }
}
