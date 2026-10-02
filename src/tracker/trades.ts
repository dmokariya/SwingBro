import { KiteTokens, kiteGet } from "../auth/kite.js";
import type { Candidate } from "../engine/signals.js";
import { NIFTY_500 } from "../engine/nifty500.js";
import { dataFile, readJson, writeJson } from "../storage.js";

const TRADES_FILE = dataFile("trades.json");

export type Direction = "BUY" | "SELL";
export type TradeStatus = "tracking" | "target_hit" | "stop_hit" | "expired";

export interface TrackedTrade {
  id: string;
  symbol: string;
  direction: Direction;
  entryPrice: number;
  entryAt: string;
  targetPrice: number;
  stopLoss: number;
  durationDays: number;
  expectedBy: string;
  engines: string[];
  agreeCount: number;
  totalEngines: number;
  confidence: string;
  status: TradeStatus;
  lastPrice: number | null;
  lastPriceAt: string | null;
  /** Direction-aware return: positive means the call was right. */
  pnlPct: number | null;
  closedAt: string | null;
}

export function loadTrades(): TrackedTrade[] {
  return readJson<TrackedTrade[]>(TRADES_FILE, []);
}

export function saveTrades(trades: TrackedTrade[]): void {
  writeJson(TRADES_FILE, trades);
}

function toDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

/**
 * `days` trading days after `from`, skipping weekends, keeping the same
 * time-of-day. Exchange holidays are not modelled (no NSE calendar is bundled),
 * so this only ever over-counts available sessions, which is the safe direction
 * for an expiry horizon.
 */
export function addTradingDays(from: Date, days: number): Date {
  const d = new Date(from.getTime());
  let remaining = Math.max(0, Math.floor(days));
  while (remaining > 0) {
    d.setDate(d.getDate() + 1);
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) remaining--;
  }
  return d;
}

/**
 * Log every directional suggestion so its outcome can be judged later.
 *
 * Conflicts are skipped: with no single direction to follow there is nothing to
 * measure. An already-open trade for the same symbol+direction is not re-logged,
 * so a name that keeps firing every 3 hours stays one position rather than a
 * pile of duplicates.
 */
export function recordCandidates(candidates: Candidate[]): TrackedTrade[] {
  const trades = loadTrades();
  const now = new Date();
  let added = 0;

  for (const c of candidates) {
    if (c.finalSignal !== "BUY" && c.finalSignal !== "SELL") continue;
    if (!c.currentPrice || !c.targetPrice || !c.stopLoss) continue;

    const open = trades.find(
      (t) =>
        t.symbol === c.symbol &&
        t.direction === c.finalSignal &&
        t.status === "tracking"
    );
    if (open) continue;

    const duration = Math.max(1, c.durationDays || 3);
    trades.push({
      id: `${c.symbol}:${c.finalSignal}:${now.toISOString()}`,
      symbol: c.symbol,
      direction: c.finalSignal,
      entryPrice: c.currentPrice,
      entryAt: now.toISOString(),
      targetPrice: c.targetPrice,
      stopLoss: c.stopLoss,
      durationDays: duration,
      expectedBy: addTradingDays(now, duration).toISOString(),
      engines: (c.signals || [])
        .filter((s) => s.signal === c.finalSignal)
        .map((s) => s.engine),
      agreeCount: c.agreeCount ?? 0,
      totalEngines: c.totalEngines ?? 0,
      confidence: c.confidence,
      status: "tracking",
      lastPrice: c.currentPrice,
      lastPriceAt: now.toISOString(),
      pnlPct: 0,
      closedAt: null,
    });
    added++;
  }

  if (added) saveTrades(trades);
  return trades;
}

export interface Bar {
  date: number;
  high: number;
  low: number;
  close: number;
}

/** Direction-aware return for a price; positive means the call was right. */
function pnlAt(trade: TrackedTrade, price: number): number {
  const move =
    trade.direction === "BUY"
      ? (price - trade.entryPrice) / trade.entryPrice
      : (trade.entryPrice - price) / trade.entryPrice;
  return move * 100;
}

function firstTouch(trade: TrackedTrade, bar: Bar): "target_hit" | "stop_hit" | null {
  // Test the adverse level first: if one bar spans both the stop and the target
  // the intrabar order is unknowable, so assume the worse outcome.
  if (trade.direction === "BUY") {
    if (bar.low <= trade.stopLoss) return "stop_hit";
    if (bar.high >= trade.targetPrice) return "target_hit";
  } else {
    if (bar.high >= trade.stopLoss) return "stop_hit";
    if (bar.low <= trade.targetPrice) return "target_hit";
  }
  return null;
}

/**
 * Apply one completed bar to a trade.
 *
 * Target and stop are tested against the bar's HIGH/LOW, not its close, so a
 * level touched intrabar counts as hit even when price closes back inside.
 * P&L is marked at the level actually touched.
 */
export function applyBar(trade: TrackedTrade, bar: Bar, at: Date = new Date(bar.date)): void {
  if (trade.status !== "tracking") return;

  trade.lastPrice = bar.close;
  trade.lastPriceAt = at.toISOString();
  trade.pnlPct = pnlAt(trade, bar.close);

  const hit = firstTouch(trade, bar);
  if (hit) {
    trade.status = hit;
    trade.pnlPct = pnlAt(trade, hit === "target_hit" ? trade.targetPrice : trade.stopLoss);
    trade.closedAt = at.toISOString();
  } else if (at.getTime() > new Date(trade.expectedBy).getTime()) {
    trade.status = "expired";
    trade.closedAt = at.toISOString();
  }
}

/**
 * Re-price open trades. The API key has no quote access, so prices come from the
 * daily bars; the latest close is used to mark positions while each bar's
 * high/low is used to decide whether a stop or target was actually touched.
 * Only symbols with an open trade are fetched, so this stays cheap.
 */
export async function refreshPrices(tokens: KiteTokens): Promise<{ updated: number; failed: number }> {
  const trades = loadTrades();
  const open = trades.filter((t) => t.status === "tracking");
  if (!open.length) return { updated: 0, failed: 0 };

  const bySymbol = new Map<string, TrackedTrade[]>();
  for (const t of open) {
    const list = bySymbol.get(t.symbol) || [];
    list.push(t);
    bySymbol.set(t.symbol, list);
  }

  const to = new Date();

  let updated = 0;
  let failed = 0;

  for (const [symbol, group] of bySymbol) {
    const inst = NIFTY_500.find((i) => i.symbol === symbol);
    if (!inst) {
      failed++;
      continue;
    }

    // Fetch from the oldest open trade's entry (with a one-day cushion) rather
    // than a fixed 10-day window: otherwise a trade that stays open past that
    // window has all its bars skipped and can never resolve or expire.
    const earliest = Math.min(...group.map((t) => new Date(t.entryAt).getTime()));
    const from = new Date(earliest);
    from.setDate(from.getDate() - 1);

    try {
      const res = await kiteGet<{ candles: any[][] }>(
        tokens,
        `/instruments/historical/${inst.token}/day`,
        { from: toDateStr(from), to: toDateStr(to) },
        { retries: 2 }
      );
      if (!res.ok || !res.data?.candles?.length) {
        failed++;
        continue;
      }
      const bars: Bar[] = (res.data.candles as any[][])
        .map((c) => ({
          date: new Date(c[0] as string).getTime(),
          high: c[2] as number,
          low: c[3] as number,
          close: c[4] as number,
        }))
        .sort((a, b) => a.date - b.date);

      for (const t of group) {
        const entryMs = new Date(t.entryAt).getTime();

        // Resolve against every bar since entry, oldest first, so the FIRST
        // level touched is the one that closes the trade.
        for (const bar of bars) {
          if (bar.date < entryMs) continue;
          applyBar(t, bar);
          if (t.status !== "tracking") break;
        }

        // A still-open trade marks to the latest available close (today's live
        // bar), even when that bar predates the entry timestamp.
        if (t.status === "tracking" && bars.length) {
          const latest = bars[bars.length - 1];
          t.lastPrice = latest.close;
          t.lastPriceAt = new Date(latest.date).toISOString();
          t.pnlPct = pnlAt(t, latest.close);
        }
        updated++;
      }
    } catch (e) {
      failed++;
    }
  }

  saveTrades(trades);
  return { updated, failed };
}

export interface TradeSummary {
  total: number;
  open: number;
  targetHit: number;
  stopHit: number;
  expired: number;
  resolved: number;
  winRate: number | null;
  avgPnlPct: number | null;
  avgOpenPnlPct: number | null;
}

export function summarize(trades: TrackedTrade[]): TradeSummary {
  const resolved = trades.filter((t) => t.status !== "tracking");
  const open = trades.filter((t) => t.status === "tracking");
  const wins = resolved.filter((t) => (t.pnlPct ?? 0) > 0);

  const avg = (xs: number[]) =>
    xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;

  return {
    total: trades.length,
    open: open.length,
    targetHit: trades.filter((t) => t.status === "target_hit").length,
    stopHit: trades.filter((t) => t.status === "stop_hit").length,
    expired: trades.filter((t) => t.status === "expired").length,
    resolved: resolved.length,
    winRate: resolved.length ? (wins.length / resolved.length) * 100 : null,
    avgPnlPct: avg(resolved.map((t) => t.pnlPct ?? 0)),
    avgOpenPnlPct: avg(open.map((t) => t.pnlPct ?? 0)),
  };
}
