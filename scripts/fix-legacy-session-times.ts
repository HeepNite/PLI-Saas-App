import { PrismaClient } from "@prisma/client"
import { planLegacySessionShifts } from "@/lib/bookings/legacy-session-times"
import { SPECIAL_SALSA_CLASS } from "@/lib/special-salsa-class/config"
import { SALSA_MUSICALIDAD } from "@/lib/special-salsa-class/musicalidad"

// Moves upcoming class sessions saved with the New York wall clock as UTC to the correct instant.
// Read-only by default; pass --apply to write. Run it right after deploying the time fix.

const prisma = new PrismaClient()
const apply = process.argv.includes("--apply")

// The date and time of these purchases were derived from startsAt, so they prove nothing.
const DERIVED_SOURCES = /^(staff_attendance_settlement|staff_checkin_|staff_created_student)/

const readSlot = (metadata: unknown) => {
  const data = (metadata && typeof metadata === "object" ? metadata : {}) as Record<string, unknown>
  if (data.rescheduledAt || data.outstandingAttendanceId || DERIVED_SOURCES.test(String(data.source ?? ""))) return null
  const date = data.date ?? data.qrDate
  const time = data.time ?? data.qrTime
  return typeof date === "string" && typeof time === "string" ? { date, time } : null
}

const readPurchaseId = (metadata: unknown) => {
  const data = (metadata && typeof metadata === "object" ? metadata : {}) as Record<string, unknown>
  return !data.rescheduledAt && typeof data.purchaseId === "string" ? data.purchaseId : null
}

async function main() {
  const sessions = await prisma.classSession.findMany({
    where: {
      // A wrong instant is up to five hours early, so classes still ahead today can look past.
      startsAt: { gte: new Date(Date.now() - 5 * 60 * 60 * 1000) },
      courseSlug: { notIn: [SPECIAL_SALSA_CLASS.courseSlug, SALSA_MUSICALIDAD.courseSlug] },
    },
    include: { attendances: { select: { metadata: true } } },
    orderBy: { startsAt: "asc" },
  })
  const purchaseIds = sessions.flatMap((session) =>
    session.attendances.map(({ metadata }) => readPurchaseId(metadata)).filter((id): id is string => Boolean(id))
  )
  const purchases = await prisma.purchase.findMany({
    where: { id: { in: purchaseIds } },
    select: { id: true, metadata: true },
  })
  const purchaseSlots = new Map(purchases.map((purchase) => [purchase.id, readSlot(purchase.metadata)]))

  const plan = planLegacySessionShifts(
    sessions.map((session) => ({
      id: session.id,
      courseSlug: session.courseSlug,
      startsAt: session.startsAt,
      chosenSlots: session.attendances.flatMap(({ metadata }) => {
        const slot = readSlot(metadata) ?? purchaseSlots.get(readPurchaseId(metadata) ?? "")
        return slot ? [slot] : []
      }),
    }))
  )
  // Keep this output: "from" and "to" are what is needed to undo the change.
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", ...plan }, null, 2))
  if (!apply) return

  await prisma.$transaction(
    async (tx) => {
      for (const { id, from, to } of plan.shifts) {
        const moved = await tx.classSession.updateMany({ where: { id, startsAt: from }, data: { startsAt: to } })
        if (moved.count !== 1) throw new Error(`Session ${id} changed while running; nothing was saved`)
        // Bookings copy the class start into checkedInAt. Real arrivals differ and stay untouched.
        await tx.attendance.updateMany({ where: { sessionId: id, checkedInAt: from }, data: { checkedInAt: to } })
      }
    },
    { timeout: 60_000 }
  )
  console.log(`Moved ${plan.shifts.length} sessions`)
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
