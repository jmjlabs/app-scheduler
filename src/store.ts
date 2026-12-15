import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  DEFAULT_EVENT_TYPES,
  computeAvailableSlotsForDate,
  isSlotValidForBooking,
} from "./availability";
import type {
  BookingRecord,
  BookingStatus,
  CreateBookingRequest,
  EventTypeConfig,
  TimeSlot,
} from "./types";

interface BookingRow {
  id: string;
  event_slug: string;
  guest_name: string;
  guest_email: string;
  notes: string;
  start_ms: number;
  end_ms: number;
  status: BookingStatus;
  cancel_token: string;
  created_at: number;
}

export class SchedulerError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "SchedulerError";
    this.statusCode = statusCode;
  }
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class SchedulerStore {
  private readonly db: Database;
  private readonly eventTypes = new Map<string, EventTypeConfig>();

  constructor(
    dbPath = ":memory:",
    events: ReadonlyArray<EventTypeConfig> = DEFAULT_EVENT_TYPES
  ) {
    this.db = new Database(dbPath, { create: true });
    for (const ev of events) {
      this.eventTypes.set(ev.slug, structuredClone(ev));
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bookings (
        id TEXT PRIMARY KEY,
        event_slug TEXT NOT NULL,
        guest_name TEXT NOT NULL,
        guest_email TEXT NOT NULL,
        notes TEXT NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        cancel_token TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_bookings_window
        ON bookings(status, start_ms, end_ms);
    `);
  }

  public listEventTypes(): EventTypeConfig[] {
    return Array.from(this.eventTypes.values()).map((e) => structuredClone(e));
  }

  public getEventType(slug: string): EventTypeConfig | null {
    const found = this.eventTypes.get(slug);
    return found ? structuredClone(found) : null;
  }

  public upsertEventType(config: EventTypeConfig): void {
    this.eventTypes.set(config.slug, structuredClone(config));
  }

  public getAvailableSlots(slug: string, dateYmd: string, nowMs = Date.now()): TimeSlot[] {
    const ev = this.eventTypes.get(slug);
    if (!ev) {
      throw new SchedulerError(`Unknown event type '${slug}'`, 404);
    }

    const active = this.listConfirmedBookings();
    try {
      return computeAvailableSlotsForDate(dateYmd, ev, active, nowMs);
    } catch (err) {
      throw new SchedulerError(err instanceof Error ? err.message : "Invalid date", 400);
    }
  }

  /**
   * Atomically validates working hours, advance notice, and buffer-padded interval conflicts
   * inside a serialized SQLite transaction to prevent double-booking race conditions.
   */
  public createBooking(req: CreateBookingRequest, nowMs = Date.now()): BookingRecord {
    const ev = this.eventTypes.get(req.eventSlug);
    if (!ev) {
      throw new SchedulerError(`Unknown event type '${req.eventSlug}'`, 404);
    }

    const guestName = (req.guestName ?? "").trim();
    const guestEmail = (req.guestEmail ?? "").trim().toLowerCase();
    if (!guestName) {
      throw new SchedulerError("Guest name is required", 400);
    }
    if (!EMAIL_REGEX.test(guestEmail)) {
      throw new SchedulerError("Valid guest email is required", 400);
    }

    const tx = this.db.transaction((): BookingRecord => {
      const confirmed = this.listConfirmedBookings();
      const check = isSlotValidForBooking(req.startMs, ev, confirmed, nowMs);
      if (!check.ok) {
        throw new SchedulerError(check.reason, 409);
      }

      const id = `bk_${randomBytes(6).toString("hex")}`;
      const cancelToken = randomBytes(18).toString("base64url");
      const notes = (req.notes ?? "").trim().slice(0, 1000);

      this.db
        .query(
          `INSERT INTO bookings (
            id, event_slug, guest_name, guest_email, notes,
            start_ms, end_ms, status, cancel_token, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`
        )
        .run(
          id,
          ev.slug,
          guestName,
          guestEmail,
          notes,
          req.startMs,
          check.endMs,
          cancelToken,
          nowMs
        );

      return {
        id,
        eventSlug: ev.slug,
        guestName,
        guestEmail,
        notes,
        startMs: req.startMs,
        endMs: check.endMs,
        status: "confirmed",
        cancelToken,
        createdAt: nowMs,
      };
    });

    return tx();
  }

  public cancelBooking(id: string, providedToken: string | null): BookingRecord {
    const row = this.db
      .query("SELECT * FROM bookings WHERE id = ?")
      .get(id) as BookingRow | null;

    if (!row) {
      throw new SchedulerError("Booking not found", 404);
    }
    if (!providedToken || providedToken !== row.cancel_token) {
      throw new SchedulerError("Invalid or missing cancellation token", 403);
    }

    this.db
      .query("UPDATE bookings SET status = 'cancelled' WHERE id = ?")
      .run(id);

    return {
      ...this.mapRow(row),
      status: "cancelled",
    };
  }

  public rescheduleBooking(
    id: string,
    providedToken: string | null,
    newStartMs: number,
    nowMs = Date.now()
  ): BookingRecord {
    const tx = this.db.transaction((): BookingRecord => {
      const row = this.db
        .query("SELECT * FROM bookings WHERE id = ?")
        .get(id) as BookingRow | null;

      if (!row) throw new SchedulerError("Booking not found", 404);
      if (!providedToken || providedToken !== row.cancel_token) {
        throw new SchedulerError("Invalid or missing cancellation token", 403);
      }

      const ev = this.eventTypes.get(row.event_slug);
      if (!ev) throw new SchedulerError("Event type no longer exists", 404);

      const others = this.listConfirmedBookings().filter((b) => b.id !== id);
      const check = isSlotValidForBooking(newStartMs, ev, others, nowMs);
      if (!check.ok) {
        throw new SchedulerError(check.reason, 409);
      }

      this.db
        .query(
          "UPDATE bookings SET start_ms = ?, end_ms = ?, status = 'confirmed' WHERE id = ?"
        )
        .run(newStartMs, check.endMs, id);

      return {
        ...this.mapRow(row),
        startMs: newStartMs,
        endMs: check.endMs,
        status: "confirmed",
      };
    });

    return tx();
  }

  public getBooking(id: string): BookingRecord | null {
    const row = this.db
      .query("SELECT * FROM bookings WHERE id = ?")
      .get(id) as BookingRow | null;
    return row ? this.mapRow(row) : null;
  }

  public listAllBookings(): BookingRecord[] {
    const rows = this.db
      .query("SELECT * FROM bookings ORDER BY start_ms ASC")
      .all() as BookingRow[];
    return rows.map((r) => this.mapRow(r));
  }

  private listConfirmedBookings(): BookingRecord[] {
    const rows = this.db
      .query("SELECT * FROM bookings WHERE status = 'confirmed' ORDER BY start_ms ASC")
      .all() as BookingRow[];
    return rows.map((r) => this.mapRow(r));
  }

  public close(): void {
    this.db.close();
  }

  private mapRow(r: BookingRow): BookingRecord {
    return {
      id: r.id,
      eventSlug: r.event_slug,
      guestName: r.guest_name,
      guestEmail: r.guest_email,
      notes: r.notes,
      startMs: r.start_ms,
      endMs: r.end_ms,
      status: r.status,
      cancelToken: r.cancel_token,
      createdAt: r.created_at,
    };
  }
}
