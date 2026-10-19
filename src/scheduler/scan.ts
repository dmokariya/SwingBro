import { istDayOfWeek, istMinutesOfDay } from "../time.js";
import { getAuthState } from "../auth/watcher.js";

// Injected by the server so scheduled scans go through the same path as manual
// ones and therefore get identical side effects.
type ScanRunner = (trigger: string) => Promise<unknown>;
let runner: ScanRunner | null = null;

export function setScanRunner(fn: ScanRunner) {
  runner = fn;
}

// NSE trades Mon-Fri, 09:15-15:30 IST. Scans outside these hours only burn the
// Kite history quota and log inevitable auth/no-data noise, so they are skipped.
const MARKET_OPEN_MIN = 9 * 60 + 15;
const MARKET_CLOSE_MIN = 15 * 60 + 30;

// Fixed IST slots: shortly after the open (first full daily bars), mid-session,
// and near the close (final daily bars for the tracker). The old implementation
// started a 3h interval at server boot and fired whenever the timer elapsed —
// so the actual scan times drifted with restart time and could land at 03:00.
const SCAN_SLOTS_IST = [9 * 60 + 25, 12 * 60 + 15, 15 * 60 + 15];

export function isMarketOpen(now: Date = new Date()): boolean {
  const day = istDayOfWeek(now);
  if (day === 0 || day === 6) return false;
  const minutes = istMinutesOfDay(now);
  return minutes >= MARKET_OPEN_MIN && minutes <= MARKET_CLOSE_MIN;
}

/** True when `now` falls within the first few minutes after a scan slot. */
export function isScanSlot(now: Date = new Date(), windowMin = 3): boolean {
  const minutes = istMinutesOfDay(now);
  return SCAN_SLOTS_IST.some((slot) => minutes >= slot && minutes < slot + windowMin);
}

const TICK_MS = 60 * 1000;
let intervalId: ReturnType<typeof setInterval> | null = null;
let lastSlotFired = "";

export async function tickScheduler(now: Date = new Date()): Promise<void> {
  if (!isMarketOpen(now)) return;

  // Fire at most once per slot per day, even if the process restarts inside
  // the window or the timer ticks twice.
  const minutes = istMinutesOfDay(now);
  const slot = SCAN_SLOTS_IST.find((s) => minutes >= s && minutes < s + 3);
  if (slot === undefined) return;
  const slotKey = `${now.toISOString().slice(0, 10)}:${slot}`;
  if (slotKey === lastSlotFired) return;
  lastSlotFired = slotKey;

  // A stale token would fail anyway; skipping keeps the log clean and avoids
  // burning rate-limit budget on guaranteed 401s.
  const auth = getAuthState();
  if (auth.configured && !auth.authenticated) {
    console.log(`Scheduled scan skipped: session not live (${auth.message}).`);
    return;
  }

  console.log(`Scheduled scan starting (IST slot ${Math.floor(slot / 60)}:${String(slot % 60).padStart(2, "0")}).`);
  try {
    await runner?.("scheduled");
  } catch (e) {
    console.error("Scheduled scan failed:", e instanceof Error ? e.message : e);
  }
}

export function startScheduler() {
  if (intervalId) return;
  const slots = SCAN_SLOTS_IST.map(
    (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} IST`
  ).join(", ");
  console.log(`Scheduler started; scans at ${slots} on trading days.`);
  intervalId = setInterval(() => {
    void tickScheduler().catch((e) => console.error("Scheduler tick failed:", e));
  }, TICK_MS);
}
