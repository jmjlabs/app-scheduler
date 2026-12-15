import { generateBookingIcs } from "./ics";
import { SchedulerError, SchedulerStore } from "./store";
import type { CreateBookingRequest, EventTypeConfig } from "./types";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function publicBookingView(b: ReturnType<SchedulerStore["createBooking"]>, includeToken = false) {
  const base: Record<string, unknown> = {
    id: b.id,
    eventSlug: b.eventSlug,
    guestName: b.guestName,
    guestEmail: b.guestEmail,
    notes: b.notes,
    startMs: b.startMs,
    endMs: b.endMs,
    startIso: new Date(b.startMs).toISOString(),
    endIso: new Date(b.endMs).toISOString(),
    status: b.status,
    createdAt: b.createdAt,
  };
  if (includeToken) {
    base.cancelToken = b.cancelToken;
  }
  return base;
}

export class SchedulerApp {
  public readonly store: SchedulerStore;

  constructor(dbPath = ":memory:", events?: ReadonlyArray<EventTypeConfig>) {
    this.store = new SchedulerStore(dbPath, events);
  }

  public async handleRequest(req: Request, nowMs = Date.now()): Promise<Response> {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    try {
      if (pathname === "/health" && method === "GET") {
        return jsonResponse({ status: "ok", timestamp: nowMs });
      }

      // Serve static Pages UI assets when running locally via Bun.serve
      if (
        (pathname === "/" || pathname === "/styles.css" || pathname === "/client.js") &&
        method === "GET"
      ) {
        const assetName = pathname === "/" ? "index.html" : pathname.slice(1);
        const file = Bun.file(`dist/site/${assetName}`);
        if (await file.exists()) {
          const mime = assetName.endsWith(".css")
            ? "text/css; charset=utf-8"
            : assetName.endsWith(".js")
              ? "application/javascript; charset=utf-8"
              : "text/html; charset=utf-8";
          return new Response(file, { status: 200, headers: { "Content-Type": mime } });
        }
      }

      if (pathname === "/api/event-types" && method === "GET") {
        return jsonResponse({ items: this.store.listEventTypes() });
      }

      if (pathname === "/api/slots" && method === "GET") {
        const slug = url.searchParams.get("eventSlug") ?? "";
        const date = url.searchParams.get("date") ?? "";
        if (!slug || !date) {
          return jsonResponse({ error: "Query params 'eventSlug' and 'date' (YYYY-MM-DD) required" }, 400);
        }
        const slots = this.store.getAvailableSlots(slug, date, nowMs);
        return jsonResponse({ eventSlug: slug, date, slots });
      }

      if (pathname === "/api/bookings" && method === "GET") {
        const items = this.store.listAllBookings().map((b) => publicBookingView(b, false));
        return jsonResponse({ items });
      }

      if (pathname === "/api/bookings" && method === "POST") {
        let payload: unknown;
        try {
          payload = await req.json();
        } catch {
          return jsonResponse({ error: "Malformed JSON body" }, 400);
        }
        const created = this.store.createBooking(payload as CreateBookingRequest, nowMs);
        return jsonResponse(publicBookingView(created, true), 201);
      }

      if (pathname.startsWith("/api/bookings/")) {
        const rest = pathname.slice("/api/bookings/".length);

        // Download RFC 5545 .ics calendar invite: GET /api/bookings/:id/ics
        if (rest.endsWith("/ics") && method === "GET") {
          const id = decodeURIComponent(rest.slice(0, -4));
          const booking = this.store.getBooking(id);
          if (!booking) return jsonResponse({ error: "Booking not found" }, 404);
          const ev = this.store.getEventType(booking.eventSlug);
          if (!ev) return jsonResponse({ error: "Event type not found" }, 404);

          const ics = generateBookingIcs(booking, ev, nowMs);
          return new Response(ics, {
            status: 200,
            headers: {
              "Content-Type": "text/calendar; charset=utf-8",
              "Content-Disposition": `attachment; filename="${booking.id}.ics"`,
            },
          });
        }

        // Reschedule: PATCH /api/bookings/:id
        if (!rest.includes("/") && method === "PATCH") {
          const id = decodeURIComponent(rest);
          const token = req.headers.get("x-cancel-token") ?? url.searchParams.get("token");
          const body = (await req.json()) as { startMs?: number };
          if (typeof body?.startMs !== "number") {
            return jsonResponse({ error: "Numeric 'startMs' required" }, 400);
          }
          const updated = this.store.rescheduleBooking(id, token, body.startMs, nowMs);
          return jsonResponse(publicBookingView(updated, false), 200);
        }

        // Cancel: DELETE /api/bookings/:id
        if (!rest.includes("/") && method === "DELETE") {
          const id = decodeURIComponent(rest);
          const token = req.headers.get("x-cancel-token") ?? url.searchParams.get("token");
          const cancelled = this.store.cancelBooking(id, token);
          return jsonResponse(publicBookingView(cancelled, false), 200);
        }
      }

      return jsonResponse({ error: "Route not found" }, 404);
    } catch (err) {
      if (err instanceof SchedulerError) {
        return jsonResponse({ error: err.message }, err.statusCode);
      }
      return jsonResponse({ error: "Internal server error" }, 500);
    }
  }

  public close(): void {
    this.store.close();
  }
}
