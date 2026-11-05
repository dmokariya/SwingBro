// Trading costs. The old model was a single flat 0.4% round-trip placeholder.
// This one models the actual charges an Indian equity *delivery* trade pays,
// itemised below, so the cost baked into expectancy (expR) is auditable rather
// than a guessed constant.
//
// Round trip = buy leg + sell leg:
//   brokerage   Zerodha delivery is free (₹0). Override for a broker that
//               charges a percentage; the default stays honest for this app.
//   STT         0.1% on both buy and sell (delivery equity).
//   exchange    NSE transaction charge, 0.00297% per side.
//   GST         18% on brokerage + exchange + DP charges.
//   SEBI        0.0001% per side.
//   stamp      0.015% on the buy leg only.
//   DP charge   ₹13.5 + GST per sell (flat, so it matters most for small
//               positions). Converted to a percentage using the position
//               notional implied by the risk budget.
//   slippage   one tick each side; 0.05% per side for a liquid Nifty 500 name.
//
// Defaults therefore come to ~0.32% variable + ~0.016% DP on a ₹1L position,
// i.e. ~0.34% round trip. Every piece is overridable from .env for sensitivity
// runs, and SWINGBRO_COST_PCT remains a blunt flat override.

export interface CostModel {
  /** Per-side brokerage, % of notional. */
  brokeragePct: number;
  /** Per-side Securities Transaction Tax, % of notional. */
  sttPct: number;
  /** Per-side exchange transaction charge, % of notional. */
  exchangePct: number;
  /** GST rate applied to brokerage + exchange + DP charges, %. */
  gstPct: number;
  /** Per-side SEBI turnover fee, % of notional. */
  sebiPct: number;
  /** Stamp duty, % of notional, buy leg only. */
  stampPct: number;
  /** Per-side slippage, % of notional. */
  slippagePct: number;
  /** Flat depository-participant charge per sell, in rupees. */
  dpCharge: number;
}

export const DEFAULT_COST_MODEL: CostModel = {
  brokeragePct: 0,
  sttPct: 0.1,
  exchangePct: 0.00297,
  gstPct: 18,
  sebiPct: 0.0001,
  stampPct: 0.015,
  slippagePct: 0.05,
  dpCharge: 13.5,
};

/** Variable round-trip cost (ignoring the flat DP charge), as a percentage. */
export const DEFAULT_COST_PCT =
  2 * DEFAULT_COST_MODEL.brokeragePct +
  2 * DEFAULT_COST_MODEL.sttPct +
  2 * DEFAULT_COST_MODEL.exchangePct +
  2 * DEFAULT_COST_MODEL.sebiPct +
  DEFAULT_COST_MODEL.stampPct +
  2 * DEFAULT_COST_MODEL.slippagePct +
  (DEFAULT_COST_MODEL.gstPct / 100) *
    (2 * DEFAULT_COST_MODEL.brokeragePct + 2 * DEFAULT_COST_MODEL.exchangePct);

function envNumber(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

/** The current cost model, with any .env overrides applied. */
export function costModel(): CostModel {
  return {
    brokeragePct: envNumber("SWINGBRO_BROKERAGE_PCT", DEFAULT_COST_MODEL.brokeragePct),
    sttPct: envNumber("SWINGBRO_STT_PCT", DEFAULT_COST_MODEL.sttPct),
    exchangePct: envNumber("SWINGBRO_EXCHANGE_PCT", DEFAULT_COST_MODEL.exchangePct),
    gstPct: envNumber("SWINGBRO_GST_PCT", DEFAULT_COST_MODEL.gstPct),
    sebiPct: envNumber("SWINGBRO_SEBI_PCT", DEFAULT_COST_MODEL.sebiPct),
    stampPct: envNumber("SWINGBRO_STAMP_PCT", DEFAULT_COST_MODEL.stampPct),
    slippagePct: envNumber("SWINGBRO_SLIPPAGE_PCT", DEFAULT_COST_MODEL.slippagePct),
    dpCharge: envNumber("SWINGBRO_DP_CHARGE", DEFAULT_COST_MODEL.dpCharge),
  };
}

/**
 * Round-trip cost as a percentage of notional.
 *
 * Without a notional only the variable charges are returned (the flat DP fee
 * cannot be expressed as a percentage). Pass the trade's notional — normally
 * `positionNotional(entry, initialStop)` — to include it. A valid
 * SWINGBRO_COST_PCT overrides the whole model, preserving the old flat knob.
 */
export function roundTripCostPct(notional?: number, model: CostModel = costModel()): number {
  const flat = Number(process.env["SWINGBRO_COST_PCT"]);
  if (Number.isFinite(flat) && flat >= 0 && flat < 10) return flat;

  const perSide =
    model.brokeragePct + model.sttPct + model.exchangePct + model.sebiPct + model.slippagePct;
  const gstBase = 2 * (model.brokeragePct + model.exchangePct);
  const variable =
    2 * perSide + model.stampPct + (model.gstPct / 100) * gstBase;

  const dpPct =
    notional && notional > 0
      ? ((model.dpCharge * (1 + model.gstPct / 100)) / notional) * 100
      : 0;

  return variable + dpPct;
}

/**
 * Notional implied by the configured risk budget and the trade's stop
 * distance, capped at the capital base exactly like the scanner's sizing.
 * Returns null when the risk distance is unusable.
 */
export function positionNotional(entryPrice: number, initialStop: number): number | null {
  const riskPerShare = Math.abs(entryPrice - initialStop);
  if (!(entryPrice > 0) || !(riskPerShare > 0)) return null;

  const capital = envNumber("CAPITAL", 100_000);
  const riskPct = envNumber("RISK_PER_TRADE_PCT", 1);
  const riskBudget = (capital * riskPct) / 100;
  const notional = (riskBudget / riskPerShare) * entryPrice;
  return Math.min(notional, capital);
}

/** Round-trip cost for a specific trade, including the flat DP charge. */
export function tradeCostPct(entryPrice: number, initialStop: number): number {
  return roundTripCostPct(positionNotional(entryPrice, initialStop) ?? undefined);
}

/**
 * Deduct a round-trip cost from a percentage return. Costs apply in both
 * directions and are never waived: a winner shrinks, a loser grows (more
 * negative), and a trade that ends flat at the entry price nets the cost as a
 * real loss. The old model floored small winners at zero, which silently
 * refunded the cost on exactly the marginal trades most sensitive to it.
 */
export function applyCosts(pnlPct: number, costPct: number = roundTripCostPct()): number {
  if (!Number.isFinite(pnlPct)) return pnlPct;
  return pnlPct - costPct;
}

/** One-line description of the active cost assumptions, for reports. */
export function describeCosts(): string {
  const model = costModel();
  const flat = Number(process.env["SWINGBRO_COST_PCT"]);
  if (Number.isFinite(flat) && flat >= 0 && flat < 10) {
    return `flat ${flat.toFixed(3)}% round trip (SWINGBRO_COST_PCT override)`;
  }
  return (
    `realistic delivery: ${roundTripCostPct().toFixed(3)}% variable ` +
    `+ ₹${model.dpCharge.toFixed(2)} DP/sell ` +
    `(STT ${model.sttPct}%/side, slippage ${model.slippagePct}%/side)`
  );
}
