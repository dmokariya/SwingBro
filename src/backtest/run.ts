import type { Candle } from "../engine/signals.js";
import type { TrackedTrade } from "../tracker/trades.js";
import { buildScorecard, type Scorecard } from "../analytics/scorecard.js";
import { DEFAULT_CONFIG, type StrategyConfig } from "../strategy/config.js";
import { runConfigs, type Dataset, type ConfigResult } from "./engine.js";
import type { EntryOptions } from "./simulate.js";
import type { BacktestTrade } from "./simulate.js";

export interface BacktestInstrument {
  symbol: string;
  token: number;
}

export interface BacktestOptions extends EntryOptions {
  instruments: BacktestInstrument[];
  /** Loads daily history for one instrument. Injected so the runner is testable. */
  load: (symbol: string, token: number) => Promise<Candle[]>;
  config?: StrategyConfig;
  onProgress?: (done: number, total: number, symbol: string) => void;
}

export interface DataWarning {
  symbol: string;
  date: number;
  gapPct: number;
}

export interface BacktestReport {
  generatedAt: string;
  config: StrategyConfig;
  entry: "nextOpen" | "close";
  symbols: number;
  failed: number;
  trades: number;
  scorecard: Scorecard;
  /** Suspected unadjusted corporate actions: an opening gap > 40%. */
  dataWarnings: DataWarning[];
  /**
   * Honesty notes that must travel with the numbers. The universe is the
   * CURRENT Nifty 500 constituent list replayed over history, so companies
   * that were delisted (or never entered the index) are invisible — a classic
   * survivorship bias that inflates backtest returns.
   */
  notes: string[];
}

const MIN_CANDLES = 65;

/**
 * A single-day open gap far larger than any real move usually means an
 * unadjusted split/bonus. Kite normally adjusts these, so a cluster here is a
 * signal to check the data source rather than trust the backtest.
 */
export function checkGaps(symbol: string, candles: Candle[], threshold = 0.4): DataWarning[] {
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
export function toTracked(bt: BacktestTrade): TrackedTrade {
  return {
    id: `${bt.symbol}:${bt.direction}:${bt.entryDate}`,
    symbol: bt.symbol,
    direction: bt.direction,
    entryPrice: bt.entryPrice,
    entryAt: new Date(bt.entryDate).toISOString(),
    targetPrice: bt.targetPrice,
    stopLoss: bt.stopLoss,
    initialStopLoss: bt.initialStopLoss,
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
    pnlPctGross: bt.pnlPctGross,
    closedAt: new Date(bt.exitDate).toISOString(),
    barsHeld: bt.barsHeld,
  };
}

export async function loadDataset(
  instruments: BacktestInstrument[],
  load: (symbol: string, token: number) => Promise<Candle[]>,
  onProgress?: (done: number, total: number, symbol: string) => void
): Promise<{ dataset: Dataset[]; failed: number }> {
  const dataset: Dataset[] = [];
  let failed = 0;

  for (let i = 0; i < instruments.length; i++) {
    const { symbol, token } = instruments[i];
    try {
      const candles = await load(symbol, token);
      if (candles.length >= MIN_CANDLES) dataset.push({ symbol, candles });
      else failed++;
    } catch {
      failed++;
    }
    onProgress?.(i + 1, instruments.length, symbol);
  }

  return { dataset, failed };
}

export function reportFromResults(
  dataset: Dataset[],
  results: ConfigResult[],
  failed: number,
  entry: "nextOpen" | "close"
): BacktestReport {
  const trades = results.flatMap((r) => r.trades);
  const warnings = dataset.flatMap((d) => checkGaps(d.symbol, d.candles)).slice(0, 20);

  return {
    generatedAt: new Date().toISOString(),
    config: results[0]?.config ?? DEFAULT_CONFIG,
    entry,
    symbols: dataset.length,
    failed,
    trades: trades.length,
    scorecard: buildScorecard(trades.map(toTracked)),
    dataWarnings: warnings,
    notes: [
      "SURVIVORSHIP BIAS: the universe is the current Nifty 500 constituent list " +
        "replayed over history. Names delisted before today are absent, so this " +
        "sample is tilted toward winners.",
      "Costs: a realistic Indian equity delivery round trip (STT, exchange, " +
        "GST, SEBI, stamp, DP and slippage) is deducted from every trade. " +
        "SWINGBRO_COST_PCT still forces a flat override.",
    ],
  };
}

export async function runBacktest(opts: BacktestOptions): Promise<BacktestReport> {
  const { dataset, failed } = await loadDataset(opts.instruments, opts.load, opts.onProgress);
  const config = opts.config ?? DEFAULT_CONFIG;
  const entry = opts.entry ?? "nextOpen";
  const results = runConfigs(dataset, [config], {
    entry,
    maxHoldBars: opts.maxHoldBars,
    breakevenAtR: config.breakevenAtR,
  });
  return reportFromResults(dataset, results, failed, entry);
}
