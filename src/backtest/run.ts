import type { Candle } from "../engine/signals.js";
import type { TrackedTrade } from "../tracker/trades.js";
import { buildScorecard, type Scorecard } from "../analytics/scorecard.js";
import { simulateSymbol, type BacktestTrade } from "./simulate.js";

export interface BacktestInstrument {
  symbol: string;
  token: number;
}

export interface BacktestOptions {
  instruments: BacktestInstrument[];
  /** Loads daily history for one instrument. Injected so the runner is testable. */
  load: (symbol: string, token: number) => Promise<Candle[]>;
  entry?: "nextOpen" | "close";
  warmup?: number;
  maxHoldBars?: number;
  breakevenAtR?: number;
  onProgress?: (done: number, total: number, symbol: string) => void;
}

export interface DataWarning {
  symbol: string;
  date: number;
  gapPct: number;
}

export interface BacktestReport {
  generatedAt: string;
  entry: "nextOpen" | "close";
  warmup: number;
  breakevenAtR: number;
  symbols: number;
  failed: number;
  trades: number;
  scorecard: Scorecard;
  /** Suspected unadjusted corporate actions: an opening gap > 40%. */
  dataWarnings: DataWarning[];
}

/**
 * A single-day open gap far larger than any real move usually means an
 * unadjusted split/bonus. Kite normally adjusts these, so a cluster here is a
 * signal to check the data source rather than trust the backtest.
 */
function checkGaps(symbol: string, candles: Candle[], threshold = 0.4): DataWarning[] {
  const out: DataWarning[] = [];
  for (let i = 1; i < candles.length; i++) {
    const prev = candles[i - 1].close;
    const open = candles[i].open;
    if (prev > 0) {
      const gap = Math.abs(open - prev) / prev;
      if (gap > threshold) {
        out.push({ symbol, date: candles[i].date, gapPct: Math.round(gap * 1000) / 10 });
      }
    }
  }
  return out.slice(0, 3);
}

/** Adapt a simulated trade to the shape the scorecard consumes. */
function toTracked(bt: BacktestTrade): TrackedTrade {
  return {
    id: `${bt.symbol}:${bt.direction}:${bt.entryDate}`,
    symbol: bt.symbol,
    direction: bt.direction,
    entryPrice: bt.entryPrice,
    entryAt: new Date(bt.entryDate).toISOString(),
    targetPrice: bt.targetPrice,
    stopLoss: bt.stopLoss,
    durationDays: bt.durationDays,
    expectedBy: new Date(bt.exitDate).toISOString(),
    engines: bt.engines,
    agreeCount: bt.engines.length,
    totalEngines: bt.engines.length,
    confidence: bt.confidence,
    status: bt.outcome,
    lastPrice: bt.exitPrice,
    lastPriceAt: new Date(bt.exitDate).toISOString(),
    pnlPct: bt.pnlPct,
    closedAt: new Date(bt.exitDate).toISOString(),
  };
}

export async function runBacktest(opts: BacktestOptions): Promise<BacktestReport> {
  const warmup = opts.warmup ?? 60;
  const entry = opts.entry ?? "nextOpen";

  const trades: BacktestTrade[] = [];
  const dataWarnings: DataWarning[] = [];
  let failed = 0;

  for (let i = 0; i < opts.instruments.length; i++) {
    const { symbol, token } = opts.instruments[i];
    try {
      const candles = await opts.load(symbol, token);
      dataWarnings.push(...checkGaps(symbol, candles));
      if (candles.length >= warmup + 5) {
        trades.push(
          ...simulateSymbol(symbol, candles, {
            warmup,
            entry,
            maxHoldBars: opts.maxHoldBars,
            breakevenAtR: opts.breakevenAtR,
          })
        );
      } else {
        failed++;
      }
    } catch {
      failed++;
    }
    opts.onProgress?.(i + 1, opts.instruments.length, symbol);
  }

  return {
    generatedAt: new Date().toISOString(),
    entry,
    warmup,
    breakevenAtR: opts.breakevenAtR ?? 0,
    symbols: opts.instruments.length - failed,
    failed,
    trades: trades.length,
    scorecard: buildScorecard(trades.map(toTracked)),
    dataWarnings: dataWarnings.slice(0, 20),
  };
}
