"use client"

import React from "react"
import { SALSA_MUSICALIDAD } from "@/lib/special-salsa-class/musicalidad"
import type { FastClassActionPromoOffer, FastClassActionOptions, FastClassActionResponse } from "./studentsBoardTypes"

type FastClassActionControlsProps = {
  activePackage: { remainingCredits: number | null; isUnlimited: boolean } | null | undefined
  disabled?: boolean
  studentName: string
  userId: string | null
  onRefreshPaymentsBoard: () => void
}

const hasUsablePackageCredit = (activePackage: { remainingCredits: number | null; isUnlimited: boolean } | null | undefined) => {
  if (!activePackage) return false
  if (activePackage.isUnlimited) return true
  return typeof activePackage.remainingCredits === "number" && activePackage.remainingCredits > 0
}

const resolveFastClassActionLabel = (activePackage: { remainingCredits: number | null; isUnlimited: boolean } | null | undefined) =>
  hasUsablePackageCredit(activePackage) ? "Fast Sign" : "Fast Pay"

type CashReceiptState = "confirm" | "submitting" | "recorded" | "unknown" | "acknowledged"

const CASH_ENTRY_OPENS_AT = SALSA_MUSICALIDAD.startsAt.getTime() - 15 * 60_000
const CASH_ENTRY_CLOSES_AT = SALSA_MUSICALIDAD.startsAt.getTime() + SALSA_MUSICALIDAD.durationMinutes * 60_000
const MAX_TIMEOUT_MS = 2_147_483_647
const RECEIPT_TIMEOUT_MS = 60_000
const isCashEntryOpen = (now: number) => now >= CASH_ENTRY_OPENS_AT && now < CASH_ENTRY_CLOSES_AT
const cashAmount = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: SALSA_MUSICALIDAD.currency,
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
}).format(SALSA_MUSICALIDAD.amountCents / 100)
const cashActionLabel = `Record ${cashAmount} cash`

const actionButtonClass = "whitespace-nowrap rounded-md border border-emerald-300/35 bg-emerald-400/12 px-1.5 py-1 text-[11px] font-semibold text-emerald-100 transition-colors hover:bg-emerald-400/20 disabled:cursor-not-allowed disabled:opacity-50"
const dialogPanelClass = "w-full max-w-sm rounded-2xl border border-[var(--brand,#b61616)]/45 bg-[#131622] p-5 text-white shadow-[0_24px_80px_-24px_rgba(182,22,22,0.85)]"
const confirmButtonClass = "rounded-md bg-[var(--brand,#b61616)] px-3 py-1.5 text-xs font-semibold text-white shadow-[0_10px_24px_-14px_rgba(182,22,22,0.95)] transition hover:bg-[var(--brand,#b61616)]/90 disabled:opacity-50"
const cancelButtonClass = "rounded-md border border-white/20 px-3 py-1.5 text-xs font-semibold text-white/80 disabled:opacity-50"

function sendFastClassAction(userId: string, options: FastClassActionOptions | { cashReceivedFor: typeof SALSA_MUSICALIDAD.key }) {
  return fetch("/api/staff/students/fast-class-action", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userId, ...options }),
  })
}

async function postFastClassAction(userId: string, options: FastClassActionOptions = {}) {
  const response = await sendFastClassAction(userId, options)
  const payload = await response.json().catch(() => ({})) as FastClassActionResponse
  if (!response.ok) {
    throw new Error(payload.error || "Fast class action failed")
  }
  return payload
}

export function FastClassActionControls({
  activePackage,
  disabled = false,
  studentName,
  userId,
  onRefreshPaymentsBoard,
}: FastClassActionControlsProps) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [promoOffer, setPromoOffer] = React.useState<FastClassActionPromoOffer | null>(null)
  const [cashEntryOpen, setCashEntryOpen] = React.useState(false)
  const [cashReceipt, setCashReceipt] = React.useState<CashReceiptState | null>(null)
  const cashDialogTitleId = React.useId()
  const label = resolveFastClassActionLabel(activePackage)
  const isDisabled = disabled || busy || !userId
  const cashDialog = cashReceipt === "acknowledged" ? null
    : cashReceipt === "confirm" && !cashEntryOpen ? "closed" : cashReceipt
  const cashDialogCopy = cashDialog && {
    confirm: ["Confirm school cash receipt", `Confirm you received ${cashAmount} cash from ${studentName} at the school for ${SALSA_MUSICALIDAD.title}. This records the payment and checks them in.`],
    submitting: ["Recording cash receipt", `Recording the payment and check-in for ${studentName}.`],
    recorded: ["Cash received and check-in confirmed", `${studentName} paid ${cashAmount} cash and was checked in for ${SALSA_MUSICALIDAD.title}.`],
    unknown: ["Cash receipt status unknown", `Check the payment and check-in for ${studentName} before taking further action. Do not collect cash again.`],
    closed: ["School cash check-in closed", "The cash check-in window has closed."],
  }[cashDialog]

  React.useEffect(() => {
    if (!userId) return
    let timer: number | undefined
    const update = () => {
      const now = Date.now()
      setCashEntryOpen(isCashEntryOpen(now))
      if (now < CASH_ENTRY_CLOSES_AT) {
        const nextBoundary = now < CASH_ENTRY_OPENS_AT ? CASH_ENTRY_OPENS_AT : CASH_ENTRY_CLOSES_AT
        timer = window.setTimeout(update, Math.min(nextBoundary - now, MAX_TIMEOUT_MS))
      }
    }
    update()
    return () => window.clearTimeout(timer)
  }, [userId])

  const recordCashReceipt = async () => {
    if (!userId || isDisabled || cashReceipt !== "confirm") return
    if (!isCashEntryOpen(Date.now())) {
      setCashEntryOpen(false)
      return
    }
    setCashReceipt("submitting")
    try {
      const [response, payload] = await Promise.race([
        sendFastClassAction(userId, { cashReceivedFor: SALSA_MUSICALIDAD.key })
          .then(async (answer) => [answer, await answer.json() as { ok?: unknown; error?: unknown } | null] as const),
        new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error("No answer")), RECEIPT_TIMEOUT_MS)),
      ])
      if (response.status === 200 && payload?.ok === true) {
        setCashReceipt("recorded")
        return
      }
      if (!response.ok && typeof payload?.error === "string" && payload.error.trim()) {
        setCashReceipt(null)
        setError(payload.error)
        return
      }
    } catch {
      // The server may have recorded the receipt even if we didn't receive its response.
    }
    setCashReceipt("unknown")
  }

  const runFastAction = async () => {
    if (!userId) return
    setBusy(true)
    setError(null)
    try {
      const preview = await postFastClassAction(userId, { previewOnly: true })
      if (preview.promoOffer) {
        setPromoOffer(preview.promoOffer)
        return
      }
      const result = await postFastClassAction(userId)
      await onRefreshPaymentsBoard()
      setPromoOffer(result.promoOffer || null)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Fast class action failed")
    } finally {
      setBusy(false)
    }
  }

  const acceptPromo = async () => {
    if (!userId || !promoOffer) return
    setBusy(true)
    setError(null)
    try {
      await postFastClassAction(userId, { includeConsecutive: true })
      setPromoOffer(null)
      await onRefreshPaymentsBoard()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Promo check-in failed")
    } finally {
      setBusy(false)
    }
  }

  const declinePromo = async () => {
    if (!userId) return
    setBusy(true)
    setError(null)
    try {
      await postFastClassAction(userId)
      setPromoOffer(null)
      await onRefreshPaymentsBoard()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Fast class action failed")
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={runFastAction}
        disabled={isDisabled || !!cashDialog}
        className={`min-w-0 flex-1 ${actionButtonClass}`}
        aria-label={`${label} for ${studentName}`}
      >
        {busy ? "Working…" : label}
      </button>
      {/* Both student cards render these controls only inside the authorized Students view. */}
      {userId && cashEntryOpen ? (
        <button
          type="button"
          onClick={() => {
            if (isCashEntryOpen(Date.now())) setCashReceipt("confirm")
            else setCashEntryOpen(false)
          }}
          disabled={isDisabled || !!cashReceipt || !!promoOffer || !!error}
          className={`order-first basis-full ${actionButtonClass}`}
          aria-label={`${cashActionLabel} for ${studentName}`}
        >
          {cashActionLabel}
        </button>
      ) : null}
      {cashDialogCopy ? (
        <div className="fixed inset-0 z-[310] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div role="dialog" aria-modal="true" aria-labelledby={cashDialogTitleId} className={dialogPanelClass}>
            <p id={cashDialogTitleId} className="text-base font-semibold">{cashDialogCopy[0]}</p>
            <p className="mt-2 text-sm text-white/80">{cashDialogCopy[1]}</p>
            {cashDialog === "confirm" ? (
              <div className="mt-4 flex gap-2">
                <button type="button" onClick={recordCashReceipt} disabled={isDisabled} className={confirmButtonClass}>
                  Confirm cash received
                </button>
                <button type="button" onClick={() => setCashReceipt(null)} className={cancelButtonClass}>
                  Cancel
                </button>
              </div>
            ) : cashDialog !== "submitting" ? (
              <div className="mt-5 flex justify-end">
                <button
                  type="button"
                  onClick={() => {
                    setCashReceipt(cashDialog === "closed" ? null : "acknowledged")
                    // Refresh after acknowledgment, since refreshing unmounts the card.
                    if (cashDialog === "recorded") onRefreshPaymentsBoard()
                  }}
                  className={confirmButtonClass}
                >
                  OK
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      {error ? (
        <div className="fixed inset-0 z-[310] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={`fast-action-error-title-${userId}`}
            className={dialogPanelClass}
          >
            <p id={`fast-action-error-title-${userId}`} className="text-base font-semibold">Action blocked</p>
            <p className="mt-2 text-sm text-white/80">{error}</p>
            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={() => setError(null)}
                className="rounded-full bg-[var(--brand,#b61616)] px-4 py-2 text-sm font-semibold text-white shadow-[0_12px_32px_-18px_rgba(182,22,22,0.9)]"
              >
                OK
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {promoOffer ? (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={`fast-promo-title-${userId}`}
            className={dialogPanelClass}
          >
            <p id={`fast-promo-title-${userId}`} className="text-base font-semibold">Staying for the next class?</p>
            <p className="mt-2 text-sm text-white/80">{promoOffer.linkedCourseTitle}</p>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={acceptPromo}
                disabled={busy}
                className={confirmButtonClass}
              >
                Yes, add promo
              </button>
              <button
                type="button"
                onClick={declinePromo}
                disabled={busy}
                className={cancelButtonClass}
              >
                No, only first class
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
