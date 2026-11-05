import type { Candle, Candidate } from "../engine/signals.js";
import { detectSignal } from "../engine/signals.js";
import type { Direction } from "../tracker/trades.js";
import { touchOutcome } from "../tracker/levels.js";
import { applyCosts, tradeCostPct } from "../costs.js";

export type Outcome = "target_hit" | "stop_hit" | "expired";

export interface BacktestTrade {
  symbol: string;
  direction: Direction;
  entryIndex: number;
  exitIndex: number;
  entryDate: number;
  entryPrice: number;
  targetPrice: number;
  stopLoss: number;
  /** The stop as first proposed; preserved when breakeven ratchets stopLoss. */
  initialStopLoss: number;
  durationDays: number;
  confidence: string;
  engines: string[];
  outcome: Outcome;
  exitDate: number;
  exitPrice: number;
  /** Net of the round-trip cost model; both sides of the ledger agree. */
  pnlPct: number;
  /** Gross of costs, for comparing against old cost-free numbers. */
  pnlPctGross: number;
  rMultiple: number;
  barsHeld: number;
}

export interface EntryOptions {
  /** Enter at the signal bar's close, or the next bar's open (default). */
  entry?: "nextOpen" | "close";
  /** Hard cap on holding length, regardless of the signal's suggested duration. */
  maxHoldBars?: number;
  /** Move the stop to entry once the trade reaches this R (0 disables). */
  breakevenAtR?: number;
}

export interface SimulateOptions extends EntryOptions {
  /** Bars of history required before the first signal is evaluated. */
  warmup?: number;
  /** Injectable signal source; defaults to the real detectSignal. Used by tests. */
  signalFn?: (candles: Candle[]) => Candidate | null;
}

/**
 * Simulate a single trade from a signal at `signalIndex` forward.
 *
 * Mirrors production: the same touchOutcome() decides intrabar stop/target
 * hits, entries default to the next bar's open, and R is measured against the
 * risk taken at entry even when the stop is later ratcheted to breakeven.
 */
export function simulateEntry(
  symbol: string,
  candles: Candle[],
  signalIndex: number,
  candidate: Candidate,
  opts: EntryOptions = {}
): BacktestTrade | null {
  const entryMode = opts.entry ?? "nextOpen";
  const maxHold = opts.maxHoldBars ?? 15;

  const entryIndex = entryMode === "nextOpen" ? signalIndex + 1 : signalIndex;
  if (entryIndex >= candles.length) return null;

  const entryPrice =
    entryMode === "nextOpen" ? candles[entryIndex].open : candles[entryIndex].close;
  const direction = candidate.finalSignal;
  if (direction !== "BUY" && direction !== "SELL") return null;

  const target = candidate.targetPrice;
  const initialStop = candidate.stopLoss;
  const initialRisk = Math.abs(entryPrice - initialStop);
  let stop = initialStop;
  const beR = opts.breakevenAtR ?? 0;

  if (!(entryPrice > 0) || !(target > 0) || !(initialStop > 0)) return null;

  const horizon = Math.max(1, Math.min(maxHold, candidate.durationDays || 3));

  // With a next-open fill, the entry bar itself is still ahead of us and can
  // hit a level. With a close fill, that bar's range is already behind the
  // fill, so the walk starts on the following bar.
  const walkStart = entryMode === "nextOpen" ? entryIndex : entryIndex + 1;
  if (walkStart >= candles.length) return null;

  let exitIndex = -1;
  let outcome: Outcome = "expired";
  let exitPrice = 0;

  // Gap handling on the fill bar itself. A next-open fill can open beyond the
  // stop or the target; treating that as a normal touch books a gap-through-
  // stop as a +1R win because Math.abs(entry - stop) is symmetric. Price the
  // gap honestly instead:
  //   - open beyond the stop   -> for a BUY the open is below the stop, so the
  //     entry already sits under it; naive touch logic would exit at the stop
  //     and book a phantom win. Exit at the open instead (flat), which is the
  //     price a real account transacts at.
  //   - open beyond the target -> the entry (the open) already sits past the
  //     target, so there is no profitable target to book. Exit at the open you
  //     actually transacted at (pnl 0); booking the target here would invent a
  //     loss, since target <= entry for a BUY and target >= entry for a SELL.
  // A close-mode fill has no opening gap to price — its bar is already done.
  const fillBar = candles[entryIndex];
  const stopAlreadyCrossed =
    entryMode === "nextOpen" &&
    (direction === "BUY" ? fillBar.open <= initialStop : fillBar.open >= initialStop);
  const targetAlreadyCrossed =
    entryMode === "nextOpen" &&
    (direction === "BUY" ? fillBar.open >= target : fillBar.open <= target);
  if (stopAlreadyCrossed) {
    exitIndex = entryIndex;
    outcome = "stop_hit";
    exitPrice = fillBar.open;
  } else if (targetAlreadyCrossed) {
    exitIndex = entryIndex;
    outcome = "target_hit";
    exitPrice = fillBar.open;
  }

  for (
    let j = walkStart;
    exitIndex === -1 && j < candles.length && j < walkStart + horizon;
    j++
  ) {
    const hit = touchOutcome(direction, stop, target, candles[j]);
    if (hit) {
      exitIndex = j;
      outcome = hit;
      exitPrice = hit === "target_hit" ? target : stop;
      break;
    }

    // Ratchet the stop to entry once the favourable excursion reaches beR.
    if (beR > 0 && initialRisk > 0 && stop !== entryPrice) {
      const trigger =
        direction === "BUY"
          ? entryPrice + beR * initialRisk
          : entryPrice - beR * initialRisk;
      const reached =
        direction === "BUY" ? candles[j].high >= trigger : candles[j].low <= trigger;
      if (reached) stop = entryPrice;
    }
  }

  if (exitIndex === -1) {
    exitIndex = Math.min(candles.length - 1, walkStart + horizon - 1);
    exitPrice = candles[exitIndex].close;
    outcome = "expired";
  }

  const pnlPctGross =
    direction === "BUY"
      ? ((exitPrice - entryPrice) / entryPrice) * 100
      : ((entryPrice - exitPrice) / entryPrice) * 100;
  const pnlPct = applyCosts(pnlPctGross, tradeCostPct(entryPrice, initialStop));
  const rMultiple = initialRisk > 0 ? pnlPct / ((initialRisk / entryPrice) * 100) : 0;

  return {
    symbol,
    direction,
    entryIndex,
    exitIndex,
    entryDate: candles[entryIndex].date,
    entryPrice,
    targetPrice: target,
    stopLoss: stop,
    initialStopLoss: initialStop,
    durationDays: candidate.durationDays,
    confidence: candidate.confidence,
    engines: candidate.signals
      .filter((s) => s.signal === direction)
      .map((s) => s.engine),
    outcome,
    exitDate: candles[exitIndex].date,
    exitPrice,
    pnlPct,
    pnlPctGross,
    rMultiple,
    barsHeld: exitIndex - walkStart + 1,
  };
}

/**
 * Replay over a single symbol's bars, taking every signal (no cross-sectional
 * cap). Kept for tests and simple per-symbol runs; the portfolio backtest uses
 * the cross-sectional engine instead.
 */
export function simulateSymbol(
  symbol: string,
  candles: Candle[],
  opts: SimulateOptions = {}
): BacktestTrade[] {
  const warmup = opts.warmup ?? 60;
  const signalFn = opts.signalFn ?? detectSignal;
  const trades: BacktestTrade[] = [];

  let i = warmup;
  while (i < candles.length - 1) {
    const candidate = signalFn(candles.slice(0, i + 1));
    if (!candidate || (candidate.finalSignal !== "BUY" && candidate.finalSignal !== "SELL")) {
      i++;
      continue;
    }
    const trade = simulateEntry(symbol, candles, i, candidate, opts);
    if (!trade) break;
    trades.push(trade);
    // No overlapping positions on the same symbol.
    i = Math.max(i + 1, trade.exitIndex + 1);
  }

  return trades;
}
