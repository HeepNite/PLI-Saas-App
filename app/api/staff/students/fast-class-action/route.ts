import { NextResponse } from "next/server"
import { Prisma } from "@prisma/client"
import { buildTodayTerminalClasses, resolveCurrentTerminalClass } from "@/lib/checkin/terminal-current-class"
import { findConsecutiveLinkBetween } from "@/lib/course-links"
import { reservePackageCreditForAttendanceTx } from "@/lib/packages"
import { ensureAttendancePackagePurchase } from "@/lib/purchase-attendance"
import { prisma } from "@/lib/prisma"
import { getClientIp } from "@/lib/security/rate-limit"
import { canAccessStaffPortalSection } from "@/lib/security/staff-access"
import { withStaffGuard } from "@/lib/security/with-staff-guard"
import { authorizeStudentOperationalRequest } from "@/lib/security/staff-portal-auth"
import { PURCHASE_SOURCE, PURCHASE_STATUS, SETTLEMENT_STATUS } from "@/lib/payment-constants"
import { isCompletedPaymentStatus, isPendingProcessablePurchase, normalizeSettlementStatus } from "@/app/api/staff/payments/shared"
import { asObject, asText } from "@/lib/shared"
import { SALSA_MUSICALIDAD } from "@/lib/special-salsa-class/musicalidad"
import { recordJanuaryReceipt } from "./january-receipt"

export const runtime = "nodejs"

const DEFAULT_DROP_IN_CENTS = 2000
const SERIALIZABLE_RETRY_ATTEMPTS = 3
const isOpenCashPurchase = (purchase: { status: string; amount: number }) => purchase.status !== "paid" ? purchase.amount : undefined
const COMPLETED_PURCHASE_MESSAGE = "This student already has a completed purchase for this class."
const COMPLETED_PURCHASE_ERROR = "COMPLETED_PURCHASE"

// "expired" is written by stripe/webhook/route.ts for terminal checkout sessions; PURCHASE_STATUS has no EXPIRED key
const IGNORED_PURCHASE_STATUSES: string[] = [PURCHASE_STATUS.FAILED, PURCHASE_STATUS.REFUNDED, "expired"]

type ClassSlot = { userId: string; courseSlug: string; date: string; time: string; attendanceId?: string }
type SlotPurchaseClient = Pick<Prisma.TransactionClient, "purchase">
type SlotPurchaseRow = {
  id: string
  userId: string
  amount: number
  status: string
  metadata: unknown
  stripePaymentIntentId: string | null
  stripeCheckoutSessionId: string | null
}

const SLOT_PURCHASE_SELECT = {
  id: true, userId: true, amount: true, status: true, metadata: true,
  stripePaymentIntentId: true, stripeCheckoutSessionId: true,
} as const

const buildSlotPurchaseWhere = (slot: ClassSlot) => ({
  userId: slot.userId,
  courseSlug: slot.courseSlug,
  status: { notIn: IGNORED_PURCHASE_STATUSES },
  OR: [
    { AND: [
      { metadata: { path: ["date"], equals: slot.date } },
      { metadata: { path: ["time"], equals: slot.time } },
    ] },
    ...(slot.attendanceId ? [{ metadata: { path: ["attendanceId"], equals: slot.attendanceId } }] : []),
  ],
})

// Module-local: paid on any channel — completed status, or staff settlement flag.
const isSettledPurchase = (purchase: { status: string; metadata: unknown }) =>
  isCompletedPaymentStatus(purchase.status) ||
  normalizeSettlementStatus(asObject(purchase.metadata).settlementStatus) === SETTLEMENT_STATUS.PAID

const resolveSlotPurchase = async (db: SlotPurchaseClient, slot: ClassSlot) => {
  const purchases: SlotPurchaseRow[] = await db.purchase.findMany({
    where: buildSlotPurchaseWhere(slot),
    orderBy: { createdAt: "asc" },
    select: SLOT_PURCHASE_SELECT,
  })
  const paid = purchases.find(isSettledPurchase)
  if (paid) return { purchase: paid, settled: true as const }
  const reusable = purchases.find(isPendingProcessablePurchase)
  return reusable ? { purchase: reusable, settled: false as const } : null
}

const backfillAttendanceId = async (tx: Prisma.TransactionClient, purchase: SlotPurchaseRow, attendanceId: string) => {
  const metadata = asObject(purchase.metadata)
  if (metadata.attendanceId === attendanceId) return purchase
  return tx.purchase.update({
    where: { id: purchase.id },
    data: { metadata: { ...metadata, attendanceId } as Prisma.InputJsonObject },
  })
}

const isSerializableConflict = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034"

const runSerializableTransaction = async <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) => {
  for (let attempt = 1; attempt <= SERIALIZABLE_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await prisma.$transaction(callback, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      })
    } catch (error) {
      if (!isSerializableConflict(error) || attempt === SERIALIZABLE_RETRY_ATTEMPTS) throw error
    }
  }
  throw new Error("Unable to complete transaction")
}

const parseBody = async (req: Request) => {
  try {
    return asObject(await req.json())
  } catch {
    return null
  }
}

const findUsablePackage = async (userId: string, courseSlug: string, now: Date) => {
  const packages = await prisma.packagePurchase.findMany({
    where: {
      userId,
      status: "active",
      AND: [
        {
          OR: [
            { courseSlug },
            { packagePlan: { courseSlugs: { has: courseSlug } } },
            { courseSlug: null, packagePlanId: null },
          ],
        },
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        { OR: [{ isUnlimited: true, remainingCredits: null }, { remainingCredits: { gt: 0 } }] },
      ],
    },
    select: {
      id: true,
      packageId: true,
      packageLabel: true,
      courseSlug: true,
      isUnlimited: true,
      remainingCredits: true,
      expiresAt: true,
      status: true,
      packagePlan: { select: { courseSlugs: true } },
    },
    orderBy: [{ expiresAt: "asc" }, { purchasedAt: "desc" }],
    take: 10,
  })
  return packages[0] || null
}

const resolveCurrentClass = async (now: Date) => {
  const activeCourses = await prisma.courseCatalog.findMany({
    where: { active: true },
    orderBy: [{ createdAt: "asc" }],
  })
  return resolveCurrentTerminalClass(buildTodayTerminalClasses(activeCourses, now), now)
}

const resolveExistingClassPurchaseBlock = async (userId: string, currentClass: NonNullable<Awaited<ReturnType<typeof resolveCurrentClass>>>) => {
  const match = await resolveSlotPurchase(prisma, { userId, courseSlug: currentClass.slug, date: currentClass.date, time: currentClass.time })
  if (!match?.settled) return null
  return { code: "completed_purchase", message: COMPLETED_PURCHASE_MESSAGE }
}

const buildPromoOffer = async (input: {
  mode: "fast_pay" | "fast_sign_in"
  currentCourseSlug: string
  currentClassTime: string
  now: Date
}) => {
  const links = await prisma.courseLink.findMany({
    where: {
      active: true,
      OR: [{ courseSlugA: input.currentCourseSlug }, { courseSlugB: input.currentCourseSlug }],
    },
  })
  for (const link of links) {
    const linkedCourseSlug = link.courseSlugA === input.currentCourseSlug ? link.courseSlugB : link.courseSlugA
    const linkedCourse = await prisma.courseCatalog.findUnique({ where: { slug: linkedCourseSlug } })
    if (!linkedCourse) continue
    const today = buildTodayTerminalClasses([linkedCourse], input.now)[0]
    const linkedTime = today?.availableTimes.find((time) => time > input.currentClassTime)
    if (!today || !linkedTime) continue
    const priceCents = input.mode === "fast_sign_in" ? link.packageHolderConsecutiveCents : link.dropInConsecutiveCents
    if (!priceCents || priceCents <= 0) continue
    return { linkedCourseSlug, linkedCourseTitle: linkedCourse.title, priceCents, linkedFromCourseSlug: input.currentCourseSlug }
  }
  return null
}

const createPromoCash = async (input: { userId: string; linkedCourseSlug: string; linkedFromCourseSlug: string; priceCents: number; now: Date }) => {
  const link = await findConsecutiveLinkBetween(input.linkedFromCourseSlug, input.linkedCourseSlug)
  if (!link) return { error: "No active consecutive link found for this course pair", status: 400 as const }

  const course = await prisma.courseCatalog.findUnique({ where: { slug: input.linkedCourseSlug } })
  if (!course) return { error: "Linked course not found", status: 404 as const }
  const linkedToday = buildTodayTerminalClasses([course], input.now)[0]
  const time = linkedToday?.availableTimes[0]
  if (!linkedToday || !time) return { error: "Linked class is not available today", status: 409 as const }
  const linkedClass = resolveCurrentTerminalClass([{ ...linkedToday, availableTimes: [time] }], input.now)
  if (!linkedClass) return { error: "Unable to resolve linked class", status: 409 as const }

  let result
  try {
    result = await runSerializableTransaction(async (tx) => {
      const session = await tx.classSession.upsert({
        where: { courseSlug_startsAt: { courseSlug: linkedClass.slug, startsAt: linkedClass.startsAt } },
        update: { title: linkedClass.title, durationMinutes: linkedClass.durationMinutes ?? 60 },
        create: { courseSlug: linkedClass.slug, title: linkedClass.title, startsAt: linkedClass.startsAt, durationMinutes: linkedClass.durationMinutes ?? 60 },
      })
      const existingAttendance = await tx.attendance.findUnique({ where: { userId_sessionId: { userId: input.userId, sessionId: session.id } } })
      const attendance = existingAttendance || await tx.attendance.create({
        data: {
          userId: input.userId,
          sessionId: session.id,
          status: "checked_in_no_package",
          checkedInAt: input.now,
          metadata: { source: "staff_fast_action_promo", linkedFromCourseSlug: input.linkedFromCourseSlug, qrDate: linkedClass.date, qrTime: linkedClass.time },
        },
      })
      const slotMatch = await resolveSlotPurchase(tx, { userId: input.userId, courseSlug: linkedClass.slug, date: linkedClass.date, time: linkedClass.time, attendanceId: attendance.id })
      if (slotMatch?.settled) throw new Error(COMPLETED_PURCHASE_ERROR)
      const purchase = slotMatch
        ? await backfillAttendanceId(tx, slotMatch.purchase, attendance.id)
        : await tx.purchase.create({
            data: {
              userId: input.userId,
              courseSlug: linkedClass.slug,
              courseTitle: linkedClass.title,
              amount: input.priceCents,
              currency: "usd",
              status: "pending",
              participants: 1,
              metadata: { paymentChannel: "cash", settlementStatus: "pending", purchaseSource: PURCHASE_SOURCE.KIOSK, source: "staff_fast_action_promo", date: linkedClass.date, time: linkedClass.time, attendanceId: attendance.id, linkedFromCourseSlug: input.linkedFromCourseSlug },
            },
          })
      return { attendance, purchase }
    })
  } catch (error) {
    if (error instanceof Error && error.message === COMPLETED_PURCHASE_ERROR) {
      return { error: COMPLETED_PURCHASE_MESSAGE, status: 409 as const, code: "completed_purchase" as const }
    }
    throw error
  }
  return { mode: "promo_cash" as const, attendanceId: result.attendance.id, purchaseId: result.purchase.id, outstandingBalanceAddedCents: isOpenCashPurchase(result.purchase) }
}

export async function POST(req: Request) {
  const guard = await withStaffGuard(req, {
    rateLimit: { scope: "staff:students:fast-class-action", limit: 60, windowMs: 60_000 },
    authorize: () => authorizeStudentOperationalRequest(),
  })
  if (!guard.ok) return guard.response
  const staffAuth = guard.auth

  const body = await parseBody(req)
  if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  const userId = asText(body.userId)
  if (Object.hasOwn(body, "cashReceivedFor")) {
    if (body.cashReceivedFor !== SALSA_MUSICALIDAD.key || Object.keys(body).length !== 2 || !userId || body.userId !== userId) {
      return NextResponse.json({ error: "Invalid January cash receipt request." }, { status: 400 })
    }
    // Cash settlement requires the same Students section access as staff payments.
    if (!canAccessStaffPortalSection(staffAuth.role, staffAuth.category, "students")) {
      return NextResponse.json({ error: "Insufficient role" }, { status: 403 })
    }
    const result = await recordJanuaryReceipt(userId, staffAuth, getClientIp(req))
    return "error" in result
      ? NextResponse.json({ error: result.error }, { status: result.status })
      : NextResponse.json(result)
  }
  if (!userId) return NextResponse.json({ error: "userId is required" }, { status: 400 })

  const now = new Date()
  if (body.acceptConsecutive === true) {
    const promo = asObject(body.promo)
    const result = await createPromoCash({
      userId,
      linkedCourseSlug: asText(promo.linkedCourseSlug),
      linkedFromCourseSlug: asText(promo.linkedFromCourseSlug),
      priceCents: Number(promo.priceCents),
      now,
    })
    if ("error" in result) return NextResponse.json({ error: result.error, ...("code" in result ? { code: result.code } : {}) }, { status: result.status })
    return NextResponse.json(result)
  }

  const [user, currentClass] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId } }),
    resolveCurrentClass(now),
  ])
  if (!user) return NextResponse.json({ error: "User not found" }, { status: 404 })
  if (!currentClass) return NextResponse.json({ error: "No current terminal class is available." }, { status: 409 })

  const selectedPackage = await findUsablePackage(user.id, currentClass.slug, now)
  const mode = selectedPackage ? "fast_sign_in" as const : "fast_pay" as const
  const existingPurchaseBlock = await resolveExistingClassPurchaseBlock(user.id, currentClass)
  if (existingPurchaseBlock) {
    return NextResponse.json({ error: existingPurchaseBlock.message, code: existingPurchaseBlock.code, mode }, { status: 409 })
  }
  const promoOffer = await buildPromoOffer({ mode, currentCourseSlug: currentClass.slug, currentClassTime: currentClass.time, now })
  if (body.previewOnly === true) {
    return NextResponse.json({ mode, promoOffer, previewOnly: true })
  }

  let result
  try {
    result = await runSerializableTransaction(async (tx) => {
      const session = await tx.classSession.upsert({
        where: { courseSlug_startsAt: { courseSlug: currentClass.slug, startsAt: currentClass.startsAt } },
        update: { title: currentClass.title, durationMinutes: currentClass.durationMinutes ?? 60 },
        create: { courseSlug: currentClass.slug, title: currentClass.title, startsAt: currentClass.startsAt, durationMinutes: currentClass.durationMinutes ?? 60 },
      })
      const existingAttendance = await tx.attendance.findUnique({ where: { userId_sessionId: { userId: user.id, sessionId: session.id } } })
      const attendance = existingAttendance
        ? await tx.attendance.update({ where: { id: existingAttendance.id }, data: { status: selectedPackage ? "checked_in" : "checked_in_no_package", checkedInAt: now } })
        : await tx.attendance.create({ data: { userId: user.id, sessionId: session.id, status: selectedPackage ? "checked_in" : "checked_in_no_package", checkedInAt: now, metadata: { source: "staff_fast_action", date: currentClass.date, time: currentClass.time } } })

      if (selectedPackage) {
        const reserveResult = await reservePackageCreditForAttendanceTx(tx, { packagePurchaseId: selectedPackage.id, userId: user.id, attendanceId: attendance.id, courseSlug: currentClass.slug, at: now, reason: "STAFF_FAST_SIGN_IN" })
        const packagePurchase = reserveResult.packagePurchase || selectedPackage
        await ensureAttendancePackagePurchase(tx, { attendanceId: attendance.id, userId: user.id, courseSlug: currentClass.slug, courseTitle: currentClass.title, email: user.email || null, name: user.name || null, phone: user.phone || null, packageId: packagePurchase.packageId, packagePurchaseId: packagePurchase.id, source: "staff_fast_sign_in", purchaseSource: PURCHASE_SOURCE.KIOSK, date: currentClass.date, time: currentClass.time })
        return { attendance, packagePurchase }
      }

      const slotMatch = await resolveSlotPurchase(tx, { userId: user.id, courseSlug: currentClass.slug, date: currentClass.date, time: currentClass.time, attendanceId: attendance.id })
      if (slotMatch?.settled) throw new Error(COMPLETED_PURCHASE_ERROR)
      const purchase = slotMatch
        ? await backfillAttendanceId(tx, slotMatch.purchase, attendance.id)
        : await tx.purchase.create({
            data: { userId: user.id, courseSlug: currentClass.slug, courseTitle: currentClass.title, amount: currentClass.dropInPriceCents || DEFAULT_DROP_IN_CENTS, currency: "usd", status: "pending", email: user.email || null, name: user.name || null, phone: user.phone || null, participants: 1, metadata: { paymentChannel: "cash", settlementStatus: "pending", purchaseSource: PURCHASE_SOURCE.KIOSK, source: "staff_fast_pay", date: currentClass.date, time: currentClass.time, attendanceId: attendance.id } },
          })
      return { attendance, purchase }
    })
  } catch (error) {
    if (error instanceof Error && error.message === COMPLETED_PURCHASE_ERROR) {
      return NextResponse.json({ error: COMPLETED_PURCHASE_MESSAGE, code: "completed_purchase", mode }, { status: 409 })
    }
    throw error
  }
  const promoResult = body.includeConsecutive === true && promoOffer
    ? await createPromoCash({
        userId: user.id,
        linkedCourseSlug: promoOffer.linkedCourseSlug,
        linkedFromCourseSlug: promoOffer.linkedFromCourseSlug,
        priceCents: promoOffer.priceCents,
        now,
      })
    : null
  if (promoResult && "error" in promoResult) return NextResponse.json({ error: promoResult.error, ...("code" in promoResult ? { code: promoResult.code } : {}) }, { status: promoResult.status })
  const purchase = "purchase" in result ? result.purchase : null
  const packagePurchase = "packagePurchase" in result ? result.packagePurchase : null
  return NextResponse.json({
    mode,
    attendanceId: result.attendance.id,
    purchaseId: purchase?.id,
    packagePurchaseId: packagePurchase?.id,
    outstandingBalanceAddedCents: purchase ? isOpenCashPurchase(purchase) : undefined,
    promoOffer: body.includeConsecutive === true ? null : promoOffer,
    promoResult,
  })
}
