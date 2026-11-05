import test from "node:test";
import assert from "node:assert/strict";
import type { Candle, Candidate } from "../engine/signals.js";
import { simulateSymbol } from "./simulate.js";
import { applyCosts, tradeCostPct } from "../costs.js";

function candle(close: number, over: Partial<Candle> = {}): Candle {
  return {
    date: over.date ?? 0,
    open: over.open ?? close,
    high: over.high ?? close,
    low: over.low ?? close,
    close,
    volume: over.volume ?? 1000,
  };
}

function baseCandles(n = 70): Candle[] {
  return Array.from({ length: n }, (_, i) => candle(100, { date: i }));
}

function candidate(): Candidate {
  return {
    symbol: "",
    signals: [
      {
        engine: "TEST",
        signal: "BUY",
        targetPrice: 110,
        stopLoss: 95,
        durationDays: 5,
        confidence: "medium",
        reason: "test",
        weight: 1,
      },
    ],
    finalSignal: "BUY",
    targetPrice: 110,
    stopLoss: 95,
    durationDays: 5,
    currentPrice: 100,
    confidence: "medium",
    agreeCount: 1,
    totalEngines: 1,
    lastUpdated: "",
  };
}

// Fire the signal exactly once, on the 61st bar.
const once = (c: Candidate) => (slice: Candle[]) => (slice.length === 61 ? c : null);

test("next-open entry and intrabar target hit", () => {
  const candles = baseCandles();
  candles[61] = candle(102, { date: 61, open: 101, high: 103, low: 100 });
  candles[62] = candle(105, { date: 62, open: 102, high: 111, low: 100 });

  const trades = simulateSymbol("X", candles, { signalFn: once(candidate()) });
  assert.equal(trades.length, 1);
  const t = trades[0];
  assert.equal(t.entryPrice, 101); // next bar's open
  assert.equal(t.outcome, "target_hit");
  assert.equal(t.exitPrice, 110);
  const gross = ((110 - 101) / 101) * 100;
  assert.ok(Math.abs(t.pnlPctGross - gross) < 1e-9);
  // Costs must be deducted, so the reported pnlPct is strictly smaller.
  assert.ok(t.pnlPct < gross);
  assert.ok(Math.abs(t.pnlPct - applyCosts(gross, tradeCostPct(101, 95))) < 1e-9);
  // R is measured off the net return, so it too reflects the friction paid.
  const riskPct = ((101 - 95) / 101) * 100;
  assert.ok(Math.abs(t.rMultiple - applyCosts(gross, tradeCostPct(101, 95)) / riskPct) < 1e-9);
});

test("stop is assumed first when a bar spans both levels", () => {
  const candles = baseCandles();
  candles[61] = candle(100, { date: 61, open: 100, high: 111, low: 94 });

  const trades = simulateSymbol("X", candles, { signalFn: once(candidate()) });
  assert.equal(trades.length, 1);
  assert.equal(trades[0].outcome, "stop_hit");
  assert.equal(trades[0].exitPrice, 95);
  assert.ok(trades[0].rMultiple < 0);
});

test("no touch within the horizon expires at the horizon close", () => {
  const candles = baseCandles();
  candles[61] = candle(100, { date: 61, open: 101, high: 101, low: 99 });
  for (let i = 62; i < 66; i++) candles[i] = candle(100, { date: i, high: 101, low: 99 });

  const trades = simulateSymbol("X", candles, { signalFn: once(candidate()) });
  assert.equal(trades.length, 1);
  assert.equal(trades[0].outcome, "expired");
  assert.equal(trades[0].exitPrice, 100);
});

test("breakevenAtR ratchets the stop to entry", () => {
  const candles = baseCandles();
  candles[61] = candle(105, { date: 61, open: 100, high: 106, low: 99 }); // +1R fav
  candles[62] = candle(99, { date: 62, open: 104, high: 104, low: 99 }); // dips to entry

  const trades = simulateSymbol("X", candles, {
    signalFn: once(candidate()),
    breakevenAtR: 1,
  });
  assert.equal(trades.length, 1);
  assert.equal(trades[0].outcome, "stop_hit");
  assert.equal(trades[0].exitPrice, 100);
  // A breakeven exit still pays the round-trip cost, so R is slightly negative.
  assert.ok(trades[0].rMultiple < 0);
  assert.ok(trades[0].rMultiple > -0.5);
});

test("no signal means no trades", () => {
  const trades = simulateSymbol("X", baseCandles(), { signalFn: () => null });
  assert.equal(trades.length, 0);
});

test("close entry mode fills at the signal bar's close", () => {
  const candles = baseCandles();
  candles[60] = candle(100, { date: 60, open: 100, high: 100, low: 100 });
  candles[61] = candle(105, { date: 61, open: 130, high: 111, low: 100 });

  const trades = simulateSymbol("X", candles, {
    signalFn: once(candidate()),
    entry: "close",
  });
  assert.equal(trades.length, 1);
  assert.equal(trades[0].entryPrice, 100);
  assert.equal(trades[0].outcome, "target_hit");
});

test("a next-open fill that gaps past the stop never books the stop as a win", () => {
  const candles = baseCandles();
  // Signal on bar 60; the fill bar (61) opens far below the stop of 95. Naive
  // touch logic would exit at the stop (95) from an entry of 90 — a phantom
  // +5.5% win. The honest fill is the open itself, so pnl is flat.
  candles[61] = candle(90, { date: 61, open: 90, high: 92, low: 88 });

  const trades = simulateSymbol("X", candles, { signalFn: once(candidate()) });
  assert.equal(trades.length, 1);
  const t = trades[0];
  assert.equal(t.entryPrice, 90);
  assert.equal(t.outcome, "stop_hit");
  assert.equal(t.exitPrice, 90); // filled at the gap open, not the stale stop
  assert.ok(Math.abs(t.pnlPctGross) < 1e-9); // flat, not the phantom +5.5%
  // Net of costs the flat fill is a small loss, never a phantom win.
  assert.ok(t.rMultiple < 0);
  assert.ok(t.rMultiple > -0.5);
});

test("a next-open fill that gaps past the target exits at the open, never better", () => {
  const candles = baseCandles();
  candles[61] = candle(130, { date: 61, open: 130, high: 132, low: 129 });

  const trades = simulateSymbol("X", candles, { signalFn: once(candidate()) });
  assert.equal(trades.length, 1);
  const t = trades[0];
  assert.equal(t.entryPrice, 130);
  assert.equal(t.outcome, "target_hit");
  // Filled at the gap open, so we transact at 130 — booking the 110 target
  // would invent a loss from an entry that already sits above it.
  assert.equal(t.exitPrice, 130);
  assert.equal(t.pnlPctGross, 0);
});
