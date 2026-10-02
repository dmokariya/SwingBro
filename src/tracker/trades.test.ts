import test from "node:test";
import assert from "node:assert/strict";
import { applyBar, type Bar, type TrackedTrade } from "./trades.js";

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

test("a trade past its expected date expires", () => {
  const trade = makeTrade({
    expectedBy: new Date(Date.now() - DAY_MS).toISOString(),
  });
  applyBar(trade, bar({ high: 103, low: 99, close: 101 }));
  assert.equal(trade.status, "expired");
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
