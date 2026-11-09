import { istDateStr, istDayOfWeek, istMidnight, istMinutesOfDay } from "../time.js";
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

export interface DueScanSlot {
  /** Minutes since IST midnight. */
  slot: number;
  /** Start of the slot as an absolute instant. */
  at: Date;
  /** True when this run is making up for a slot missed while asleep/offline. */
  catchUp: boolean;
}

/**
 * Pick the most recent slot that has started today and has not been covered by
 * a scan yet. Unlike the old 3-minute window this keeps a slot "due" until it
 * runs, so a Mac waking at 12:32 still scans instead of waiting for 15:15.
 * `lastScanAt` also prevents a restart just after a successful (manual or
 * scheduled) scan from scanning the same slot twice.
 */
export function selectDueSlot(
  now: Date = new Date(),
  lastScanAt: Date | null = null
): DueScanSlot | null {
  if (!isMarketOpen(now)) return null;

  const minutes = istMinutesOfDay(now);
  let slot: number | undefined;
  for (const candidate of SCAN_SLOTS_IST) {
    if (minutes >= candidate) slot = candidate;
  }
  if (slot === undefined) return null;

  const at = new Date(istMidnight(now).getTime() + slot * 60_000);
  if (lastScanAt && lastScanAt.getTime() >= at.getTime()) return null;

  return { slot, at, catchUp: !isScanSlot(now) };
}

const TICK_MS = 60 * 1000;
let intervalId: ReturnType<typeof setInterval> | null = null;
let lastSlotFired = "";
let lastSkippedSlot = "";

/**
 * Kill switch for unattended scans. The server keeps running (dashboard, API,
 * ledger inspection) but no slot fires. Manual scans still work, so a person
 * can deliberately run one during research; this only stops the automation.
 */
export function scansDisabled(): boolean {
  return process.env.SWINGBRO_SCAN_DISABLED === "1";
}

// Injected by the server: a scan that already succeeded after this slot means
// the slot is covered (including a manual scan).
type LastScanAtProvider = () => Date | null;
let getLastScanAt: LastScanAtProvider = () => null;

export function setLastScanAtProvider(fn: LastScanAtProvider) {
  getLastScanAt = fn;
}

export async function tickScheduler(now: Date = new Date()): Promise<void> {
  if (scansDisabled()) return;
  const due = selectDueSlot(now, getLastScanAt());
  if (!due) return;

  // Fire at most once per slot per day. The slot key is IST-based so a UTC
  // date boundary cannot collapse two different sessions into one.
  const slotKey = `${istDateStr(now)}:${due.slot}`;
  if (slotKey === lastSlotFired) return;

  // A stale token would fail anyway; skipping keeps the log clean and avoids
  // burning rate-limit budget on guaranteed 401s. Do not mark the slot fired:
  // if the session becomes live later in the day, the next tick catches up.
  const auth = getAuthState();
  if (auth.configured && !auth.authenticated) {
    if (slotKey !== lastSkippedSlot) {
      console.log(`Scheduled scan skipped: session not live (${auth.message}).`);
      lastSkippedSlot = slotKey;
    }
    return;
  }

  lastSlotFired = slotKey;
  const label = `${Math.floor(due.slot / 60)}:${String(due.slot % 60).padStart(2, "0")}`;
  console.log(
    `Scheduled scan starting (IST slot ${label}${due.catchUp ? ", catch-up after missed slot" : ""}).`
  );
  try {
    await runner?.("scheduled");
  } catch (e) {
    console.error("Scheduled scan failed:", e instanceof Error ? e.message : e);
  }
}

export function startScheduler() {
  if (intervalId) return;
  if (scansDisabled()) {
    console.log("Scheduler paused (SWINGBRO_SCAN_DISABLED=1); automatic scans are off.");
    return;
  }
  const slots = SCAN_SLOTS_IST.map(
    (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} IST`
  ).join(", ");
  console.log(`Scheduler started; scans at ${slots} on trading days.`);
  intervalId = setInterval(() => {
    void tickScheduler().catch((e) => console.error("Scheduler tick failed:", e));
  }, TICK_MS);
}
