// Trading costs: the strategy has never modelled them, which inflates every
// backtest number by the friction that a real account actually pays. We use a
// single flat round-trip percentage, applied identically in the backtest
// simulator and the live tracker, so both sides of the ledger agree on what a
// "win" is worth.
//
// The default (~0.4% round trip) is a deliberately rough blend of:
//   - brokerage (Zerodha delivery: ~0.05% or a flat ₹20/instrument per leg)
//   - STT + exchange txn + GST + SEBI + stamp (≈0.05-0.1% round trip)
//   - one tick of slippage per side (~0.05-0.1% for a mid-cap Nifty 500 name)
// It is NOT calibrated; it exists so results are never cost-free, and it can be
// overridden with SWINGBRO_COST_PCT for sensitivity runs.

export const DEFAULT_COST_PCT = 0.4;

/** Round-trip cost percentage, overridable via SWINGBRO_COST_PCT. */
export function roundTripCostPct(): number {
  const raw = Number(process.env["SWINGBRO_COST_PCT"]);
  if (Number.isFinite(raw) && raw >= 0 && raw < 10) return raw;
  return DEFAULT_COST_PCT;
}

/**
 * Deduct a round-trip cost from a percentage return. Costs apply in both
 * directions: winners shrink, losers grow (more negative). A positive return
 * smaller than the cost floors at zero so a breakeven trade is never reported
 * as a small loss purely from rounding.
 */
export function applyCosts(pnlPct: number, costPct: number = roundTripCostPct()): number {
  if (!Number.isFinite(pnlPct)) return pnlPct;
  // Subtract in percentage points. The earlier sign-symmetric form reduced the
  // magnitude on losers too, which made a losing trade look *better* after
  // costs — the opposite of what friction does.
  if (pnlPct >= 0) return Math.max(0, pnlPct - costPct);
  return pnlPct - costPct;
}
