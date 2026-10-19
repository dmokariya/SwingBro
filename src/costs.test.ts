import test from "node:test";
import assert from "node:assert/strict";
import { applyCosts, roundTripCostPct, DEFAULT_COST_PCT } from "./costs.js";

test("a winner shrinks by the round-trip cost", () => {
  assert.ok(Math.abs(applyCosts(8.91, 0.4) - 8.51) < 1e-9);
});

test("a loser grows (more negative) by the cost", () => {
  assert.ok(Math.abs(applyCosts(-5, 0.4) - -5.4) < 1e-9);
});

test("a breakeven trade floors to zero, never a small loss", () => {
  assert.equal(applyCosts(0, 0.4), 0);
  // A return smaller than the cost floors to zero rather than going negative.
  assert.equal(applyCosts(0.2, 0.4), 0);
});

test("the cost applies symmetrically to both signs", () => {
  assert.ok(Math.abs(applyCosts(2, 0.4) - 1.6) < 1e-9);
  assert.ok(Math.abs(applyCosts(-2, 0.4) - -2.4) < 1e-9);
});

test("roundTripCostPct defaults when the env override is absent or invalid", () => {
  const saved = process.env["SWINGBRO_COST_PCT"];
  try {
    delete process.env["SWINGBRO_COST_PCT"];
    assert.equal(roundTripCostPct(), DEFAULT_COST_PCT);

    process.env["SWINGBRO_COST_PCT"] = "not-a-number";
    assert.equal(roundTripCostPct(), DEFAULT_COST_PCT);

    process.env["SWINGBRO_COST_PCT"] = "-1";
    assert.equal(roundTripCostPct(), DEFAULT_COST_PCT);

    process.env["SWINGBRO_COST_PCT"] = "50"; // out of the sane 0..10 band
    assert.equal(roundTripCostPct(), DEFAULT_COST_PCT);

    process.env["SWINGBRO_COST_PCT"] = "1.5";
    assert.equal(roundTripCostPct(), 1.5);
  } finally {
    if (saved === undefined) delete process.env["SWINGBRO_COST_PCT"];
    else process.env["SWINGBRO_COST_PCT"] = saved;
  }
});
