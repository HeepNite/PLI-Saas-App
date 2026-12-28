import "server-only"

export type BookingEmailMessage = {
  id: string
  recipient: string
  recipientName?: string
  courseTitle: string
  startsAt: Date
  durationMinutes?: number
}
