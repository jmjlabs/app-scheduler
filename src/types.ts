export type DayOfWeek = 0 | 1 | 2 | 3 | 4 | 5 | 6; // 0 = Sunday .. 6 = Saturday

export interface DailyWindow {
  /** Minutes from 00:00 in host's configured schedule (e.g., 540 = 09:00) */
  startMinute: number;
  /** Minutes from 00:00 in host's configured schedule (e.g., 1020 = 17:00) */
  endMinute: number;
}

export interface EventTypeConfig {
  slug: string;
  title: string;
  durationMinutes: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  stepMinutes: number;
  minNoticeMinutes: number;
  hostName: string;
  hostEmail: string;
  /** Offset from UTC in minutes for deterministic host day window resolution (e.g., 330 for IST, 0 for UTC) */
  hostUtcOffsetMinutes: number;
  weeklyWindows: Partial<Record<DayOfWeek, DailyWindow[]>>;
  blockedDates: string[]; // YYYY-MM-DD in host local calendar
}

export interface TimeSlot {
  startMs: number;
  endMs: number;
  startIso: string;
  endIso: string;
}

export type BookingStatus = "confirmed" | "cancelled";

export interface BookingRecord {
  id: string;
  eventSlug: string;
  guestName: string;
  guestEmail: string;
  notes: string;
  startMs: number;
  endMs: number;
  status: BookingStatus;
  cancelToken: string;
  createdAt: number;
}

export interface CreateBookingRequest {
  eventSlug: string;
  guestName: string;
  guestEmail: string;
  notes?: string;
  startMs: number;
}
