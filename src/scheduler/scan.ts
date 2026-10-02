const INTERVAL_MS = 3 * 60 * 60 * 1000;
let intervalId: ReturnType<typeof setInterval> | null = null;

// Injected by the server so scheduled scans go through the same path as manual
// ones and therefore get identical side effects.
type ScanRunner = (trigger: string) => Promise<unknown>;
let runner: ScanRunner | null = null;

export function setScanRunner(fn: ScanRunner) {
  runner = fn;
}

// NSE trades Mon-Fri, 09:15-15:30 IST. IST is a fixed UTC+5:30, so shifting the
// clock and reading the UTC fields yields the IST wall clock and weekday with no
// tz database. Scans outside these hours only burn the Kite history quota and
// log inevitable auth/no-data noise, so they are skipped.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MARKET_OPEN_MIN = 9 * 60 + 15;
const MARKET_CLOSE_MIN = 15 * 60 + 30;

export function isMarketOpen(now: Date = new Date()): boolean {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const day = ist.getUTCDay();
  if (day === 0 || day === 6) return false;
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return minutes >= MARKET_OPEN_MIN && minutes <= MARKET_CLOSE_MIN;
}

export function startScheduler() {
  if (intervalId) return;
  console.log(`Scheduler started, next scan in ${INTERVAL_MS / 3600000}h (market hours only).`);
  intervalId = setInterval(() => {
    if (!isMarketOpen()) {
      console.log("Scheduled scan skipped: NSE market closed.");
      return;
    }
    console.log("Scheduled scan starting.");
    void runner?.("scheduled");
  }, INTERVAL_MS);
}
