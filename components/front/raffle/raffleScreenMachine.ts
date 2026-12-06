import type { RaffleScreenStatePayload, RaffleScreenWinnerPayload } from "./hooks/useRaffleScreenState"

/**
 * Screen state machine (design.md D6). `drawing_video` from the design
 * diagram is split here into `drawing` — this slice has no video, so a
 * successful response can reveal immediately once the injectable readiness
 * signal (see `RaffleScreen.tsx`'s `isRevealReady`) allows it. PR4b2 plugs
 * the fullscreen video into that same signal without touching this reducer.
 */
export type RafflePhase = "setup" | "waiting" | "ready" | "drawing" | "reveal" | "between_draws" | "finished"

export type RaffleScreenMachineState = {
  phase: RafflePhase
  /** The draw whose countdown/reveal is currently tracked, or null before the first poll. */
  trackedDrawId: string | null
  /** Set once the draw endpoint responds, held until the readiness signal allows the reveal. */
  pendingWinner: RaffleScreenWinnerPayload | null
  winner: RaffleScreenWinnerPayload | null
  attemptId: string | null
  error: string | null
  /** Clock-drift correction: `Date.parse(payload.now) - Date.now()` at the last successful poll. */
  serverOffsetMs: number
  /** Most recent poll payload, kept even while `phase` is `drawing`/`reveal` so
   * `next_draw_tapped` can resolve without waiting for another round trip. */
  lastPayload: RaffleScreenStatePayload | null
  /** Last clock reading the reducer observed (from `tick` or `poll_success`).
   * The countdown must be derived from this, never from `Date.now()` read
   * during render — otherwise a `tick` that keeps the same phase returns an
   * identical object and React never re-renders the ticking countdown. */
  nowMs: number
}

export type RaffleScreenMachineAction =
  | { type: "poll_success"; payload: RaffleScreenStatePayload }
  | { type: "tick"; nowMs: number }
  | { type: "draw_tapped" }
  | { type: "draw_response_received"; attemptId: string; winner: RaffleScreenWinnerPayload }
  | { type: "reveal_ready" }
  | { type: "draw_failed"; message: string }
  | { type: "redraw_tapped" }
  | { type: "attendance_confirmed" }
  | { type: "attendance_failed"; message: string }
  | { type: "next_draw_tapped" }

export const initialRaffleScreenMachineState: RaffleScreenMachineState = {
  phase: "waiting",
  trackedDrawId: null,
  pendingWinner: null,
  winner: null,
  attemptId: null,
  error: null,
  serverOffsetMs: 0,
  lastPayload: null,
  nowMs: 0,
}

/** design.md D6 — the countdown is `drawAt - (Date.now() + offset)`, never the raw client clock. */
export const computeCountdownMs = (drawAt: string | null, nowMs: number, serverOffsetMs: number): number => {
  if (!drawAt) return 0
  return Date.parse(drawAt) - (nowMs + serverOffsetMs)
}

export const formatCountdownMs = (ms: number): string => {
  const totalSeconds = Math.ceil(Math.max(0, ms) / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = String(totalSeconds % 60).padStart(2, "0")
  if (hours === 0) return `${minutes}:${seconds}`
  return `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
}

export const selectCurrentDraw = (state: RaffleScreenMachineState) =>
  state.lastPayload && state.trackedDrawId
    ? state.lastPayload.draws.find((draw) => draw.id === state.trackedDrawId) ?? null
    : null

export const selectEntryCount = (state: RaffleScreenMachineState): number => state.lastPayload?.entryCount ?? 0

export const selectEntryUrl = (state: RaffleScreenMachineState): string | null =>
  state.lastPayload?.event.entryUrl ?? null

/**
 * Shared placeholder draw video, used until the first poll lands (so the
 * browser starts buffering immediately) and whenever the event has not set
 * its own `videoUrl` — see `lib/raffle/screen-state.ts`'s same fallback.
 */
export const DEFAULT_DRAW_VIDEO_URL = "/raffle/draw.mp4"

/** The draw video to play: the event's own if the poll set one, else the shared fallback. */
export const selectVideoUrl = (state: RaffleScreenMachineState): string =>
  state.lastPayload?.event.videoUrl ?? DEFAULT_DRAW_VIDEO_URL

/** Countdown derived from the reducer's own clock (`state.nowMs`), never `Date.now()` at render time. */
export const selectCountdownMs = (state: RaffleScreenMachineState): number =>
  computeCountdownMs(selectCurrentDraw(state)?.drawAt ?? null, state.nowMs, state.serverOffsetMs)

/**
 * Pure state transitions for the tablet screen. Every branch is a reducer
 * case so the whole machine — including the polling/countdown/draw/retry
 * paths — is testable without mounting a component.
 */
export function raffleScreenReducer(
  state: RaffleScreenMachineState,
  action: RaffleScreenMachineAction
): RaffleScreenMachineState {
  switch (action.type) {
    case "poll_success": {
      const { payload } = action
      const nowMs = Date.now()
      const serverOffsetMs = Date.parse(payload.now) - nowMs
      const next = { ...state, lastPayload: payload, serverOffsetMs, nowMs }

      // Never let a poll preempt an in-flight draw or the reveal being shown.
      if (state.phase === "drawing" || state.phase === "reveal") return next

      if (payload.prizeSetup?.editable) {
        return {
          ...next,
          phase: "setup",
          trackedDrawId: null,
          pendingWinner: null,
          winner: null,
          attemptId: null,
          error: null,
        }
      }
      if (payload.currentDrawId === null) {
        return { ...next, phase: "finished", trackedDrawId: null, attemptId: null }
      }
      const currentDraw = payload.draws.find((draw) => draw.id === payload.currentDrawId)
      if (currentDraw?.status === "awaiting_confirmation" && currentDraw.pendingAttempt) {
        return {
          ...next,
          phase: "reveal",
          trackedDrawId: currentDraw.id,
          winner: currentDraw.pendingAttempt.winner,
          attemptId: currentDraw.pendingAttempt.id,
          error: null,
        }
      }
      if (payload.currentDrawId !== state.trackedDrawId) {
        return { ...next, phase: "waiting", trackedDrawId: payload.currentDrawId, winner: null, attemptId: null, error: null }
      }
      return next
    }

    case "tick": {
      if (state.phase !== "waiting") return state
      // Always return a new object so a ticking countdown re-renders even
      // when the phase doesn't change (R3-countdown-frozen-between-polls).
      const draw = selectCurrentDraw(state)
      // No tracked draw (or none with a drawAt) yet: nothing has actually
      // elapsed, so stay in `waiting` — never promote on absent data
      // (R3-tick-promotes-ready-without-draw).
      if (!draw?.drawAt) return { ...state, nowMs: action.nowMs }
      const countdownMs = computeCountdownMs(draw.drawAt, action.nowMs, state.serverOffsetMs)
      if (countdownMs > 0) return { ...state, nowMs: action.nowMs }
      return { ...state, phase: "ready", nowMs: action.nowMs }
    }

    case "draw_tapped":
      if (state.phase !== "ready") return state
      return { ...state, phase: "drawing", error: null, pendingWinner: null, attemptId: null }

    case "draw_response_received":
      if (state.phase !== "drawing") return state
      return { ...state, pendingWinner: action.winner, attemptId: action.attemptId }

    case "reveal_ready":
      if (state.phase !== "drawing" || !state.pendingWinner) return state
      return { ...state, phase: "reveal", winner: state.pendingWinner, pendingWinner: null }

    case "draw_failed":
      if (state.phase !== "drawing") return state
      return { ...state, phase: "ready", error: action.message, pendingWinner: null }

    case "redraw_tapped":
      if (state.phase !== "reveal" || !state.attemptId) return state
      return { ...state, phase: "drawing", pendingWinner: null, error: null }

    case "attendance_failed":
      if (state.phase !== "drawing" && state.phase !== "reveal") return state
      return { ...state, phase: "reveal", error: action.message }

    case "attendance_confirmed":
    case "next_draw_tapped": {
      if (state.phase !== "reveal") return state
      const latestCurrentDrawId = state.lastPayload?.currentDrawId ?? null
      if (latestCurrentDrawId === null) {
        return { ...state, phase: "finished", trackedDrawId: null, winner: null, attemptId: null }
      }
      if (latestCurrentDrawId !== state.trackedDrawId) {
        return { ...state, phase: "waiting", trackedDrawId: latestCurrentDrawId, winner: null, attemptId: null, error: null }
      }
      // Server hasn't caught up to this draw being `drawn` yet; the next
      // `poll_success` resolves this the same way once it does.
      return { ...state, phase: "between_draws", winner: null, attemptId: null }
    }

    default:
      return state
  }
}
