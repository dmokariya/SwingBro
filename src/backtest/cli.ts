import "../config.js";
import { NIFTY_500 } from "../engine/nifty500.js";
import { loadTokens } from "../auth/kite.js";
import { refreshFromSibling } from "../auth/sibling.js";
import { dataFile, writeJson } from "../storage.js";
import { expandGrid, loadStrategyConfig, type Grid, type StrategyConfig } from "../strategy/config.js";
import type { EngineWeights } from "../engine/signals.js";
import { loadDailyHistory } from "./fetch.js";
import { runConfigs } from "./engine.js";
import type { EntryOptions } from "./simulate.js";
import {
  loadDataset,
  reportFromResults,
  type BacktestInstrument,
} from "./run.js";
import { sweep, walkForward } from "./research.js";
import { formatForwardPaper, forwardPaper, type ForwardFilter } from "./forward.js";
import { formatReport, formatSweep, formatWalkForward } from "./report.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Engine variants to test: the full book, the book minus the engines that
// scored negative in early attribution, and the two structural engines alone.
const ENGINE_VARIANTS: EngineWeights[] = [
  {},
  { ANCHORED_VWAP: 0, RSI_REVERSAL: 0, BB_BREAKOUT: 0 },
  { ANCHORED_VWAP: 0, RSI_REVERSAL: 0, BB_BREAKOUT: 0, MACD_CROSS: 0 },
];

// Default grid for sweep / walk-forward. Kept coarse but spanning the axes that
// move expectancy most: which engines, how wide the stop, how far the target,
// how selective per day, and how deep into the book (topN) we reach.
const DEFAULT_GRID: Grid = {
  engines: ENGINE_VARIANTS,
  stopMultiple: [1, 1.5, 2],
  targetMultiple: [1, 1.5, 2],
  topNPerDay: [0, 5, 10],
};

/**
 * Deterministic pseudo-random sample of the universe, seeded per run.
 *
 * The old default took `NIFTY_500.slice(0, limit)` — the first 50 symbols in
 * alphabetical order, i.e. a chunk of A–C heavyweights with no statistical
 * relationship to the full list. A seeded shuffle makes the sample
 * reproducible across runs while actually resembling the universe.
 */
export function sampleInstruments(limit: number, seed = 42): BacktestInstrument[] {
  const shuffled = [...NIFTY_500];
  // mulberry32: tiny deterministic PRNG.
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, limit).map((i) => ({ symbol: i.symbol, token: i.token }));
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function applyOverrides(base: StrategyConfig): StrategyConfig {
  const config = { ...base, engines: { ...base.engines } };
  const stop = arg("stop");
  const target = arg("target");
  const topn = arg("topn");
  const minScore = arg("min-score");
  const breakeven = arg("breakeven-r");
  if (stop !== undefined) config.stopMultiple = Number(stop);
  if (target !== undefined) config.targetMultiple = Number(target);
  if (topn !== undefined) config.topNPerDay = Number(topn);
  if (minScore !== undefined) config.minScore = Number(minScore);
  if (breakeven !== undefined) config.breakevenAtR = Number(breakeven);
  if (flag("no-regime")) config.regimeGate = false;
  return config;
}

async function main() {
  refreshFromSibling();
  const tokens = loadTokens();
  if (!tokens?.access_token) {
    console.error("No Kite token available. Log in via the SwingBro UI, then retry.");
    process.exit(1);
  }

  const limit = Number(arg("limit")) || 50;
  const from = arg("from") ? new Date(arg("from") as string) : new Date(Date.now() - 2 * 365 * DAY_MS);
  const to = arg("to") ? new Date(arg("to") as string) : new Date();
  const entry = arg("entry") === "close" ? "close" : "nextOpen";
  const noCache = flag("no-cache");
  const offline = flag("offline");
  const cacheDays = Number(arg("cache-max-age-days"));
  const maxAgeMs = offline
    ? Number.POSITIVE_INFINITY
    : Number.isFinite(cacheDays) && cacheDays >= 0
    ? cacheDays * DAY_MS
    : undefined;

  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    console.error("Invalid --from/--to; expected YYYY-MM-DD.");
    process.exit(1);
  }

  const wanted = arg("symbols")?.split(",").map((s) => s.trim().toUpperCase());
  // An explicit --symbols list is respected as-is; the default sample is a
  // seeded shuffle of the whole universe, not the alphabetical head.
  const instruments: BacktestInstrument[] = wanted
    ? NIFTY_500.filter((i) => wanted.includes(i.symbol))
        .slice(0, limit)
        .map((i) => ({ symbol: i.symbol, token: i.token }))
    : sampleInstruments(limit, Number(arg("seed")) || 42);

  console.log(
    `Loading ${instruments.length} symbols ${from.toISOString().slice(0, 10)}..${to
      .toISOString()
      .slice(0, 10)} (entry=${entry})\n`
  );

  let last = 0;
  const load = async (symbol: string, token: number) => {
    const wait = Math.max(0, last + 340 - Date.now());
    if (wait) await sleep(wait);
    last = Date.now();
    return loadDailyHistory(tokens, token, from, to, { noCache, maxAgeMs });
  };

  const { dataset, failed } = await loadDataset(instruments, load, (done, total, symbol) => {
    if (done % 25 === 0 || done === total) console.log(`  loaded ${done}/${total} (${symbol})`);
  });

  const base = applyOverrides(loadStrategyConfig());
  const opts: EntryOptions = { entry };

  if (flag("forward")) {
    const sinceArg = arg("since");
    const since = sinceArg
      ? new Date(sinceArg)
      : new Date(to.getTime() - 180 * DAY_MS);
    if (Number.isNaN(since.getTime())) {
      console.error("Invalid --since; expected YYYY-MM-DD.");
      process.exit(1);
    }

    const planEngines = Number(arg("plan-engines"));
    const planStop = Number(arg("plan-stop"));
    const planTarget = Number(arg("plan-target"));
    const filter: ForwardFilter = {
      ...(Number.isFinite(planEngines) && planEngines > 0 ? { engineCount: planEngines } : {}),
      ...(Number.isFinite(planStop) ? { stopMultiple: planStop } : {}),
      ...(Number.isFinite(planTarget) ? { targetMultiple: planTarget } : {}),
    };
    const topNs = (arg("plan-topn") ?? "0,5,10")
      .split(",")
      .map((v) => Number(v.trim()))
      .filter((v) => Number.isFinite(v) && v >= 0);
    const configs = expandGrid(base, {
      stopMultiple: [Number.isFinite(planStop) ? planStop : 1],
      targetMultiple: [Number.isFinite(planTarget) ? planTarget : 1],
      topNPerDay: topNs.length ? topNs : [0, 5, 10],
    });
    const result = forwardPaper(
      dataset,
      base,
      configs,
      {
        splitDate: since,
        minForwardMonths: Number(arg("min-forward-months")) || 6,
        minIsTrades: Number(arg("min-is-trades")) || 30,
        topK: Number(arg("plan-topk")) || 3,
        filter,
      },
      { entry, breakevenAtR: base.breakevenAtR }
    );
    console.log(`\n${formatForwardPaper(result)}`);
    writeJson(dataFile("last-forward-paper.json"), result);
    return;
  }

  if (flag("sweep")) {
    const { rows } = sweep(dataset, base, DEFAULT_GRID, opts);
    console.log(`\n${formatSweep(rows)}`);
    writeJson(dataFile("last-sweep.json"), rows);
    return;
  }

  if (flag("walkforward")) {
    const splitArg = arg("split");
    const split = splitArg
      ? new Date(splitArg)
      : new Date(from.getTime() + (to.getTime() - from.getTime()) * 0.7);
    const result = walkForward(dataset, base, DEFAULT_GRID, split, opts);
    console.log(`\n${formatWalkForward(result)}`);
    writeJson(dataFile("last-walkforward.json"), result);
    return;
  }

  const results = runConfigs(dataset, [base], { entry, breakevenAtR: base.breakevenAtR });
  const report = reportFromResults(dataset, results, failed, entry);
  writeJson(dataFile("backtest-report.json"), report);
  console.log(`\n${formatReport(report)}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
