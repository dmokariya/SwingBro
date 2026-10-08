import type { Direction } from "./trades.js";

export interface OHLC {
  high: number;
  low: number;
}

/**
 * Which level a single bar touches first, from the trade's perspective.
 *
 * Tested against the bar's high/low rather than its close, so an intrabar touch
 * counts. When one bar spans both levels the intrabar order is unknowable, so
 * the adverse level (the stop) is assumed to hit first — the conservative,
 * backtest-standard assumption.
 */
export function touchOutcome(
  direction: Direction,
  stopLoss: number,
  targetPrice: number,
  bar: OHLC
): "target_hit" | "stop_hit" | null {
  if (direction === "BUY") {
    if (bar.low <= stopLoss) return "stop_hit";
    if (bar.high >= targetPrice) return "target_hit";
  } else {
    if (bar.high >= stopLoss) return "stop_hit";
    if (bar.low <= targetPrice) return "target_hit";
  }
  return null;
}
