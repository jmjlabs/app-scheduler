import {
  DEFAULT_EVENT_TYPES,
  computeAvailableSlotsForDate,
  isSlotValidForBooking,
} from "./availability";
import { generateBookingIcs } from "./ics";
import type { BookingRecord, EventTypeConfig, TimeSlot } from "./types";

const LOCAL_BOOKINGS_KEY = "jmjlabs.app-scheduler.bookings.v1";

function nextWeekdayYmd(nowMs = Date.now()): string {
  const d = new Date(nowMs + 86_400_000 * 2);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return d.toISOString().slice(0, 10);
}

function formatSlotInTz(epochMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
    hour12: false,
  }).format(new Date(epochMs));
}

function formatDateTimeInTz(epochMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
    hour12: false,
  }).format(new Date(epochMs));
}

class BrowserSchedulerVault {
  private load(): BookingRecord[] {
    try {
      const raw = localStorage.getItem(LOCAL_BOOKINGS_KEY);
      return raw ? (JSON.parse(raw) as BookingRecord[]) : [];
    } catch {
      return [];
    }
  }

  private save(items: BookingRecord[]): void {
    localStorage.setItem(LOCAL_BOOKINGS_KEY, JSON.stringify(items));
  }

  public listBookings(): BookingRecord[] {
    return this.load().sort((a, b) => a.startMs - b.startMs);
  }

  public getSlots(eventSlug: string, dateYmd: string): TimeSlot[] {
    const ev = DEFAULT_EVENT_TYPES.find((e) => e.slug === eventSlug);
    if (!ev) return [];
    return computeAvailableSlotsForDate(dateYmd, ev, this.load());
  }

  public book(input: {
    eventSlug: string;
    guestName: string;
    guestEmail: string;
    notes: string;
    startMs: number;
  }): BookingRecord {
    const ev = DEFAULT_EVENT_TYPES.find((e) => e.slug === input.eventSlug);
    if (!ev) throw new Error("Unknown event type");

    const all = this.load();
    const check = isSlotValidForBooking(input.startMs, ev, all);
    if (!check.ok) throw new Error(check.reason);

    const rec: BookingRecord = {
      id: `bk_${Math.random().toString(36).slice(2, 10)}`,
      eventSlug: ev.slug,
      guestName: input.guestName.trim(),
      guestEmail: input.guestEmail.trim().toLowerCase(),
      notes: input.notes.trim(),
      startMs: input.startMs,
      endMs: check.endMs,
      status: "confirmed",
      cancelToken: Math.random().toString(36).slice(2, 14),
      createdAt: Date.now(),
    };
    all.push(rec);
    this.save(all);
    return rec;
  }

  public cancel(id: string): void {
    const all = this.load();
    const target = all.find((b) => b.id === id);
    if (target) {
      target.status = "cancelled";
      this.save(all);
    }
  }
}

async function detectServer(): Promise<boolean> {
  try {
    const res = await fetch("./health", { cache: "no-store" });
    return res.ok && (res.headers.get("content-type") ?? "").includes("application/json");
  } catch {
    return false;
  }
}

async function bootstrap(): Promise<void> {
  const modeEl = document.getElementById("runtime-mode");
  const eventSelect = document.getElementById("event-select") as HTMLSelectElement | null;
  const dateInput = document.getElementById("date-input") as HTMLInputElement | null;
  const tzSelect = document.getElementById("tz-select") as HTMLSelectElement | null;
  const slotsGrid = document.getElementById("slots-grid");
  const selectedLabel = document.getElementById("selected-slot-label");
  const form = document.getElementById("booking-form") as HTMLFormElement | null;
  const submitBtn = document.getElementById("book-submit-btn") as HTMLButtonElement | null;
  const msgEl = document.getElementById("booking-msg");
  const bookingsBody = document.getElementById("bookings-body");

  const hasServer = await detectServer();
  const localVault = new BrowserSchedulerVault();
  const tokenVault = new Map<string, string>(); // stores cancelTokens returned during session

  if (modeEl) {
    modeEl.textContent = hasServer
      ? "Mode: Bun + SQLite WAL Server"
      : "Mode: Static Pages (Browser Engine)";
  }

  let eventTypes: EventTypeConfig[] = [...DEFAULT_EVENT_TYPES];
  if (hasServer) {
    const res = await fetch("./api/event-types");
    const data = (await res.json()) as { items: EventTypeConfig[] };
    eventTypes = data.items;
  }

  if (eventSelect) {
    eventSelect.innerHTML = eventTypes
      .map(
        (ev) =>
          `<option value="${ev.slug}">${ev.title} [Buffers: -${ev.bufferBeforeMinutes}m / +${ev.bufferAfterMinutes}m]</option>`
      )
      .join("");
  }

  if (dateInput) {
    dateInput.value = nextWeekdayYmd();
  }

  let selectedStartMs: number | null = null;
  let currentSlots: TimeSlot[] = [];

  const refreshSlotsAndBookings = async (): Promise<void> => {
    const slug = eventSelect?.value ?? eventTypes[0]!.slug;
    const dateYmd = dateInput?.value ?? nextWeekdayYmd();
    const tz = tzSelect?.value ?? "UTC";

    if (hasServer) {
      const res = await fetch(
        `./api/slots?eventSlug=${encodeURIComponent(slug)}&date=${encodeURIComponent(dateYmd)}`
      );
      const data = (await res.json()) as { slots?: TimeSlot[] };
      currentSlots = data.slots ?? [];
    } else {
      currentSlots = localVault.getSlots(slug, dateYmd);
    }

    if (selectedStartMs && !currentSlots.some((s) => s.startMs === selectedStartMs)) {
      selectedStartMs = null;
    }

    if (slotsGrid) {
      slotsGrid.innerHTML =
        currentSlots.length === 0
          ? `<p style="grid-column:1/-1;font-family:var(--mono);font-size:0.76rem;color:var(--muted)">No open windows on ${dateYmd} (weekend or fully booked).</p>`
          : currentSlots
              .map((s) => {
                const active = s.startMs === selectedStartMs ? "active" : "";
                return `<button type="button" class="slot-btn ${active}" data-slot="${s.startMs}">${formatSlotInTz(s.startMs, tz)}</button>`;
              })
              .join("");
    }

    if (selectedLabel && submitBtn) {
      if (selectedStartMs) {
        selectedLabel.textContent = `Selected: ${formatDateTimeInTz(selectedStartMs, tz)} (${tz})`;
        submitBtn.disabled = false;
      } else {
        selectedLabel.textContent = "Select a time slot on the left";
        submitBtn.disabled = true;
      }
    }

    // Render bookings table
    let bookings: BookingRecord[] = [];
    if (hasServer) {
      const res = await fetch("./api/bookings");
      bookings = ((await res.json()) as { items: BookingRecord[] }).items;
    } else {
      bookings = localVault.listBookings();
    }

    if (bookingsBody) {
      bookingsBody.innerHTML =
        bookings.length === 0
          ? `<tr><td colspan="5" style="color:var(--muted)">No reservations scheduled yet.</td></tr>`
          : bookings
              .map((b) => {
                const canCancel =
                  b.status === "confirmed" && (!hasServer || tokenVault.has(b.id));
                return `<tr>
                  <td>${b.guestName} &lt;${b.guestEmail}&gt;</td>
                  <td>${b.eventSlug}</td>
                  <td>${formatDateTimeInTz(b.startMs, tz)}</td>
                  <td>${b.status.toUpperCase()}</td>
                  <td style="display:flex;gap:0.4rem">
                    <button type="button" class="btn-outline" data-ics="${b.id}">.ics Invite</button>
                    ${canCancel ? `<button type="button" class="btn-outline" data-cancel="${b.id}">Cancel</button>` : ""}
                  </td>
                </tr>`;
              })
              .join("");
    }
  };

  slotsGrid?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-slot]");
    if (!btn || !btn.dataset.slot) return;
    selectedStartMs = Number(btn.dataset.slot);
    void refreshSlotsAndBookings();
  });

  eventSelect?.addEventListener("change", () => {
    selectedStartMs = null;
    void refreshSlotsAndBookings();
  });
  dateInput?.addEventListener("change", () => {
    selectedStartMs = null;
    void refreshSlotsAndBookings();
  });
  tzSelect?.addEventListener("change", () => {
    void refreshSlotsAndBookings();
  });

  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!selectedStartMs) return;
    const slug = eventSelect?.value ?? eventTypes[0]!.slug;
    const guestName = (document.getElementById("guest-name") as HTMLInputElement).value;
    const guestEmail = (document.getElementById("guest-email") as HTMLInputElement).value;
    const notes = (document.getElementById("guest-notes") as HTMLTextAreaElement).value;

    try {
      if (hasServer) {
        const res = await fetch("./api/bookings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            eventSlug: slug,
            guestName,
            guestEmail,
            notes,
            startMs: selectedStartMs,
          }),
        });
        const data = (await res.json()) as BookingRecord & { error?: string };
        if (!res.ok) throw new Error(data.error ?? "Booking failed");
        if (data.cancelToken) tokenVault.set(data.id, data.cancelToken);
      } else {
        const created = localVault.book({
          eventSlug: slug,
          guestName,
          guestEmail,
          notes,
          startMs: selectedStartMs,
        });
        tokenVault.set(created.id, created.cancelToken);
      }

      if (msgEl) {
        msgEl.classList.remove("notice-error");
        msgEl.textContent = "Reservation confirmed! Surrounding buffer intervals locked.";
      }
      selectedStartMs = null;
      form.reset();
      await refreshSlotsAndBookings();
    } catch (err) {
      if (msgEl) {
        msgEl.classList.add("notice-error");
        msgEl.textContent = err instanceof Error ? err.message : "Failed to create booking";
      }
    }
  });

  bookingsBody?.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    const icsBtn = target.closest<HTMLButtonElement>("[data-ics]");
    if (icsBtn?.dataset.ics) {
      const id = icsBtn.dataset.ics;
      if (hasServer) {
        window.open(`./api/bookings/${encodeURIComponent(id)}/ics`, "_blank");
      } else {
        const rec = localVault.listBookings().find((b) => b.id === id);
        const ev = eventTypes.find((t) => t.slug === rec?.eventSlug);
        if (rec && ev) {
          const ics = generateBookingIcs(rec, ev);
          const a = document.createElement("a");
          a.href = URL.createObjectURL(new Blob([ics], { type: "text/calendar" }));
          a.download = `${rec.id}.ics`;
          a.click();
        }
      }
      return;
    }

    const cancelBtn = target.closest<HTMLButtonElement>("[data-cancel]");
    if (cancelBtn?.dataset.cancel) {
      const id = cancelBtn.dataset.cancel;
      if (hasServer) {
        const tok = tokenVault.get(id) ?? "";
        await fetch(`./api/bookings/${encodeURIComponent(id)}`, {
          method: "DELETE",
          headers: { "X-Cancel-Token": tok },
        });
      } else {
        localVault.cancel(id);
      }
      await refreshSlotsAndBookings();
    }
  });

  await refreshSlotsAndBookings();
}

if (typeof window !== "undefined") {
  void bootstrap();
}
