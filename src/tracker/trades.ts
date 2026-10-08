import { KiteTokens, kiteGet } from "../auth/kite.js";
import type { Candidate } from "../engine/signals.js";
import { NIFTY_500 } from "../engine/nifty500.js";
import { dataFile, readJson, writeJson } from "../storage.js";
import { touchOutcome } from "./levels.js";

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
  /** Stop as first logged; preserved when breakeven ratchets stopLoss upward. */
  initialStopLoss?: number;
  durationDays: number;
  expectedBy: string;
  engines: string[];
  agreeCount: number;
  totalEngines: number;
  confidence: string;
  /** Market regime in force when the trade was logged (risk-on/neutral/risk-off). */
  regime?: string;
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
      initialStopLoss: c.stopLoss,
      durationDays: duration,
      expectedBy: addTradingDays(now, duration).toISOString(),
      engines: (c.signals || [])
        .filter((s) => s.signal === c.finalSignal)
        .map((s) => s.engine),
      agreeCount: c.agreeCount ?? 0,
      totalEngines: c.totalEngines ?? 0,
      confidence: c.confidence,
      regime: c.regime,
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
  return touchOutcome(trade.direction, trade.stopLoss, trade.targetPrice, bar);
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
  } else {
    maybeMoveToBreakeven(trade, bar);
    if (at.getTime() > new Date(trade.expectedBy).getTime()) {
      trade.status = "expired";
      trade.closedAt = at.toISOString();
    }
  }
}

/**
 * Opt-in via BREAKEVEN_AT_R: once a bar's favourable excursion reaches that
 * multiple of the initial risk, ratchet the stop to entry for later bars. Runs
 * only after the current bar's stop/target check, so a single bar never both
 * triggers the move and is stopped at the new level.
 */
function maybeMoveToBreakeven(trade: TrackedTrade, bar: Bar): void {
  const beR = Number(process.env.BREAKEVEN_AT_R) || 0;
  if (beR <= 0) return;

  const anchor = trade.initialStopLoss ?? trade.stopLoss;
  const risk = Math.abs(trade.entryPrice - anchor);
  if (risk <= 0) return;

  if (trade.direction === "BUY") {
    if (trade.stopLoss < trade.entryPrice && bar.high >= trade.entryPrice + beR * risk) {
      trade.stopLoss = trade.entryPrice;
    }
  } else if (trade.stopLoss > trade.entryPrice && bar.low <= trade.entryPrice - beR * risk) {
    trade.stopLoss = trade.entryPrice;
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
  /** Average return of winning resolved trades, in %. */
  avgWinPct: number | null;
  /** Average return of losing resolved trades, in % (negative). */
  avgLossPct: number | null;
  /** Gross win % / gross loss %; > 1 is profitable, null when no losses. */
  profitFactor: number | null;
  /** Risk in % of entry (distance from entry to stop). */
  avgRiskPct: number | null;
  /** Mean realised R-multiple over resolved trades. */
  expectancyR: number | null;
  /** Sum of realised R-multiples. */
  totalR: number;
  /** Mean calendar days held for resolved trades. */
  avgHoldDays: number | null;
}

const HOLD_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Distance from entry to stop, as a percentage of entry. Uses the initial stop
 * so a stop ratcheted to breakeven does not make the trade look risk-free.
 */
export function riskPct(t: TrackedTrade): number | null {
  const risk = Math.abs(t.entryPrice - (t.initialStopLoss ?? t.stopLoss));
  return t.entryPrice > 0 && risk > 0 ? (risk / t.entryPrice) * 100 : null;
}

/**
 * Realised R-multiple: return divided by the risk taken (entry-to-stop). A +2R
 * win means the trade made twice what it risked. Null when risk or P&L is
 * undefined.
 */
export function realizedR(t: TrackedTrade): number | null {
  const rp = riskPct(t);
  if (rp === null || t.pnlPct === null || rp === 0) return null;
  return t.pnlPct / rp;
}

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

export function summarize(trades: TrackedTrade[]): TradeSummary {
  const resolved = trades.filter((t) => t.status !== "tracking");
  const open = trades.filter((t) => t.status === "tracking");
  const wins = resolved.filter((t) => (t.pnlPct ?? 0) > 0);
  const losses = resolved.filter((t) => (t.pnlPct ?? 0) < 0);

  const grossWin = wins.reduce((s, t) => s + (t.pnlPct ?? 0), 0);
  const grossLoss = losses.reduce((s, t) => s + (t.pnlPct ?? 0), 0);

  const rs = resolved
    .map(realizedR)
    .filter((r): r is number => r !== null);

  const holds = resolved
    .filter((t) => t.closedAt)
    .map((t) => (new Date(t.closedAt as string).getTime() - new Date(t.entryAt).getTime()) / HOLD_DAY_MS);

  return {
    total: trades.length,
    open: open.length,
    targetHit: trades.filter((t) => t.status === "target_hit").length,
    stopHit: trades.filter((t) => t.status === "stop_hit").length,
    expired: trades.filter((t) => t.status === "expired").length,
    resolved: resolved.length,
    winRate: resolved.length ? (wins.length / resolved.length) * 100 : null,
    avgPnlPct: mean(resolved.map((t) => t.pnlPct ?? 0)),
    avgOpenPnlPct: mean(open.map((t) => t.pnlPct ?? 0)),
    avgWinPct: mean(wins.map((t) => t.pnlPct ?? 0)),
    avgLossPct: mean(losses.map((t) => t.pnlPct ?? 0)),
    profitFactor: grossLoss !== 0 ? grossWin / Math.abs(grossLoss) : null,
    avgRiskPct: mean(resolved.map(riskPct).filter((r): r is number => r !== null)),
    expectancyR: mean(rs),
    totalR: rs.reduce((a, b) => a + b, 0),
    avgHoldDays: mean(holds),
  };
}
