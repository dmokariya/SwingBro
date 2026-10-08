import test from "node:test";
import assert from "node:assert/strict";
import type { Candle, Candidate } from "../engine/signals.js";
import { DEFAULT_CONFIG } from "../strategy/config.js";
import { runConfigs, type Dataset, type RawSignal, type RunOptions } from "./engine.js";
import { sweep, walkForward } from "./research.js";
import { applyConfig } from "./engine.js";

const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.UTC(2025, 0, 1);

function makeCandles(): Candle[] {
  return Array.from({ length: 90 }, (_, i) => ({
    date: BASE + i * DAY,
    open: 100,
    high: 112, // every bar can hit a 110 target from a 100 entry
    low: 99,
    close: 105,
    volume: 1000,
  }));
}

function candidate(): Candidate {
  return {
    symbol: "",
    signals: [
      {
        engine: "LIQUIDITY_SWEEP",
        signal: "BUY",
        targetPrice: 110,
        stopLoss: 95,
        durationDays: 3,
        confidence: "medium",
        reason: "",
        weight: 1,
      },
    ],
    finalSignal: "BUY",
    targetPrice: 110,
    stopLoss: 95,
    durationDays: 3,
    currentPrice: 100,
    confidence: "medium",
    agreeCount: 1,
    totalEngines: 1,
    lastUpdated: "",
  };
}

// Fire on bar indices 50 and 60 (slice lengths 51 and 61).
const signalFn = (slice: Candle[]): Candidate | null =>
  slice.length === 71 || slice.length === 81 ? candidate() : null;

function dataset(nSymbols = 3): Dataset[] {
  return Array.from({ length: nSymbols }, (_, i) => ({
    symbol: `S${i}`,
    candles: makeCandles(),
  }));
}

const base = { ...DEFAULT_CONFIG, minTurnover: 0 };

test("topNPerDay caps selections across symbols on the same date", () => {
  const opts: RunOptions = { signalFn };
  const all = runConfigs(dataset(), [{ ...base, topNPerDay: 0 }], opts)[0];
  const capped = runConfigs(dataset(), [{ ...base, topNPerDay: 1 }], opts)[0];
  // 3 symbols x 2 signal dates, then one per date.
  assert.equal(all.trades.length, 6);
  assert.equal(capped.trades.length, 2);
});

test("applyConfig drops signals below the liquidity floor", () => {
  const raw: RawSignal[] = [
    { symbol: "A", index: 61, date: BASE, candidate: candidate(), turnover: 1000 },
  ];
  const kept = applyConfig(raw, { ...base, minTurnover: 0 });
  const dropped = applyConfig(raw, { ...base, minTurnover: 1e9 });
  assert.equal(kept.length, 1);
  assert.equal(dropped.length, 0);
});

test("sweep ranks rows by expectancy", () => {
  const { rows } = sweep(dataset(), base, { topNPerDay: [0, 1] }, { signalFn });
  assert.equal(rows.length, 2);
  const [a, b] = rows;
  assert.ok((a.expectancyR ?? -Infinity) >= (b.expectancyR ?? -Infinity));
});

test("walk-forward reports IS and OOS for every config", () => {
  const split = new Date(BASE + 75 * DAY);
  const result = walkForward(dataset(), base, { topNPerDay: [0, 1] }, split, { signalFn });
  assert.equal(result.rows.length, 2);
  assert.ok(result.selectedConfig);
  // The 50-bar signals land in-sample, the 60-bar signals out-of-sample.
  assert.ok(result.rows.some((r) => r.isTrades > 0));
  assert.ok(result.rows.some((r) => r.oosTrades > 0));
});
