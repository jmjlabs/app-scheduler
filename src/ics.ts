import type { BookingRecord, EventTypeConfig } from "./types";

function formatIcsUtcTimestamp(epochMs: number): string {
  const iso = new Date(epochMs).toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  return iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function escapeIcsText(raw: string): string {
  return raw
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

/**
 * Folds long content lines at 75 UTF-8 octets using CRLF + single space per RFC 5545 Section 3.1.
 */
export function foldIcsLine(line: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(line).byteLength <= 75) {
    return line;
  }

  const parts: string[] = [];
  let current = "";
  let currentBytes = 0;
  let maxLimit = 75;

  for (const ch of line) {
    const chBytes = encoder.encode(ch).byteLength;
    if (currentBytes + chBytes > maxLimit) {
      parts.push(current);
      current = " " + ch;
      currentBytes = 1 + chBytes;
      maxLimit = 75;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) {
    parts.push(current);
  }
  return parts.join("\r\n");
}

/**
 * Generates an RFC 5545 compliant `VCALENDAR` / `VEVENT` invite payload.
 */
export function generateBookingIcs(
  booking: BookingRecord,
  eventType: EventTypeConfig,
  dtStampMs = booking.createdAt
): string {
  const summary = `${eventType.title} — ${booking.guestName} & ${eventType.hostName}`;
  const description = booking.notes
    ? `Notes: ${booking.notes}\nBooking ID: ${booking.id}`
    : `Booking ID: ${booking.id}`;

  const rawLines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//jmjlabs//app-scheduler//EN",
    "CALSCALE:GREGORIAN",
    booking.status === "cancelled" ? "METHOD:CANCEL" : "METHOD:REQUEST",
    "BEGIN:VEVENT",
    `UID:${booking.id}@jmjlabs.io`,
    `DTSTAMP:${formatIcsUtcTimestamp(dtStampMs)}`,
    `DTSTART:${formatIcsUtcTimestamp(booking.startMs)}`,
    `DTEND:${formatIcsUtcTimestamp(booking.endMs)}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `DESCRIPTION:${escapeIcsText(description)}`,
    `STATUS:${booking.status === "cancelled" ? "CANCELLED" : "CONFIRMED"}`,
    `ORGANIZER;CN=${escapeIcsText(eventType.hostName)}:mailto:${eventType.hostEmail}`,
    `ATTENDEE;CN=${escapeIcsText(booking.guestName)};RSVP=TRUE:mailto:${booking.guestEmail}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ];

  return rawLines.map(foldIcsLine).join("\r\n") + "\r\n";
}
