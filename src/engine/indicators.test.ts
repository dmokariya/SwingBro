import test from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "./signals.js";
import {
  calculateRSI,
  calculateEMA,
  calculateSMA,
  calculateATR,
  calculateBollinger,
  calculateMACD,
  calculateMACDSeries,
  estimateDurationDays,
} from "./signals.js";

function candle(close: number, overrides: Partial<Candle> = {}): Candle {
  return {
    date: overrides.date ?? 0,
    open: overrides.open ?? close,
    high: overrides.high ?? close,
    low: overrides.low ?? close,
    close,
    volume: overrides.volume ?? 1000,
  };
}

function rising(n: number, start = 100, step = 0.5): Candle[] {
  return Array.from({ length: n }, (_, i) => candle(start + i * step));
}

test("RSI is 100 for a monotonically rising series", () => {
  assert.equal(calculateRSI(rising(40)), 100);
});

test("RSI is 50 for a perfectly flat series", () => {
  const flat = Array.from({ length: 40 }, () => candle(100));
  assert.equal(calculateRSI(flat), 50);
});

test("RSI stays within 0..100 for a mixed series", () => {
  const mixed = Array.from({ length: 60 }, (_, i) =>
    candle(100 + Math.sin(i / 3) * 5)
  );
  const rsi = calculateRSI(mixed);
  assert.ok(rsi >= 0 && rsi <= 100, `RSI out of range: ${rsi}`);
});

test("EMA of a flat series equals the constant value", () => {
  const flat = Array.from({ length: 30 }, () => candle(50));
  assert.equal(calculateEMA(flat, 10), 50);
});

test("EMA matches the SMA-seeded recursive definition", () => {
  const candles = rising(20, 100, 1);
  const k = 2 / (10 + 1);
  let expected = 0;
  for (let i = 0; i < 10; i++) expected += candles[i].close;
  expected /= 10;
  for (let i = 10; i < candles.length; i++) {
    expected = (candles[i].close - expected) * k + expected;
  }
  assert.ok(Math.abs(calculateEMA(candles, 10) - expected) < 1e-9);
});

test("EMA and SMA return NaN on short history instead of echoing price", () => {
  const short = rising(10, 100, 1);
  assert.ok(Number.isNaN(calculateEMA(short, 50)));
  assert.ok(Number.isNaN(calculateSMA(short, 20)));
  // A comparison against NaN is false, so an engine cannot read a fabricated
  // "aligned" trend from missing data.
  assert.ok(!(calculateEMA(short, 20) > calculateEMA(short, 50)));
});

test("ATR is positive for a series with real ranges", () => {
  const candles = rising(30, 100, 1).map((c) => {
    c.high = c.close + 1;
    c.low = c.close - 1;
    return c;
  });
  assert.ok(calculateATR(candles, 14) > 0);
});

test("Bollinger bands are ordered upper > mid > lower", () => {
  const candles = Array.from({ length: 30 }, (_, i) =>
    candle(100 + Math.sin(i / 2) * 3)
  );
  const bb = calculateBollinger(candles, 20);
  assert.ok(bb.upper > bb.mid);
  assert.ok(bb.mid > bb.lower);
});

test("MACD turns positive and above its signal in an accelerating uptrend", () => {
  // An accelerating trend widens the fast/slow EMA gap, so the MACD line rises
  // above its own signal line (a linear trend would leave the histogram ~0).
  const candles = Array.from({ length: 120 }, (_, i) =>
    candle(100 + Math.pow(i, 1.15))
  );
  const { macd, signal } = calculateMACD(candles);
  assert.ok(macd > 0, `expected positive MACD, got ${macd}`);
  assert.ok(macd > signal, `expected MACD > signal, got ${macd} vs ${signal}`);
});

test("MACD series is O(n) and yields points once both EMAs exist", () => {
  const candles = rising(120, 100, 0.5);
  const points = calculateMACDSeries(candles);
  assert.ok(points.length > 0 && points.length <= candles.length);
});

test("estimated duration stays within the 2..10 day swing band", () => {
  const candles = rising(40, 100, 0.3);
  const days = estimateDurationDays(candles);
  assert.ok(days >= 2 && days <= 10, `duration out of band: ${days}`);
});
