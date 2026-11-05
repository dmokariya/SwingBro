import test from "node:test";
import assert from "node:assert/strict";
import type { Candle, Candidate, EngineName } from "../engine/signals.js";
import { DEFAULT_CONFIG, type StrategyConfig } from "../strategy/config.js";
import type { Dataset } from "./engine.js";
import { engineCount, forwardPaper } from "./forward.js";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2025, 0, 1);

function candles(n = 400): Candle[] {
  return Array.from({ length: n }, (_, i) => ({
    date: START + i * DAY,
    open: 100,
    high: 112,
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

// One in-sample signal and one forward signal per symbol.
const signalFn = (slice: Candle[]): Candidate | null =>
  slice.length === 71 || slice.length === 301 ? candidate() : null;

function dataset(nSymbols = 4): Dataset[] {
  return Array.from({ length: nSymbols }, (_, i) => ({
    symbol: `S${i}`,
    candles: candles(),
  }));
}

function oneEngine(extra: Partial<StrategyConfig> = {}): StrategyConfig {
  const engines = Object.fromEntries(
    Object.keys(DEFAULT_CONFIG.engines).map((k) => [k, 0])
  ) as Record<EngineName, number>;
  engines.LIQUIDITY_SWEEP = 1;
  return { ...DEFAULT_CONFIG, engines, minTurnover: 0, ...extra };
}

test("engineCount counts only positive weights", () => {
  assert.equal(engineCount(oneEngine()), 1);
  assert.equal(engineCount(DEFAULT_CONFIG), Object.values(DEFAULT_CONFIG.engines).filter((w) => w > 0).length);
});

test("forward paper selects on in-sample data and reports a held-out window", () => {
  const base = oneEngine();
  const configs = [base, { ...base, topNPerDay: 1 }];
  const split = new Date(START + 200 * DAY);
  const result = forwardPaper(
    dataset(),
    base,
    configs,
    {
      splitDate: split,
      minForwardMonths: 6,
      minIsTrades: 1,
      topK: 2,
      filter: { engineCount: 1, stopMultiple: 1, targetMultiple: 1 },
    },
    { signalFn }
  );

  assert.ok(result.forwardMonths >= 6);
  assert.equal(result.selected.length, 2);
  assert.ok(result.selected.every((r) => r.isTrades > 0));
  assert.ok(result.selected.every((r) => r.forwardTrades > 0));
  assert.ok(result.selected.every((r) => typeof r.forwardExpectancyR === "number"));
  assert.match(result.note, /in-sample/);
});

test("forward paper rejects a window shorter than the minimum", () => {
  const base = oneEngine();
  const split = new Date(START + 350 * DAY);
  assert.throws(
    () =>
      forwardPaper(dataset(), base, [base], {
        splitDate: split,
        minForwardMonths: 6,
        minIsTrades: 1,
      }, { signalFn }),
    /need at least 6/
  );
});

test("the plan filter excludes configs that do not match the requested shape", () => {
  const base = oneEngine();
  const configs = [base, { ...base, stopMultiple: 2 }];
  const result = forwardPaper(
    dataset(),
    base,
    configs,
    {
      splitDate: new Date(START + 200 * DAY),
      minIsTrades: 1,
      topK: 5,
      filter: { engineCount: 1, stopMultiple: 1, targetMultiple: 1 },
    },
    { signalFn }
  );
  assert.equal(result.selected.length, 1);
  assert.equal(result.selected[0].config.stopMultiple, 1);
});
