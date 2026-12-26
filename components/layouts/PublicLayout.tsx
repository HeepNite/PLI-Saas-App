import React from "react"
import Header from "@/components/front/Header"
import NotificationBar from "@/components/front/ui/NotificationBar"
import FooterQuote from "@/components/front/FooterQuote"
import { SuppressFloatingChrome } from "@/components/front/ui/FloatingChromeVisibility"
import { SPECIAL_SALSA_CLASS } from "@/lib/special-salsa-class/config"
import type { SalsaEvent } from "@/lib/special-salsa-class/musicalidad"

type PublicLayoutProps = {
  children: React.ReactNode
  headerVariant?: "default" | "compact" | "special-event"
  floatingChrome?: "default" | "hidden"
  specialEvent?: SalsaEvent
  specialEventNowMs?: number
  specialEventReservationHref?: string
  onSpecialEventReservationClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void
}

export default function PublicLayout({
  children,
  headerVariant = "default",
  floatingChrome = "default",
  specialEvent = SPECIAL_SALSA_CLASS,
  specialEventNowMs,
  specialEventReservationHref = "/special-salsa-class?reserve=1",
  onSpecialEventReservationClick,
}: PublicLayoutProps) {
  const specialAnnouncement = headerVariant === "special-event" && "promotion" in specialEvent
    ? {
        message: "Get your spot for $20 — save 20% until Sunday at 10:00 AM.",
        ctaHref: specialEventReservationHref,
        ctaLabel: "Reserve now",
        deadlineMs: specialEvent.promotion.deadline.getTime(),
        initialNowMs: specialEventNowMs,
        hideOnExpiry: true,
        countdownFormat: "human" as const,
        onCtaClick: onSpecialEventReservationClick,
      }
    : {}

  return (
    <div className="min-h-screen w-full m-0 flex flex-col">
      {floatingChrome === "hidden" && <SuppressFloatingChrome />}
      <div className="public-layout-chrome">
        {(headerVariant !== "special-event" || "promotion" in specialEvent) && <NotificationBar {...specialAnnouncement} />}
        <Header variant={headerVariant} />
      </div>
      <main>{children}</main>
      <div className="public-layout-chrome">
        <FooterQuote compactMobileTopSpacing={headerVariant === "special-event"} />
      </div>
    </div>
  )
}
