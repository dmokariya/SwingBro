import test from "node:test";
import assert from "node:assert/strict";
import type { TrackedTrade } from "../tracker/trades.js";
import { buildScorecard, computeBucket, durationBucket } from "./scorecard.js";

function trade(overrides: Partial<TrackedTrade>): TrackedTrade {
  return {
    id: "x",
    symbol: "TEST",
    direction: "BUY",
    entryPrice: 100,
    entryAt: "2026-01-01T00:00:00.000Z",
    targetPrice: 110,
    stopLoss: 95,
    durationDays: 5,
    expectedBy: "2026-01-08T00:00:00.000Z",
    engines: [],
    agreeCount: 1,
    totalEngines: 1,
    confidence: "medium",
    status: "tracking",
    lastPrice: 100,
    lastPriceAt: null,
    pnlPct: 0,
    closedAt: null,
    ...overrides,
  };
}

const resolved = (over: Partial<TrackedTrade>): TrackedTrade =>
  trade({ status: "target_hit", closedAt: "2026-01-05T00:00:00.000Z", ...over });

test("computeBucket: 3 wins of 4 resolved => 75% win rate", () => {
  const trades = [
    resolved({ id: "a", pnlPct: 8 }), // +8% on 5% risk => +1.6R
    resolved({ id: "b", pnlPct: -4, status: "stop_hit" }), // -4% => -0.8R
    resolved({ id: "c", pnlPct: 6 }),
    trade({ id: "d", status: "expired", pnlPct: 1, closedAt: "2026-01-06T00:00:00.000Z" }),
  ];
  const b = computeBucket("all", trades);
  assert.equal(b.resolved, 4);
  assert.equal(b.wins, 3);
  assert.equal(b.winRate, 75);
});

test("expectancy is the mean realised R", () => {
  const trades = [
    resolved({ id: "a", pnlPct: 10 }), // risk 5% => +2R
    resolved({ id: "b", pnlPct: -5, status: "stop_hit" }), // -1R
  ];
  const b = computeBucket("all", trades);
  assert.equal(b.expectancyR, 0.5); // (2 + -1) / 2
  assert.equal(b.totalR, 1);
});

test("cost drag is the gap between gross and net expectancy, in R", () => {
  const trades = [
    resolved({ id: "a", pnlPct: 8, pnlPctGross: 9 }), // risk 5% => +1.8R gross, +1.6R net
    resolved({ id: "b", pnlPct: -4, pnlPctGross: -3, status: "stop_hit" }), // -0.6R / -0.8R
  ];
  const b = computeBucket("all", trades);
  assert.ok(Math.abs((b.grossExpectancyR ?? 0) - 0.6) < 1e-9);
  assert.ok(Math.abs((b.expectancyR ?? 0) - 0.4) < 1e-9);
  assert.ok(Math.abs((b.costR ?? 0) - 0.2) < 1e-9);
});

test("degenerate risk (stop == entry) yields no R but still scores P&L", () => {
  const trades = [resolved({ id: "a", stopLoss: 100, pnlPct: 3 })];
  const b = computeBucket("all", trades);
  assert.equal(b.expectancyR, null);
  assert.equal(b.avgPnlPct, 3);
});

test("engines are attributed per trade, overlapping by design", () => {
  const trades = [
    resolved({ id: "a", engines: ["LIQUIDITY_SWEEP"], pnlPct: 5 }),
    resolved({ id: "b", engines: ["RSI_REVERSAL", "LIQUIDITY_SWEEP"], pnlPct: -5, status: "stop_hit" }),
  ];
  const card = buildScorecard(trades);
  const sweep = card.byEngine.find((b) => b.key === "LIQUIDITY_SWEEP");
  assert.ok(sweep);
  assert.equal(sweep?.trades, 2);
});

test("scorecard slices by direction, confidence and duration", () => {
  const trades = [
    resolved({ id: "a", direction: "BUY", confidence: "high", durationDays: 2, pnlPct: 5 }),
    resolved({ id: "b", direction: "SELL", confidence: "low", durationDays: 8, pnlPct: -5, status: "stop_hit" }),
  ];
  const card = buildScorecard(trades);
  assert.deepEqual(
    card.byDirection.map((b) => b.key).sort(),
    ["BUY", "SELL"]
  );
  assert.ok(card.byConfidence.some((b) => b.key === "high"));
  assert.ok(card.byDuration.some((b) => b.key === "1-2d"));
  assert.ok(card.byDuration.some((b) => b.key === "6-10d"));
});

test("durationBucket boundaries", () => {
  assert.equal(durationBucket(1), "1-2d");
  assert.equal(durationBucket(2), "1-2d");
  assert.equal(durationBucket(3), "3-5d");
  assert.equal(durationBucket(5), "3-5d");
  assert.equal(durationBucket(6), "6-10d");
  assert.equal(durationBucket(10), "6-10d");
  // Above the old unbounded bucket, which lumped 11+ days into "6-10d".
  assert.equal(durationBucket(11), "11d+");
  assert.equal(durationBucket(30), "11d+");
});

test("flats are counted separately from losses", () => {
  const b = computeBucket("all", [
    resolved({ id: "w", pnlPct: 5 }),
    resolved({ id: "f", pnlPct: 0 }),
    resolved({ id: "l", pnlPct: -5, status: "stop_hit" }),
  ]);
  assert.equal(b.wins, 1);
  assert.equal(b.flats, 1);
  assert.equal(b.losses, 1);
  assert.equal(b.resolved, 3);
});
