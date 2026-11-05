import test from "node:test";
import assert from "node:assert/strict";
import { applyBar, summarize, addTradingDays, type Bar, type TrackedTrade } from "./trades.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function makeTrade(overrides: Partial<TrackedTrade> = {}): TrackedTrade {
  const now = Date.now();
  return {
    id: "TEST:BUY",
    symbol: "TEST",
    direction: "BUY",
    entryPrice: 100,
    entryAt: new Date(now).toISOString(),
    targetPrice: 110,
    stopLoss: 95,
    initialStopLoss: 95,
    durationDays: 5,
    expectedBy: new Date(now + 5 * DAY_MS).toISOString(),
    engines: [],
    agreeCount: 1,
    totalEngines: 1,
    confidence: "medium",
    status: "tracking",
    lastPrice: 100,
    lastPriceAt: new Date(now).toISOString(),
    pnlPct: 0,
    closedAt: null,
    ...overrides,
  };
}

function bar(overrides: Partial<Bar>): Bar {
  return {
    date: Date.now(),
    open: 100,
    high: 100,
    low: 100,
    close: 100,
    ...overrides,
  };
}

test("target hit intrabar counts even when the close comes back", () => {
  const trade = makeTrade();
  applyBar(trade, bar({ high: 111, low: 96, close: 101 }));
  assert.equal(trade.status, "target_hit");
  assert.ok((trade.pnlPct ?? 0) > 0);
  assert.ok(trade.closedAt);
});

test("stop hit intrabar is detected", () => {
  const trade = makeTrade();
  applyBar(trade, bar({ high: 104, low: 94, close: 99 }));
  assert.equal(trade.status, "stop_hit");
  assert.ok((trade.pnlPct ?? 0) < 0);
});

test("when one bar spans both levels, the stop is assumed first", () => {
  const trade = makeTrade();
  applyBar(trade, bar({ high: 111, low: 94, close: 100 }));
  assert.equal(trade.status, "stop_hit");
});

test("a quiet bar keeps the trade open and marks P&L", () => {
  const trade = makeTrade();
  applyBar(trade, bar({ high: 104, low: 98, close: 102 }));
  assert.equal(trade.status, "tracking");
  assert.equal(trade.lastPrice, 102);
  assert.ok((trade.pnlPct ?? 0) > 0);
});

test("a trade held past its durationDays horizon expires", () => {
  const trade = makeTrade({ durationDays: 3 });
  // The horizon is measured in held bars, matching the backtest: one bar per
  // session, expiring on the durationDays-th bar.
  applyBar(trade, bar({ high: 103, low: 99, close: 101 }));
  assert.equal(trade.status, "tracking");
  applyBar(trade, bar({ high: 103, low: 99, close: 101 }));
  assert.equal(trade.status, "tracking");
  applyBar(trade, bar({ high: 103, low: 99, close: 101 }));
  assert.equal(trade.status, "expired");
  assert.ok(trade.closedAt);
});

test("a quiet bar inside the horizon does not expire early", () => {
  const trade = makeTrade({ durationDays: 5 });
  for (let i = 0; i < 4; i++) {
    applyBar(trade, bar({ high: 103, low: 99, close: 101 }));
  }
  assert.equal(trade.status, "tracking");
});

test("a pending trade fills at the next session's open, not the signal close", () => {
  const now = Date.now();
  const trade = makeTrade({
    status: "pending",
    entryAt: new Date(now).toISOString(),
    barsHeld: undefined,
  });

  // A same-session bar is the signal bar itself; it must not fill.
  applyBar(trade, bar({ date: now, open: 101, high: 104, low: 99, close: 100 }));
  assert.equal(trade.status, "pending");
  assert.equal(trade.entryPrice, 100);

  // The next session's open is the tradable fill.
  applyBar(trade, bar({ date: now + DAY_MS, open: 103, high: 104, low: 102, close: 103 }));
  assert.equal(trade.status, "tracking");
  assert.equal(trade.entryPrice, 103);
});

test("profit factor is null only when nothing resolved, infinite with no losses", () => {
  const empty = summarize([]);
  assert.equal(empty.profitFactor, null);

  const win = makeTrade();
  applyBar(win, bar({ high: 111, low: 96, close: 101 }));
  assert.equal(win.status, "target_hit");
  assert.equal(summarize([win]).profitFactor, Number.POSITIVE_INFINITY);
});

test("a SELL trade profits when price falls to target", () => {
  const trade = makeTrade({
    direction: "SELL",
    entryPrice: 100,
    targetPrice: 90,
    stopLoss: 105,
  });
  applyBar(trade, bar({ high: 101, low: 89, close: 90 }));
  assert.equal(trade.status, "target_hit");
  assert.ok((trade.pnlPct ?? 0) > 0);
});

test("breakeven stop ratchets to entry once 1R is reached", () => {
  process.env.BREAKEVEN_AT_R = "1";
  try {
    const trade = makeTrade();
    // +1R favourable excursion (high 106 >= 100 + 5).
    applyBar(trade, bar({ high: 106, low: 99, close: 105 }));
    assert.equal(trade.stopLoss, 100);
    assert.equal(trade.status, "tracking");

    // Next bar dips to the ratcheted stop: closes flat before costs, then the
    // round-trip cost turns it into a small real loss.
    applyBar(trade, bar({ high: 101, low: 99, close: 99 }));
    assert.equal(trade.status, "stop_hit");
    assert.ok((trade.pnlPct ?? 0) < 0);
  } finally {
    delete process.env.BREAKEVEN_AT_R;
  }
});

test("addTradingDays skips weekends", () => {
  const friday = new Date("2026-10-02T12:00:00"); // Friday
  assert.equal(addTradingDays(friday, 1).getDay(), 1); // Monday
  const thursday = new Date("2026-10-01T12:00:00"); // Thursday
  assert.equal(addTradingDays(thursday, 2).getDay(), 1); // Monday
  const saturday = new Date("2026-10-03T10:00:00"); // Saturday
  assert.equal(addTradingDays(saturday, 1).getDay(), 1); // Monday
});

test("addTradingDays(0) returns the same instant", () => {
  const d = new Date("2026-10-02T12:00:00");
  assert.equal(addTradingDays(d, 0).getTime(), d.getTime());
});

test("addTradingDays(5) from a Monday lands on the next Monday", () => {
  const monday = new Date("2026-09-28T09:00:00");
  const result = addTradingDays(monday, 5);
  assert.equal(result.getDay(), 1);
  assert.equal(result.getDate(), 5); // Mon 2026-10-05
});
