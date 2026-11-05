import { computeBucket } from "../analytics/scorecard.js";
import { describeCosts } from "../costs.js";
import type { StrategyConfig } from "../strategy/config.js";
import { describeConfig } from "./research.js";
import { runConfigs, type Dataset, type RunOptions } from "./engine.js";
import { toTracked } from "./run.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_MS = 30.44 * DAY_MS;

export interface ForwardFilter {
  /** Keep only configs with this many engines carrying a positive weight. */
  engineCount?: number;
  stopMultiple?: number;
  targetMultiple?: number;
}

export interface ForwardPaperOptions {
  /** First date that counts as forward (paper) data; everything before is in-sample. */
  splitDate: Date;
  minForwardMonths?: number;
  minIsTrades?: number;
  topK?: number;
  filter?: ForwardFilter;
}

export interface ForwardRow {
  config: StrategyConfig;
  label: string;
  engineCount: number;
  isTrades: number;
  isExpectancyR: number | null;
  isCostR: number | null;
  forwardTrades: number;
  forwardWinRate: number | null;
  forwardExpectancyR: number | null;
  forwardCostR: number | null;
  forwardAvgPnlPct: number | null;
  forwardTotalR: number | null;
}

export interface ForwardPaperResult {
  generatedAt: string;
  from: string;
  to: string;
  forwardStart: string;
  forwardEnd: string;
  forwardMonths: number;
  minForwardMonths: number;
  minIsTrades: number;
  topK: number;
  filter: ForwardFilter;
  costs: string;
  /** Every evaluated config, for audit. */
  rows: ForwardRow[];
  /** Top-K configs chosen on in-sample expectancy only. */
  selected: ForwardRow[];
  note: string;
}

export function engineCount(config: StrategyConfig): number {
  return Object.values(config.engines).filter((w) => w > 0).length;
}

function datasetEnd(dataset: Dataset[]): number {
  let end = 0;
  for (const d of dataset) {
    const last = d.candles[d.candles.length - 1];
    if (last && last.date > end) end = last.date;
  }
  return end;
}

function datasetStart(dataset: Dataset[]): number {
  let start = Number.POSITIVE_INFINITY;
  for (const d of dataset) {
    const first = d.candles[0];
    if (first && first.date < start) start = first.date;
  }
  return Number.isFinite(start) ? start : 0;
}

function matchesFilter(config: StrategyConfig, filter: ForwardFilter): boolean {
  if (filter.engineCount !== undefined && engineCount(config) !== filter.engineCount) return false;
  if (filter.stopMultiple !== undefined && config.stopMultiple !== filter.stopMultiple) return false;
  if (filter.targetMultiple !== undefined && config.targetMultiple !== filter.targetMultiple) {
    return false;
  }
  return true;
}

/**
 * Forward paper-trade a set of configs.
 *
 * Selection is deliberately in-sample only: each config is ranked by what it
 * earned BEFORE `splitDate`, then the chosen top-K are scored on entries at or
 * after `splitDate` that they never saw. The forward window must span at least
 * `minForwardMonths` (6 by default) or the call throws — a two-week "forward"
 * test is noise, not validation.
 *
 * All trades are produced by the same simulator (next-open fills, intrabar
 * touches, realistic costs) as the live tracker; there is no separate paper
 * engine that could quietly disagree with production.
 */
export function forwardPaper(
  dataset: Dataset[],
  base: StrategyConfig,
  configs: StrategyConfig[],
  options: ForwardPaperOptions,
  runOpts: RunOptions = {}
): ForwardPaperResult {
  const split = options.splitDate.getTime();
  const start = datasetStart(dataset);
  const end = datasetEnd(dataset);
  const minForwardMonths = options.minForwardMonths ?? 6;
  const minIsTrades = options.minIsTrades ?? 30;
  const topK = Math.max(1, options.topK ?? 3);
  const filter = options.filter ?? {};

  if (!(split > start)) {
    throw new Error(
      `Forward start ${options.splitDate.toISOString().slice(0, 10)} must be after the ` +
        `dataset start ${new Date(start).toISOString().slice(0, 10)}.`
    );
  }

  const forwardMonths = (end - split) / MONTH_MS;
  if (forwardMonths < minForwardMonths) {
    throw new Error(
      `Forward window is ${forwardMonths.toFixed(1)} months ` +
        `(${options.splitDate.toISOString().slice(0, 10)}..${new Date(end)
          .toISOString()
          .slice(0, 10)}); need at least ${minForwardMonths}.`
    );
  }

  const results = runConfigs(dataset, configs, runOpts);
  const rows: ForwardRow[] = results.map((r) => {
    const is = r.trades.filter((t) => t.entryDate < split);
    const forward = r.trades.filter((t) => t.entryDate >= split);
    const isB = computeBucket("is", is.map(toTracked));
    const fB = computeBucket("forward", forward.map(toTracked));
    return {
      config: r.config,
      label: describeConfig(r.config),
      engineCount: engineCount(r.config),
      isTrades: is.length,
      isExpectancyR: isB.expectancyR,
      isCostR: isB.costR,
      forwardTrades: forward.length,
      forwardWinRate: fB.winRate,
      forwardExpectancyR: fB.expectancyR,
      forwardCostR: fB.costR,
      forwardAvgPnlPct: fB.avgPnlPct,
      forwardTotalR: fB.totalR,
    };
  });

  const matching = rows.filter((r) => matchesFilter(r.config, filter));
  const ranked = matching
    .filter((r) => r.isTrades >= minIsTrades)
    .sort((a, b) => (b.isExpectancyR ?? -Infinity) - (a.isExpectancyR ?? -Infinity));
  const selected = ranked.slice(0, topK);

  const note = selected.length
    ? `Selected top ${selected.length} of ${matching.length} matching configs on in-sample expectancy; ` +
      `forward results are a held-out check, not a ranking input.`
    : `No config matched the filter with >=${minIsTrades} in-sample trades. ` +
      `Loosen --min-is-trades or the --plan-* filters.`;

  return {
    generatedAt: new Date().toISOString(),
    from: new Date(start).toISOString(),
    to: new Date(end).toISOString(),
    forwardStart: options.splitDate.toISOString(),
    forwardEnd: new Date(end).toISOString(),
    forwardMonths,
    minForwardMonths,
    minIsTrades,
    topK,
    filter,
    costs: describeCosts(),
    rows,
    selected,
    note,
  };
}

function r(n: number | null): string {
  return n === null ? " n/a" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}R`;
}

function pct(n: number | null): string {
  return n === null ? "  n/a" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
}

export function formatForwardPaper(result: ForwardPaperResult): string {
  const header = [
    "config".padEnd(18),
    "shape".padEnd(20),
    "IS n".padStart(6),
    "IS expR".padStart(9),
    "IS cost".padStart(8),
    "FWD n".padStart(6),
    "FWD win%".padStart(9),
    "FWD expR".padStart(9),
    "FWD cost".padStart(9),
    "FWD avgPnl".padStart(10),
    "FWD totR".padStart(9),
  ].join(" ");

  const row = (rw: ForwardRow, selectedName?: string): string => {
    const mark = rw.config.name === selectedName ? "  <== forward" : "";
    const wr = rw.forwardWinRate == null ? " n/a" : `${rw.forwardWinRate.toFixed(0)}%`;
    return (
      [
        rw.config.name.padEnd(18),
        rw.label.padEnd(20),
        String(rw.isTrades).padStart(6),
        r(rw.isExpectancyR).padStart(9),
        r(rw.isCostR).padStart(8),
        String(rw.forwardTrades).padStart(6),
        wr.padStart(9),
        r(rw.forwardExpectancyR).padStart(9),
        r(rw.forwardCostR).padStart(9),
        pct(rw.forwardAvgPnlPct).padStart(10),
        r(rw.forwardTotalR).padStart(9),
      ].join(" ") + mark
    );
  };

  const selectedNames = new Set(result.selected.map((s) => s.config.name));
  const matchingRows = result.rows.filter((rw) => matchesFilter(rw.config, result.filter));
  const lines = [
    `FORWARD PAPER  ${result.forwardStart.slice(0, 10)}..${result.forwardEnd.slice(0, 10)} ` +
      `(${result.forwardMonths.toFixed(1)} months, min ${result.minForwardMonths})`,
    `costs: ${result.costs}`,
    `filter: ${JSON.stringify(result.filter)}  minIStrades=${result.minIsTrades}  topK=${result.topK}`,
    "",
    "ALL MATCHING CONFIGS (ranked by in-sample expectancy)",
    header,
    ...[...matchingRows]
      .sort((a, b) => (b.isExpectancyR ?? -Infinity) - (a.isExpectancyR ?? -Infinity))
      .map((rw) => row(rw, selectedNames.has(rw.config.name) ? rw.config.name : undefined)),
    "",
    "SELECTED FOR FORWARD PAPER",
    header,
    ...result.selected.map((rw) => row(rw, rw.config.name)),
    "",
    result.note,
  ];

  return lines.join("\n");
}
