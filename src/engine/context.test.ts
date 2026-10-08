import test from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "./signals.js";
import { computeContext, symbolStats } from "./context.js";

function series(closes: number[], volume = 1000): Candle[] {
  return closes.map((close, i) => ({
    date: i,
    open: close,
    high: close,
    low: close,
    close,
    volume,
  }));
}

function uptrend(n = 60): Candle[] {
  return series(Array.from({ length: n }, (_, i) => 100 + i));
}

function downtrend(n = 60): Candle[] {
  return series(Array.from({ length: n }, (_, i) => 200 - i));
}

test("a rising universe reads as risk-on with full breadth", () => {
  const stats = ["A", "B", "C"].map((s) => symbolStats(s, uptrend())!).filter(Boolean);
  const ctx = computeContext(stats);
  assert.equal(ctx.breadth, 1);
  assert.equal(ctx.regime, "risk-on");
});

test("a falling universe reads as risk-off with zero breadth", () => {
  const stats = ["A", "B", "C"].map((s) => symbolStats(s, downtrend())!).filter(Boolean);
  const ctx = computeContext(stats);
  assert.equal(ctx.breadth, 0);
  assert.equal(ctx.regime, "risk-off");
});

test("empty input is neutral, not a crash", () => {
  const ctx = computeContext([]);
  assert.equal(ctx.breadth, null);
  assert.equal(ctx.regime, "neutral");
});

test("symbolStats computes 20-day return and turnover", () => {
  const candles = series(
    Array.from({ length: 60 }, (_, i) => 100 + i),
    500
  );
  const s = symbolStats("X", candles)!;
  assert.ok(s !== null);
  // close at index 59 = 159, ref at index 39 = 139 => ~14.4%
  assert.ok(Math.abs(s.return20 - 14.39) < 0.1, `return20=${s.return20}`);
  assert.ok(s.turnover > 0);
});

test("short histories are skipped rather than scored on noise", () => {
  assert.equal(symbolStats("X", series([1, 2, 3])), null);
});
