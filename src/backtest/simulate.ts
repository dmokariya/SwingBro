import type { Candle, Candidate } from "../engine/signals.js";
import { detectSignal } from "../engine/signals.js";
import type { Direction } from "../tracker/trades.js";
import { touchOutcome } from "../tracker/levels.js";

export type Outcome = "target_hit" | "stop_hit" | "expired";

export interface BacktestTrade {
  symbol: string;
  direction: Direction;
  entryDate: number;
  entryPrice: number;
  targetPrice: number;
  stopLoss: number;
  durationDays: number;
  confidence: string;
  engines: string[];
  outcome: Outcome;
  exitDate: number;
  exitPrice: number;
  pnlPct: number;
  rMultiple: number;
  barsHeld: number;
}

export interface SimulateOptions {
  /** Bars of history required before the first signal is evaluated. */
  warmup?: number;
  /** Enter at the signal bar's close, or the next bar's open (default). */
  entry?: "nextOpen" | "close";
  /** Hard cap on holding length, regardless of the signal's suggested duration. */
  maxHoldBars?: number;
  /** Move the stop to entry once the trade reaches this R (0 disables). */
  breakevenAtR?: number;
  /** Injectable signal source; defaults to the real detectSignal. Used by tests. */
  signalFn?: (candles: Candle[]) => Candidate | null;
}

/**
 * Replay the live signal + exit logic over a single symbol's daily bars.
 *
 * Deliberately mirrors production: the same detectSignal() picks entries and
 * the same touchOutcome() decides whether the stop or target was hit intrabar.
 * Entries default to the next bar's open, which is the earliest a signal seen at
 * the close could realistically be filled, and positions do not overlap.
 */
export function simulateSymbol(
  symbol: string,
  candles: Candle[],
  opts: SimulateOptions = {}
): BacktestTrade[] {
  const warmup = opts.warmup ?? 60;
  const entryMode = opts.entry ?? "nextOpen";
  const maxHold = opts.maxHoldBars ?? 15;
  const signalFn = opts.signalFn ?? detectSignal;

  const trades: BacktestTrade[] = [];
  let i = warmup;

  while (i < candles.length - 1) {
    const candidate = signalFn(candles.slice(0, i + 1));
    if (!candidate || (candidate.finalSignal !== "BUY" && candidate.finalSignal !== "SELL")) {
      i++;
      continue;
    }

    const entryIndex = entryMode === "nextOpen" ? i + 1 : i;
    if (entryIndex >= candles.length) break;

    const entryPrice =
      entryMode === "nextOpen" ? candles[entryIndex].open : candles[entryIndex].close;
    const direction = candidate.finalSignal;
    const target = candidate.targetPrice;
    const initialStop = candidate.stopLoss;
    const initialRisk = Math.abs(entryPrice - initialStop);
    let stop = initialStop;
    const beR = opts.breakevenAtR ?? 0;

    if (!(entryPrice > 0) || !(target > 0) || !(initialStop > 0)) {
      i++;
      continue;
    }

    const horizon = Math.max(1, Math.min(maxHold, candidate.durationDays || 3));

    // With a next-open fill, the entry bar itself is still ahead of us and can
    // hit a level. With a close fill, that bar's range is already behind the
    // fill, so the walk starts on the following bar.
    const walkStart = entryMode === "nextOpen" ? entryIndex : entryIndex + 1;
    if (walkStart >= candles.length) break;

    let exitIndex = -1;
    let outcome: Outcome = "expired";
    let exitPrice = 0;

    for (let j = walkStart; j < candles.length && j < walkStart + horizon; j++) {
      const hit = touchOutcome(direction, stop, target, candles[j]);
      if (hit) {
        exitIndex = j;
        outcome = hit;
        exitPrice = hit === "target_hit" ? target : stop;
        break;
      }

      // Once the favourable excursion reaches beR, ratchet the stop to entry
      // for subsequent bars. The current bar was already checked above, so a
      // bar cannot both trigger the move and be stopped at the new level.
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

    const pnlPct =
      direction === "BUY"
        ? ((exitPrice - entryPrice) / entryPrice) * 100
        : ((entryPrice - exitPrice) / entryPrice) * 100;
    // R is always measured against the risk taken at entry, even if the stop
    // was later moved to breakeven.
    const rMultiple =
      initialRisk > 0 ? pnlPct / ((initialRisk / entryPrice) * 100) : 0;

    trades.push({
      symbol,
      direction,
      entryDate: candles[entryIndex].date,
      entryPrice,
      targetPrice: target,
      stopLoss: stop,
      durationDays: candidate.durationDays,
      confidence: candidate.confidence,
      engines: candidate.signals
        .filter((s) => s.signal === direction)
        .map((s) => s.engine),
      outcome,
      exitDate: candles[exitIndex].date,
      exitPrice,
      pnlPct,
      rMultiple,
      barsHeld: exitIndex - walkStart + 1,
    });

    // No overlapping positions on the same symbol.
    i = Math.max(i + 1, exitIndex + 1);
  }

  return trades;
}
