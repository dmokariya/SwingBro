import test from "node:test";
import assert from "node:assert/strict";
import {
  toIST,
  istDateStr,
  istMidnight,
  isSameISTDay,
  istMinutesOfDay,
  istDayOfWeek,
  addTradingDays,
  tradingDaysBetween,
  IST_OFFSET_MS,
} from "./time.js";

// 2026-10-19T18:30:00Z is 2026-10-20T00:00:00 IST — one calendar day ahead in
// IST while still the 19th in UTC. Every assertion below is written against
// Date.UTC so it holds on a host set to any timezone; that is the whole point
// of the module.
const CROSS_MIDNIGHT_UTC = Date.UTC(2026, 9, 19, 18, 30, 0); // 00:00 IST Oct 20

test("istDateStr rolls into the next IST day past 18:30 UTC", () => {
  assert.equal(istDateStr(CROSS_MIDNIGHT_UTC), "2026-10-20");
});

test("istDateStr keeps the same UTC date before the IST rollover", () => {
  // 2026-10-19T12:00:00Z = 17:30 IST, still the 19th.
  assert.equal(istDateStr(Date.UTC(2026, 9, 19, 12, 0, 0)), "2026-10-19");
});

test("toIST shifts the wall clock by exactly 5h30m", () => {
  const ist = toIST(CROSS_MIDNIGHT_UTC);
  assert.equal(ist.getUTCHours(), 0);
  assert.equal(ist.getUTCMinutes(), 0);
  assert.equal(ist.getUTCDate(), 20);
  assert.equal(IST_OFFSET_MS, 5.5 * 3600 * 1000);
});

test("isSameISTDay is true for two instants inside the same IST day", () => {
  // 19:00 UTC Oct 19 = 00:30 IST Oct 20; 10:00 UTC Oct 20 = 15:30 IST Oct 20.
  // Different UTC dates, same IST calendar day.
  const early = Date.UTC(2026, 9, 19, 19, 0, 0);
  const late = Date.UTC(2026, 9, 20, 10, 0, 0);
  assert.ok(isSameISTDay(early, late));
});

test("isSameISTDay is false across IST midnight", () => {
  // 18:00 UTC Oct 19 = 23:30 IST Oct 19; 18:30 UTC Oct 19 = 00:00 IST Oct 20.
  // Half an hour apart in UTC, but IST has rolled into the next calendar day.
  const beforeMidnightIst = Date.UTC(2026, 9, 19, 18, 0, 0);
  const afterMidnightIst = Date.UTC(2026, 9, 19, 18, 30, 0);
  assert.ok(!isSameISTDay(beforeMidnightIst, afterMidnightIst));
});

test("istMidnight returns the IST start of day, independent of host TZ", () => {
  const midnight = istMidnight(CROSS_MIDNIGHT_UTC);
  // 2026-10-20T00:00:00 IST = 2026-10-19T18:30:00Z.
  assert.equal(midnight.getTime(), Date.UTC(2026, 9, 19, 18, 30, 0));
});

test("istMinutesOfDay reports the IST wall clock", () => {
  assert.equal(istMinutesOfDay(CROSS_MIDNIGHT_UTC), 0); // 00:00 IST
  assert.equal(istMinutesOfDay(Date.UTC(2026, 9, 20, 6, 30, 0)), 12 * 60); // 12:00 IST
});

test("istDayOfWeek uses the IST calendar day", () => {
  // 2026-10-20 is a Tuesday (2). 18:30 UTC Oct 19 is already Tuesday in IST.
  assert.equal(istDayOfWeek(CROSS_MIDNIGHT_UTC), 2);
});

test("addTradingDays skips weekends", () => {
  const friday = new Date(Date.UTC(2026, 9, 2, 12, 0, 0)); // Fri Oct 2 2026
  assert.equal(addTradingDays(friday, 1).getUTCDay(), 1); // Monday
  const thursday = new Date(Date.UTC(2026, 9, 1, 12, 0, 0));
  assert.equal(addTradingDays(thursday, 2).getUTCDay(), 1); // Monday
  const saturday = new Date(Date.UTC(2026, 9, 3, 10, 0, 0));
  assert.equal(addTradingDays(saturday, 1).getUTCDay(), 1); // Monday
});

test("addTradingDays(0) returns the same instant", () => {
  const d = new Date(Date.UTC(2026, 9, 2, 12, 0, 0));
  assert.equal(addTradingDays(d, 0).getTime(), d.getTime());
});

test("tradingDaysBetween counts weekdays between two instants", () => {
  // Mon Oct 5 to Fri Oct 9 2026 = 4 trading days (Tue, Wed, Thu, Fri).
  const from = new Date(Date.UTC(2026, 9, 5, 4, 0, 0)); // Mon 09:30 IST
  const to = new Date(Date.UTC(2026, 9, 9, 10, 0, 0)); // Fri 15:30 IST
  assert.equal(tradingDaysBetween(from, to), 4);
});

test("tradingDaysBetween skips the intervening weekend", () => {
  // Fri Oct 2 to Mon Oct 5 = 1 trading day (Monday).
  const friday = new Date(Date.UTC(2026, 9, 2, 10, 0, 0));
  const monday = new Date(Date.UTC(2026, 9, 5, 4, 0, 0));
  assert.equal(tradingDaysBetween(friday, monday), 1);
});

test("tradingDaysBetween is zero for same-day instants", () => {
  const a = new Date(Date.UTC(2026, 9, 20, 4, 0, 0));
  const b = new Date(Date.UTC(2026, 9, 20, 10, 0, 0));
  assert.equal(tradingDaysBetween(a, b), 0);
});
