import { NextResponse } from "next/server"
import { headers } from "next/headers"
import Stripe from "stripe"
import * as Sentry from "@sentry/nextjs"
import { Prisma, type Purchase } from "@prisma/client"
import type { ClerkClient } from "@clerk/backend"
import { clerkClient } from "@clerk/nextjs/server"
import { prisma } from "@/lib/prisma"
import { upsertUserByIdentifiers } from "@/lib/users"
import { revokeUnusedInternalPackagePurchaseTx, syncPackagePurchaseFromPaidPurchase } from "@/lib/packages"
import { normalizePersistedPurchaseStatus, SUCCESSFUL_PURCHASE_STATUSES } from "@/lib/purchase-status"
import {
  normalizeFailureFromPaymentIntent,
  normalizeNativeFailureFromPaymentIntent,
  normalizeFailureFromCheckoutSession,
  mergeFailureIntoMetadata,
  clearFailureFromMetadata,
  mergeMetadataPreservingFailure,
  isVerifyCollectedAtDesk,
  VERIFY_COLLECTED_THEN_CARD_SUCCEEDED,
} from "@/lib/stripe-failure"
import { syncScheduledAttendanceFromPurchase } from "@/lib/bookings"
import { paidBookingIntentFilter, recoverPaidBookingEmail, scheduleBookingEmailDispatch } from "@/lib/booking-email/booking-hooks"
import { awardPointsFromRule } from "@/lib/points/service"
import { POINTS_RULE_KEYS } from "@/lib/points/constants"
import { normalizePhone } from "@/lib/shared"
import { FLOW_CONTEXT, PAYMENT_CHANNEL, PURCHASE_SOURCE, SETTLEMENT_STATUS, resolveKioskPurchaseSource } from "@/lib/payment-constants"
import { ATTENDANCE_STATUS } from "@/lib/attendance-constants"
import { getDateKeyInTimeZone, getTimeKeyInTimeZone, parseTime24 } from "@/lib/class-schedule"
import { pickStripeMetadata, parseIntSafe, normalize, type StripeMetadata } from "@/lib/stripe-metadata"
import { incrementDayOfWeekCounter } from "@/lib/checkin/day-of-week-counter"
import {
  claimStripeWebhookEvent,
  completeStripeWebhookEvent,
  markStripeWebhookEventFailed,
  markStripeWebhookEventManualResolutionTx,
  touchStripeWebhookEventHeartbeat,
} from "@/lib/stripe/webhook-event-store"
import { SPECIAL_SALSA_CLASS, isSpecialClassPriceCents } from "@/lib/special-salsa-class/config"
import {
  admitSpecialClassAuthorization,
  finalizeSpecialClassCapture,
  finalizeSpecialClassNoCapacityCancellation,
  finalizeSpecialClassPaymentFailure,
} from "@/lib/special-classes/fulfillment"
import { awardHeritagePinFromPaidPurchase } from "@/lib/campaigns/heritage-pin-entitlement"
import {
  approvedInternalPurchase,
  InternalPurchaseError,
  internalAttemptKey,
  internalPurchaseCreditReversalEnabled,
  isVerifiedInternalPaymentEvent,
  readInternalAttempt,
  validateInternalIntent,
} from "@/lib/stripe/internal-purchase"
import {
  isReservedPreparedNativePaymentMetadata,
  preparedNativeFulfillmentMetadata,
  validatePreparedNativePaymentIntent,
  type PreparedNativePaymentPurchase,
} from "@/lib/stripe/prepared-native-payment"
import {
  isCanceledLoggedPaymentIntent, recordPreparedNativeAttemptFailure, type PreparedNativeFailureStatus,
} from "@/lib/stripe/prepared-native-attempt-failure"
import {
  applyTerminalChargeOutstandingSideEffects,
  fulfillTerminalChargeCarrierTx,
  readStaffChargeId,
  recordTerminalChargeCarrierFailureTx,
} from "@/lib/terminal-charges/fulfillment"

export const runtime = "nodejs"

const stripeSecret = process.env.STRIPE_SECRET_KEY
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET

const stripe = stripeSecret
  ? new Stripe(stripeSecret, {
      apiVersion: "2026-01-28.clover",
    })
  : null

const packagePurchaseEventKey = (packagePurchaseId: string) => `package-purchase:${packagePurchaseId}`

const resolveTrustedSpecialMetadata = (
  meta: StripeMetadata,
  amount: number,
  currency: string,
  lockedPurchase?: { amount: number; currency: string; metadata: unknown } | null,
): StripeMetadata => {
  if (!meta.specialEventKey) return meta
  if (meta.specialEventKey !== SPECIAL_SALSA_CLASS.key) {
    throw new Error("Unrecognized special event marker")
  }
  if (!isSpecialClassPriceCents(amount) || currency.toLowerCase() !== SPECIAL_SALSA_CLASS.currency) {
    throw new Error("Special event payment contract mismatch")
  }
  const metadataAmount = parseIntSafe(meta.lockedAmountCents)
  if (metadataAmount !== undefined && metadataAmount !== amount) {
    throw new Error("Special event metadata amount mismatch")
  }
  const lockedMetadata = lockedPurchase?.metadata
  if (lockedPurchase && (
    lockedPurchase.amount !== amount ||
    lockedPurchase.currency.toLowerCase() !== currency.toLowerCase() ||
    !lockedMetadata ||
    typeof lockedMetadata !== "object" ||
    Array.isArray(lockedMetadata) ||
    !Object.hasOwn(lockedMetadata, "specialEventKey") ||
    (lockedMetadata as Record<string, unknown>).specialEventKey !== SPECIAL_SALSA_CLASS.key
  )) {
    throw new Error("Special event locked Purchase mismatch")
  }
  return {
    ...meta,
    courseSlug: SPECIAL_SALSA_CLASS.courseSlug,
    courseTitle: SPECIAL_SALSA_CLASS.title,
    date: SPECIAL_SALSA_CLASS.localDate,
    time: SPECIAL_SALSA_CLASS.localTime,
    serviceId: SPECIAL_SALSA_CLASS.checkoutKind,
    participants: "1",
  }
}

const isTerminalFlow = (metadata: StripeMetadata) => {
  if (metadata.checkoutChannel === "public_booking") return false
  if (metadata.flowContext === FLOW_CONTEXT.KIOSK_TERMINAL) return true
  // Mobile-QR check-in paid via Stripe HOSTED checkout (full-page redirect): the
  // browser navigates away to Stripe, so — unlike the embedded-modal path — there is
  // no post-payment client callback to /api/checkin/qr/dropin. This webhook is the
  // ONLY completion path, so it must mark attendance as checked-in the same way the
  // staff kiosk terminal does. Gated on paymentSurface === "hosted_checkout" so a
  // regular (scheduled) qr_phone booking is never accidentally checked in.
  return metadata.flowContext === FLOW_CONTEXT.QR_PHONE && metadata.paymentSurface === "hosted_checkout"
}

const SAME_DAY_RESERVATION_MINUTES = 30

const resolveAttendanceStatusForFlow = (input: {
  metadata: StripeMetadata
  hasPackagePurchase?: boolean
}) => {
  if (!isTerminalFlow(input.metadata)) return ATTENDANCE_STATUS.SCHEDULED
  // Paying ahead (e.g. the phone QR at home) is a reservation, not a check-in: a class on a
  // later New York day, or one today that starts more than 30 minutes from now. The student
  // checks in later by identifying at the tablet.
  const now = new Date()
  const todayKey = getDateKeyInTimeZone(now)
  const classDateKey = normalize(input.metadata.date)
  if (classDateKey && /^\d{4}-\d{2}-\d{2}$/.test(classDateKey) && classDateKey > todayKey) {
    return ATTENDANCE_STATUS.SCHEDULED
  }
  const classTime = parseTime24(normalize(input.metadata.time) ?? "")
  const nowTime = parseTime24(getTimeKeyInTimeZone(now))
  if (classDateKey === todayKey && classTime && nowTime) {
    const minutesUntilStart = classTime.hour * 60 + classTime.minute - (nowTime.hour * 60 + nowTime.minute)
    if (minutesUntilStart > SAME_DAY_RESERVATION_MINUTES) return ATTENDANCE_STATUS.SCHEDULED
  }
  return input.hasPackagePurchase ? ATTENDANCE_STATUS.CHECKED_IN : ATTENDANCE_STATUS.CHECKED_IN_NO_PACKAGE
}

const buildConsecutiveSplit = (input: {
  totalAmount: number
  metadata: StripeMetadata
}) => {
  const consecutivePriceCents = parseIntSafe(input.metadata.consecutivePriceCents)
  const consecutiveCourseSlug = input.metadata.consecutiveLinkedCourseSlug
  const hasConsecutiveSplit =
    Number.isFinite(consecutivePriceCents) &&
    (consecutivePriceCents ?? 0) > 0 &&
    Boolean(consecutiveCourseSlug) &&
    input.totalAmount > (consecutivePriceCents ?? 0)

  if (!hasConsecutiveSplit) {
    return {
      hasConsecutiveSplit: false,
      primaryAmount: input.totalAmount,
      consecutiveAmount: null,
      consecutiveCourseSlug: null,
      consecutiveCourseTitle: null,
      consecutiveCourseTime: null,
    }
  }

  return {
    hasConsecutiveSplit: true,
    primaryAmount: input.totalAmount - (consecutivePriceCents as number),
    consecutiveAmount: consecutivePriceCents as number,
    consecutiveCourseSlug: consecutiveCourseSlug as string,
    consecutiveCourseTitle: input.metadata.consecutiveCourseTitle || null,
    consecutiveCourseTime: input.metadata.consecutiveLinkedCourseTime || null,
  }
}

const mergeCardSettlementMetadata = (metadata: Record<string, unknown>, status: string) => {
  if (status !== SETTLEMENT_STATUS.PAID) return metadata

  return {
    ...metadata,
    paymentChannel: PAYMENT_CHANNEL.CARD,
    settlementStatus: SETTLEMENT_STATUS.PAID,
    settledAt: normalize(metadata.settledAt as string | undefined) || new Date().toISOString(),
  }
}

type ClerkUser = Awaited<ReturnType<ClerkClient["users"]["getUser"]>>

const getDisplayName = (user: ClerkUser) => {
  const fullName = [user.firstName, user.lastName].filter(Boolean).join(" ").trim()
  if (fullName) return fullName
  return user.username || undefined
}

// (TODO: tune from measured Clerk API latency if this ever proves too tight —
// no p99 data exists yet; 5s is a conservative bound chosen to keep the whole
// webhook well within Stripe's response-time expectations even when Clerk is slow.)
const CLERK_GET_USER_TIMEOUT_MS = 5000

function timeoutRejectingAfter(ms: number): Promise<never> {
  return new Promise((_resolve, reject) => {
    setTimeout(() => reject(new Error(`Clerk getUser timed out after ${ms}ms`)), ms)
  })
}

const isP2002 = (error: unknown): error is Prisma.PrismaClientKnownRequestError =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"

async function resolveUser(params: {
  clerkId?: string
  email?: string
  name?: string
  phone?: string
  stripeCustomerId?: string
}) {
  const clerkId = params.clerkId
  const stripeCustomerId = params.stripeCustomerId
  let { email, name, phone } = params

  if (clerkId) {
    try {
      const client = await clerkClient()
      // .catch() is attached directly to the getUser() promise (not to the
      // race result) because @clerk/backend's getUser() takes no
      // AbortSignal/cancellation token: if the timeout branch wins the race,
      // getUser() keeps running in the background and can still reject later.
      // Without a handler attached here, that late rejection would be an
      // unhandled promise rejection.
      const clerkUser = await Promise.race([
        client.users.getUser(clerkId).catch(() => undefined),
        timeoutRejectingAfter(CLERK_GET_USER_TIMEOUT_MS),
      ])
      if (clerkUser) {
        email = email || clerkUser.primaryEmailAddress?.emailAddress || undefined
        const canonicalClerkName = getDisplayName(clerkUser)
        if (canonicalClerkName) {
          name = canonicalClerkName
        }
        phone = phone || clerkUser.primaryPhoneNumber?.phoneNumber || undefined
      }
    } catch {
      // ignore and fallback to whatever we already have (timeout path)
    }
  }

  const normalizedPhone = normalizePhone(phone)

  return upsertUserByIdentifiers({
    clerkId,
    email,
    name,
    phone: normalizedPhone,
    stripeCustomerId,
    nameIsCanonical: true,
  })
}

type ResolvedUser = NonNullable<Awaited<ReturnType<typeof resolveUser>>>

type UpsertWhere =
  | { stripeCheckoutSessionId: string }
  | { stripePaymentIntentId: string }

interface ProcessPaidEventParams {
  eventId: string
  upsertWhere: UpsertWhere
  upsertCreateIds: { stripeCheckoutSessionId?: string; stripePaymentIntentId?: string }
  existingMetadata: Prisma.JsonValue | undefined | null
  incomingRawMeta: Record<string, unknown> | null | undefined
  meta: StripeMetadata
  user: ResolvedUser
  amount: number
  currency: string
  status: string
  purchaseName: string | undefined
  email: string | undefined
  phone: string | undefined
  source: "stripe_webhook_checkout" | "stripe_webhook_intent"
  settledAt: Date
}

type PaidEventOutcome = "manual_resolution" | (() => Promise<void>) | void

async function processPaidStripeEvent(params: ProcessPaidEventParams): Promise<PaidEventOutcome> {
  const {
    eventId,
    upsertWhere,
    upsertCreateIds,
    existingMetadata,
    incomingRawMeta,
    meta,
    user,
    amount,
    currency,
    status,
    purchaseName,
    email,
    phone,
    source,
    settledAt,
  } = params

  const participants = parseIntSafe(meta.participants)
  const courseSlug = meta.courseSlug || "unknown"
  const split = buildConsecutiveSplit({ totalAmount: amount, metadata: meta })

  const baseMeta = mergeMetadataPreservingFailure(existingMetadata, incomingRawMeta)
  const mergedMetadata = mergeCardSettlementMetadata(
    status === "paid" ? clearFailureFromMetadata(baseMeta) : baseMeta,
    status,
  ) as Prisma.InputJsonValue

  if (mergedMetadata && typeof mergedMetadata === "object" && !Array.isArray(mergedMetadata)) {
    const metadataRecord = mergedMetadata as Record<string, unknown>
    metadataRecord.purchaseSource = metadataRecord.checkoutChannel === "public_booking"
      ? PURCHASE_SOURCE.WEB
      : resolveKioskPurchaseSource(metadataRecord.flowContext as string | undefined)
  }

  const purchase = await prisma.purchase.upsert({
    where: upsertWhere as Parameters<typeof prisma.purchase.upsert>[0]["where"],
    update: {
      ...upsertCreateIds,
      status,
      amount: split.primaryAmount,
      currency,
      email,
      name: purchaseName,
      phone,
      participants,
      coupon: meta.coupon,
      packageId: meta.packageId,
      serviceId: meta.serviceId,
      addonsCsv: meta.addons,
      courseSlug,
      courseTitle: meta.courseTitle,
      metadata: mergedMetadata,
    },
    create: {
      userId: user.id,
      ...upsertCreateIds,
      status,
      amount: split.primaryAmount,
      currency,
      email,
      name: purchaseName,
      phone,
      participants,
      coupon: meta.coupon,
      packageId: meta.packageId,
      serviceId: meta.serviceId,
      addonsCsv: meta.addons,
      courseSlug,
      courseTitle: meta.courseTitle,
      metadata: {
        ...(mergedMetadata as Record<string, unknown>),
        ...(split.hasConsecutiveSplit ? { hasConsecutiveLinkedPurchase: true } : {}),
      } as Prisma.InputJsonValue,
    },
  })
  await touchStripeWebhookEventHeartbeat(eventId)

  if (status === "paid") {
    await awardHeritagePinFromPaidPurchase({
      userId: user.id,
      purchaseId: purchase.id,
      metadata: mergedMetadata,
      settledAt,
    })
    await touchStripeWebhookEventHeartbeat(eventId)
  }

  let consecutivePurchase: { id: string } | null = null
  if (split.hasConsecutiveSplit) {
    try {
      consecutivePurchase = await prisma.$transaction(async (tx) => {
        const existingChild = await tx.purchase.findFirst({
          where: {
            userId: user.id,
            metadata: { path: ["parentPurchaseId"], equals: purchase.id },
          },
          select: { id: true },
        })

        if (existingChild) return existingChild

        return tx.purchase.create({
          data: {
            userId: user.id,
            courseSlug: split.consecutiveCourseSlug as string,
            courseTitle: split.consecutiveCourseTitle,
            amount: split.consecutiveAmount as number,
            currency,
            status,
            email,
            name: purchaseName,
            phone,
            participants: 1,
            coupon: null,
            packageId: null,
            serviceId: meta.serviceId,
            addonsCsv: null,
            // Top-level column, purely a DB-level uniqueness guard for the
            // concurrent-double-write defense (@@unique([parentPurchaseId]),
            // design §2b). MUST be written IN ADDITION to metadata below — do
            // NOT remove parentPurchaseId from metadata; payments-loader-purchase.ts
            // and payments-row.ts, plus this route's own pre-check findFirst above,
            // still read metadata.parentPurchaseId (design ADR-4b / baked-in
            // constraint #1).
            parentPurchaseId: purchase.id,
            metadata: {
              ...(mergedMetadata as Record<string, unknown>),
              parentPurchaseId: purchase.id,
              consecutiveLinkedFrom: courseSlug,
              courseSlug: split.consecutiveCourseSlug,
              courseTitle: split.consecutiveCourseTitle || "",
              time: split.consecutiveCourseTime || meta.time || "",
            },
          },
          select: { id: true },
        })
      })
    } catch (err) {
      if (!isP2002(err)) throw err
      // A concurrent worker won the race on @@unique([parentPurchaseId]) first.
      // Postgres aborts the ENTIRE transaction on any statement failure inside
      // it (25P02) — any further query on the same `tx` client would itself
      // throw. The recovery read MUST happen outside the transaction, on the
      // top-level `prisma` client, on a fresh connection (design §6/ADR-4d,
      // baked-in constraint #2).
      consecutivePurchase = await prisma.purchase.findUnique({
        where: { parentPurchaseId: purchase.id },
      })
    }
    await touchStripeWebhookEventHeartbeat(eventId)
  }

  if (status === "paid") {
    const packagePurchase = await syncPackagePurchaseFromPaidPurchase({
      userId: user.id,
      purchaseId: purchase.id,
      purchasedAt: purchase.createdAt,
      metadata: {
        courseSlug,
        packageId: meta.packageId,
        packageLabel: meta.packageLabel,
        packageTotalCredits: meta.packageTotalCredits,
        packageIsUnlimited: meta.packageIsUnlimited,
        packageCadence: meta.packageCadence,
        packageMakeUps: meta.packageMakeUps,
        packageValidDays: meta.packageValidDays,
      },
    })
    await touchStripeWebhookEventHeartbeat(eventId)

    // Use the signed event marker, not merged purchase metadata. Guests have a
    // signed guest marker and still must own the resolved Purchase.
    const publicBookingOwner = meta.bookingEmailSource === "public_booking" && purchase.userId === user.id &&
      (meta.userId === "guest" || (Boolean(meta.userId) && meta.userId === user.clerkId))
    const recipient = purchase.email ?? user.email
    const publicBookingEmail = publicBookingOwner && recipient ? { recipient } : undefined
    const primaryBooking = await syncScheduledAttendanceFromPurchase({
      userId: user.id,
      purchaseId: purchase.id,
      courseSlug,
      courseTitle: meta.courseTitle,
      date: meta.date,
      time: meta.time,
      packagePurchaseId: packagePurchase?.id,
      preferredStatus: resolveAttendanceStatusForFlow({
        metadata: {
          ...meta,
          flowContext: meta.flowContext || normalize((mergedMetadata as Record<string, unknown>)?.flowContext as string | undefined),
          paymentSurface: meta.paymentSurface || normalize((mergedMetadata as Record<string, unknown>)?.paymentSurface as string | undefined),
        },
        hasPackagePurchase: Boolean(packagePurchase?.id),
      }),
      source,
      ...(publicBookingEmail ? { publicBookingEmail } : {}),
    })
    await touchStripeWebhookEventHeartbeat(eventId)

    let consecutiveBooking: Awaited<ReturnType<typeof syncScheduledAttendanceFromPurchase>> | undefined
    if (split.hasConsecutiveSplit && consecutivePurchase?.id) {
      consecutiveBooking = await syncScheduledAttendanceFromPurchase({
        userId: user.id,
        purchaseId: consecutivePurchase.id,
        courseSlug: split.consecutiveCourseSlug as string,
        courseTitle: split.consecutiveCourseTitle,
        date: meta.date,
        time: split.consecutiveCourseTime || meta.time,
        preferredStatus: resolveAttendanceStatusForFlow({
          metadata: {
            ...meta,
            flowContext: meta.flowContext || normalize((mergedMetadata as Record<string, unknown>)?.flowContext as string | undefined),
            paymentSurface: meta.paymentSurface || normalize((mergedMetadata as Record<string, unknown>)?.paymentSurface as string | undefined),
          },
          hasPackagePurchase: false,
        }),
        source,
        ...(publicBookingEmail ? { publicBookingEmail } : {}),
      })
      await touchStripeWebhookEventHeartbeat(eventId)
    }

    if (packagePurchase?.id) {
      await awardPointsFromRule({
        userId: user.id,
        ruleKey: POINTS_RULE_KEYS.PACKAGE_PURCHASE,
        eventKey: packagePurchaseEventKey(packagePurchase.id),
        fallbackType: "PACKAGE_PURCHASE",
        meta: {
          purchaseId: purchase.id,
          packagePurchaseId: packagePurchase.id,
          packageId: packagePurchase.packageId,
          source,
        },
      })
      await touchStripeWebhookEventHeartbeat(eventId)
    }

    // Increment day-of-week counter for kiosk purchases
    const purchaseSource =
      typeof (mergedMetadata as Record<string, unknown>)?.purchaseSource === "string"
        ? (mergedMetadata as Record<string, unknown>).purchaseSource as string
        : null
    if (purchaseSource === PURCHASE_SOURCE.KIOSK && meta.date) {
      try {
        await incrementDayOfWeekCounter(user.id, new Date(`${meta.date}T12:00:00.000Z`))
      } catch (err) {
        // Non-critical — log and continue; do not fail the webhook
        console.warn("Failed to increment day-of-week purchase counter", { userId: user.id, date: meta.date, err })
      }
    }

    // First delivery still acknowledges successful fulfillment even if mail fails.
    if (publicBookingOwner) return () => enqueuePaidBookingEmails(
      [primaryBooking, consecutiveBooking],
      (booking) => booking?.attendance.userId === user.id ? booking.attendance : null,
    ).catch(() => { console.warn("booking_email_paid_enqueue_failed") })
  }
}

type PaidBookingEmailRow = Parameters<typeof recoverPaidBookingEmail>[1]

async function enqueuePaidBookingEmails<T>(bookings: readonly T[], readAttendance: (booking: T) => PaidBookingEmailRow | Promise<PaidBookingEmailRow>) {
  let failed = false
  for (const booking of bookings) {
    try {
      if (await recoverPaidBookingEmail(prisma, await readAttendance(booking))) scheduleBookingEmailDispatch(prisma)
    } catch {
      // A failed lookup or enqueue must not prevent recovery of the other class.
      failed = true
    }
  }
  if (failed) throw new Error("booking_email_paid_enqueue_failed")
}

function canRepairPaidPublicBooking(meta: StripeMetadata) {
  return process.env.BOOKING_EMAIL_ENABLED === "true" && meta.bookingEmailSource === "public_booking"
}

async function repairPaidPublicBooking(where: UpsertWhere) {
  const paid = await prisma.purchase.findUnique({ where, select: { id: true, userId: true, status: true, metadata: true } })
  if (!paid || paid.status !== "paid" || isVerifyCollectedAtDesk(paid.metadata)) return

  await enqueuePaidBookingEmails(["primary", "consecutive"], async (part) => {
    let purchaseId = paid.id
    if (part === "consecutive") {
      const child = await prisma.purchase.findUnique({
        where: { parentPurchaseId: paid.id }, select: { id: true, userId: true },
      })
      // A child recorded at unpaid checkout may still have a valid paid attendance intent.
      if (child?.userId !== paid.userId) return null
      purchaseId = child.id
    }
    return prisma.attendance.findFirst({ where: {
      userId: paid.userId,
      metadata: { path: ["purchaseId"], equals: purchaseId },
      AND: [{ metadata: paidBookingIntentFilter }],
    } })
  })
}

async function repairCompletedPublicBooking(event: Stripe.Event) {
  let purchaseWhere: UpsertWhere
  if (event.type === "checkout.session.completed") {
    const session = event.data.object
    if (session.payment_status !== "paid" || !canRepairPaidPublicBooking(pickStripeMetadata(session.metadata))) return
    purchaseWhere = { stripeCheckoutSessionId: session.id }
  } else if (event.type === "payment_intent.succeeded") {
    const intent = event.data.object
    if (intent.status !== "succeeded" || !canRepairPaidPublicBooking(pickStripeMetadata(intent.metadata))) return
    purchaseWhere = { stripePaymentIntentId: intent.id }
  } else {
    return
  }

  // The claim's duplicate result also covers manual-resolution and legacy rows.
  const claim = await prisma.stripeWebhookEvent.findUnique({ where: { eventId: event.id }, select: { status: true } })
  if (claim?.status === "completed") await repairPaidPublicBooking(purchaseWhere)
}

/**
 * Defensive guard: staff marked this purchase "Collected" at the desk, so a card success now
 * would charge the student twice. Do not fulfill; record the event for manual resolution so
 * staff can refund one of the two payments.
 */
async function recordCollectedAtDeskManualResolution(eventId: string, purchaseId: string): Promise<"manual_resolution"> {
  console.warn("[stripe-webhook:verify-collected-then-card-succeeded]", { eventId, purchaseId })
  await markStripeWebhookEventManualResolutionTx(prisma, {
    eventId,
    resolutionReason: VERIFY_COLLECTED_THEN_CARD_SUCCEEDED,
    purchaseId,
  })
  return "manual_resolution"
}

async function handleCheckoutSession(session: Stripe.Checkout.Session, eventId: string, settledAt: Date): Promise<PaidEventOutcome> {
  const amount = session.amount_total ?? 0
  const currency = session.currency || "usd"
  const rawMeta = pickStripeMetadata(session.metadata)
  const specialPurchase = rawMeta.specialEventKey || rawMeta.specialClassId
    ? await prisma.purchase.findUnique({
        where: { stripeCheckoutSessionId: session.id },
        select: { id: true, metadata: true, amount: true, currency: true, stripePaymentIntentId: true },
      })
    : null
  if ((rawMeta.specialEventKey || rawMeta.specialClassId) && !specialPurchase) {
    throw new Error("Special event locked Purchase missing")
  }
  const meta = resolveTrustedSpecialMetadata(rawMeta, amount, currency, specialPurchase)
  const clerkId = meta.userId && meta.userId !== "guest" ? meta.userId : undefined
  const email = meta.email || session.customer_details?.email || session.customer_email || undefined
  const purchaseName = meta.name || session.customer_details?.name || undefined
  const phone =
    normalizePhone(meta.phone) ||
    normalizePhone(meta.phoneRaw) ||
    normalizePhone(session.customer_details?.phone) ||
    undefined
  const stripeCustomerId = typeof session.customer === "string" ? session.customer : undefined
  const paymentIntentId =
    typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id

  if (rawMeta.specialClassId) {
    if (!paymentIntentId || !specialPurchase) throw new Error("Special class PaymentIntent missing")
    if (specialPurchase.amount !== amount || specialPurchase.currency.toLowerCase() !== currency.toLowerCase()) {
      throw new Error("Special class payment contract mismatch")
    }
    if (!specialPurchase.stripePaymentIntentId) {
      await prisma.purchase.update({
        where: { id: specialPurchase.id },
        data: { stripePaymentIntentId: paymentIntentId, stripeCheckoutSessionId: session.id },
      })
    }
    const intent = typeof session.payment_intent === "object" && session.payment_intent
      ? session.payment_intent
      : await stripe!.paymentIntents.retrieve(paymentIntentId)
    if (intent.status === "requires_capture" || intent.status === "succeeded" || intent.status === "canceled") {
      await handleSpecialClassPaymentIntent(intent, eventId)
    }
    return
  }

  const user = await resolveUser({
    clerkId,
    email,
    name: undefined,
    phone,
    stripeCustomerId,
  })

  if (!user) {
    console.warn("Stripe webhook: user resolution failed", {
      hasClerkId: Boolean(clerkId),
      hasEmail: Boolean(email),
    })
    throw new Error("Stripe webhook user resolution incomplete")
  }

  const status = normalizePersistedPurchaseStatus(session.payment_status)

  // If the payment_intent.succeeded handler already created a Purchase for this PI,
  // link it to the checkout session so the upsert below finds it instead of creating a duplicate.
  if (paymentIntentId) {
    const existingByIntent = await prisma.purchase.findUnique({
      where: { stripePaymentIntentId: paymentIntentId },
      select: { id: true, stripeCheckoutSessionId: true },
    })
    if (existingByIntent && !existingByIntent.stripeCheckoutSessionId) {
      await prisma.purchase.update({
        where: { id: existingByIntent.id },
        data: { stripeCheckoutSessionId: session.id },
      })
    }
  }

  // Fetch existing metadata to avoid clobbering stripeFailure on success
  const existingPurchase = specialPurchase || await prisma.purchase.findUnique({
    where: { stripeCheckoutSessionId: session.id },
    select: { id: true, metadata: true },
  })
  if (existingPurchase && "id" in existingPurchase && isVerifyCollectedAtDesk(existingPurchase.metadata)) {
    return recordCollectedAtDeskManualResolution(eventId, existingPurchase.id)
  }

  return processPaidStripeEvent({
    eventId,
    upsertWhere: { stripeCheckoutSessionId: session.id },
    upsertCreateIds: {
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId: paymentIntentId,
    },
    existingMetadata: existingPurchase?.metadata,
    incomingRawMeta: session.metadata as Record<string, unknown> | null | undefined,
    meta,
    user,
    amount,
    currency,
    status,
    purchaseName,
    email,
    phone,
    source: "stripe_webhook_checkout",
    settledAt,
  })
}

async function handlePaymentIntent(intent: Stripe.PaymentIntent, eventId: string, settledAt: Date, succeededEvent: boolean): Promise<PaidEventOutcome> {
  const amount = intent.amount ?? 0
  const currency = intent.currency || "usd"
  const meta = pickStripeMetadata(intent.metadata)
  if (meta.specialClassId) {
    resolveTrustedSpecialMetadata(meta, amount, currency)
    await handleSpecialClassPaymentIntent(intent, eventId)
    return
  }
  // Skip if this payment intent already has a Purchase record — either created by
  // this handler's upsert or by handleCheckoutSession which sets stripePaymentIntentId.
  const existingByIntent = await prisma.purchase.findUnique({
    where: { stripePaymentIntentId: intent.id },
    select: { id: true, metadata: true },
  })
  if (existingByIntent && isVerifyCollectedAtDesk(existingByIntent.metadata)) {
    return recordCollectedAtDeskManualResolution(eventId, existingByIntent.id)
  }
  if (existingByIntent) {
    if (succeededEvent && intent.status === "succeeded" && canRepairPaidPublicBooking(meta)) {
      return () => repairPaidPublicBooking({ stripePaymentIntentId: intent.id })
    }
    return
  }

  if (meta.specialEventKey) {
    resolveTrustedSpecialMetadata(meta, amount, currency)
    return
  }
  const clerkId = meta.userId && meta.userId !== "guest" ? meta.userId : undefined
  const email = meta.email || intent.receipt_email || undefined
  const purchaseName = meta.name || undefined
  const phone = normalizePhone(meta.phone) || normalizePhone(meta.phoneRaw) || undefined
  const stripeCustomerId = typeof intent.customer === "string" ? intent.customer : undefined

  const user = await resolveUser({
    clerkId,
    email,
    name: undefined,
    phone,
    stripeCustomerId,
  })

  if (!user) {
    console.warn("Stripe webhook: user resolution failed", {
      hasClerkId: Boolean(clerkId),
      hasEmail: Boolean(email),
    })
    throw new Error("Stripe webhook user resolution incomplete")
  }

  const status = normalizePersistedPurchaseStatus(intent.status)

  // Fetch existing metadata to avoid clobbering stripeFailure on success
  // Note: existingByIntent is null here (we returned early if it existed),
  // so existingPurchase will always be null — kept for symmetry with checkout handler.
  const existingPurchase = await prisma.purchase.findUnique({
    where: { stripePaymentIntentId: intent.id },
    select: { metadata: true },
  })

  return processPaidStripeEvent({
    eventId,
    upsertWhere: { stripePaymentIntentId: intent.id },
    upsertCreateIds: { stripePaymentIntentId: intent.id },
    existingMetadata: existingPurchase?.metadata,
    incomingRawMeta: intent.metadata as Record<string, unknown> | null | undefined,
    meta,
    user,
    amount,
    currency,
    status,
    purchaseName,
    email,
    phone,
    source: "stripe_webhook_intent",
    settledAt,
  })
}

async function handleSpecialClassPaymentIntent(intent: Stripe.PaymentIntent, eventId: string) {
  const metadataPurchaseId = intent.metadata.purchaseId?.trim()
  const purchase = metadataPurchaseId
    ? await prisma.purchase.findUnique({ where: { id: metadataPurchaseId } })
    : await prisma.purchase.findUnique({ where: { stripePaymentIntentId: intent.id } })
  if (!purchase) throw new Error("Special class locked Purchase missing")
  if (purchase.amount !== intent.amount || purchase.currency.toLowerCase() !== intent.currency.toLowerCase()) {
    throw new Error("Special class payment contract mismatch")
  }
  if (!purchase.stripePaymentIntentId) {
    await prisma.purchase.update({ where: { id: purchase.id }, data: { stripePaymentIntentId: intent.id } })
  } else if (purchase.stripePaymentIntentId !== intent.id) {
    throw new Error("Special class PaymentIntent linkage mismatch")
  }

  const outcome = await admitSpecialClassAuthorization(prisma, {
    purchaseId: purchase.id,
    amount: intent.amount,
    currency: intent.currency,
    eventId,
    source: "stripe_webhook_intent",
  })
  if (outcome.kind === "captured") return
  if (outcome.kind === "capture") {
    if (intent.status !== "succeeded") {
      if (intent.status !== "requires_capture") throw new Error(`Special class PaymentIntent is not capturable: ${intent.status}`)
      await stripe!.paymentIntents.capture(intent.id, {}, { idempotencyKey: `special-class:capture:${purchase.id}` })
    }
    await finalizeSpecialClassCapture(prisma, { purchaseId: purchase.id, eventId })
    return
  }
  if (intent.status !== "canceled") {
    if (intent.status !== "requires_capture") throw new Error(`Special class PaymentIntent is not cancellable: ${intent.status}`)
    await stripe!.paymentIntents.cancel(intent.id, {}, { idempotencyKey: `special-class:cancel:${purchase.id}` })
  }
  await finalizeSpecialClassNoCapacityCancellation(prisma, { purchaseId: purchase.id, eventId })
}

async function handlePaymentIntentFailure(event: Stripe.Event) {
  const intent = event.data.object as Stripe.PaymentIntent
  const failure = normalizeFailureFromPaymentIntent(intent, event)

  const purchase = await prisma.purchase.findUnique({
    where: { stripePaymentIntentId: intent.id },
  })
  if (!purchase) return // failure events never create purchases
  if (SUCCESSFUL_PURCHASE_STATUSES.includes(purchase.status)) return // status guard: never downgrade paid

  const failureMetadata = mergeFailureIntoMetadata(purchase.metadata, failure, { channel: "card", status: "failed" }) as Prisma.InputJsonValue
  if (purchase.specialClassId && purchase.classSessionId) {
    await finalizeSpecialClassPaymentFailure(prisma, { purchaseId: purchase.id, eventId: event.id, metadata: failureMetadata })
    return
  }

  await prisma.purchase.update({
    where: { id: purchase.id },
    data: {
      status: "failed",
      metadata: failureMetadata,
    },
  })
}

const INTERNAL_GENERAL_CREDIT = Object.freeze({
  courseSlug: "general-class-credit",
  packageId: "pli-internal-general-class-credit-v1",
  packageLabel: "General class credit",
  totalCredits: "1",
  isUnlimited: "false",
  validDays: "180",
})

const isBoundInternalPurchase = (purchase: {
  id: string
  userId: string
  idempotencyKey: string | null
  amount: number
  currency: string
  courseSlug: string
  packageId: string | null
  metadata: unknown
}, intent: Stripe.PaymentIntent) => {
  const metadata = intent.metadata || {}
  const attempt = readInternalAttempt(metadata.pliInternalAttempt)
  const bound = purchase.metadata && typeof purchase.metadata === "object" && !Array.isArray(purchase.metadata)
    ? purchase.metadata as Record<string, unknown>
    : null
  return purchase.userId === attempt.userId && purchase.idempotencyKey === internalAttemptKey(metadata.pliInternalAttempt) &&
    purchase.amount === 100 && purchase.currency === "usd" && purchase.courseSlug === INTERNAL_GENERAL_CREDIT.courseSlug &&
    purchase.packageId === INTERNAL_GENERAL_CREDIT.packageId && bound?.flowContext === "pli_internal_purchase_v1" &&
    bound.attemptId === attempt.id && bound.recipientUserId === attempt.userId &&
    bound.creditType === "general_class_credit" && bound.creditQuantity === 1 &&
    metadata.recipientUserId === attempt.userId && metadata.purchaseId === purchase.id
}

const isInternalPurchaseCandidate = (purchase: {
  courseSlug: string
  packageId: string | null
  metadata: unknown
}) => {
  const metadata = purchase.metadata && typeof purchase.metadata === "object" && !Array.isArray(purchase.metadata)
    ? purchase.metadata as Record<string, unknown>
    : null
  return purchase.courseSlug === INTERNAL_GENERAL_CREDIT.courseSlug ||
    purchase.packageId === INTERNAL_GENERAL_CREDIT.packageId ||
    metadata?.flowContext === "pli_internal_purchase_v1"
}

const reversalPaymentIntentId = (event: Stripe.Event) => {
  if (event.type !== "charge.refunded" && event.type !== "charge.dispute.created") return null
  const paymentIntent = (event.data.object as { payment_intent?: unknown }).payment_intent
  if (typeof paymentIntent === "string") return paymentIntent
  if (paymentIntent && typeof paymentIntent === "object" && "id" in paymentIntent && typeof paymentIntent.id === "string") {
    return paymentIntent.id
  }
  return null
}

const assertFullInternalReversal = (event: Stripe.Event, paymentIntentId: string) => {
  if (event.livemode !== true || (event.account && event.account !== approvedInternalPurchase.accountId)) {
    throw new InternalPurchaseError("Internal reversal merchant or mode mismatch", 409)
  }
  const reversal = event.data.object as {
    payment_intent?: unknown
    amount?: unknown
    amount_refunded?: unknown
    refunded?: unknown
    currency?: unknown
  }
  if (reversal.amount !== approvedInternalPurchase.amount || reversal.currency !== approvedInternalPurchase.currency) {
    throw new InternalPurchaseError("Internal reversal amount or currency requires reconciliation", 409)
  }
  const linkedPaymentIntent = reversal.payment_intent
  const linkedId = typeof linkedPaymentIntent === "string" ? linkedPaymentIntent
    : linkedPaymentIntent && typeof linkedPaymentIntent === "object" && "id" in linkedPaymentIntent && typeof linkedPaymentIntent.id === "string"
      ? linkedPaymentIntent.id
      : null
  if (linkedId !== paymentIntentId) {
    throw new InternalPurchaseError("Internal reversal payment binding requires reconciliation", 409)
  }
  if (event.type === "charge.refunded" &&
    (reversal.amount_refunded !== approvedInternalPurchase.amount || reversal.refunded !== true)) {
    throw new InternalPurchaseError("Partial internal refund requires reconciliation", 409)
  }
}

type InternalReversalCandidate = {
  paymentIntentId: string
  purchase: Purchase
}

const hasInternalReversalMarker = (event: Stripe.Event) => {
  const metadata = (event.data.object as { metadata?: unknown }).metadata
  return !!metadata && typeof metadata === "object" && !Array.isArray(metadata) &&
    (metadata as Record<string, unknown>).flowContext === "pli_internal_purchase_v1"
}

async function classifyInternalReversal(event: Stripe.Event): Promise<InternalReversalCandidate | "missing-binding" | null> {
  const paymentIntentId = reversalPaymentIntentId(event)
  if (!paymentIntentId) return null
  const purchase = await prisma.purchase.findUnique({ where: { stripePaymentIntentId: paymentIntentId } })
  if (purchase) return isInternalPurchaseCandidate(purchase) ? { paymentIntentId, purchase } : hasInternalReversalMarker(event) ? "missing-binding" : null
  // Only explicit reserved metadata can nominate an unbound Purchase. The
  // PaymentIntent retrieval and signed binding validation remain authoritative.
  if (!hasInternalReversalMarker(event)) return null
  const purchaseId = (event.data.object as { metadata?: Record<string, unknown> }).metadata?.purchaseId
  if (typeof purchaseId === "string") {
    const pendingPurchase = await prisma.purchase.findUnique({ where: { id: purchaseId } })
    if (pendingPurchase && isInternalPurchaseCandidate(pendingPurchase) &&
      (pendingPurchase.stripePaymentIntentId === null || pendingPurchase.stripePaymentIntentId === paymentIntentId)) {
      return { paymentIntentId, purchase: pendingPurchase }
    }
  }
  return "missing-binding"
}

async function completeInternalWebhookEventTx(tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0], eventId: string, purchaseId?: string) {
  await tx.stripeWebhookEvent.update({
    where: { eventId },
    data: { status: "completed", ...(purchaseId ? { purchaseId } : {}), completedAt: new Date(), updatedAt: new Date() },
  })
}

async function persistInternalManualResolution(eventId: string, reason: string, purchaseId?: string) {
  await prisma.$transaction(async (tx) => {
    if (purchaseId) {
      await tx.purchase.updateMany({
        where: { id: purchaseId, status: { in: ["pending", "paid"] } },
        data: { status: "reversed" },
      })
    }
    await markStripeWebhookEventManualResolutionTx(tx, { eventId, resolutionReason: reason, purchaseId })
  })
}

async function fulfillInternalPaymentIntent(intent: Stripe.PaymentIntent, eventId: string) {
  if (intent.status !== "succeeded") {
    await completeStripeWebhookEvent(eventId)
    return
  }
  const purchaseId = intent.metadata?.purchaseId
  if (!purchaseId) throw new InternalPurchaseError("Internal purchase identity is missing", 400)

  await prisma.$transaction(async (tx) => {
    const purchase = await tx.purchase.findUnique({ where: { id: purchaseId } })
    if (!purchase || !isBoundInternalPurchase(purchase, intent)) {
      throw new InternalPurchaseError("Internal purchase binding requires reconciliation", 409)
    }
    // A reversal tombstone always wins, including a paid event delivered later.
    if (purchase.status === "reversed") {
      await completeInternalWebhookEventTx(tx, eventId, purchase.id)
      return
    }
    if (purchase.status !== "paid") {
      const updated = await tx.purchase.updateMany({
        where: {
          id: purchase.id,
          userId: purchase.userId,
          idempotencyKey: purchase.idempotencyKey,
          status: "pending",
          OR: [{ stripePaymentIntentId: null }, { stripePaymentIntentId: intent.id }],
        },
        data: { status: "paid", stripePaymentIntentId: intent.id },
      })
      if (updated.count !== 1) {
        const current = await tx.purchase.findUnique({ where: { id: purchase.id } })
        if (current?.status === "reversed") {
          await completeInternalWebhookEventTx(tx, eventId, purchase.id)
          return
        }
        throw new InternalPurchaseError("Internal purchase settlement conflict", 409)
      }
    } else if (purchase.stripePaymentIntentId !== intent.id) {
      throw new InternalPurchaseError("Internal payment identity mismatch", 409)
    }

    await syncPackagePurchaseFromPaidPurchase({
      userId: purchase.userId,
      purchaseId: purchase.id,
      tx,
      source: "stripe_internal_terminal",
      metadata: {
        courseSlug: INTERNAL_GENERAL_CREDIT.courseSlug,
        packageId: INTERNAL_GENERAL_CREDIT.packageId,
        packageLabel: INTERNAL_GENERAL_CREDIT.packageLabel,
        packageTotalCredits: INTERNAL_GENERAL_CREDIT.totalCredits,
        packageIsUnlimited: INTERNAL_GENERAL_CREDIT.isUnlimited,
        packageValidDays: INTERNAL_GENERAL_CREDIT.validDays,
      },
    })
    await completeInternalWebhookEventTx(tx, eventId, purchase.id)
  })
}

const preparedNativePurchaseProof = (purchase: Pick<Purchase, "id" | "userId" | "amount" | "currency" | "idempotencyKey" | "metadata">): PreparedNativePaymentPurchase => {
  if (!purchase.idempotencyKey || !purchase.metadata || typeof purchase.metadata !== "object" || Array.isArray(purchase.metadata)) {
    throw new Error("Prepared native purchase proof is missing")
  }
  return {
    id: purchase.id,
    userId: purchase.userId,
    amount: purchase.amount,
    currency: purchase.currency,
    idempotencyKey: purchase.idempotencyKey,
    fulfillmentMetadata: preparedNativeFulfillmentMetadata(purchase.metadata),
  }
}

const PREPARED_NATIVE_FULFILLABLE_STATUSES = ["pending", "failed"]

async function fulfillPreparedNativePaymentIntent(intent: Stripe.PaymentIntent, eventId: string) {
  if (intent.status !== "succeeded" || !intent.metadata || typeof intent.metadata.purchaseId !== "string") {
    throw new Error("Prepared native payment is incomplete")
  }
  // The event provides only the closed Purchase key. Every proof fact and all
  // fulfillment selection values are read from the durable Purchase instead.
  const initial = await prisma.purchase.findUnique({ where: { id: intent.metadata.purchaseId } })
  if (!initial) throw new Error("Prepared native purchase is missing")
  // Checked before the proof: a desk collection rewrites settlement metadata, and this path
  // only records the event for manual resolution, it never fulfills.
  if (isVerifyCollectedAtDesk(initial.metadata)) {
    await recordCollectedAtDeskManualResolution(eventId, initial.id)
    return
  }
  validatePreparedNativePaymentIntent(intent, undefined, preparedNativePurchaseProof(initial))

  const fulfillment = await prisma.$transaction(async (tx) => {
    const purchase = await tx.purchase.findUnique({ where: { id: initial.id } })
    if (!purchase) throw new Error("Prepared native purchase is missing")
    const proof = preparedNativePurchaseProof(purchase)
    validatePreparedNativePaymentIntent(intent, undefined, proof)

    // A reversal/manual-resolution tombstone always wins over paid delivery.
    if (purchase.status === "reversed") {
      await completeInternalWebhookEventTx(tx, eventId, purchase.id)
      return null
    }
    // A recorded decline does not end the attempt: Stripe Terminal may retry the same
    // PaymentIntent, so a later success still fulfills a failed prepared Purchase.
    if (PREPARED_NATIVE_FULFILLABLE_STATUSES.includes(purchase.status)) {
      if (purchase.stripePaymentIntentId && purchase.stripePaymentIntentId !== intent.id) {
        throw new Error("Prepared native payment identity mismatch")
      }
      const updated = await tx.purchase.updateMany({
        where: { id: purchase.id, status: { in: PREPARED_NATIVE_FULFILLABLE_STATUSES }, OR: [{ stripePaymentIntentId: null }, { stripePaymentIntentId: intent.id }] },
        data: { status: "paid", stripePaymentIntentId: intent.id },
      })
      if (updated.count !== 1) {
        const current = await tx.purchase.findUnique({ where: { id: purchase.id } })
        if (current?.status === "reversed") {
          await completeInternalWebhookEventTx(tx, eventId, purchase.id)
          return null
        }
        if (current?.status !== "paid" || current.stripePaymentIntentId !== intent.id) {
          throw new Error("Prepared native payment identity mismatch")
        }
      }
    } else if (purchase.status !== "paid" || purchase.stripePaymentIntentId !== intent.id) {
      throw new Error("Prepared native payment identity mismatch")
    }

    const metadata = proof.fulfillmentMetadata
    // A staff terminal charge carrier fans out into its line items instead of fulfilling itself.
    if (readStaffChargeId(purchase.metadata)) {
      const terminalCharge = await fulfillTerminalChargeCarrierTx(tx, { carrier: purchase, paymentIntentId: intent.id })
      return { purchase, metadata, packagePurchaseId: undefined, terminalCharge }
    }
    const packagePurchase = await syncPackagePurchaseFromPaidPurchase({
      userId: purchase.userId,
      purchaseId: purchase.id,
      tx,
      source: "stripe_prepared_native",
      metadata: {
        courseSlug: purchase.courseSlug,
        packageId: purchase.packageId || undefined,
        packageLabel: metadata.packageLabel,
        packageTotalCredits: metadata.packageTotalCredits,
        packageIsUnlimited: metadata.packageIsUnlimited,
        packageCadence: metadata.packageCadence,
        packageMakeUps: metadata.packageMakeUps,
        packageValidDays: metadata.packageValidDays,
      },
    })
    return { purchase, metadata, packagePurchaseId: packagePurchase?.id, terminalCharge: null }
  })
  if (!fulfillment) return

  if (fulfillment.terminalCharge) {
    // Outstanding purchases the charge settled get the shared mark_paid side effects after commit.
    await applyTerminalChargeOutstandingSideEffects(fulfillment.terminalCharge)
    await prisma.$transaction(async (tx) => {
      await completeInternalWebhookEventTx(tx, eventId, fulfillment.purchase.id)
    })
    return
  }

  // Attendance owns its root transaction and must observe the committed package.
  // Its shared paid-Purchase guard remains the reversal/tombstone boundary.
  await syncScheduledAttendanceFromPurchase({
    userId: fulfillment.purchase.userId,
    purchaseId: fulfillment.purchase.id,
    courseSlug: fulfillment.purchase.courseSlug,
    courseTitle: fulfillment.purchase.courseTitle,
    date: fulfillment.metadata.date,
    time: fulfillment.metadata.time,
    packagePurchaseId: fulfillment.packagePurchaseId,
    preferredStatus: resolveAttendanceStatusForFlow({
      metadata: fulfillment.metadata as StripeMetadata,
      hasPackagePurchase: Boolean(fulfillment.packagePurchaseId),
    }),
    source: "stripe_prepared_native",
  })

  // Event completion follows attendance in its own transaction. A failure above
  // leaves the event retryable; paid Purchase/package/attendance operations are idempotent.
  await prisma.$transaction(async (tx) => {
    await completeInternalWebhookEventTx(tx, eventId, fulfillment.purchase.id)
  })
}

const PREPARED_NATIVE_FAILURE_STATUS_BY_EVENT: Partial<Record<Stripe.Event.Type, PreparedNativeFailureStatus>> = {
  "payment_intent.payment_failed": "failed",
  "payment_intent.canceled": "canceled",
}

// Records a declined/canceled prepared native attempt on its unpaid Purchase so staff can
// verify it. Never fulfills, never binds a PaymentIntent, never downgrades a paid row.
async function recordPreparedNativePaymentFailure(intent: Stripe.PaymentIntent, event: Stripe.Event, status: PreparedNativeFailureStatus) {
  const purchaseId = intent.metadata?.purchaseId
  const purchase = typeof purchaseId === "string" ? await prisma.purchase.findUnique({ where: { id: purchaseId } }) : null
  let bound = false
  if (purchase && isPreparedNativePurchase(purchase) &&
      (purchase.stripePaymentIntentId === null || purchase.stripePaymentIntentId === intent.id)) {
    try {
      validatePreparedNativePaymentIntent(intent, undefined, preparedNativePurchaseProof(purchase))
      bound = true
    } catch {
      bound = false
    }
  }
  // A canceled PaymentIntent is unbound when its Purchase is reopened for retry; its late
  // events must never touch the new attempt.
  if (purchase && bound && purchase.stripePaymentIntentId === null && isCanceledLoggedPaymentIntent(purchase.metadata, intent.id)) {
    bound = false
  }
  if (!purchase || !bound) {
    console.warn("[native-m2-webhook:failure-binding-mismatch]", { eventId: event.id, eventType: event.type })
    await prisma.$transaction(async (tx) => completeInternalWebhookEventTx(tx, event.id))
    return
  }
  await prisma.$transaction(async (tx) => {
    // Every attempt is logged (History), including a repeat decline on an already failed row.
    // Paid, reversed, or any other non-attempt status is never overwritten.
    await recordPreparedNativeAttemptFailure(tx, purchase, intent, event, status)
    // A canceled staff terminal charge carrier also ends its charge if it is still collecting.
    await recordTerminalChargeCarrierFailureTx(tx, { carrier: purchase, status, paymentIntentId: intent.id })
    await completeInternalWebhookEventTx(tx, event.id, purchase.id)
  })
}

async function handleReservedPreparedNativePaymentEvent(event: Stripe.Event) {
  // Only a succeeded PaymentIntent fulfills. A declined/canceled PaymentIntent is recorded
  // on its pending Purchase (verify state, never debt). Other PaymentIntent lifecycle events
  // and Charge events (Stripe copies PaymentIntent metadata onto Charges) are acknowledged
  // as no-ops so they neither fulfill nor trigger endless retries.
  const failureStatus = PREPARED_NATIVE_FAILURE_STATUS_BY_EVENT[event.type]
  if (event.type !== "payment_intent.succeeded" && !failureStatus) {
    console.info("[native-m2-webhook:non-fulfilling-event-acknowledged]", { eventType: event.type })
    return NextResponse.json({ received: true })
  }
  const claim = await claimStripeWebhookEvent(event.id, event.type)
  if (claim === "duplicate") return new NextResponse("Event already processed", { status: 200 })
  if (claim === "in-flight") return new NextResponse("Event is currently being processed", { status: 409 })
  try {
    if (failureStatus) await recordPreparedNativePaymentFailure(event.data.object as Stripe.PaymentIntent, event, failureStatus)
    else await fulfillPreparedNativePaymentIntent(event.data.object as Stripe.PaymentIntent, event.id)
  } catch {
    await markStripeWebhookEventFailed(event.id)
    return new NextResponse(failureStatus ? "Prepared native payment failure recording failed" : "Prepared native payment fulfillment failed", { status: 500 })
  }
  return NextResponse.json({ received: true })
}

const isReservedPreparedNativePaymentEvent = (event: Stripe.Event) =>
  isReservedPreparedNativePaymentMetadata((event.data.object as { metadata?: unknown }).metadata)

const isPreparedNativePurchase = (purchase: Pick<Purchase, "idempotencyKey" | "metadata">) => {
  const metadata = purchase.metadata && typeof purchase.metadata === "object" && !Array.isArray(purchase.metadata)
    ? purchase.metadata as Record<string, unknown>
    : null
  return metadata?.paymentSurface === "native_m2_prepare" || Boolean(purchase.idempotencyKey?.startsWith("native-m2-prepared:"))
}

type PreparedNativeReversalCandidate = { purchaseId: string | null }

// Refunds and disputes on prepared native payments have no automatic credit
// reversal rule yet. They are classified before the reserved fulfillment path so
// they are never swallowed, and are recorded for manual resolution instead.
async function classifyPreparedNativeReversal(event: Stripe.Event): Promise<PreparedNativeReversalCandidate | null> {
  const paymentIntentId = reversalPaymentIntentId(event)
  if (!paymentIntentId) return null
  if (isReservedPreparedNativePaymentEvent(event)) {
    const purchaseId = (event.data.object as { metadata?: Record<string, unknown> }).metadata?.purchaseId
    const purchase = typeof purchaseId === "string" ? await prisma.purchase.findUnique({ where: { id: purchaseId } }) : null
    const bound = !!purchase && isPreparedNativePurchase(purchase) &&
      (purchase.stripePaymentIntentId === null || purchase.stripePaymentIntentId === paymentIntentId)
    return { purchaseId: bound ? purchase.id : null }
  }
  const purchase = await prisma.purchase.findUnique({ where: { stripePaymentIntentId: paymentIntentId } })
  return purchase && isPreparedNativePurchase(purchase) ? { purchaseId: purchase.id } : null
}

async function handlePreparedNativeReversalEvent(event: Stripe.Event, candidate: PreparedNativeReversalCandidate) {
  const claim = await claimStripeWebhookEvent(event.id, event.type)
  if (claim === "duplicate") return new NextResponse("Event already processed", { status: 200 })
  if (claim === "in-flight") return new NextResponse("Event is currently being processed", { status: 409 })
  const resolutionReason = candidate.purchaseId
    ? "prepared_native_reversal_requires_review"
    : "prepared_native_purchase_binding_missing"
  try {
    await markStripeWebhookEventManualResolutionTx(prisma, { eventId: event.id, resolutionReason, purchaseId: candidate.purchaseId })
  } catch {
    await markStripeWebhookEventFailed(event.id)
    return new NextResponse("Prepared native reversal recording failed", { status: 500 })
  }
  console.warn("[native-m2-reversal:manual-resolution-required]", {
    eventId: event.id, eventType: event.type, purchaseId: candidate.purchaseId,
  })
  return NextResponse.json({ received: true })
}

async function handleVerifiedInternalPaymentEvent(event: Stripe.Event) {
  const claim = await claimStripeWebhookEvent(event.id, event.type)
  if (claim === "duplicate") return new NextResponse("Event already processed", { status: 200 })
  if (claim === "in-flight") return new NextResponse("Event is currently being processed", { status: 409 })
  try {
    await fulfillInternalPaymentIntent(event.data.object as Stripe.PaymentIntent, event.id)
  } catch {
    await markStripeWebhookEventFailed(event.id)
    return new NextResponse("Internal payment fulfillment failed", { status: 500 })
  }
  return NextResponse.json({ received: true })
}

async function handleInternalReversalEvent(event: Stripe.Event, candidate: InternalReversalCandidate | "missing-binding") {
  const claim = await claimStripeWebhookEvent(event.id, event.type)
  if (claim === "duplicate") return new NextResponse("Event already processed", { status: 200 })
  if (claim === "in-flight") return new NextResponse("Event is currently being processed", { status: 409 })
  if (candidate === "missing-binding") {
    await persistInternalManualResolution(event.id, "purchase_binding_missing")
    return NextResponse.json({ received: true })
  }
  // Disabled is a terminal, non-retryable manual path. Tombstoning precedes
  // acknowledgement so a later paid replay can never regrant this credit.
  if (!internalPurchaseCreditReversalEnabled()) {
    await persistInternalManualResolution(event.id, "reversal_feature_disabled", candidate.purchase.id)
    return NextResponse.json({ received: true })
  }

  try {
    if (!stripe) throw new Error("Stripe client unavailable after webhook signature verification")
    const intent = await stripe.paymentIntents.retrieve(candidate.paymentIntentId)
    assertFullInternalReversal(event, candidate.paymentIntentId)
    const ticket = intent.metadata?.pliInternalAttempt
    if (typeof ticket !== "string") throw new InternalPurchaseError("Internal reversal payment binding requires reconciliation", 409)
    validateInternalIntent(intent, ticket, candidate.purchase.id)
    if (!isBoundInternalPurchase(candidate.purchase, intent)) {
      throw new InternalPurchaseError("Internal reversal purchase binding requires reconciliation", 409)
    }

    await prisma.$transaction(async (tx) => {
      const purchase = await tx.purchase.findUnique({ where: { id: candidate.purchase.id } })
      if (!purchase) {
        await markStripeWebhookEventManualResolutionTx(tx, {
          eventId: event.id, resolutionReason: "purchase_binding_missing",
        })
        return
      }
      if (purchase.status === "reversed") {
        await completeInternalWebhookEventTx(tx, event.id, purchase.id)
        return
      }
      const tombstoned = await tx.purchase.updateMany({
        where: {
          id: purchase.id,
          status: { in: ["pending", "paid"] },
          OR: [{ stripePaymentIntentId: null }, { stripePaymentIntentId: candidate.paymentIntentId }],
        },
        data: { status: "reversed" },
      })
      if (tombstoned.count !== 1) {
        await markStripeWebhookEventManualResolutionTx(tx, {
          eventId: event.id, purchaseId: purchase.id, resolutionReason: "purchase_status_ambiguous",
        })
        return
      }
      // Do not branch on the Purchase snapshot captured before tombstoning.
      // The guarded package outcome is fresh transaction state: before-paid
      // has no package to revoke; paid-before-reversal either revokes it or
      // retains its history for manual resolution.
      const outcome = await revokeUnusedInternalPackagePurchaseTx(tx, { purchaseId: purchase.id, userId: purchase.userId })
      if (outcome === "manual-resolution") {
        await markStripeWebhookEventManualResolutionTx(tx, {
          eventId: event.id, purchaseId: purchase.id, resolutionReason: "credit_consumed_or_ambiguous",
        })
        return
      }
      await completeInternalWebhookEventTx(tx, event.id, purchase.id)
    })
  } catch (error) {
    if (error instanceof InternalPurchaseError) {
      await persistInternalManualResolution(event.id, "internal_binding_invalid", candidate.purchase.id)
      return NextResponse.json({ received: true })
    }
    await markStripeWebhookEventFailed(event.id)
    return new NextResponse("Internal reversal processing failed", { status: 500 })
  }

  return NextResponse.json({ received: true })
}

async function handleCheckoutSessionTerminal(event: Stripe.Event, status: "expired" | "failed") {
  const session = event.data.object as Stripe.Checkout.Session
  const failure = normalizeFailureFromCheckoutSession(session, event)

  const purchase = await prisma.purchase.findUnique({
    where: { stripeCheckoutSessionId: session.id },
  })
  if (!purchase) return // failure events never create purchases
  if (SUCCESSFUL_PURCHASE_STATUSES.includes(purchase.status)) return // status guard: never downgrade paid

  await prisma.purchase.update({
    where: { id: purchase.id },
    data: {
      status,
      metadata: mergeFailureIntoMetadata(purchase.metadata, failure, { channel: "checkout", status }) as Prisma.InputJsonValue,
    },
  })
}

export async function POST(req: Request) {
  if (!stripe || !webhookSecret) {
    return new NextResponse("Stripe not configured", { status: 500 })
  }

  const signature = (await headers()).get("stripe-signature")
  if (!signature) {
    return new NextResponse("Missing Stripe signature", { status: 400 })
  }

  const body = await req.text()
  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret)
  } catch (err) {
    console.error("Stripe webhook: failed to construct event from signature", err)
    const message = err instanceof Error ? err.message : "Unknown error"
    return new NextResponse(`Webhook error: ${message}`, { status: 400 })
  }

  // Reversals are routed before the reserved fulfillment path so Charge and
  // Dispute events carrying copied prepared-native metadata are never swallowed.
  if (event.type === "charge.refunded" || event.type === "charge.dispute.created") {
    const reversal = await classifyInternalReversal(event)
    if (reversal) return handleInternalReversalEvent(event, reversal)
    const preparedNativeReversal = await classifyPreparedNativeReversal(event)
    if (preparedNativeReversal) return handlePreparedNativeReversalEvent(event, preparedNativeReversal)
  }

  // Reserved markers never fall through to ordinary checkout or historical USD1 handling.
  if (isReservedPreparedNativePaymentEvent(event)) return handleReservedPreparedNativePaymentEvent(event)

  // Reserved internal markers are verified before ordinary processing and dispatched only to their fulfillment path.
  try {
    if (isVerifiedInternalPaymentEvent(event)) return handleVerifiedInternalPaymentEvent(event)
  } catch (error) {
    return NextResponse.json({ error: "Internal payment event requires reconciliation" }, {
      status: error instanceof InternalPurchaseError ? error.status : 400,
    })
  }

  // Claim-then-process: the eventId unique constraint is the lock (design §3/§4).
  // No StripeWebhookEvent row is ever written for a signature failure (handled above).
  const claim = await claimStripeWebhookEvent(event.id, event.type)
  if (claim === "duplicate") {
    try {
      await repairCompletedPublicBooking(event)
    } catch {
      console.warn("booking_email_replay_repair_failed")
      return new NextResponse("Booking email repair unavailable", { status: 503 })
    }
    return new NextResponse("Event already processed", { status: 200 })
  }
  if (claim === "in-flight") {
    // Distinct log tag from the 500/processing-failure path — a healthy system
    // shows occasional 409s under Stripe's near-duplicate delivery behavior;
    // a SPIKE in rate is the actionable signal, not any single occurrence.
    console.warn("stripe_webhook_in_flight", { eventId: event.id, eventType: event.type })
    return new NextResponse("Event is currently being processed", { status: 409 })
  }

  let outcome: PaidEventOutcome = undefined
  try {
    switch (event.type) {
      case "checkout.session.completed":
        outcome = await handleCheckoutSession(event.data.object as Stripe.Checkout.Session, event.id, new Date(event.created * 1000))
        break
      case "payment_intent.succeeded":
      case "payment_intent.amount_capturable_updated":
        outcome = await handlePaymentIntent(event.data.object, event.id, new Date(event.created * 1000), event.type === "payment_intent.succeeded")
        break
      case "payment_intent.payment_failed":
        await handlePaymentIntentFailure(event)
        break
      case "checkout.session.expired":
        await handleCheckoutSessionTerminal(event, "expired")
        break
      case "checkout.session.async_payment_failed":
        await handleCheckoutSessionTerminal(event, "failed")
        break
      default:
        break
    }
  } catch (err) {
    console.error("Stripe webhook handler failed", err)
    Sentry.captureException(err, { tags: { eventType: event.type, eventId: event.id } })
    await markStripeWebhookEventFailed(event.id)
    return new NextResponse("Webhook handler failed", { status: 500 })
  }

  // Completion write is isolated in its own try/catch, separate from the
  // processing try/catch above, so a bookkeeping-write failure after real
  // success is never confused with (or triggers the same remediation as) an
  // actual processing failure (design §4 step 6, ADR-4).
  // A manual_resolution row is already terminal; marking it completed would hide it from staff.
  if (outcome === "manual_resolution") return NextResponse.json({ received: true })

  const completionRecorded = await markEventCompletedWithRetry(event.id, event.type)
  if (!completionRecorded) return new NextResponse("Webhook completion could not be recorded", { status: 500 })

  if (outcome) {
    try {
      await outcome()
    } catch {
      // The claim is completed, so Stripe's retry can only repair mail.
      console.warn("booking_email_paid_enqueue_failed")
      return new NextResponse("Webhook handler failed", { status: 500 })
    }
  }

  return NextResponse.json({ received: true })
}

const COMPLETION_WRITE_MAX_ATTEMPTS = 3

async function markEventCompletedWithRetry(eventId: string, eventType: string): Promise<boolean> {
  for (let attempt = 1; attempt <= COMPLETION_WRITE_MAX_ATTEMPTS; attempt++) {
    try {
      await completeStripeWebhookEvent(eventId)
      return true
    } catch (err) {
      if (attempt < COMPLETION_WRITE_MAX_ATTEMPTS) continue
      // Business processing is idempotent, so leave the claim incomplete and
      // return non-2xx. Stripe can safely retry until completion is durable.
      console.error("stripe_webhook_completion_write_exhausted", { eventId, eventType, err })
      return false
    }
  }
  return false
}
