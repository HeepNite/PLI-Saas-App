import { describe, expect, it } from "vitest"
import { planLegacySessionShifts } from "@/lib/bookings/legacy-session-times"

const session = (id: string, startsAt: string, chosenSlots: Array<{ date: string; time: string }>) => ({
  id,
  courseSlug: "salsa",
  startsAt: new Date(startsAt),
  chosenSlots,
})
const fivePm = { date: "2027-01-03", time: "17:00" }

describe("planLegacySessionShifts", () => {
  it("moves a 5 PM class stored as noon to 5 PM New York time", () => {
    const plan = planLegacySessionShifts([session("s1", "2027-01-03T17:00:00.000Z", [fivePm, fivePm])])
    expect(plan.shifts).toEqual([
      { id: "s1", courseSlug: "salsa", from: new Date("2027-01-03T17:00:00.000Z"), to: new Date("2027-01-03T22:00:00.000Z") },
    ])
    expect(plan.review).toEqual([])
  })

  it("uses the summer offset for summer classes", () => {
    const plan = planLegacySessionShifts([session("s1", "2027-07-04T17:00:00.000Z", [{ date: "2027-07-04", time: "17:00" }])])
    expect(plan.shifts[0].to).toEqual(new Date("2027-07-04T21:00:00.000Z"))
  })

  it("leaves correct sessions alone, so running it twice changes nothing", () => {
    const plan = planLegacySessionShifts([session("s1", "2027-01-03T22:00:00.000Z", [fivePm])])
    expect(plan).toEqual({ shifts: [], review: [], correct: 1 })
  })

  it("sends unproven, contradictory and colliding sessions to review", () => {
    const plan = planLegacySessionShifts([
      session("none", "2027-01-04T17:00:00.000Z", []),
      session("mixed", "2027-01-05T22:00:00.000Z", [{ date: "2027-01-05", time: "17:00" }, { date: "2027-01-05", time: "22:00" }]),
      session("old", "2027-01-03T17:00:00.000Z", [fivePm]),
      session("new", "2027-01-03T22:00:00.000Z", [fivePm]),
    ])
    expect(plan.shifts).toEqual([])
    expect(plan.review.map(({ id, reason }) => [id, reason])).toEqual([
      ["none", "no_evidence"],
      ["mixed", "mixed_evidence"],
      ["old", "target_exists"],
    ])
  })
})
