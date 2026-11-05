import { computeBucket } from "../analytics/scorecard.js";
import { expandGrid, type Grid, type StrategyConfig } from "../strategy/config.js";
import { runConfigs, type ConfigResult, type Dataset, type RunOptions } from "./engine.js";
import { toTracked } from "./run.js";

export interface SweepRow {
  config: StrategyConfig;
  trades: number;
  resolved: number;
  winRate: number | null;
  avgPnlPct: number | null;
  expectancyR: number | null;
  grossExpectancyR: number | null;
  costR: number | null;
  totalR: number | null;
}

function rowFor(config: StrategyConfig, trades: ConfigResult["trades"]): SweepRow {
  const b = computeBucket("all", trades.map(toTracked));
  return {
    config,
    trades: b.trades,
    resolved: b.resolved,
    winRate: b.winRate,
    avgPnlPct: b.avgPnlPct,
    expectancyR: b.expectancyR,
    grossExpectancyR: b.grossExpectancyR,
    costR: b.costR,
    totalR: b.totalR,
  };
}

const byExpectancy = (a: SweepRow, b: SweepRow) =>
  (b.expectancyR ?? -Infinity) - (a.expectancyR ?? -Infinity);

/** Run a grid of configs and rank them by expectancy over the full dataset. */
export function sweep(
  dataset: Dataset[],
  base: StrategyConfig,
  grid: Grid,
  opts: RunOptions
): { rows: SweepRow[]; results: ConfigResult[] } {
  const results = runConfigs(dataset, expandGrid(base, grid), opts);
  const rows = results.map((r) => rowFor(r.config, r.trades)).sort(byExpectancy);
  return { rows, results };
}

export interface WalkForwardRow {
  config: StrategyConfig;
  label: string;
  isTrades: number;
  isExpectancyR: number | null;
  /** Cost drag on the in-sample expectancy, in R. */
  isCostR: number | null;
  oosTrades: number;
  oosExpectancyR: number | null;
  oosWinRate: number | null;
  /** Cost drag on the out-of-sample expectancy, in R. */
  oosCostR: number | null;
  /**
   * Positive expectancy IN-SAMPLE with enough trades. Deliberately IS-only:
   * the previous definition required a positive OOS as well, which sounds
   * stricter but turns OOS into part of the selection criterion — every config
   * that happened to survive OOS got stamped "trusted" and the briefing then
   * picked the best of those BY OOS expectancy, reusing the holdout for ranking.
   * OOS is reported, never selected on.
   */
  trusted: boolean;
}

/** Human label for a config: engine count plus the shape axes. */
export function describeConfig(config: StrategyConfig): string {
  const on = Object.values(config.engines).filter((w) => w > 0).length;
  return `${on}eng  s${config.stopMultiple} t${config.targetMultiple} n${config.topNPerDay}`;
}

export interface WalkForwardResult {
  splitDate: string;
  minIsTrades: number;
  selectedConfig: StrategyConfig;
  rows: WalkForwardRow[];
  /** Rows eligible for selection, ranked by in-sample expectancy. */
  ranked: WalkForwardRow[];
}

/**
 * Walk-forward validation.
 *
 * Every config is run once over the whole history, then its trades are split by
 * entry date into in-sample and out-of-sample. The config is chosen purely on
 * in-sample expectancy and only then judged on data it never saw. Selecting on
 * in-sample and reporting out-of-sample is the whole point — ranking on the
 * full period would just be overfitting laundered as validation.
 */
export function walkForward(
  dataset: Dataset[],
  base: StrategyConfig,
  grid: Grid,
  splitDate: Date,
  opts: RunOptions,
  minIsTrades = 30
): WalkForwardResult {
  const split = splitDate.getTime();
  const results = runConfigs(dataset, expandGrid(base, grid), opts);

  const rows: WalkForwardRow[] = results.map((r) => {
    const isT = r.trades.filter((t) => t.entryDate <= split);
    const oosT = r.trades.filter((t) => t.entryDate > split);
    const isB = computeBucket("all", isT.map(toTracked));
    const oosB = computeBucket("all", oosT.map(toTracked));
    const trusted =
      isT.length >= minIsTrades && (isB.expectancyR ?? -Infinity) > 0;
    return {
      config: r.config,
      label: describeConfig(r.config),
      isTrades: isT.length,
      isExpectancyR: isB.expectancyR,
      isCostR: isB.costR,
      oosTrades: oosT.length,
      oosExpectancyR: oosB.expectancyR,
      oosWinRate: oosB.winRate,
      oosCostR: oosB.costR,
      trusted,
    };
  });

  const eligible = rows.filter((r) => r.isTrades >= minIsTrades);
  const pool = eligible.length ? eligible : rows;
  const ranked = [...pool].sort(
    (a, b) => (b.isExpectancyR ?? -Infinity) - (a.isExpectancyR ?? -Infinity)
  );

  return {
    splitDate: splitDate.toISOString(),
    minIsTrades,
    selectedConfig: ranked[0]?.config ?? base,
    rows,
    ranked,
  };
}
