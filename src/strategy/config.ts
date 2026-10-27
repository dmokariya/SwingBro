import type { Candidate } from "../engine/signals.js";
import { ENGINE_WEIGHTS, type EngineName, type EngineWeights } from "../engine/signals.js";
import { dataFile, readJson } from "../storage.js";

/**
 * A strategy is the full, reproducible description of how signals become
 * trades. Everything a research run varies lives here, so an experiment can be
 * named, saved and replayed. Defaults reproduce the pre-research behaviour.
 */
export interface StrategyConfig {
  name: string;
  /** Weight per engine; 0 disables it. */
  engines: Record<EngineName, number>;
  /** Multiplies the entry-to-stop distance. */
  stopMultiple: number;
  /** Multiplies the entry-to-target distance. */
  targetMultiple: number;
  /** Hard ceiling on target distance, as a % of entry (keeps R:R sane). */
  maxTargetPct: number;
  /** Keep at most N signals per market date (0 = no cap). */
  topNPerDay: number;
  /** Drop signals scoring below this (0 = no floor). */
  minScore: number;
  /** Drop candidates whose resolved confidence is below this ("high"/"medium"/"low"/"off"). */
  minConfidence: "high" | "medium" | "low" | "off";
  /** Hard cap on simultaneously open positions in the backtest (0 = no cap). */
  maxConcurrentPositions: number;
  regimeGate: boolean;
  minTurnover: number;
  breakevenAtR: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  name: "default",
  engines: { ...ENGINE_WEIGHTS },
  stopMultiple: 1,
  targetMultiple: 1,
  maxTargetPct: 15,
  topNPerDay: 0,
  minScore: 0,
  minConfidence: "off",
  maxConcurrentPositions: 0,
  regimeGate: true,
  minTurnover: 2e7,
  breakevenAtR: 0,
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Rescale a candidate's target and stop around its entry price. The multiples
 * are direction-agnostic because they scale signed distances.
 */
export function applyMultiples(
  c: Candidate,
  config: StrategyConfig
): { targetPrice: number; stopLoss: number } {
  const entry = c.currentPrice;
  const stopDist = entry - c.stopLoss;

  // Scale the reward, then cap it. Without a cap, engines that use a multiple
  // of the recent range (huge on volatile names) produce 30%+ targets and
  // reward:risk of 20x+, which is unrealistic and distorts ranking.
  let targetDist = (c.targetPrice - entry) * config.targetMultiple;
  const maxDist = (Math.abs(entry) * (config.maxTargetPct ?? 15)) / 100;
  if (maxDist > 0 && Math.abs(targetDist) > maxDist) {
    targetDist = Math.sign(targetDist) * maxDist;
  }

  return {
    stopLoss: round2(entry - stopDist * config.stopMultiple),
    targetPrice: round2(entry + targetDist),
  };
}

export type Grid = Partial<{
  stopMultiple: number[];
  targetMultiple: number[];
  topNPerDay: number[];
  minScore: number[];
  breakevenAtR: number[];
  engines: EngineWeights[];
}>;

/** Stable identity for a config, used to drop duplicate expansions and detect drift. */
export function strategyFingerprint(c: StrategyConfig): string {
  return JSON.stringify({
    engines: Object.keys(c.engines)
      .sort()
      .map((k) => [k, c.engines[k as EngineName]]),
    stopMultiple: c.stopMultiple,
    targetMultiple: c.targetMultiple,
    maxTargetPct: c.maxTargetPct,
    topNPerDay: c.topNPerDay,
    minScore: c.minScore,
    // Research artefacts saved before these fields existed omit them; compare
    // against the same defaults loadStrategyConfig() would apply.
    minConfidence: c.minConfidence ?? DEFAULT_CONFIG.minConfidence,
    maxConcurrentPositions: c.maxConcurrentPositions ?? DEFAULT_CONFIG.maxConcurrentPositions,
    regimeGate: c.regimeGate,
    minTurnover: c.minTurnover,
    breakevenAtR: c.breakevenAtR,
  });
}

/**
 * Cartesian product of the supplied axes; unspecified axes keep the base.
 * Identical expansions are dropped: an engines variant of `{}` (the full book)
 * or a stopMultiple value equal to the base's produced a second config that
 * ran the exact same strategy under a different name, doubling the sweep's
 * multiple-comparison count for zero new information.
 */
export function expandGrid(base: StrategyConfig, grid: Grid): StrategyConfig[] {
  const axes: { key: keyof StrategyConfig; values: unknown[] }[] = [];
  for (const key of Object.keys(grid) as (keyof Grid)[]) {
    const values = grid[key];
    if (values && values.length) axes.push({ key: key as keyof StrategyConfig, values });
  }

  let configs: StrategyConfig[] = [{ ...base }];
  for (const axis of axes) {
    const next: StrategyConfig[] = [];
    for (const c of configs) {
      for (const value of axis.values) {
        const variant: StrategyConfig = { ...c, [axis.key]: value } as StrategyConfig;
        if (axis.key === "engines") {
          variant.engines = { ...base.engines, ...(value as EngineWeights) } as Record<
            EngineName,
            number
          >;
        }
        next.push(variant);
      }
    }
    configs = next;
  }

  const seen = new Set<string>();
  const unique: StrategyConfig[] = [];
  for (const c of configs) {
    const key = strategyFingerprint(c);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(c);
  }

  return unique.map((c, i) => ({ ...c, name: `${base.name}#${i}` }));
}

/** Load `~/.swingbro/strategy.json` over the defaults, if present. */
export function loadStrategyConfig(): StrategyConfig {
  const saved = readJson<Partial<StrategyConfig> | null>(dataFile("strategy.json"), null);
  if (!saved) return DEFAULT_CONFIG;
  return {
    ...DEFAULT_CONFIG,
    ...saved,
    engines: { ...DEFAULT_CONFIG.engines, ...(saved.engines ?? {}) },
  };
}
