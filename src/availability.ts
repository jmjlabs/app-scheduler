import type { BookingRecord, DayOfWeek, EventTypeConfig, TimeSlot } from "./types";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export const DEFAULT_EVENT_TYPES: ReadonlyArray<EventTypeConfig> = [
  {
    slug: "architecture-review-30m",
    title: "Architecture & Systems Review (30m)",
    durationMinutes: 30,
    bufferBeforeMinutes: 5,
    bufferAfterMinutes: 10,
    stepMinutes: 30,
    minNoticeMinutes: 60,
    hostName: "Jinto Josan",
    hostEmail: "jinto@jmjlabs.io",
    hostUtcOffsetMinutes: 0,
    weeklyWindows: {
      1: [{ startMinute: 540, endMinute: 720 }, { startMinute: 780, endMinute: 1020 }],
      2: [{ startMinute: 540, endMinute: 720 }, { startMinute: 780, endMinute: 1020 }],
      3: [{ startMinute: 540, endMinute: 720 }, { startMinute: 780, endMinute: 1020 }],
      4: [{ startMinute: 540, endMinute: 720 }, { startMinute: 780, endMinute: 1020 }],
      5: [{ startMinute: 540, endMinute: 960 }],
    },
    blockedDates: [],
  },
  {
    slug: "deep-dive-60m",
    title: "Protocol & Storage Deep Dive (60m)",
    durationMinutes: 60,
    bufferBeforeMinutes: 15,
    bufferAfterMinutes: 15,
    stepMinutes: 60,
    minNoticeMinutes: 120,
    hostName: "Jinto Josan",
    hostEmail: "jinto@jmjlabs.io",
    hostUtcOffsetMinutes: 0,
    weeklyWindows: {
      2: [{ startMinute: 600, endMinute: 960 }],
      4: [{ startMinute: 600, endMinute: 960 }],
    },
    blockedDates: [],
  },
];

/**
 * Checks whether two half-open intervals `[aStart, aEnd)` and `[bStart, bEnd)` overlap,
 * expanding each interval by its configured pre/post buffer padding.
 */
export function intervalsConflict(
  candidateStartMs: number,
  candidateEndMs: number,
  existingStartMs: number,
  existingEndMs: number,
  bufferBeforeMinutes: number,
  bufferAfterMinutes: number
): boolean {
  const padBefore = bufferBeforeMinutes * MINUTE_MS;
  const padAfter = bufferAfterMinutes * MINUTE_MS;

  const effCandidateStart = candidateStartMs - padBefore;
  const effCandidateEnd = candidateEndMs + padAfter;

  return effCandidateStart < existingEndMs && effCandidateEnd > existingStartMs;
}

/**
 * Resolves `YYYY-MM-DD` (in the host's UTC-offset calendar) into candidate conflict-free
 * bookable `TimeSlot` intervals, honoring weekly working windows, blocked dates,
 * minimum advance notice (`nowMs + minNoticeMinutes`), and existing active bookings.
 */
export function computeAvailableSlotsForDate(
  dateYmd: string,
  eventType: EventTypeConfig,
  activeBookings: ReadonlyArray<Pick<BookingRecord, "startMs" | "endMs" | "status">>,
  nowMs = Date.now()
): TimeSlot[] {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateYmd.trim());
  if (!match) {
    throw new Error(`Invalid date format '${dateYmd}'; expected YYYY-MM-DD`);
  }

  if (eventType.blockedDates.includes(dateYmd)) {
    return [];
  }

  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);

  // Midnight in UTC for that calendar date, shifted by host's UTC offset to get host local midnight in epoch ms
  const utcMidnightMs = Date.UTC(year, month, day, 0, 0, 0, 0);
  const hostLocalMidnightUtcMs = utcMidnightMs - eventType.hostUtcOffsetMinutes * MINUTE_MS;

  // Determine day of week (0..6) for that calendar date
  const dow = new Date(utcMidnightMs).getUTCDay() as DayOfWeek;
  const windows = eventType.weeklyWindows[dow];
  if (!windows || windows.length === 0) {
    return [];
  }

  const durationMs = eventType.durationMinutes * MINUTE_MS;
  const stepMs = Math.max(5, eventType.stepMinutes) * MINUTE_MS;
  const earliestAllowedMs = nowMs + eventType.minNoticeMinutes * MINUTE_MS;

  const confirmed = activeBookings.filter((b) => b.status === "confirmed");
  const slots: TimeSlot[] = [];

  for (const win of windows) {
    if (win.endMinute <= win.startMinute || win.startMinute < 0 || win.endMinute > DAY_MS / MINUTE_MS) {
      continue;
    }

    const winStartMs = hostLocalMidnightUtcMs + win.startMinute * MINUTE_MS;
    const winEndMs = hostLocalMidnightUtcMs + win.endMinute * MINUTE_MS;

    for (let cursor = winStartMs; cursor + durationMs <= winEndMs; cursor += stepMs) {
      const slotEnd = cursor + durationMs;
      if (cursor < earliestAllowedMs) {
        continue;
      }

      const hasOverlap = confirmed.some((existing) =>
        intervalsConflict(
          cursor,
          slotEnd,
          existing.startMs,
          existing.endMs,
          eventType.bufferBeforeMinutes,
          eventType.bufferAfterMinutes
        )
      );

      if (!hasOverlap) {
        slots.push({
          startMs: cursor,
          endMs: slotEnd,
          startIso: new Date(cursor).toISOString(),
          endIso: new Date(slotEnd).toISOString(),
        });
      }
    }
  }

  return slots;
}

/**
 * Verifies that an explicit `startMs` booking timestamp falls cleanly on a valid
 * working-hours grid step for `eventType` and satisfies notice & buffer rules.
 */
export function isSlotValidForBooking(
  startMs: number,
  eventType: EventTypeConfig,
  activeBookings: ReadonlyArray<Pick<BookingRecord, "startMs" | "endMs" | "status">>,
  nowMs = Date.now()
): { ok: true; endMs: number } | { ok: false; reason: string } {
  if (!Number.isFinite(startMs)) {
    return { ok: false, reason: "Invalid startMs timestamp" };
  }

  const hostShifted = new Date(startMs + eventType.hostUtcOffsetMinutes * MINUTE_MS);
  const y = hostShifted.getUTCFullYear();
  const m = String(hostShifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(hostShifted.getUTCDate()).padStart(2, "0");
  const dateYmd = `${y}-${m}-${d}`;

  const legalSlots = computeAvailableSlotsForDate(dateYmd, eventType, activeBookings, nowMs);
  const matched = legalSlots.find((s) => s.startMs === startMs);
  if (!matched) {
    return {
      ok: false,
      reason: "Requested slot is outside working hours, violates minimum notice, or conflicts with another booking",
    };
  }

  return { ok: true, endMs: matched.endMs };
}
