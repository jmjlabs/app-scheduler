# app-scheduler

Appointment and availability scheduling engine built with strict TypeScript, `Bun.serve`, and `bun:sqlite` (WAL mode), featuring timezone-normalized working-hours slot calculation, pre/post buffer-padded interval conflict prevention, authenticated rescheduling/cancellation, and RFC 5545 `.ics` iCalendar invite synthesis.

Live Demo (Universal Browser Engine Mode): `https://jmjlabs.github.io/app-scheduler/`

---

## System Intention & Functional Specification

The engineering goal of `app-scheduler` is to implement a conflict-free calendar booking engine that resolves host weekly availability rules against invitee display timezones, preparation buffers, and concurrent reservation attempts:

1. **Host Schedule & Timezone-Normalized Slot Computation (`GET /api/slots`):** Evaluates weekly day-of-week working intervals (including split morning/afternoon schedules), holiday blocklists (`blockedDates`), host UTC offsets, and minimum advance lead notice (`minNoticeMinutes`) into canonical UTC epoch slots rendered in any invitee IANA timezone (`Intl.DateTimeFormat`).
2. **Pre/Post Buffer-Padded Interval Overlap Detection:** Expands candidate slots by `[start - bufferBefore, end + bufferAfter)` so back-to-back bookings never violate required context-switching or wrap-up padding.
3. **Serialized Double-Booking Prevention (`POST /api/bookings`):** Executes full slot legality re-verification and row insertion inside an atomic SQLite WAL transaction, returning `409 Conflict` if a concurrent peer claimed an overlapping or buffer-adjacent window.
4. **Token-Authenticated Cancellation & Rescheduling (`DELETE` / `PATCH /api/bookings/:id`):** Issues cryptographic `cancelToken` secrets upon booking confirmation, liberating reserved time slots immediately upon verified cancellation or atomic rescheduling.
5. **RFC 5545 iCalendar Invite Export (`GET /api/bookings/:id/ics`) & Dual-Mode Pages UI:** Generates standards-compliant `VCALENDAR` / `VEVENT` payloads with 75-octet UTF-8 CRLF line folding, and bundles the shared scheduling math kernel into a standalone GitHub Pages frontend.

---

## Architecture & Data Flow

```text
+-------------------------------------------------------------------------+
|        Invitee Browser UI (IANA Timezone Formatter) / REST Client       |
|  GET /api/slots  |  POST /api/bookings  |  GET /api/bookings/:id/ics    |
+--------+---------+----------+-----------+---------------+---------------+
         |                    |                           |
         v                    v                           v
+---------------------------------------------------+  +------------------+
|        Availability & Interval Math Kernel        |  | RFC 5545 Builder |
| - Host UTC-offset working windows & holiday masks |  | - VEVENT / UID   |
| - Lead-time gate: start >= now + minNotice        |  | - 75-byte UTF-8  |
| - Buffer overlap: [s - padBefore, e + padAfter)   |  |   CRLF folding   |
+-------------------------+-------------------------+  +------------------+
                          |
                          v
+-------------------------------------------------------------------------+
|         SchedulerStore (bun:sqlite WAL) / Browser Vault Fallback        |
|  - Immediate SQLite transaction serializing check-then-insert bookings  |
|  - Token-guarded cancellation & atomic slot rescheduling                |
+-------------------------------------------------------------------------+
```

---

## Module Responsibilities

| Module | Path | Responsibility |
| :--- | :--- | :--- |
| **Types & Contracts** | `src/types.ts` | `EventTypeConfig`, `DailyWindow`, `TimeSlot`, and `BookingRecord` domain contracts. |
| **Availability Kernel** | `src/availability.ts` | Isomorphic UTC-offset day window projection, notice filtering, and buffer-padded half-open interval overlap math. |
| **RFC 5545 Generator** | `src/ics.ts` | iCalendar `VCALENDAR`/`VEVENT` serializer with special-character escaping and 75-octet UTF-8 line folding. |
| **SQLite WAL Store** | `src/store.ts` | Transactional booking creation, `409 Conflict` race guard, and token-authenticated cancel/reschedule operations. |
| **HTTP Router & Server** | `src/app.ts`, `src/index.ts` | REST endpoints and `Bun.serve` runtime entrypoint. |
| **Universal Pages Client** | `src/client.ts`, `public/*` | Dual-mode booking interface running against `Bun.serve` locally or standalone on GitHub Pages using the shared availability & `.ics` modules. |

---

## Design Decisions & Trade-offs

1. **Canonical UTC Epoch Arithmetic + Client IANA Projection vs. Naive Local Date Strings**
   - *Decision:* Store and compare all intervals strictly as UTC epoch milliseconds (`startMs`, `endMs`), projecting display labels at the UI edge via `Intl.DateTimeFormat(..., { timeZone })`.
   - *Trade-off:* Eliminates Daylight Saving Time (DST) ambiguity and server-locale drift (`process.env.TZ`), ensuring overlap checks reduce to branchless integer inequalities (`effStart < existingEnd && effEnd > existingStart`).
2. **Asymmetric Pre/Post Buffer Expansion on Half-Open Intervals `[s, e)`**
   - *Decision:* Test `[candidateStart - bufferBefore, candidateEnd + bufferAfter)` against `[existingStart, existingEnd)` where `bufferBefore` and `bufferAfter` represent the event's required clear margins.
   - *Trade-off:* Allows exact boundary touching when buffers are `0` (`10:00..10:30` followed by `10:30..11:00`) while automatically carving out asymmetric prep (`5m`) and debrief (`15m`) cushions when configured.
3. **Byte-Accurate UTF-8 Line Folding in RFC 5545 `.ics` Generation**
   - *Decision:* Measure `TextEncoder` UTF-8 byte lengths per code point when folding lines at 75 octets (`
 `).
   - *Trade-off:* Naive `line.slice(0, 75)` splits multi-byte UTF-8 characters or exceeds 75 bytes on accented guest names, causing strict calendar clients (Apple Calendar / Outlook) to reject `.ics` imports.

---

## Time & Space Complexity

| Operation | Time Complexity | Space Complexity | Notes |
| :--- | :---: | :---: | :--- |
| Daily Slot Generation | $O(S \cdot B)$ | $O(S)$ | $S \le 48$ daily grid steps $	imes$ $B$ confirmed bookings. |
| Atomic Booking Commit | $O(S \cdot B + \log N)$ | $O(1)$ | Re-verifies target date window + indexed SQLite insert. |
| `.ics` Invite Serialization | $O(L)$ | $O(L)$ | Linear scan over $L$ UTF-8 characters of summary/notes. |

---

## Edge Cases Handled

- **Concurrent Double-Booking Race Conditions:** Wrapping `isSlotValidForBooking` and `INSERT` inside `db.transaction()` serializes competing writers in SQLite WAL so two simultaneous requests for `10:00 UTC` result in one `201 Created` and one `409 Conflict`.
- **Self-Overlap During Rescheduling:** `rescheduleBooking` excludes the booking's *own* current interval (`b.id !== id`) before running buffer conflict checks, allowing guests to shift a `10:00` meeting by 15 minutes without colliding against their own prior slot.
- **Cancelled Bookings Liberating Buffers:** Filtering strictly on `status === "confirmed"` immediately restores both the cancelled slot and its neighboring buffer-blocked slots to the open pool.
- **Last-Minute Bookings Inside Lead-Time Window:** Slots earlier than `nowMs + minNoticeMinutes * 60_000` are pruned dynamically even if they fall within working hours.

---

## Usage & Verification Commands

```bash
# Install dependencies
bun install

# Typecheck & lint strict TypeScript
make lint

# Run unit & HTTP conflict/ICS integration tests
make test

# Build server (./dist/server) and GitHub Pages bundle (./dist/site)
make build

# Start Bun + SQLite server locally on http://localhost:3003
make dev
```

---

## Key Engineering Learnings

- **Isomorphic Core Modules Power Seamless Static Demos:** Because `availability.ts` and `ics.ts` depend only on standard ECMAScript `Date`, `TextEncoder`, and pure types, both the SQLite backend and the serverless GitHub Pages build enforce the exact same buffer math and RFC 5545 `.ics` specification.
- **Half-Open Interval Discipline `[start, end)`:** Treating every meeting and working window as inclusive-start, exclusive-end eliminates off-by-one millisecond hacks (`end - 1`) at adjacent slot boundaries.

---

## License

MIT License © 2026 Jinto Josan / jmjlabs
