import test from "node:test";
import assert from "node:assert/strict";
import type { Candidate, SignalResult } from "../engine/signals.js";
import { applyMultiples, DEFAULT_CONFIG, expandGrid, strategyFingerprint } from "./config.js";
import { scoreCandidate } from "./score.js";

function signal(engine: string, signalType: "BUY" | "SELL", weight = 1): SignalResult {
  return {
    engine,
    signal: signalType,
    targetPrice: 110,
    stopLoss: 95,
    durationDays: 5,
    confidence: "medium",
    reason: "",
    weight,
  };
}

function candidate(over: Partial<Candidate> = {}): Candidate {
  return {
    symbol: "X",
    signals: [signal("LIQUIDITY_SWEEP", "BUY")],
    finalSignal: "BUY",
    targetPrice: 110,
    stopLoss: 95,
    durationDays: 5,
    currentPrice: 100,
    confidence: "medium",
    agreeCount: 1,
    totalEngines: 1,
    lastUpdated: "",
    ...over,
  };
}

test("expandGrid produces the full cartesian product", () => {
  const configs = expandGrid(DEFAULT_CONFIG, {
    stopMultiple: [0.75, 1],
    targetMultiple: [1, 2, 3],
  });
  assert.equal(configs.length, 6);
  assert.ok(configs.every((c) => c.name.startsWith("default#")));
});

test("expandGrid engine variants merge over the base weights", () => {
  const configs = expandGrid(DEFAULT_CONFIG, {
    engines: [{ ANCHORED_VWAP: 0 }, { ANCHORED_VWAP: 0, RSI_REVERSAL: 0 }],
  });
  assert.equal(configs.length, 2);
  assert.equal(configs[0].engines.ANCHORED_VWAP, 0);
  assert.equal(configs[1].engines.RSI_REVERSAL, 0);
  assert.equal(configs[1].engines.LIQUIDITY_SWEEP, DEFAULT_CONFIG.engines.LIQUIDITY_SWEEP);
});

test("expandGrid drops expansions identical to the base config", () => {
  const configs = expandGrid(DEFAULT_CONFIG, {
    stopMultiple: [DEFAULT_CONFIG.stopMultiple],
    targetMultiple: [DEFAULT_CONFIG.targetMultiple],
  });
  // One cartesian point, and it is the base itself — no duplicate runs.
  assert.equal(configs.length, 1);
});

test("expandGrid drops an empty engines variant (the full book)", () => {
  const configs = expandGrid(DEFAULT_CONFIG, { engines: [{}] });
  // {} merges to the base weights, so it is the same strategy under a new name.
  assert.equal(configs.length, 1);
});

test("applyMultiples scales distances symmetrically for BUY", () => {
  const c = candidate();
  const { stopLoss, targetPrice } = applyMultiples(c, {
    ...DEFAULT_CONFIG,
    stopMultiple: 2,
    targetMultiple: 0.5,
  });
  assert.equal(stopLoss, 90); // entry 100 - (5 * 2)
  assert.equal(targetPrice, 105); // entry 100 + (10 * 0.5)
});

test("applyMultiples handles SELL direction", () => {
  const c = candidate({
    finalSignal: "SELL",
    targetPrice: 90,
    stopLoss: 105,
  });
  const { stopLoss, targetPrice } = applyMultiples(c, {
    ...DEFAULT_CONFIG,
    stopMultiple: 2,
    targetMultiple: 2,
    maxTargetPct: 100, // disable the cap to test pure scaling
  });
  assert.equal(stopLoss, 110); // entry 100 + 5*2
  assert.equal(targetPrice, 80); // entry 100 - 10*2
});

test("applyMultiples caps the target at maxTargetPct", () => {
  const c = candidate({ targetPrice: 170 }); // raw reward 70% of entry
  const { targetPrice } = applyMultiples(c, {
    ...DEFAULT_CONFIG,
    targetMultiple: 2,
    maxTargetPct: 15,
  });
  assert.equal(targetPrice, 115); // capped at +15%
});

test("scoreCandidate rewards agreement, weight, confidence and R:R", () => {
  const strong = candidate({
    signals: [signal("LIQUIDITY_SWEEP", "BUY"), signal("EMA_RSI_DIVERGENCE", "BUY")],
    agreeCount: 2,
    totalEngines: 2,
    confidence: "high",
    targetPrice: 120, // R:R 4
  });
  const weak = candidate();
  assert.ok(scoreCandidate(strong, DEFAULT_CONFIG) > scoreCandidate(weak, DEFAULT_CONFIG));
});

test("disabling an engine lowers the score it drives", () => {
  const c = candidate();
  const off = { ...DEFAULT_CONFIG, engines: { ...DEFAULT_CONFIG.engines, LIQUIDITY_SWEEP: 0 } };
  assert.ok(scoreCandidate(c, off) < scoreCandidate(c, DEFAULT_CONFIG));
});

test("non-directional candidates score zero", () => {
  assert.equal(scoreCandidate(candidate({ finalSignal: "CONFLICT" }), DEFAULT_CONFIG), 0);
});

test("fingerprints treat absent optional fields as the loader defaults", () => {
  const older = { ...DEFAULT_CONFIG, name: "older" } as Partial<typeof DEFAULT_CONFIG>;
  delete older.minConfidence;
  delete older.maxConcurrentPositions;

  assert.equal(
    strategyFingerprint(older as typeof DEFAULT_CONFIG),
    strategyFingerprint({ ...DEFAULT_CONFIG, name: "current" })
  );
});
