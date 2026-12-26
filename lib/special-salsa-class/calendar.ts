import { SPECIAL_SALSA_CLASS } from "@/lib/special-salsa-class/config"
import { SALSA_MUSICALIDAD, type SalsaEvent } from "@/lib/special-salsa-class/musicalidad"

const CALENDAR_TIME_ZONE = SPECIAL_SALSA_CLASS.timeZone
const calendarTime = new Intl.DateTimeFormat("en-US", {
  timeZone: CALENDAR_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
})

const formatCalendarTime = (instant: Date) => {
  const { year, month, day, hour, minute, second } = Object.fromEntries(
    calendarTime.formatToParts(instant).map(({ type, value }) => [type, value]),
  )
  return `${year}${month}${day}T${hour}${minute}${second}`
}

const CALENDAR_TIME_ZONE_RULES = [
  "BEGIN:VTIMEZONE",
  `TZID:${CALENDAR_TIME_ZONE}`,
  `X-LIC-LOCATION:${CALENDAR_TIME_ZONE}`,
  "BEGIN:DAYLIGHT",
  "TZOFFSETFROM:-0500",
  "TZOFFSETTO:-0400",
  "TZNAME:EDT",
  "DTSTART:20260308T020000",
  "END:DAYLIGHT",
  "BEGIN:STANDARD",
  "TZOFFSETFROM:-0400",
  "TZOFFSETTO:-0500",
  "TZNAME:EST",
  "DTSTART:20261101T020000",
  "END:STANDARD",
  "END:VTIMEZONE",
]

export const createSpecialSalsaCalendarFile = (event: SalsaEvent = SPECIAL_SALSA_CLASS) => {
  const isMusicalidad = event.key === SALSA_MUSICALIDAD.key
  const endsAt = new Date(event.startsAt.getTime() + event.durationMinutes * 60_000)
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//PLI//Special Salsa Class//EN",
    "CALSCALE:GREGORIAN",
    ...CALENDAR_TIME_ZONE_RULES,
    "BEGIN:VEVENT",
    isMusicalidad ? `UID:${event.key}@pli` : "UID:special-salsa-class-20260830@pli",
    `SUMMARY:${event.displayTitle}`,
    `DTSTART;TZID=${event.timeZone}:${formatCalendarTime(event.startsAt)}`,
    `DTEND;TZID=${event.timeZone}:${formatCalendarTime(endsAt)}`,
    `LOCATION:${event.address.replaceAll(",", "\\,")}`,
    ...(isMusicalidad ? [
      `DTSTAMP:${new Date().toISOString().replace(/[:-]|\.\d{3}/g, "")}`,
      `URL:${new URL(event.path, process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000")}`,
    ] : []),
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n")
}
