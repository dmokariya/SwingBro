import test from "node:test";
import assert from "node:assert/strict";
import {
  applyCosts,
  costModel,
  DEFAULT_COST_MODEL,
  DEFAULT_COST_PCT,
  describeCosts,
  positionNotional,
  roundTripCostPct,
  tradeCostPct,
} from "./costs.js";

test("a winner shrinks by the round-trip cost", () => {
  assert.ok(Math.abs(applyCosts(8.91, 0.4) - 8.51) < 1e-9);
});

test("a loser grows (more negative) by the cost", () => {
  assert.ok(Math.abs(applyCosts(-5, 0.4) - -5.4) < 1e-9);
});

test("a breakeven trade pays the cost as a real small loss", () => {
  assert.ok(Math.abs(applyCosts(0, 0.4) - -0.4) < 1e-9);
  // A return smaller than the cost is still net-negative; costs are not waived.
  assert.ok(Math.abs(applyCosts(0.2, 0.4) - -0.2) < 1e-9);
});

test("the cost applies symmetrically to both signs", () => {
  assert.ok(Math.abs(applyCosts(2, 0.4) - 1.6) < 1e-9);
  assert.ok(Math.abs(applyCosts(-2, 0.4) - -2.4) < 1e-9);
});

test("the realistic model itemises delivery charges", () => {
  const m = costModel();
  assert.equal(m.brokeragePct, DEFAULT_COST_MODEL.brokeragePct);
  assert.equal(m.dpCharge, DEFAULT_COST_MODEL.dpCharge);
  // STT on both legs + stamp on the buy + slippage both sides means the
  // default is materially above STT alone but below the old 0.4% placeholder.
  assert.ok(DEFAULT_COST_PCT > 0.2);
  assert.ok(DEFAULT_COST_PCT < 0.4);
});

test("the flat DP fee is only charged when a notional is known", () => {
  const variable = roundTripCostPct();
  assert.ok(Math.abs(variable - DEFAULT_COST_PCT) < 1e-12);
  const withNotional = roundTripCostPct(100_000);
  assert.ok(withNotional > variable);
  // A bigger position amortises the flat fee, so its percentage is smaller.
  assert.ok(roundTripCostPct(200_000) < withNotional);
});

test("position notional follows the risk budget and is capped at capital", () => {
  const savedCapital = process.env["CAPITAL"];
  const savedRisk = process.env["RISK_PER_TRADE_PCT"];
  try {
    process.env["CAPITAL"] = "100000";
    process.env["RISK_PER_TRADE_PCT"] = "1";
    // ₹1000 risk / ₹2 per share = 500 shares x ₹100 = ₹50,000.
    assert.equal(positionNotional(100, 98), 50_000);
    // A razor-thin stop would imply a huge notional; cap it at capital.
    assert.equal(positionNotional(100, 99.9), 100_000);
    assert.equal(positionNotional(100, 100), null);
  } finally {
    if (savedCapital === undefined) delete process.env["CAPITAL"];
    else process.env["CAPITAL"] = savedCapital;
    if (savedRisk === undefined) delete process.env["RISK_PER_TRADE_PCT"];
    else process.env["RISK_PER_TRADE_PCT"] = savedRisk;
  }
});

test("trade cost includes the DP fee via the implied notional", () => {
  const savedCapital = process.env["CAPITAL"];
  const savedRisk = process.env["RISK_PER_TRADE_PCT"];
  try {
    process.env["CAPITAL"] = "100000";
    process.env["RISK_PER_TRADE_PCT"] = "1";
    const tight = tradeCostPct(100, 99); // ₹100k notional
    const wide = tradeCostPct(100, 95); // ₹20k notional
    assert.ok(wide > tight);
  } finally {
    if (savedCapital === undefined) delete process.env["CAPITAL"];
    else process.env["CAPITAL"] = savedCapital;
    if (savedRisk === undefined) delete process.env["RISK_PER_TRADE_PCT"];
    else process.env["RISK_PER_TRADE_PCT"] = savedRisk;
  }
});

test("SWINGBRO_COST_PCT overrides the itemised model", () => {
  const saved = process.env["SWINGBRO_COST_PCT"];
  try {
    delete process.env["SWINGBRO_COST_PCT"];
    assert.ok(Math.abs(roundTripCostPct() - DEFAULT_COST_PCT) < 1e-12);

    process.env["SWINGBRO_COST_PCT"] = "not-a-number";
    assert.ok(Math.abs(roundTripCostPct() - DEFAULT_COST_PCT) < 1e-12);

    process.env["SWINGBRO_COST_PCT"] = "-1";
    assert.ok(Math.abs(roundTripCostPct() - DEFAULT_COST_PCT) < 1e-12);

    process.env["SWINGBRO_COST_PCT"] = "50"; // out of the sane 0..10 band
    assert.ok(Math.abs(roundTripCostPct() - DEFAULT_COST_PCT) < 1e-12);

    process.env["SWINGBRO_COST_PCT"] = "1.5";
    assert.equal(roundTripCostPct(), 1.5);
    assert.equal(roundTripCostPct(100_000), 1.5);
    assert.match(describeCosts(), /flat 1\.500%/);
  } finally {
    if (saved === undefined) delete process.env["SWINGBRO_COST_PCT"];
    else process.env["SWINGBRO_COST_PCT"] = saved;
  }
});

test("cost component env overrides are honoured", () => {
  const saved = process.env["SWINGBRO_SLIPPAGE_PCT"];
  try {
    process.env["SWINGBRO_SLIPPAGE_PCT"] = "0.2";
    assert.ok(roundTripCostPct() > DEFAULT_COST_PCT);
    assert.match(describeCosts(), /slippage 0\.2%\/side/);
  } finally {
    if (saved === undefined) delete process.env["SWINGBRO_SLIPPAGE_PCT"];
    else process.env["SWINGBRO_SLIPPAGE_PCT"] = saved;
  }
});
