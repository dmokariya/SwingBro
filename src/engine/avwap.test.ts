import test from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "./signals.js";
import { findSwingPivot, detectLiquiditySweep } from "./avwap.js";

function candle(high: number, low: number, close = (high + low) / 2): Candle {
  return { date: 0, open: close, high, low, close, volume: 1000 };
}

// Regression for the pivot-kind bug: findSwingPivot(_, "high") compared the
// candidate's LOW against its neighbours' highs, so it never fired and the
// AVWAP short engine was dead. Here the middle bar has the highest HIGH but a
// middling LOW — a genuine pivot high that only the kind-aware comparison finds.
test("findSwingPivot(high) uses the high axis, not the low", () => {
  const candles = [
    candle(10, 5),
    candle(11, 4),
    candle(12, 6),
    candle(15, 7), // highest high, but its low (7) is not the lowest in the window
    candle(12, 6),
    candle(11, 4), // a lower low lives here
    candle(10, 5),
  ];
  assert.equal(findSwingPivot(candles, "high", 3), 3);
});

test("findSwingPivot(low) uses the low axis", () => {
  const candles = [
    candle(10, 6),
    candle(11, 7),
    candle(12, 8),
    candle(11, 3), // lowest low, middling high
    candle(12, 8),
    candle(11, 7),
    candle(10, 6),
  ];
  assert.equal(findSwingPivot(candles, "low", 3), 3);
});

test("no pivot exists in a monotonic series", () => {
  const candles = [candle(10, 5), candle(11, 6), candle(12, 7), candle(13, 8), candle(14, 9)];
  assert.equal(findSwingPivot(candles, "high", 2), null);
});

test("detectLiquiditySweep finds a high poke that closes back below the pivot", () => {
  // Needs lookback + 6 bars; default lookback 20 => at least 26 candles.
  const candles: Candle[] = Array.from({ length: 25 }, (_, i) =>
    candle(100 + (i % 5), 95 + (i % 5))
  );
  const priorHigh = Math.max(...candles.map((c) => c.high));
  // Final bar pierces the swing high but closes back under it.
  candles.push(candle(priorHigh + 3, 99, priorHigh - 1));

  const sweep = detectLiquiditySweep(candles);
  assert.ok(sweep, "expected a liquidity sweep to be detected");
  assert.equal(sweep!.side, "high");
  assert.equal(sweep!.sweptLevel, priorHigh);
});

test("a single-share prior bar cannot inflate volumeRatio into the millions", () => {
  const candles: Candle[] = Array.from({ length: 25 }, (_, i) => {
    const c = candle(100 + (i % 5), 95 + (i % 5));
    c.volume = 1; // absurdly thin prior sessions
    return c;
  });
  const priorHigh = Math.max(...candles.map((c) => c.high));
  const final = candle(priorHigh + 3, 99, priorHigh - 1);
  final.volume = 100_000;
  candles.push(final);

  const sweep = detectLiquiditySweep(candles);
  assert.ok(sweep);
  assert.ok(sweep!.volumeRatio <= 100, `ratio ${sweep!.volumeRatio} exceeded the cap`);
});
