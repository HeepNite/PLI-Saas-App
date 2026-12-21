import "server-only"

import type { BookingEmailMessage } from "./transport"

const formatDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "long", year: "numeric", month: "long", day: "numeric",
  hour: "numeric", minute: "2-digit", hour12: true,
})

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]!)

/** Content only: no external links, address, payment claim, or caller-owned headers. */
export function renderBookingConfirmation(message: BookingEmailMessage): { subject: string; text: string; html: string } {
  const date = `${formatDate.format(message.startsAt)} (America/New_York)`
  const duration = message.durationMinutes === undefined ? "" : `\nDuration: ${message.durationMinutes} minutes`
  const text = `Your class booking is confirmed.\nClass: ${message.courseTitle}\nDate and time: ${date}${duration}`
  const html = `<p>Your class booking is confirmed.</p><p>Class: ${escapeHtml(message.courseTitle)}</p><p>Date and time: ${escapeHtml(date)}</p>${message.durationMinutes === undefined ? "" : `<p>Duration: ${message.durationMinutes} minutes</p>`}`
  return { subject: `Class booking confirmed: ${message.courseTitle}`, text, html }
}
