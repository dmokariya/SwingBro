import type { Candle, Candidate, EngineWeights } from "../engine/signals.js";
import { detectSignal } from "../engine/signals.js";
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

const WARMUP = 60;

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

/** Apply multipliers, score floor, liquidity floor and the per-day top-N cap. */
export function applyConfig(raw: RawSignal[], config: StrategyConfig): Signal[] {
  const scored: Signal[] = [];
  for (const r of raw) {
    if (r.turnover < config.minTurnover) continue;

    const adjusted = applyMultiples(r.candidate, config);
    const candidate: Candidate = { ...r.candidate, ...adjusted, turnover: r.turnover };
    const score = scoreCandidate(candidate, config);
    if (score < config.minScore) continue;

    scored.push({ ...r, candidate, score });
  }

  if (!config.topNPerDay) return scored;

  const byDate = new Map<number, Signal[]>();
  for (const s of scored) {
    const list = byDate.get(s.date) ?? [];
    list.push(s);
    byDate.set(s.date, list);
  }

  const selected: Signal[] = [];
  for (const list of byDate.values()) {
    list.sort((a, b) => b.score - a.score);
    selected.push(...list.slice(0, config.topNPerDay));
  }
  return selected;
}

/**
 * Walk selected signals chronologically, skipping any for a symbol that is
 * still in an open position, so a symbol holds at most one trade at a time.
 */
export function simulatePortfolio(
  dataset: Dataset[],
  signals: Signal[],
  opts: EntryOptions
): BacktestTrade[] {
  const candlesBySymbol = new Map(dataset.map((d) => [d.symbol, d.candles]));
  const sorted = [...signals].sort((a, b) => a.date - b.date || a.index - b.index);
  const busyUntil = new Map<string, number>();
  const trades: BacktestTrade[] = [];

  for (const s of sorted) {
    const candles = candlesBySymbol.get(s.symbol);
    if (!candles) continue;
    if (s.index <= (busyUntil.get(s.symbol) ?? -1)) continue;

    const trade = simulateEntry(s.symbol, candles, s.index, s.candidate, opts);
    if (!trade) continue;
    trades.push(trade);
    busyUntil.set(s.symbol, trade.exitIndex);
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
  const results: ConfigResult[] = [];

  for (const config of configs) {
    const key = JSON.stringify(config.engines);
    let raw = cache.get(key);
    if (!raw) {
      raw = generateRawSignals(dataset, config.engines, WARMUP, opts.signalFn);
      cache.set(key, raw);
    }
    const trades = simulatePortfolio(dataset, applyConfig(raw, config), {
      ...opts,
      breakevenAtR: config.breakevenAtR,
    });
    results.push({ config, trades });
  }

  return results;
}
