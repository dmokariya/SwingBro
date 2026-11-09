import test from "node:test";
import assert from "node:assert/strict";
import { isMarketOpen, selectDueSlot, setLastScanAtProvider, setScanRunner, tickScheduler } from "./scan.js";

// All instants are UTC; comments give the IST wall clock.
const at = (iso: string) => new Date(iso);

test("outside NSE hours and on weekends no slot is due", () => {
  assert.equal(selectDueSlot(at("2026-10-27T03:20:00Z")), null); // 08:50 IST
  assert.equal(selectDueSlot(at("2026-10-27T10:01:00Z")), null); // 15:31 IST
  assert.equal(isMarketOpen(at("2026-10-25T07:00:00Z")), false); // Sunday
  assert.equal(selectDueSlot(at("2026-10-25T07:00:00Z")), null);
});

test("a slot fires in its normal window", () => {
  const due = selectDueSlot(at("2026-10-27T03:55:00Z")); // 09:25 IST
  assert.equal(due?.slot, 9 * 60 + 25);
  assert.equal(due?.catchUp, false);
  assert.equal(due?.at.toISOString(), "2026-10-27T03:55:00.000Z");
});

test("a missed slot catches up after the Mac wakes", () => {
  const due = selectDueSlot(at("2026-10-27T07:02:00Z")); // 12:32 IST
  assert.equal(due?.slot, 12 * 60 + 15);
  assert.equal(due?.catchUp, true);
  assert.equal(due?.at.toISOString(), "2026-10-27T06:45:00.000Z");
});

test("a successful scan after the slot means it is already covered", () => {
  // 12:29 IST manual scan covers the 12:15 slot.
  assert.equal(
    selectDueSlot(at("2026-10-27T07:02:00Z"), at("2026-10-27T06:59:00Z")),
    null
  );
});

test("a scan before the slot does not cover it", () => {
  const due = selectDueSlot(at("2026-10-27T07:02:00Z"), at("2026-10-27T06:44:00Z"));
  assert.equal(due?.slot, 12 * 60 + 15);
  assert.equal(due?.catchUp, true);
});

test("the latest due slot wins when several were missed", () => {
  const due = selectDueSlot(at("2026-10-27T09:47:00Z")); // 15:17 IST
  assert.equal(due?.slot, 15 * 60 + 15);
  assert.equal(due?.catchUp, false);
});

test("the kill switch stops a due slot from firing", async () => {
  process.env.SWINGBRO_SCAN_DISABLED = "1";
  let calls = 0;
  setScanRunner(async () => {
    calls++;
    return null;
  });
  setLastScanAtProvider(() => null);
  try {
    await tickScheduler(at("2026-10-27T03:55:00Z")); // 09:25 IST, normally due
    assert.equal(calls, 0);
  } finally {
    delete process.env.SWINGBRO_SCAN_DISABLED;
  }
});
