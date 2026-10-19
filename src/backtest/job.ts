import { NIFTY_500 } from "../engine/nifty500.js";
import { loadTokens } from "../auth/kite.js";
import { dataFile, readJson, writeJson } from "../storage.js";
import { loadStrategyConfig } from "../strategy/config.js";
import { loadDailyHistory } from "./fetch.js";
import { runBacktest, type BacktestReport, type BacktestInstrument } from "./run.js";

const REPORT_FILE = dataFile("backtest-report.json");
const DAY_MS = 24 * 60 * 60 * 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface BacktestJob {
  id: string;
  state: "running" | "done" | "error";
  startedAt: string;
  finishedAt: string | null;
  params: { limit: number; from: string; to: string; entry: string };
  progress: { done: number; total: number; symbol: string } | null;
  error: string | null;
}

let current: BacktestJob | null = null;

export function loadBacktestReport(): BacktestReport | null {
  return readJson<BacktestReport | null>(REPORT_FILE, null);
}

export function getBacktestJob(): BacktestJob | null {
  return current;
}

export interface BacktestParams {
  limit?: number;
  from?: string;
  to?: string;
  entry?: "nextOpen" | "close";
}

/**
 * Run a bounded backtest in the background and persist the report.
 *
 * Bounded by `limit` because a full-universe replay needs several hundred
 * historical calls; the CLI exists for the deliberate full run. Dates are
 * validated up front: `new Date("garbage")` is an Invalid Date whose
 * toISOString() throws, which used to crash the request handler mid-flight.
 */
export function launchBacktest(params: BacktestParams = {}): BacktestJob {
  if (current?.state === "running") return current;

  const limit = Math.max(1, Math.min(params.limit ?? 100, NIFTY_500.length));
  const from = params.from ? new Date(params.from) : new Date(Date.now() - 2 * 365 * DAY_MS);
  const to = params.to ? new Date(params.to) : new Date();
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    return {
      id: `backtest-${Date.now()}`,
      state: "error",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      params: { limit, from: String(params.from ?? ""), to: String(params.to ?? ""), entry: "nextOpen" },
      progress: null,
      error: "Invalid from/to date; expected YYYY-MM-DD.",
    };
  }
  if (from.getTime() >= to.getTime()) {
    return {
      id: `backtest-${Date.now()}`,
      state: "error",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      params: { limit, from: from.toISOString(), to: to.toISOString(), entry: "nextOpen" },
      progress: null,
      error: "`from` must be earlier than `to`.",
    };
  }
  const entry = params.entry === "close" ? "close" : "nextOpen";

  const job: BacktestJob = {
    id: `backtest-${Date.now()}`,
    state: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    params: { limit, from: from.toISOString(), to: to.toISOString(), entry },
    progress: null,
    error: null,
  };
  current = job;
  void run(job, from, to, entry, limit);
  return job;
}

async function run(
  job: BacktestJob,
  from: Date,
  to: Date,
  entry: "nextOpen" | "close",
  limit: number
): Promise<void> {
  try {
    const tokens = loadTokens();
    if (!tokens?.access_token) throw new Error("No token available.");

    const instruments: BacktestInstrument[] = NIFTY_500.slice(0, limit).map((i) => ({
      symbol: i.symbol,
      token: i.token,
    }));

    let last = 0;
    const load = async (symbol: string, token: number) => {
      const wait = Math.max(0, last + 340 - Date.now());
      if (wait) await sleep(wait);
      last = Date.now();
      return loadDailyHistory(tokens, token, from, to);
    };

    const config = loadStrategyConfig();
    config.name = `web:${entry}`;
    if (process.env.BREAKEVEN_AT_R) {
      config.breakevenAtR = Number(process.env.BREAKEVEN_AT_R) || 0;
    }

    const report = await runBacktest({
      instruments,
      load,
      config,
      entry,
      onProgress: (done, total, symbol) => {
        job.progress = { done, total, symbol };
      },
    });

    writeJson(REPORT_FILE, report);
    job.state = "done";
    console.log(
      `Backtest complete: ${report.trades} trades over ${report.symbols} symbols ` +
        `(overall expR ${report.scorecard.overall.expectancyR ?? "n/a"})`
    );
  } catch (e) {
    job.state = "error";
    job.error = e instanceof Error ? e.message : "Backtest failed";
    console.error("Backtest failed:", job.error);
  } finally {
    job.finishedAt = new Date().toISOString();
  }
}
