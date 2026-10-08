import type { TrackedTrade } from "../tracker/trades.js";
import { realizedR } from "../tracker/trades.js";

/**
 * A scorecard answers "does this actually work?" at the granularity that lets
 * you act on it. Portfolio-wide win rate hides the fact that one engine may be
 * carrying the whole book, so every slice below reports the same measures:
 * win rate, average P&L, expectancy in R, and the R sum.
 */
export interface Bucket {
  key: string;
  trades: number;
  resolved: number;
  wins: number;
  losses: number;
  winRate: number | null;
  avgPnlPct: number | null;
  /** Mean realised R-multiple over resolved trades. */
  expectancyR: number | null;
  /** Sum of realised R-multiples (total risk-adjusted profit). */
  totalR: number | null;
  avgHoldDays: number | null;
}

export interface Scorecard {
  overall: Bucket;
  byEngine: Bucket[];
  byDirection: Bucket[];
  byConfidence: Bucket[];
  byDuration: Bucket[];
  byRegime: Bucket[];
}

const HOLD_DAY_MS = 24 * 60 * 60 * 1000;

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

export function computeBucket(key: string, trades: TrackedTrade[]): Bucket {
  const resolved = trades.filter((t) => t.status !== "tracking");
  const wins = resolved.filter((t) => (t.pnlPct ?? 0) > 0);
  const rs = resolved.map(realizedR).filter((r): r is number => r !== null);

  const holds = resolved
    .filter((t) => t.closedAt)
    .map(
      (t) =>
        (new Date(t.closedAt as string).getTime() - new Date(t.entryAt).getTime()) /
        HOLD_DAY_MS
    );

  return {
    key,
    trades: trades.length,
    resolved: resolved.length,
    wins: wins.length,
    losses: resolved.length - wins.length,
    winRate: resolved.length ? (wins.length / resolved.length) * 100 : null,
    avgPnlPct: mean(resolved.map((t) => t.pnlPct ?? 0)),
    expectancyR: mean(rs),
    totalR: rs.length ? rs.reduce((a, b) => a + b, 0) : null,
    avgHoldDays: mean(holds),
  };
}

/** Group trades by a single key and score each group, largest sample first. */
function bucketize(
  trades: TrackedTrade[],
  keyOf: (t: TrackedTrade) => string | null
): Bucket[] {
  const groups = new Map<string, TrackedTrade[]>();
  for (const t of trades) {
    const key = keyOf(t);
    if (key === null) continue;
    const list = groups.get(key) ?? [];
    list.push(t);
    groups.set(key, list);
  }
  return [...groups.entries()]
    .map(([key, list]) => computeBucket(key, list))
    .sort((a, b) => b.trades - a.trades);
}

/**
 * Attribute each trade to every engine that voted for its direction. Engines
 * overlap by design; each bucket answers "when this engine fired, what
 * happened?" rather than partitioning the book.
 */
function bucketizeByEngine(trades: TrackedTrade[]): Bucket[] {
  const groups = new Map<string, TrackedTrade[]>();
  for (const t of trades) {
    const engines = t.engines.length ? t.engines : ["UNKNOWN"];
    for (const e of engines) {
      const list = groups.get(e) ?? [];
      list.push(t);
      groups.set(e, list);
    }
  }
  return [...groups.entries()]
    .map(([key, list]) => computeBucket(key, list))
    .sort((a, b) => b.trades - a.trades);
}

export function durationBucket(days: number): string {
  if (days <= 2) return "1-2d";
  if (days <= 5) return "3-5d";
  return "6-10d";
}

/**
 * Build the full scorecard from the tracked-trade ledger. Pure and
 * retroactive: every number is recomputable from data already on disk.
 */
export function buildScorecard(trades: TrackedTrade[]): Scorecard {
  return {
    overall: computeBucket("all", trades),
    byEngine: bucketizeByEngine(trades),
    byDirection: bucketize(trades, (t) => t.direction),
    byConfidence: bucketize(trades, (t) => t.confidence ?? "unknown"),
    byDuration: bucketize(trades, (t) => durationBucket(t.durationDays)),
    byRegime: bucketize(trades, (t) => t.regime ?? "unknown"),
  };
}
