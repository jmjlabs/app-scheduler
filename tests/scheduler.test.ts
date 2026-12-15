import { describe, expect, test } from "bun:test";
import { SchedulerApp } from "../src/app";
import { computeAvailableSlotsForDate } from "../src/availability";
import type { EventTypeConfig } from "../src/types";

const TEST_EVENT: EventTypeConfig = {
  slug: "arch-30m",
  title: "Systems Consultation",
  durationMinutes: 30,
  bufferBeforeMinutes: 10,
  bufferAfterMinutes: 15,
  stepMinutes: 30,
  minNoticeMinutes: 60,
  hostName: "Jinto Josan",
  hostEmail: "jinto@jmjlabs.io",
  hostUtcOffsetMinutes: 0,
  weeklyWindows: {
    // Wednesday (2026-12-16 is Wednesday): 09:00..12:00 UTC
    3: [{ startMinute: 540, endMinute: 720 }],
  },
  blockedDates: ["2026-12-23"],
};

describe("Timezone & Buffer-Padded Availability Math", () => {
  test("computes working-hour slots, excludes blocked dates/weekends, and enforces minimum advance notice", () => {
    const earlyMorningNow = Date.parse("2026-12-16T07:00:00Z"); // 2 hours before 09:00
    const slots = computeAvailableSlotsForDate("2026-12-16", TEST_EVENT, [], earlyMorningNow);

    // 09:00..12:00 with 30m duration & 30m step -> 6 slots (09:00, 09:30, 10:00, 10:30, 11:00, 11:30)
    expect(slots).toHaveLength(6);
    expect(slots[0]?.startIso).toBe("2026-12-16T09:00:00.000Z");
    expect(slots[5]?.endIso).toBe("2026-12-16T12:00:00.000Z");

    // When now is 08:30 UTC and minNoticeMinutes = 60, 09:00 slot is filtered out (< 09:30)
    const lateNow = Date.parse("2026-12-16T08:30:00Z");
    const noticeFiltered = computeAvailableSlotsForDate("2026-12-16", TEST_EVENT, [], lateNow);
    expect(noticeFiltered).toHaveLength(5);
    expect(noticeFiltered[0]?.startIso).toBe("2026-12-16T09:30:00.000Z");

    // Blocked holiday and Sunday return 0 slots
    expect(computeAvailableSlotsForDate("2026-12-23", TEST_EVENT, [], earlyMorningNow)).toHaveLength(0);
    expect(computeAvailableSlotsForDate("2026-12-20", TEST_EVENT, [], earlyMorningNow)).toHaveLength(0);
  });

  test("enforces pre/post buffer padding across adjacent candidate slots", () => {
    const now = Date.parse("2026-12-15T00:00:00Z");
    // Existing booking at 10:00..10:30 UTC.
    // TEST_EVENT has bufferBefore=10m and bufferAfter=15m:
    // - 09:30..10:00 + 15m post-buffer = 10:15 > 10:00 -> BLOCKED!
    // - 10:30..11:00 - 10m pre-buffer = 10:20 < 10:30 -> BLOCKED!
    const existing = [
      {
        startMs: Date.parse("2026-12-16T10:00:00Z"),
        endMs: Date.parse("2026-12-16T10:30:00Z"),
        status: "confirmed" as const,
      },
    ];

    const remaining = computeAvailableSlotsForDate("2026-12-16", TEST_EVENT, existing, now);
    const remainingIsos = remaining.map((s) => s.startIso);

    expect(remainingIsos).toEqual([
      "2026-12-16T09:00:00.000Z",
      "2026-12-16T11:00:00.000Z",
      "2026-12-16T11:30:00.000Z",
    ]);
  });
});

describe("SchedulerApp Transactional Double-Booking Prevention & RFC 5545 ICS", () => {
  test("creates booking, blocks overlapping/buffered double bookings (409), exports RFC 5545 .ics, and liberates slot on cancel", async () => {
    const app = new SchedulerApp(":memory:", [TEST_EVENT]);
    const now = Date.parse("2026-12-15T12:00:00Z");
    const slot10am = Date.parse("2026-12-16T10:00:00Z");

    // 1. First guest books 10:00 UTC -> 201 Created
    const res1 = await app.handleRequest(
      new Request("http://sched.local/api/bookings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventSlug: "arch-30m",
          guestName: "Grace Hopper",
          guestEmail: "grace@navy.mil",
          notes: "Compiler intermediate representation review with extra long description text to verify RFC 5545 75-octet line folding rules",
          startMs: slot10am,
        }),
      }),
      now
    );
    expect(res1.status).toBe(201);
    const created = (await res1.json()) as { id: string; cancelToken: string };

    // 2. Second guest attempts exact same 10:00 slot OR buffer-adjacent 10:30 slot -> 409 Conflict
    for (const conflictStart of [slot10am, Date.parse("2026-12-16T10:30:00Z")]) {
      const conflictRes = await app.handleRequest(
        new Request("http://sched.local/api/bookings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            eventSlug: "arch-30m",
            guestName: "Alan Turing",
            guestEmail: "alan@bletchley.uk",
            startMs: conflictStart,
          }),
        }),
        now
      );
      expect(conflictRes.status).toBe(409);
    }

    // 3. Export RFC 5545 .ics invite and verify VCALENDAR headers & 75-octet line folding
    const icsRes = await app.handleRequest(
      new Request(`http://sched.local/api/bookings/${created.id}/ics`),
      now
    );
    expect(icsRes.status).toBe(200);
    expect(icsRes.headers.get("Content-Type")).toContain("text/calendar");
    const icsText = await icsRes.text();
    expect(icsText).toContain("BEGIN:VCALENDAR\r\n");
    expect(icsText).toContain("DTSTART:20261216T100000Z\r\n");
    expect(icsText).toContain("DTEND:20261216T103000Z\r\n");
    for (const physicalLine of icsText.split("\r\n")) {
      expect(new TextEncoder().encode(physicalLine).byteLength).toBeLessThanOrEqual(75);
    }

    // 4. Cancel without token -> 403; cancel with valid token -> 200 and re-opens 10:00 slot!
    const unauthorizedCancel = await app.handleRequest(
      new Request(`http://sched.local/api/bookings/${created.id}`, { method: "DELETE" }),
      now
    );
    expect(unauthorizedCancel.status).toBe(403);

    const okCancel = await app.handleRequest(
      new Request(`http://sched.local/api/bookings/${created.id}`, {
        method: "DELETE",
        headers: { "X-Cancel-Token": created.cancelToken },
      }),
      now
    );
    expect(okCancel.status).toBe(200);

    // Alan can now book 10:00 UTC cleanly
    const retryBook = await app.handleRequest(
      new Request("http://sched.local/api/bookings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventSlug: "arch-30m",
          guestName: "Alan Turing",
          guestEmail: "alan@bletchley.uk",
          startMs: slot10am,
        }),
      }),
      now
    );
    expect(retryBook.status).toBe(201);

    app.close();
  });
});
