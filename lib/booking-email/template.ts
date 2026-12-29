import "server-only"

import { toFirstName } from "./first-name"
import type { BookingEmailMessage } from "./transport"

const STUDIO = {
  name: "Palladium Latin Institute",
  street: "54 Coles St",
  city: "Jersey City, NJ",
  mapUrl: "https://maps.google.com/?q=54+Coles+St+Jersey+City+NJ",
  // Fixed production URL: inboxes cannot load images from preview or local hosts.
  logoUrl: "https://pli.palladiumlatin.art/logo/logo-email.png",
}

const TIME_ZONE = "America/New_York"
const formatDay = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE, weekday: "long", year: "numeric", month: "long", day: "numeric",
})
const formatTime = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE, hour: "numeric", minute: "2-digit", hour12: true,
})

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]!)

const FONT = "font-family:Helvetica,Arial,sans-serif"

const detailRow = (label: string, value: string, note = ""): string => `
<tr><td style="padding:14px 0;border-top:1px solid #e7e5e4;${FONT}">
<div style="font-size:13px;line-height:18px;color:#6b6460">${label}</div>
<div style="font-size:17px;line-height:24px;font-weight:bold;color:#1a1616">${escapeHtml(value)}</div>${note && `
<div style="font-size:14px;line-height:20px;color:#6b6460">${escapeHtml(note)}</div>`}
</td></tr>`

/** Server-owned links only: no payment claim, caller-owned URL, or caller-owned header. */
export function renderBookingConfirmation(message: BookingEmailMessage): { subject: string; text: string; html: string } {
  const { courseTitle, durationMinutes } = message
  const dates = [...(message.classDates?.length ? message.classDates : [message.startsAt])]
    .sort((a, b) => a.getTime() - b.getTime())
  const several = dates.length > 1
  const title = several ? "Your classes are booked" : "Your class is booked"
  const greeting = `Hi ${toFirstName(message.recipientName) ?? "there"},`
  const slots = dates.map((date) => ({ day: formatDay.format(date), time: `${formatTime.format(date)} (New York time)` }))
  const duration = durationMinutes === undefined ? "" : `${durationMinutes} minutes${several ? " each" : ""}`

  const text = [
    greeting,
    "",
    `${title}. We look forward to dancing with you.`,
    "",
    `Class: ${courseTitle}`,
    ...slots.map(({ day, time }) => `Date and time: ${day} at ${time}`),
    ...(duration ? [`Duration: ${duration}`] : []),
    `Where: ${STUDIO.name}, ${STUDIO.street}, ${STUDIO.city}`,
    `Directions: ${STUDIO.mapUrl}`,
  ].join("\n")

  // Tables and inline styles: Outlook and Gmail drop modern layout and some style blocks.
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
</head>
<body style="margin:0;padding:0;background-color:#f3f1ef">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3f1ef">
<tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="max-width:560px;background-color:#ffffff">
<tr><td align="center" bgcolor="#0d0b12" style="padding:28px 24px;background-color:#0d0b12;border-bottom:4px solid #b61616;${FONT};font-size:20px;color:#ffffff">
<img src="${STUDIO.logoUrl}" width="180" alt="${STUDIO.name}" style="display:block;width:180px;height:auto;border:0;color:#ffffff">
</td></tr>
<tr><td style="padding:32px 28px 8px;${FONT}">
<h1 style="margin:0 0 16px;font-size:26px;line-height:32px;color:#1a1616">${title}</h1>
<p style="margin:0 0 8px;font-size:16px;line-height:24px;color:#3b3533">${escapeHtml(greeting)}</p>
<p style="margin:0 0 24px;font-size:16px;line-height:24px;color:#3b3533">We look forward to dancing with you. Here are your class details.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${detailRow("Class", courseTitle, duration)}${slots.map(({ day, time }) => detailRow("Date and time", day, time)).join("")}${detailRow("Where", STUDIO.name, `${STUDIO.street}, ${STUDIO.city}`)}
</table>
</td></tr>
<tr><td style="padding:12px 28px 36px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#b61616" style="background-color:#b61616;border-radius:6px">
<a href="${STUDIO.mapUrl}" style="display:inline-block;padding:14px 24px;${FONT};font-size:16px;line-height:20px;font-weight:bold;color:#ffffff;text-decoration:none">Get directions</a>
</td></tr></table>
</td></tr>
</table>
<p style="margin:16px 0 0;${FONT};font-size:12px;line-height:18px;color:#6b6460">You received this email because you booked a class at ${STUDIO.name}.</p>
</td></tr>
</table>
</body>
</html>`
  const subject = several
    ? `Class bookings confirmed: ${courseTitle} (${dates.length} classes)`
    : `Class booking confirmed: ${courseTitle}`
  return { subject, text, html }
}
