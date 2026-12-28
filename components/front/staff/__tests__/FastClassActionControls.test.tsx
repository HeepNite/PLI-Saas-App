// @vitest-environment jsdom

import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FastClassActionControls } from "@/components/front/staff/FastClassActionControls"

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
testGlobal.IS_REACT_ACT_ENVIRONMENT = true

const opensAt = Date.parse("2027-01-10T20:45:00Z")
const closesAt = Date.parse("2027-01-10T22:30:00Z")
const endpoint = "/api/staff/students/fast-class-action"
const receiptAction = "Record $30 cash for Test Student"
const receiptRequest = {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ userId: "user-1", cashReceivedFor: "salsa-musicalidad-2027-01-10" }),
}
const confirmReceipt = "Confirm cash received"

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

describe("FastClassActionControls", () => {
  let root: Root
  let node: HTMLDivElement
  const fetchMock = vi.fn()
  const refresh = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(opensAt)
    vi.stubGlobal("fetch", fetchMock)
    node = document.createElement("div")
    document.body.append(node)
    root = createRoot(node)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    node.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    fetchMock.mockReset()
    refresh.mockReset()
  })

  async function render(userId: string | null = "user-1") {
    await act(async () => {
      root.render(<FastClassActionControls
        activePackage={null}
        studentName="Test Student"
        userId={userId}
        onRefreshPaymentsBoard={refresh}
      />)
    })
  }

  function button(name: string) {
    return Array.from(node.querySelectorAll("button")).find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent?.trim()) === name,
    )
  }

  async function click(name: string) {
    const target = button(name)
    expect(target, name).toBeDefined()
    await act(async () => target!.click())
  }

  const dialogText = () => node.querySelector('[role="dialog"]')?.textContent

  it("offers school cash from 20:45Z inclusive to 22:30Z exclusive without remounting", async () => {
    vi.setSystemTime(opensAt - 1)
    await render()
    expect(button(receiptAction)).toBeUndefined()
    expect(button("Fast Pay for Test Student")?.disabled).toBe(false)
    await act(async () => { vi.advanceTimersByTime(1) })
    expect(button(receiptAction)?.disabled).toBe(false)
    await act(async () => { vi.advanceTimersByTime(closesAt - opensAt - 1) })
    expect(button(receiptAction)?.disabled).toBe(false)
    await act(async () => { vi.advanceTimersByTime(1) })
    expect(button(receiptAction)).toBeUndefined()
    expect(button("Fast Pay for Test Student")?.disabled).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it("does not offer a receipt for a card without a student ID", async () => {
    await render(null)
    expect(button(receiptAction)).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("asks staff to confirm actual cash receipt at the school and cancels without recording or reserving", async () => {
    await render()
    await click(receiptAction)
    expect(dialogText()).toContain("Confirm you received $30 cash from Test Student at the school for Salsa & Musicalidad with Nikolas Heredia. This records the payment and checks them in.")
    expect(button(confirmReceipt)?.disabled).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    await click("Cancel")
    expect(dialogText()).toBeUndefined()
    expect(button(receiptAction)?.disabled).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it("stops an already-open confirmation at the exclusive cutoff", async () => {
    vi.setSystemTime(closesAt - 1)
    await render()
    await click(receiptAction)
    await act(async () => { vi.advanceTimersByTime(1) })
    expect(dialogText()).toContain("The cash check-in window has closed.")
    expect(button(receiptAction)).toBeUndefined()
    expect(button(confirmReceipt)).toBeUndefined()
    await click("OK")
    expect(dialogText()).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it("POSTs only the January receipt and confirms the check-in only after HTTP 200 ok", async () => {
    let resolveReceipt!: (response: Response) => void
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveReceipt = resolve }))
    await render()
    await click(receiptAction)
    await click(confirmReceipt)
    expect(fetchMock.mock.calls).toEqual([[endpoint, receiptRequest]])
    expect(dialogText()).not.toContain("Cash received and check-in confirmed")
    expect(button(confirmReceipt)?.disabled ?? true).toBe(true)
    expect(refresh).not.toHaveBeenCalled()

    await act(async () => resolveReceipt(json({ ok: true })))
    expect(dialogText()).toContain("Cash received and check-in confirmed")
    expect(dialogText()).toContain("Test Student paid $30 cash and was checked in for Salsa & Musicalidad with Nikolas Heredia.")
    expect(node.textContent).not.toContain("Staying for the next class?")
    await click("OK")
    expect(dialogText()).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("shows the server's rejection without claiming success or refreshing", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: "Salsa & Musicalidad is sold out." }, 409))
    await render()
    await click(receiptAction)
    await click(confirmReceipt)
    expect(fetchMock.mock.calls).toEqual([[endpoint, receiptRequest]])
    expect(dialogText()).toContain("Action blocked")
    expect(dialogText()).toContain("Salsa & Musicalidad is sold out.")
    expect(dialogText()).not.toContain("check-in confirmed")
    expect(button(confirmReceipt)).toBeUndefined()
    expect(refresh).not.toHaveBeenCalled()
  })

  it.each([
    ["a lost response", () => Promise.reject(new Error("Connection lost"))],
    ["an unrecognized success response", () => Promise.resolve(json({ mode: "fast_pay" }))],
    ["an unreadable error response", () => Promise.resolve(new Response("Bad Gateway", { status: 502 }))],
  ] as const)("does not claim failure or prompt another collection after %s", async (_name, response) => {
    fetchMock.mockImplementationOnce(response)
    await render()
    await click(receiptAction)
    await click(confirmReceipt)
    expect(fetchMock.mock.calls).toEqual([[endpoint, receiptRequest]])
    expect(dialogText()).toContain("Cash receipt status unknown")
    expect(dialogText()).toContain("Check the payment and check-in for Test Student before taking further action. Do not collect cash again.")
    expect(dialogText()).not.toMatch(/Action blocked|check-in confirmed|Connection lost/)
    expect(button(confirmReceipt)).toBeUndefined()
    await click("OK")
    expect(dialogText()).toBeUndefined()
    expect(button(receiptAction)?.disabled).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it.each([
    ["never answers", () => new Promise(() => {})],
    ["stops halfway", async () => new Response(new ReadableStream())],
  ])("does not leave staff waiting when the server %s", async (_, answer) => {
    fetchMock.mockImplementationOnce(answer)
    await render()
    await click(receiptAction)
    await click(confirmReceipt)
    expect(dialogText()).toContain("Recording cash receipt")
    await act(async () => vi.advanceTimersByTimeAsync(60_000))
    expect(dialogText()).toContain("Cash receipt status unknown")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("keeps ordinary Fast Pay preview and pending-payment action unchanged during the cash window", async () => {
    fetchMock.mockResolvedValueOnce(json({ mode: "fast_pay", promoOffer: null }))
      .mockResolvedValueOnce(json({ mode: "fast_pay" }))
    await render()
    await click("Fast Pay for Test Student")
    expect(fetchMock.mock.calls).toEqual([
      [endpoint, { ...receiptRequest, body: JSON.stringify({ userId: "user-1", previewOnly: true }) }],
      [endpoint, { ...receiptRequest, body: JSON.stringify({ userId: "user-1" }) }],
    ])
    expect(dialogText()).toBeUndefined()
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
