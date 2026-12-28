// @vitest-environment jsdom

import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import SalsaMusicalidadPage from "@/app/salsa-musicalidad/page"
import { SpecialSalsaClassLanding } from "@/components/front/special-salsa-class/SpecialSalsaClassLanding"
import { SALSA_MUSICALIDAD } from "@/lib/special-salsa-class/musicalidad"

const navigation = vi.hoisted(() => ({ search: new URLSearchParams(), replace: vi.fn() }))
const getAvailability = vi.hoisted(() => vi.fn())
vi.mock("next/navigation", () => ({
  usePathname: () => "/salsa-musicalidad",
  useRouter: () => ({ replace: navigation.replace }),
  useSearchParams: () => navigation.search,
}))
vi.mock("@/lib/checkout/special-class-reservation", () => ({ getSpecialClassAvailability: getAvailability }))
vi.mock("@/components/front/Header", () => ({ default: ({ variant }: { variant: string }) => <header data-variant={variant} /> }))
vi.mock("@/components/front/FooterQuote", () => ({ default: () => <footer /> }))
vi.mock("@/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }))

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const kickoff = new Date("2027-01-10T21:00:00.000Z")
const beforeKickoff = new Date("2027-01-10T20:59:00.000Z")
const cancelledAttempt = "ea20743c-4e27-4dd8-991b-2aa09f83593a"
const newAttempt = "5ccae8ea-3279-4a59-a12f-0659b4beba96"
const contact = { name: "Ada Lovelace", phone: "+12015550123", email: "ada@example.com" }

const submit = () => document.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
const fillContact = async () => {
  for (const [field, value] of Object.entries(contact)) {
    const input = document.querySelector(`input[name="${field}"]`) as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
  }
}

let container: HTMLDivElement
let root: Root
async function mountRoute(params: Record<string, string> = {}) {
  navigation.search = new URLSearchParams(params)
  const element = await SalsaMusicalidadPage({ searchParams: Promise.resolve(params) })
  await act(async () => root.render(element))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(beforeKickoff)
  navigation.search = new URLSearchParams()
  navigation.replace.mockReset()
  getAvailability.mockReset().mockResolvedValue({ remaining: 5 })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  window.location.hash = ""
})

describe("Salsa & Musicalidad public presale", () => {
  it("uses the special layout, January availability, video and flyer without August media or pricing", async () => {
    await mountRoute()

    expect(getAvailability).toHaveBeenCalledExactlyOnceWith(beforeKickoff, SALSA_MUSICALIDAD)
    expect(container.querySelector("header")?.dataset.variant).toBe("special-event")
    expect(container.querySelector("h1")?.textContent).toBe("Salsa & Musicalidad")
    const video = container.querySelector("video")
    expect(video?.getAttribute("poster")).toBe("/images/salsa-musicalidad-nikolas-heredia.jpg")
    expect(video?.getAttribute("aria-label")).toBe("Promotional video for Salsa & Musicalidad")
    expect([...container.querySelectorAll("video source")].map((source) => source.getAttribute("src"))).toEqual(["/Videos/salsa-musicalidad.mp4"])
    expect(container.querySelector("[data-hero-video-toggle]")).not.toBeNull()
    expect(container.querySelector("[data-hero-video-sound-toggle]")).not.toBeNull()
    expect(container.querySelector("[data-promotion-banner]")).toBeNull()
    expect(container.textContent).not.toMatch(/August|Salsa de Cali|save 20%|notif_announcement/)
    expect(container.querySelector("time")?.getAttribute("aria-label")).toBe("Sunday, January 10, 2027 at 4:00–5:30 PM New York time")
    expect(container.querySelector("address")?.textContent).toBe("54 Coles St, Jersey City, NJ 07302")
    for (const detail of ["Nikolas Heredia", "all levels", "90 min", "5 of 40 spots remaining.", "Friday, January 8, 2027 at 4:00 PM"]) {
      expect(container.textContent).toContain(detail)
    }
    expect(container.querySelector("[data-hero-price]")?.textContent).toBe("$30")
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it("opens from the independent URL, submits only the existing keys, and removes only reserve on close", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "Checkout unavailable." }), { status: 409 }))
    vi.stubGlobal("fetch", fetchMock)
    vi.stubGlobal("crypto", { randomUUID: () => newAttempt })
    await mountRoute({ reserve: "1", campaign: "january" })

    expect(document.querySelector('[role="dialog"] button[type="submit"]')?.textContent).toBe("Reserve for $30")
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Your spot is held for 3 minutes while you pay. After that, someone else can reserve it.")
    await fillContact()
    await act(async () => { submit() })
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe("/api/checkout/session")
    expect(request.method).toBe("POST")
    expect(JSON.parse(request.body)).toEqual({ checkoutKind: "salsa-musicalidad", attemptId: newAttempt, ...contact })
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Checkout unavailable.")
    await act(async () => document.querySelector<HTMLButtonElement>("[data-reservation-close]")?.click())
    expect(navigation.replace).toHaveBeenCalledWith("/salsa-musicalidad?campaign=january", { scroll: false })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it("closes an open, unsubmitted form at kickoff and does not allocate an attempt", async () => {
    const fetchMock = vi.fn()
    const randomUUID = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    vi.stubGlobal("crypto", { randomUUID })
    await act(async () => root.render(<SpecialSalsaClassLanding event={SALSA_MUSICALIDAD} remaining={5} initialNowMs={beforeKickoff.getTime()} initialDialogOpen />))
    const form = document.querySelector("form") as HTMLFormElement
    await act(async () => vi.advanceTimersByTime(kickoff.getTime() - beforeKickoff.getTime()))

    expect(container.querySelector<HTMLButtonElement>("[data-hero-cta]")?.disabled).toBe(true)
    expect(document.querySelector('[role="dialog"] [role="status"]')?.textContent).toBe("Presale for this class has closed.")
    expect(document.querySelector("form")).toBeNull()
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })))
    expect(randomUUID).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("reuses the cancelled January attempt past kickoff and follows an accepted redirect even at full capacity", async () => {
    vi.setSystemTime(new Date("2027-01-10T21:05:00.000Z"))
    getAvailability.mockResolvedValue({ remaining: 0 })
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ url: "#checkout-accepted" })))
    const randomUUID = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    vi.stubGlobal("crypto", { randomUUID })
    await mountRoute({ reserve: "1", checkout: "cancelled", attempt: cancelledAttempt })

    expect(document.querySelector('[role="status"]')?.textContent).toBe("Payment was not completed. Your reservation is not confirmed, and you may try again.")
    await fillContact()
    await act(async () => { submit() })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ checkoutKind: "salsa-musicalidad", attemptId: cancelledAttempt, ...contact })
    expect(randomUUID).not.toHaveBeenCalled()
    expect(window.location.hash).toBe("#checkout-accepted")
  })
})
