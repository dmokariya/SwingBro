// NSE operates on IST, a fixed UTC+5:30 offset with no daylight saving. Every
// date the app derives from market data — Kite request windows, daily-bar
// identity, trading-day arithmetic, "is today the bar's day" — must be computed
// in IST, never in the host timezone. Doing it in local time worked only while
// the machine happened to be set to Asia/Kolkata and broke silently elsewhere.
// This module is the single place that knows about IST.

export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Shift a timestamp so its UTC fields read as the IST wall clock. */
export function toIST(d: Date | number): Date {
  return new Date((typeof d === "number" ? d : d.getTime()) + IST_OFFSET_MS);
}

/** `YYYY-MM-DD` in IST — the only date format Kite's historical API accepts. */
export function istDateStr(d: Date | number): string {
  const ist = toIST(d);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, "0")}-${String(
    ist.getUTCDate()
  ).padStart(2, "0")}`;
}

/** Midnight IST of the calendar day containing `d`. */
export function istMidnight(d: Date | number): Date {
  const ist = toIST(d);
  return new Date(
    Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_OFFSET_MS
  );
}

/** True when both timestamps fall on the same IST calendar day. */
export function isSameISTDay(a: Date | number, b: Date | number): boolean {
  return istDateStr(a) === istDateStr(b);
}

/** IST wall-clock minutes since midnight (0..1439). */
export function istMinutesOfDay(d: Date | number): number {
  const ist = toIST(d);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

/** IST weekday: 0 = Sunday .. 6 = Saturday. */
export function istDayOfWeek(d: Date | number): number {
  return toIST(d).getUTCDay();
}

/**
 * `days` trading days after `from`, measured on the IST calendar and keeping
 * the same time-of-day. Weekends are skipped; exchange holidays are not modelled
 * (no NSE calendar is bundled), which only ever over-counts available sessions —
 * the safe direction for an expiry horizon.
 */
export function addTradingDays(from: Date, days: number): Date {
  const d = new Date(from.getTime());
  let remaining = Math.max(0, Math.floor(days));
  while (remaining > 0) {
    d.setTime(d.getTime() + DAY_MS);
    const dow = istDayOfWeek(d);
    if (dow !== 0 && dow !== 6) remaining--;
  }
  return d;
}

/** Weekday count between two instants, endpoints exclusive of the start day. */
export function tradingDaysBetween(from: Date, to: Date): number {
  let count = 0;
  let cursor = istMidnight(from).getTime();
  const end = istMidnight(to).getTime();
  while (cursor < end) {
    cursor += DAY_MS;
    const dow = istDayOfWeek(cursor);
    if (dow !== 0 && dow !== 6) count++;
  }
  return count;
}
