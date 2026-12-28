import { buildSessionStartsAt } from "@/lib/class-schedule"

export type LegacySessionInput = {
  id: string
  courseSlug: string
  startsAt: Date
  // Class date and time the students actually chose, as stored in booking or purchase metadata.
  chosenSlots: Array<{ date: string; time: string }>
}

export type LegacySessionPlan = {
  shifts: Array<{ id: string; courseSlug: string; from: Date; to: Date }>
  review: Array<{ id: string; courseSlug: string; startsAt: Date; reason: "no_evidence" | "mixed_evidence" | "target_exists" }>
  correct: number
}

const slotKey = (courseSlug: string, startsAt: Date) => `${courseSlug}|${startsAt.getTime()}`

/**
 * Finds sessions whose New York wall clock was stored as UTC. A session moves only when every slot
 * its students chose proves the error; anything else is left for a person to review.
 */
export const planLegacySessionShifts = (sessions: LegacySessionInput[]): LegacySessionPlan => {
  const plan: LegacySessionPlan = { shifts: [], review: [], correct: 0 }
  const occupied = new Set(sessions.map((session) => slotKey(session.courseSlug, session.startsAt)))

  for (const { id, courseSlug, startsAt, chosenSlots } of sessions) {
    const review = (reason: LegacySessionPlan["review"][number]["reason"]) =>
      plan.review.push({ id, courseSlug, startsAt, reason })

    if (!chosenSlots.length) {
      review("no_evidence")
      continue
    }

    const instants = chosenSlots.map(({ date, time }) => ({
      correct: buildSessionStartsAt(date, time),
      legacy: new Date(`${date}T${time}:00.000Z`),
    }))
    if (instants.every(({ correct }) => correct?.getTime() === startsAt.getTime())) {
      plan.correct += 1
      continue
    }

    const target = instants[0].correct
    if (!target || !instants.every(({ legacy }) => legacy.getTime() === startsAt.getTime())) {
      review("mixed_evidence")
      continue
    }
    if (occupied.has(slotKey(courseSlug, target))) {
      review("target_exists")
      continue
    }
    plan.shifts.push({ id, courseSlug, from: startsAt, to: target })
  }

  return plan
}
