import { NextResponse } from "next/server"
import Stripe from "stripe"
import * as Sentry from "@sentry/nextjs"
import {
  clearPreparedCheckoutAfterSuccess,
  enforceNewStudentRules,
  resolveCheckoutPreparation,
  type ApiError,
} from "@/lib/checkout"
import { parsePhotoFlowContext } from "@/lib/checkin/photo-context-policy"
import { validateCheckoutPayload, type CheckoutBody } from "@/lib/checkout/validation"
import { resolveKioskEffectiveSessionDateTime } from "@/lib/checkout/kiosk-context"
import { buildRateLimitKey, consumeRateLimit, getClientIp } from "@/lib/security/rate-limit"
import { FLOW_CONTEXT } from "@/lib/payment-constants"
import { buildQrBookingUrl } from "@/lib/checkin/qr-booking-links"
import { verifyKioskQrCashGrant } from "@/lib/checkin/kiosk-qr-cash-grant"
import { resolveSpecialClassIdentity } from "@/lib/checkout/special-class-identity"
import {
  admitSpecialClassReservation,
  failSpecialClassHold,
  findLapsedSeatHolds,
  getSpecialClassIdempotencyKey,
  isSpecialClassAdmissionClosed,
  preserveSpecialClassHold,
  updateSpecialClassPurchaseSession,
} from "@/lib/checkout/special-class-reservation"
import { closeLapsedSeatHold } from "@/lib/checkout/special-class-seat-release"
import {
  SPECIAL_SALSA_CLASS,
  getSpecialClassHoldExpiresAt,
  isSpecialClassPriceCents,
} from "@/lib/special-salsa-class/config"
import { MUSICALIDAD_HOLD_NOTICE, SALSA_MUSICALIDAD, type SalsaEvent } from "@/lib/special-salsa-class/musicalidad"
import {
  HERITAGE_PIN_CAMPAIGN_KEY,
  isHeritagePinAcquisitionDate,
  normalizeHeritagePinCountryCode,
} from "@/lib/campaigns/heritage-pin"
import type { CoursePromotionChannel } from "@/lib/promotions/course-promotions"
import { prisma } from "@/lib/prisma"
import { getTrustedCheckoutChannel } from "@/lib/checkout/trusted-checkout-channel"
import { resolveCoursePromotionCheckoutPricing } from "@/lib/checkout/course-promotion-pricing"
import { enforcePublicBookingPolicy } from "@/lib/checkout/public-booking-policy"

const secret = process.env.STRIPE_SECRET_KEY
const stripe = secret
  ? new Stripe(secret, {
      apiVersion: "2026-01-28.clover",
    })
  : null

const getBaseUrl = () =>
  process.env.NEXT_PUBLIC_SITE_URL ||
  (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "http://localhost:3000")

const isApiError = (value: unknown): value is ApiError =>
  Boolean(value && typeof value === "object" && "status" in value && "error" in value)
const toErrorResponse = (error: ApiError) =>
  NextResponse.json({ error: error.error, ...(error.code ? { code: error.code } : {}) }, { status: error.status })

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const specialCheckoutError = (code: string) => {
  const errors: Record<string, { status: number; error: string }> = {
    INVALID_CONTACT: { status: 400, error: "Please enter a valid name, email, phone number, and checkout attempt." },
    INVALID_PRICE: { status: 400, error: `The price for this class is US$${SALSA_MUSICALIDAD.amountCents / 100}.` },
    INVALID_PAYMENT_METHOD: { status: 400, error: "This class can only be reserved online by card." },
    CHECKOUT_CLOSED: { status: 409, error: "Presale for this class has closed." },
    CONTACT_DETAILS_UNAVAILABLE: { status: 409, error: "We could not use those contact details. Please verify them and try again." },
    CHECKOUT_EXPIRED: { status: 409, error: "This checkout attempt expired. Please try again." },
    CHECKOUT_IN_PROGRESS: { status: 409, error: "A checkout is already in progress for these contact details. Please try again shortly." },
    ALREADY_REGISTERED: { status: 409, error: "These contact details already have a reservation for this class." },
    SOLD_OUT: { status: 409, error: "This class is sold out." },
  }
  const resolved = Object.hasOwn(errors, code) ? errors[code] : { status: 500, error: "Unable to start checkout. Please try again." }
  return NextResponse.json({ error: resolved.error, code }, { status: resolved.status })
}

const handleSpecialClassCheckout = async (body: Record<string, unknown>, event: SalsaEvent) => {
  const attemptId = typeof body.attemptId === "string" ? body.attemptId.trim() : ""
  const name = typeof body.name === "string" ? body.name : ""
  const email = typeof body.email === "string" ? body.email : ""
  const phone = typeof body.phone === "string" ? body.phone : ""
  if (!UUID_PATTERN.test(attemptId)) return specialCheckoutError("INVALID_CONTACT")

  const isMusicalidad = event.checkoutKind === SALSA_MUSICALIDAD.checkoutKind
  if (isMusicalidad) {
    if ((Object.hasOwn(body, "amount") && body.amount !== event.amountCents) ||
        (Object.hasOwn(body, "currency") && body.currency !== event.currency)) {
      return specialCheckoutError("INVALID_PRICE")
    }
    if (Object.hasOwn(body, "paymentMethod") && body.paymentMethod !== "card") {
      return specialCheckoutError("INVALID_PAYMENT_METHOD")
    }
    if (isSpecialClassAdmissionClosed(new Date(), event)) {
      // A new attempt after kickoff must not create a guest account. Admission still verifies ownership.
      const purchase = await prisma.purchase.findUnique({
        where: { idempotencyKey: getSpecialClassIdempotencyKey(attemptId, event) },
        select: { id: true },
      })
      if (!purchase) return specialCheckoutError("CHECKOUT_CLOSED")
    }
  }

  const identity = await resolveSpecialClassIdentity({ name, email, phone })
  if (!identity.ok) return specialCheckoutError(identity.code)

  const admit = () => {
    const requestNow = new Date()
    return admitSpecialClassReservation({
      attemptId,
      dbUserId: identity.dbUserId,
      email: identity.email,
      name: identity.name,
      phone: identity.phone,
      holdExpiresAt: getSpecialClassHoldExpiresAt(requestNow),
    }, { now: isMusicalidad ? () => new Date() : () => requestNow, event })
  }
  let admission = await admit()
  if (isMusicalidad && !admission.ok && (admission.code === "SOLD_OUT" || admission.code === "CHECKOUT_IN_PROGRESS")) {
    const lapsedHolds = await findLapsedSeatHolds(admission.code === "CHECKOUT_IN_PROGRESS" ? { userId: identity.dbUserId } : {})
    for (const hold of lapsedHolds) {
      if (!await closeLapsedSeatHold(stripe!, hold)) continue
      admission = await admit()
      if (admission.ok) break
    }
  }
  if (!admission.ok) return specialCheckoutError(admission.code)
  const lockedAmountCents = admission.purchase.amount
  const priceMatchesEvent = isMusicalidad
    ? lockedAmountCents === event.amountCents
    : isSpecialClassPriceCents(lockedAmountCents)
  if (!Number.isInteger(lockedAmountCents) || !priceMatchesEvent) {
    return specialCheckoutError("CHECKOUT_UNAVAILABLE")
  }
  const expiresAt = Math.floor(admission.holdExpiresAt.getTime() / 1000)

  if (admission.purchase.stripeCheckoutSessionId) {
    let existingSession: Stripe.Checkout.Session
    try {
      existingSession = await stripe!.checkout.sessions.retrieve(admission.purchase.stripeCheckoutSessionId)
    } catch {
      return specialCheckoutError("CHECKOUT_IN_PROGRESS")
    }
    const sharesPersistedExpiry = existingSession.expires_at === expiresAt
    const holdIsActive = Date.now() < admission.holdExpiresAt.getTime()
    const sharesLockedAmount = existingSession.amount_total == null || existingSession.amount_total === lockedAmountCents
    const sharesLockedCurrency = !existingSession.currency || existingSession.currency.toLowerCase() === event.currency
    if (existingSession.status === "open" && existingSession.url && sharesPersistedExpiry && sharesLockedAmount && sharesLockedCurrency && holdIsActive) {
      return NextResponse.json({
        url: existingSession.url,
        sessionId: existingSession.id,
        expiresAt: admission.holdExpiresAt.toISOString(),
      })
    }
    if (existingSession.status === "open") {
      try {
        await stripe!.checkout.sessions.expire(existingSession.id)
      } catch {
        await preserveSpecialClassHold({
          purchaseId: admission.purchase.id,
          sessionId: existingSession.id,
          currentMetadata: admission.purchase.metadata,
          holdExpiresAt: new Date(Math.max(admission.holdExpiresAt.getTime(), existingSession.expires_at * 1000)),
        })
        return specialCheckoutError("CHECKOUT_IN_PROGRESS")
      }
      await failSpecialClassHold(admission.purchase.id)
      return specialCheckoutError("CHECKOUT_EXPIRED")
    }
    if (existingSession.status === "expired") {
      await failSpecialClassHold(admission.purchase.id)
      return specialCheckoutError("CHECKOUT_EXPIRED")
    }
    return specialCheckoutError("CHECKOUT_IN_PROGRESS")
  }

  const base = getBaseUrl()
  const eventPath = isMusicalidad ? event.path : "/special-salsa-class"
  const paymentMetadata = { specialEventKey: event.key, attemptId, lockedAmountCents: String(lockedAmountCents) }
  let session: Stripe.Checkout.Session
  try {
    session = await stripe!.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      client_reference_id: identity.clerkUserId,
      line_items: [{
        quantity: 1,
        price_data: {
          currency: event.currency,
          unit_amount: lockedAmountCents,
          product_data: {
            name: event.title,
            description: `${event.durationMinutes} minutes • ${event.address}`,
          },
        },
      }],
      success_url: `${base}${eventPath}/confirmation?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${base}${eventPath}?${isMusicalidad ? "reserve=1&" : ""}checkout=cancelled&attempt=${encodeURIComponent(attemptId)}`,
      ...(identity.stripeCustomerId
        ? { customer: identity.stripeCustomerId }
        : { customer_creation: "always" as const, customer_email: identity.email }),
      expires_at: expiresAt,
      payment_intent_data: { metadata: paymentMetadata },
      ...(isMusicalidad ? { custom_text: { submit: { message: MUSICALIDAD_HOLD_NOTICE } } } : {}),
      metadata: {
        ...paymentMetadata,
        courseSlug: event.courseSlug,
        courseTitle: event.title,
        date: event.localDate,
        time: event.localTime,
        serviceId: event.checkoutKind,
        ...(isMusicalidad ? { bookingEmailSource: "public_booking" } : {}),
        userId: identity.clerkUserId,
        participants: "1",
        name: identity.name,
        email: identity.email,
        phone: identity.phone,
        flowContext: "external_web",
        paymentSurface: "web_checkout",
      },
    }, { idempotencyKey: admission.idempotencyKey })
  } catch {
    await failSpecialClassHold(admission.purchase.id)
    return specialCheckoutError("CHECKOUT_UNAVAILABLE")
  }

  if (!session.url) {
    await failSpecialClassHold(admission.purchase.id)
    return specialCheckoutError("CHECKOUT_UNAVAILABLE")
  }
  if (session.expires_at !== expiresAt || Date.now() >= admission.holdExpiresAt.getTime()) {
    try {
      await stripe!.checkout.sessions.expire(session.id)
    } catch {
      await preserveSpecialClassHold({
        purchaseId: admission.purchase.id,
        sessionId: session.id,
        currentMetadata: admission.purchase.metadata,
        holdExpiresAt: new Date(Math.max(admission.holdExpiresAt.getTime(), session.expires_at * 1000)),
      })
      return specialCheckoutError("CHECKOUT_UNAVAILABLE")
    }
    await failSpecialClassHold(admission.purchase.id)
    return specialCheckoutError("CHECKOUT_UNAVAILABLE")
  }
  try {
    await updateSpecialClassPurchaseSession(admission.purchase.id, session.id)
  } catch {
    return specialCheckoutError("CHECKOUT_UNAVAILABLE")
  }

  return NextResponse.json({
    url: session.url,
    sessionId: session.id,
    expiresAt: admission.holdExpiresAt.toISOString(),
  })
}

async function handleCheckoutSession(req: Request) {
  const startedAt = Date.now()
  if (!stripe) {
    return NextResponse.json({ error: "Stripe not configured" }, { status: 500 })
  }

  const rateLimit = consumeRateLimit({
    key: buildRateLimitKey("checkout:session", getClientIp(req)),
    limit: 20,
    windowMs: 60_000,
  })
  if (!rateLimit.ok) {
    return NextResponse.json(
      { error: "Too many requests. Please try again in a moment." },
      { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSec) } }
    )
  }

  let body: CheckoutBody
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }

  const bodyRecord = body && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : {}
  if (Object.hasOwn(bodyRecord, "checkoutKind")) {
    if (bodyRecord.checkoutKind === SPECIAL_SALSA_CLASS.checkoutKind) return handleSpecialClassCheckout(bodyRecord, SPECIAL_SALSA_CLASS)
    if (bodyRecord.checkoutKind === SALSA_MUSICALIDAD.checkoutKind) return handleSpecialClassCheckout(bodyRecord, SALSA_MUSICALIDAD)
  }

  const {
    email,
    firstName,
    lastName,
    name,
    phone = "",
    kioskSessionToken,
  } = body || {}
  const photoContext = parsePhotoFlowContext((body as Record<string, unknown>)?.photoContext)
  const trustedChannel = getTrustedCheckoutChannel()
  const bookingSource = trustedChannel === "public_booking" ? "public_booking" : ""
  const heritagePinCountryCode = normalizeHeritagePinCountryCode(body.heritagePinCountryCode)
  if (bookingSource === "public_booking" && isHeritagePinAcquisitionDate(new Date()) && !heritagePinCountryCode) {
    return NextResponse.json({ error: "Select a valid country for the Heritage pin." }, { status: 400 })
  }
  const heritagePinMetadata: Record<string, string> = bookingSource === "public_booking" && heritagePinCountryCode && isHeritagePinAcquisitionDate(new Date())
    ? {
        heritagePinIntent: HERITAGE_PIN_CAMPAIGN_KEY,
        heritagePinCountryCode,
        heritagePinSource: "public_booking",
      }
    : {}
  // Mobile-QR check-in booking paid via Stripe HOSTED checkout (full-page redirect).
  // The client sets `checkInBooking: true` on the QR-phone check-in payload so the
  // webhook can complete the booking as a real check-in (attendance = checked-in),
  // mirroring the staff kiosk terminal — there is no post-redirect client callback.
  const isMobileQrCheckInBooking =
    photoContext === FLOW_CONTEXT.QR_PHONE &&
    (body as Record<string, unknown>)?.checkInBooking === true

  const initialValidation = await validateCheckoutPayload(body)
  if (isApiError(initialValidation)) {
    return toErrorResponse(initialValidation)
  }
  if (trustedChannel === "public_booking") {
    const publicBookingPolicy = enforcePublicBookingPolicy(initialValidation)
    if (isApiError(publicBookingPolicy)) return toErrorResponse(publicBookingPolicy)
  }
  const initialEffectiveSession = resolveKioskEffectiveSessionDateTime({
    photoContext,
    validation: initialValidation,
  })

  const base = getBaseUrl()
  const success = initialValidation.consecutiveAddOnOnly
    ? `${base}/checkin/promo-added?course=${encodeURIComponent(initialValidation.consecutiveCourseTitle ?? "")}&price=${initialValidation.consecutivePriceCents ?? 0}&remaining=${initialValidation.packageRemaining ?? ""}`
    : isMobileQrCheckInBooking
      ? `${base}/checkin/booked?course=${encodeURIComponent(initialValidation.courseTitle)}&name=${encodeURIComponent(firstName ?? "")}`
      : `${base}/client-profile?status=success`
  // On cancel, a plain `/courses/{slug}?status=cancel` drops ALL the QR/new-student
  // context. Since SMS verification signed the new student in mid-flow, re-opening the
  // booking would capture them as an EXISTING customer and charge the drop-in price
  // instead of the $15 new-student promo. For the QR check-in booking, return to the
  // same QR flow; for a new-student booking, force `newStudent=1` so the promo price
  // survives the Stripe round-trip. The server still re-verifies eligibility
  // (hasCompletedPurchase), so a genuine returning customer cannot abuse the flag.
  // An in-studio kiosk QR carries a signed cash grant; without it the booking modal
  // forces card-only, so Cash would vanish after a cancelled Stripe checkout. Re-verify
  // it against this exact class and only then carry it back. Public booking never gets
  // a grant (cash is in-studio only); the cash route re-verifies it on submit anyway.
  const isPublicBookingRequest =
    trustedChannel === "public_booking" || bodyRecord.bookingSource === "public_booking"
  const cancelKioskQrCashGrant =
    isMobileQrCheckInBooking &&
    !isPublicBookingRequest &&
    verifyKioskQrCashGrant(bodyRecord.kioskQrCashGrant, {
      courseSlug: initialValidation.courseSlug,
      date: initialEffectiveSession.date ?? "",
      time: initialEffectiveSession.time ?? "",
    }).ok
      ? (bodyRecord.kioskQrCashGrant as string)
      : undefined
  const cancel = isMobileQrCheckInBooking
    ? `${base}${buildQrBookingUrl({
        courseSlug: initialValidation.courseSlug,
        date: initialEffectiveSession.date ?? undefined,
        time: initialEffectiveSession.time ?? undefined,
        kioskQrCashGrant: cancelKioskQrCashGrant,
      })}${initialValidation.serviceId === "new-student" ? "&newStudent=1" : ""}&status=cancel${bookingSource === "public_booking" && heritagePinCountryCode ? `&bookingSource=public_booking&heritagePinCountryCode=${encodeURIComponent(heritagePinCountryCode)}` : ""}`
    : `${base}/courses/${initialValidation.courseSlug}?status=cancel`

  const preparation = await resolveCheckoutPreparation(
    req,
    {
      email,
      firstName,
      lastName,
      name,
      phone,
    },
    {
      photoContext,
      allowExistingAccountLookup: photoContext === FLOW_CONTEXT.KIOSK_TERMINAL,
      kioskSessionToken,
      serviceId: initialValidation.serviceId,
      validation: initialValidation,
    }
  )
  if (isApiError(preparation)) {
    return toErrorResponse(preparation)
  }

  const validation = await validateCheckoutPayload(body)
  if (isApiError(validation)) {
    return toErrorResponse(validation)
  }
  const publicBookingPolicy = trustedChannel === "public_booking"
    ? enforcePublicBookingPolicy(validation)
    : null
  if (isApiError(publicBookingPolicy)) return toErrorResponse(publicBookingPolicy)
  const currency = publicBookingPolicy?.currency ?? validation.currency
  const effectiveSession = resolveKioskEffectiveSessionDateTime({
    photoContext,
    validation,
  })

  const { preparedAccount, verification, source, fallbackReason, terminalAuth } = preparation
  const { clerkUser, resolvedUserId, identity } = preparedAccount
  const promotionChannel: CoursePromotionChannel | null = photoContext === FLOW_CONTEXT.KIOSK_TERMINAL && terminalAuth
    ? "trusted_kiosk"
    : trustedChannel === "profile" || trustedChannel === "public_booking"
      ? trustedChannel
      : null
  const promotions = validation.course && typeof validation.course.scheduleRules === "object" && validation.course.scheduleRules
    ? (validation.course.scheduleRules as Record<string, unknown>).promotions
    : []
  const regularDropIn = validation.course?.enrollment?.services?.find((service) => service.id === "dropin")
  const regularPriceCents = regularDropIn?.price ? Math.round(regularDropIn.price * 100) : 0
  const { effectiveAmountCents, promotionMetadata } = await resolveCoursePromotionCheckoutPricing({
    db: prisma,
    trustedChannel: promotionChannel,
    authoritativePromotions: promotions,
    authoritativeCourse: validation.course,
    classDate: effectiveSession.date || validation.date,
    classTime: effectiveSession.time || validation.time,
    amountCents: validation.amountInt,
    regularPriceCents,
    checkoutShape: {
      serviceId: validation.serviceId,
      safeParticipants: validation.safeParticipants,
      packageId: validation.packageId,
      coupon: validation.coupon,
      addons: validation.addons,
      consecutivePriceCents: validation.consecutivePriceCents,
      consecutiveAddOnOnly: validation.consecutiveAddOnOnly,
    },
    resolvedIdentity: {
      clerkId: resolvedUserId,
      email: identity.resolvedEmail,
      phone: identity.phoneNormalized,
    },
  })
  const newStudentError = await enforceNewStudentRules({
    serviceId: validation.serviceId,
    safeParticipants: validation.safeParticipants,
    clerkUserForVerification: clerkUser,
    hasVerifiedPhone: verification.hasVerifiedPhone,
    resolvedUserId: resolvedUserId || undefined,
    resolvedEmail: identity.resolvedEmail,
    phoneNormalized: identity.phoneNormalized,
  })
  if (newStudentError) {
    return toErrorResponse(newStudentError)
  }


  const expiresAt =
    photoContext === FLOW_CONTEXT.KIOSK_TERMINAL ? Math.floor(Date.now() / 1000) + 30 * 60 : undefined

  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      client_reference_id: resolvedUserId || undefined,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency,
            unit_amount: effectiveAmountCents,
            product_data: {
              name: validation.courseTitle,
              description: [validation.courseSlug, effectiveSession.date, effectiveSession.time].filter(Boolean).join(" • "),
            },
          },
        },
      ],
      success_url: success,
      cancel_url: cancel,
      customer_email: identity.resolvedEmail,
      expires_at: expiresAt,
      metadata: {
        courseSlug: validation.courseSlug,
        courseTitle: validation.courseTitle,
        date: effectiveSession.date,
        time: effectiveSession.time,
        packageId: validation.packageId,
        packageLabel: validation.pkg?.label || "",
        packageTotalCredits: validation.packageTotalCredits === null ? "" : String(validation.packageTotalCredits),
        packageIsUnlimited: String(validation.packageIsUnlimited),
        packageCadence: validation.packageCadence,
        packageMakeUps: String(validation.packageMakeUps),
        packageValidDays: String(validation.packageValidDays),
        serviceId: validation.serviceId,
        userId: resolvedUserId || "guest",
        participants: String(validation.safeParticipants),
        coupon: validation.coupon || "",
        addons: validation.addons.join(","),
        name: name || [firstName, lastName].filter(Boolean).join(" ") || "",
        phone: identity.phoneNormalized,
        phoneRaw: phone || "",
        email: identity.resolvedEmail,
        flowContext: photoContext,
        paymentSurface:
          photoContext === FLOW_CONTEXT.KIOSK_TERMINAL || isMobileQrCheckInBooking ? "hosted_checkout" : "web_checkout",
        // Consecutive class fields (present when user accepted the consecutive offer)
        consecutivePriceCents: validation.consecutivePriceCents != null ? String(validation.consecutivePriceCents) : "",
        consecutiveLinkedCourseSlug: validation.consecutiveLinkedCourseSlug || "",
        consecutiveCourseTitle: validation.consecutiveCourseTitle || "",
        consecutiveLinkedCourseTime: validation.consecutiveLinkedCourseTime || "",
        consecutiveAddOnOnly: String(validation.consecutiveAddOnOnly),
        linkedFromCourseSlug: validation.linkedFromCourseSlug || "",
        ...heritagePinMetadata,
        ...promotionMetadata,
        // The public booking page pays through the QR-phone flow; only the trusted channel tells it apart from studio check-in.
        // Student profile bookings are online bookings too and get the same confirmation email.
        ...((trustedChannel === "public_booking" || trustedChannel === "profile") && photoContext !== FLOW_CONTEXT.KIOSK_TERMINAL
          ? { bookingEmailSource: "public_booking" }
          : {}),
      },
    })

    await clearPreparedCheckoutAfterSuccess({
      terminalAuth,
      kioskSessionToken,
      validation,
    })

    console.info("[staff-terminal-checkout-latency] checkout-session", {
      segment: "card_next_step",
      source,
      fallbackReason: fallbackReason || null,
      durationMs: Date.now() - startedAt,
    })

    return NextResponse.json({
      url: session.url,
      sessionId: session.id,
      expiresAt: session.expires_at ? new Date(session.expires_at * 1000).toISOString() : null,
    })
  } catch (err) {
    console.error("Stripe checkout error", err)
    Sentry.captureException(err)
    return NextResponse.json({ error: "Unable to create checkout session" }, { status: 500 })
  }
}

export const POST = (req: Request) => handleCheckoutSession(req)
