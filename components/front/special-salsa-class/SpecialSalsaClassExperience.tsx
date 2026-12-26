"use client"

import React from "react"
import PublicLayout from "@/components/layouts/PublicLayout"
import { SpecialSalsaClassLanding } from "@/components/front/special-salsa-class/SpecialSalsaClassLanding"
import type { BannerReservationRequest } from "@/components/front/special-salsa-class/SpecialSalsaClassLanding"
import { SPECIAL_SALSA_CLASS } from "@/lib/special-salsa-class/config"
import type { SalsaEvent } from "@/lib/special-salsa-class/musicalidad"

export type SpecialSalsaClassSearchParams = Record<string, string | string[] | undefined>

const buildReservationHref = (path: string, params?: SpecialSalsaClassSearchParams) => {
  const nextParams = new URLSearchParams()
  for (const [key, value] of Object.entries(params ?? {})) {
    if (key === "reserve" || value === undefined) continue
    if (Array.isArray(value)) {
      for (const entry of value) nextParams.append(key, entry)
      continue
    }
    nextParams.set(key, value)
  }
  nextParams.set("reserve", "1")
  return `${path}?${nextParams.toString()}`
}

export function SpecialSalsaClassExperience({
  event = SPECIAL_SALSA_CLASS,
  remaining,
  initialNowMs,
  searchParams,
}: {
  event?: SalsaEvent
  remaining: number | null
  initialNowMs: number
  searchParams?: SpecialSalsaClassSearchParams
}) {
  const cancelledAttemptId = searchParams?.checkout === "cancelled" && typeof searchParams.attempt === "string"
    ? searchParams.attempt
    : undefined
  const path = "path" in event ? event.path : "/special-salsa-class"
  const requestIdRef = React.useRef(0)
  const [bannerReservationRequest, setBannerReservationRequest] = React.useState<BannerReservationRequest | null>(null)

  const openFromBanner = (event: React.MouseEvent<HTMLAnchorElement>) => {
    requestIdRef.current += 1
    setBannerReservationRequest({
      id: requestIdRef.current,
      opener: event.currentTarget,
    })
  }

  return (
    <PublicLayout
      headerVariant="special-event"
      floatingChrome="hidden"
      specialEvent={event}
      specialEventNowMs={initialNowMs}
      specialEventReservationHref={buildReservationHref(path, searchParams)}
      onSpecialEventReservationClick={openFromBanner}
    >
      <SpecialSalsaClassLanding
        key={event.checkoutKind}
        event={event}
        remaining={remaining}
        cancelledAttemptId={cancelledAttemptId}
        initialNowMs={initialNowMs}
        initialDialogOpen={searchParams?.reserve === "1"}
        bannerReservationRequest={bannerReservationRequest}
      />
    </PublicLayout>
  )
}
