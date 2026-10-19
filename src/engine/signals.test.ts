import test from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "./signals.js";
import { detectSignal } from "./signals.js";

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

// A steady, low-volume uptrend trips none of engines 1-5: there is no volume
// spike (so no EMA/RSI, Bollinger or momentum trigger) and the MACD histogram
// never changes sign (so no cross). That makes it the perfect backdrop for
// asserting that the AVWAP / liquidity-sweep engines can still originate a
// candidate on their own. The length clears MIN_CANDLES so detectSignal does
// not early-return on insufficient history.
function quietUptrend(n = 70, start = 100, step = 0.15): Candle[] {
  return Array.from({ length: n }, (_, i) => {
    const close = start + i * step;
    return candle(close, {
      date: i,
      open: close - 0.05,
      high: close + 0.1,
      low: close - 0.1,
      volume: 1000,
    });
  });
}

function quietDowntrend(n = 70, start = 110, step = 0.15): Candle[] {
  return Array.from({ length: n }, (_, i) => {
    const close = start - i * step;
    return candle(close, {
      date: i,
      open: close + 0.05,
      high: close + 0.1,
      low: close - 0.1,
      volume: 1000,
    });
  });
}

test("a liquidity sweep alone still produces a candidate", () => {
  const candles = quietUptrend();
  const priorHigh = Math.max(...candles.slice(-20).map((c) => c.high));

  // Final bar pokes above the recent swing high but closes back below it.
  candles.push(
    candle(priorHigh - 0.3, {
      date: candles.length,
      open: priorHigh - 0.1,
      high: priorHigh + 3,
      low: priorHigh - 0.5,
      volume: 1000,
    })
  );

  const candidate = detectSignal(candles);
  assert.ok(candidate, "expected a candidate, got null (early-return regression)");
  assert.ok(
    candidate.signals.some((s) => s.engine === "LIQUIDITY_SWEEP"),
    "expected the liquidity-sweep engine to be present"
  );
  assert.equal(candidate.finalSignal, "SELL");
  // A short's stop must sit ABOVE entry, not below it.
  assert.ok(
    candidate.stopLoss > candidate.currentPrice,
    `short stop ${candidate.stopLoss} must be above entry ${candidate.currentPrice}`
  );
});

test("a swept low is a BUY with the stop below entry", () => {
  const candles = quietDowntrend();
  const priorLow = Math.min(...candles.slice(-20).map((c) => c.low));
  candles.push(
    candle(priorLow + 0.3, {
      date: candles.length,
      open: priorLow + 0.1,
      high: priorLow + 0.5,
      low: priorLow - 3,
      volume: 1000,
    })
  );

  const candidate = detectSignal(candles);
  assert.ok(candidate);
  assert.equal(candidate.finalSignal, "BUY");
  assert.ok(candidate.stopLoss < candidate.currentPrice);
});

test("a bearish liquidity sweep outranks a lone low-weight opposite vote", () => {
  // Regression for the weighted vote: agreement is not required to differ, a
  // higher-weight engine must be able to win a 1-vs-1 tie.
  const candles = quietUptrend();
  const priorHigh = Math.max(...candles.slice(-20).map((c) => c.high));
  candles.push(
    candle(priorHigh - 0.3, {
      date: candles.length,
      open: priorHigh - 0.1,
      high: priorHigh + 3,
      low: priorHigh - 0.5,
      volume: 1000,
    })
  );

  const candidate = detectSignal(candles)!;
  const buyWeight = candidate.signals
    .filter((s) => s.signal === "BUY")
    .reduce((s, x) => s + x.weight, 0);
  const sellWeight = candidate.signals
    .filter((s) => s.signal === "SELL")
    .reduce((s, x) => s + x.weight, 0);
  assert.ok(sellWeight >= buyWeight);
});
