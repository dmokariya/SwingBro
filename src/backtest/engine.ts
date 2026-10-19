import type { Candle, Candidate, EngineWeights } from "../engine/signals.js";
import { detectSignal, MIN_CANDLES } from "../engine/signals.js";
import { applyMultiples, type StrategyConfig } from "../strategy/config.js";
import { scoreCandidate } from "../strategy/score.js";
import { simulateEntry, type BacktestTrade, type EntryOptions } from "./simulate.js";

/** Signal detector, injectable for tests. */
export type SignalFn = (candles: Candle[], weights: EngineWeights) => Candidate | null;

export interface RunOptions extends EntryOptions {
  signalFn?: SignalFn;
}

export interface Dataset {
  symbol: string;
  candles: Candle[];
}

/** A candidate detected at a bar, before any strategy shaping. */
export interface RawSignal {
  symbol: string;
  index: number;
  date: number;
  candidate: Candidate;
  turnover: number;
}

/** A raw signal after the strategy's multipliers and score are applied. */
export interface Signal extends RawSignal {
  score: number;
}

const WARMUP = MIN_CANDLES;

function turnoverAt(candles: Candle[], index: number): number {
  const start = Math.max(0, index - 19);
  let sum = 0;
  for (let i = start; i <= index; i++) sum += candles[i].close * candles[i].volume;
  return sum / (index - start + 1);
}

/**
 * Detect signals once per engine-weight configuration. This is the expensive
 * step (an indicator pass per bar per symbol), so research runs cache it and
 * vary only the cheap downstream axes (stops, targets, selectivity).
 */
export function generateRawSignals(
  dataset: Dataset[],
  weights: EngineWeights,
  warmup = WARMUP,
  signalFn: SignalFn = detectSignal
): RawSignal[] {
  const out: RawSignal[] = [];
  for (const { symbol, candles } of dataset) {
    for (let i = warmup; i < candles.length - 1; i++) {
      const candidate = signalFn(candles.slice(0, i + 1), weights);
      if (!candidate) continue;
      if (candidate.finalSignal !== "BUY" && candidate.finalSignal !== "SELL") continue;
      out.push({ symbol, index: i, date: candles[i].date, candidate, turnover: turnoverAt(candles, i) });
    }
  }
  return out;
}

/**
 * Regime per market date, computed from the dataset itself: for each session,
 * the share of symbols whose close is above their 50-day SMA, with the same
 * 0.6 / 0.4 thresholds the live scanner uses. Dates whose breadth is computed
 * from fewer than 10 symbols are treated as neutral rather than trusting a
 * two-name majority.
 */
export function computeRegimeByDate(dataset: Dataset[]): Map<number, "risk-on" | "neutral" | "risk-off"> {
  const above = new Map<number, number>();
  const total = new Map<number, number>();

  for (const { candles } of dataset) {
    let smaSum = 0;
    for (let i = 0; i < candles.length; i++) {
      smaSum += candles[i].close;
      if (i >= 50) smaSum -= candles[i - 50].close;
      if (i >= 49) {
        const date = candles[i].date;
        total.set(date, (total.get(date) ?? 0) + 1);
        if (candles[i].close > smaSum / 50) above.set(date, (above.get(date) ?? 0) + 1);
      }
    }
  }

  const regime = new Map<number, "risk-on" | "neutral" | "risk-off">();
  for (const [date, n] of total) {
    if (n < 10) {
      regime.set(date, "neutral");
      continue;
    }
    const breadth = (above.get(date) ?? 0) / n;
    regime.set(date, breadth >= 0.6 ? "risk-on" : breadth >= 0.4 ? "neutral" : "risk-off");
  }
  return regime;
}

const CONF_RANK: Record<string, number> = { high: 3, medium: 2, low: 1 };

/**
 * Apply multipliers, score floor, confidence floor, liquidity floor and the
 * regime gate.
 *
 * The regime gate mirrors the live scanner: BUY signals are dropped while the
 * market's breadth says risk-off. Before this existed, `--no-regime` was a
 * no-op and backtest numbers silently included longs the live system would
 * never take.
 *
 * The per-day top-N cap is deliberately NOT applied here: it is enforced
 * during simulation (see simulatePortfolio) so that a signal skipped because
 * its symbol was already busy is replaced by the next-best signal of the same
 * day. Pre-capping before the busy check silently shrank the book.
 */
export function applyConfig(
  raw: RawSignal[],
  config: StrategyConfig,
  regimeByDate?: Map<number, "risk-on" | "neutral" | "risk-off">
): Signal[] {
  const minConf = config.minConfidence === "off" ? 0 : CONF_RANK[config.minConfidence] ?? 0;
  const scored: Signal[] = [];

  for (const r of raw) {
    if (r.turnover < config.minTurnover) continue;

    if (config.regimeGate && regimeByDate?.get(r.date) === "risk-off" && r.candidate.finalSignal === "BUY") {
      continue;
    }

    const adjusted = applyMultiples(r.candidate, config);
    const candidate: Candidate = { ...r.candidate, ...adjusted, turnover: r.turnover };
    const score = scoreCandidate(candidate, config);
    if (score < config.minScore) continue;
    if (minConf > 0 && (CONF_RANK[candidate.confidence] ?? 0) < minConf) continue;

    scored.push({ ...r, candidate, score });
  }

  return scored;
}

export interface PortfolioOptions extends EntryOptions {
  /** Cap on simultaneously open positions (0 = no cap). */
  maxConcurrentPositions?: number;
  /**
   * Per-day cap applied during simulation rather than before it, so signals
   * that lose to an already-open position are replaced by the next-best signal
   * of the same day instead of silently shrinking the day's book.
   */
  topNPerDay?: number;
}

/**
 * Walk selected signals chronologically, one trade per symbol at a time, with
 * an optional portfolio-wide concurrency cap. When a per-day cap is supplied
 * here, it counts TAKEN trades — a signal skipped because its symbol is busy
 * or the book is full no longer consumes a slot that a lower-scored signal
 * could have filled.
 */
export function simulatePortfolio(
  dataset: Dataset[],
  signals: Signal[],
  opts: PortfolioOptions
): BacktestTrade[] {
  const candlesBySymbol = new Map(dataset.map((d) => [d.symbol, d.candles]));
  const sorted = [...signals].sort((a, b) => a.date - b.date || b.score - a.score);
  const busyUntil = new Map<string, number>();
  const openUntil: number[] = [];
  const maxOpen = Math.max(0, opts.maxConcurrentPositions ?? 0);
  const topN = Math.max(0, opts.topNPerDay ?? 0);
  const tradesByDate = new Map<number, number>();
  const trades: BacktestTrade[] = [];

  for (const s of sorted) {
    const candles = candlesBySymbol.get(s.symbol);
    if (!candles) continue;
    if (s.index <= (busyUntil.get(s.symbol) ?? -1)) continue;

    if (topN > 0 && (tradesByDate.get(s.date) ?? 0) >= topN) continue;

    // Drop positions that have already exited by this signal's date.
    while (openUntil.length && openUntil[0] <= s.date) openUntil.shift();
    if (maxOpen > 0 && openUntil.length >= maxOpen) continue;

    const trade = simulateEntry(s.symbol, candles, s.index, s.candidate, opts);
    if (!trade) continue;
    trades.push(trade);
    busyUntil.set(s.symbol, trade.exitIndex);
    openUntil.push(trade.exitDate);
    openUntil.sort((a, b) => a - b);
    if (topN > 0) tradesByDate.set(s.date, (tradesByDate.get(s.date) ?? 0) + 1);
  }

  return trades;
}

export interface ConfigResult {
  config: StrategyConfig;
  trades: BacktestTrade[];
}

/**
 * Run several configs over one dataset, reusing cached raw signals whenever the
 * engine weights are unchanged. This is what makes a parameter sweep cheap:
 * only the first config of each engine variant pays the detection cost.
 */
export function runConfigs(
  dataset: Dataset[],
  configs: StrategyConfig[],
  opts: RunOptions
): ConfigResult[] {
  const cache = new Map<string, RawSignal[]>();
  const regimeByDate = computeRegimeByDate(dataset);
  const results: ConfigResult[] = [];

  for (const config of configs) {
    const key = JSON.stringify(config.engines);
    let raw = cache.get(key);
    if (!raw) {
      raw = generateRawSignals(dataset, config.engines, WARMUP, opts.signalFn);
      cache.set(key, raw);
    }
    const trades = simulatePortfolio(dataset, applyConfig(raw, config, regimeByDate), {
      ...opts,
      breakevenAtR: config.breakevenAtR,
      maxConcurrentPositions: config.maxConcurrentPositions,
      topNPerDay: config.topNPerDay,
    });
    results.push({ config, trades });
  }

  return results;
}
