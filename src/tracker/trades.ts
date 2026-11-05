import { KiteTokens, kiteGet } from "../auth/kite.js";
import type { Candidate } from "../engine/signals.js";
import { NIFTY_500 } from "../engine/nifty500.js";
import { backupFile, dataFile, readJson, writeJson } from "../storage.js";
import { touchOutcome } from "./levels.js";
import { addTradingDays, isSameISTDay, istDateStr, tradingDaysBetween } from "../time.js";
import { applyCosts, tradeCostPct } from "../costs.js";
import { loadStrategyConfig } from "../strategy/config.js";

const TRADES_FILE = dataFile("trades.json");

export type Direction = "BUY" | "SELL";
export type TradeStatus = "pending" | "tracking" | "target_hit" | "stop_hit" | "expired";

export interface TrackedTrade {
  id: string;
  symbol: string;
  direction: Direction;
  /** Fill price: the signal close while pending, the next bar's open once filled. */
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
  /** Direction-aware return, net of realistic round-trip costs. */
  pnlPct: number | null;
  /** Same return before costs, so the cost drag can be measured in R. */
  pnlPctGross?: number | null;
  closedAt: string | null;
  /** Completed bars held since the fill bar; expiry fires at durationDays. */
  barsHeld?: number;
}

/**
 * Serialise read-modify-write cycles on the ledger. Two concurrent refreshes
 * used to load the same array, each mutate its own copy, and the last writer
 * silently erased the other's resolutions (a lost update). All public mutators
 * chain through this lock instead.
 */
let lock: Promise<unknown> = Promise.resolve();
function withLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = lock.then(fn, fn);
  lock = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export function loadTrades(): TrackedTrade[] {
  return readJson<TrackedTrade[]>(TRADES_FILE, []);
}

function saveTrades(trades: TrackedTrade[]): void {
  // Resolving a trade changes its status; it must never remove an entry. A
  // shrinking ledger means a stale writer or a bug, so preserve the previous
  // bytes before overwriting instead of silently losing history.
  const existing = readJson<TrackedTrade[]>(TRADES_FILE, []);
  if (existing.length > trades.length) {
    const backup = backupFile(`trades.shrink-${Date.now()}.json`);
    writeJson(backup, existing);
    console.error(
      `Ledger shrink detected (${existing.length} -> ${trades.length}); ` +
        `previous ledger saved to ${backup}.`
    );
  }
  writeJson(TRADES_FILE, trades);
}

/**
 * Log every directional suggestion so its outcome can be judged later.
 *
 * Conflicts are skipped: with no single direction to follow there is nothing to
 * measure. Entries start as `pending` — the signal is the previous session's
 * close, and the backtest fills at the NEXT bar's open, so the live ledger must
 * too, or the two books are never comparable. The pending trade adopts its real
 * entry price when the next bar arrives in applyBar.
 *
 * One position per symbol: while any trade for a symbol is open (pending or
 * tracking), no new trade for that symbol is logged in either direction —
 * matching the portfolio backtest's one-trade-at-a-time rule.
 */
export async function recordCandidates(candidates: Candidate[]): Promise<TrackedTrade[]> {
  return withLock(() => {
    const trades = loadTrades();
    const now = new Date();
    let added = 0;

    for (const c of candidates) {
      if (c.finalSignal !== "BUY" && c.finalSignal !== "SELL") continue;
      if (!c.currentPrice || !c.targetPrice || !c.stopLoss) continue;

      const openForSymbol = trades.find(
        (t) => t.symbol === c.symbol && (t.status === "tracking" || t.status === "pending")
      );
      if (openForSymbol) continue;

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
        status: "pending",
        lastPrice: c.currentPrice,
        lastPriceAt: now.toISOString(),
        pnlPct: 0,
        closedAt: null,
        barsHeld: 0,
      });
      added++;
    }

    if (added) saveTrades(trades);
    return trades;
  });
}

export interface Bar {
  date: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

/** Direction-aware gross return for a price; positive means the call was right. */
function grossPnlAt(trade: TrackedTrade, price: number): number {
  const move =
    trade.direction === "BUY"
      ? (price - trade.entryPrice) / trade.entryPrice
      : (trade.entryPrice - price) / trade.entryPrice;
  return move * 100;
}

/** Net return, using the same realistic cost model as the backtest. */
function pnlAt(trade: TrackedTrade, price: number): number {
  const cost = tradeCostPct(trade.entryPrice, trade.initialStopLoss ?? trade.stopLoss);
  return applyCosts(grossPnlAt(trade, price), cost);
}

function firstTouch(trade: TrackedTrade, bar: Bar): "target_hit" | "stop_hit" | null {
  return touchOutcome(trade.direction, trade.stopLoss, trade.targetPrice, bar);
}

/** Close a trade at a level, booking the net P&L. */
function closeAt(trade: TrackedTrade, price: number, status: TradeStatus, at: Date): void {
  trade.status = status;
  trade.pnlPctGross = grossPnlAt(trade, price);
  trade.pnlPct = pnlAt(trade, price);
  trade.closedAt = at.toISOString();
}

/**
 * Apply one completed (or in-progress, for today's bar) daily bar to a trade.
 *
 * Fill model matches the backtest: a `pending` trade fills at the first bar
 * that opens after it was logged, at that bar's open. If the open already gaps
 * through the stop or the target the trade is closed on the fill itself —
 * worse than the stop for a stop gap, never better than the target for a
 * target gap.
 *
 * Target and stop are tested against the bar's HIGH/LOW, not its close, so a
 * level touched intrabar counts as hit even when price closes back inside.
 * The horizon is measured in BARS (durationDays completed bars from the fill),
 * exactly like the backtest's horizon loop — not in timestamps, which used to
 * grant an extra session.
 */
export function applyBar(
  trade: TrackedTrade,
  bar: Bar,
  at: Date = new Date(bar.date),
  breakevenAtR?: number
): void {
  if (trade.status === "target_hit" || trade.status === "stop_hit" || trade.status === "expired") {
    return;
  }

  const entryMs = new Date(trade.entryAt).getTime();

  if (trade.status === "pending") {
    // The fill bar is the first bar whose session opens after the signal was
    // logged. Daily bars carry their session date, so "after the signal day"
    // is the comparison; same-day bars are the signal session itself and are
    // not fills (the close that produced the signal already happened).
    if (bar.date <= entryMs) {
      trade.lastPrice = bar.close;
      trade.lastPriceAt = at.toISOString();
      return;
    }
    trade.entryPrice = bar.open;
    trade.status = "tracking";
    trade.barsHeld = 1;
    trade.expectedBy = addTradingDays(new Date(bar.date), trade.durationDays).toISOString();

    // Gap on the fill bar: already through a level at the open.
    const gap =
      trade.direction === "BUY"
        ? bar.open <= trade.stopLoss
          ? "stop_hit"
          : bar.open >= trade.targetPrice
          ? "target_hit"
          : null
        : bar.open >= trade.stopLoss
        ? "stop_hit"
        : bar.open <= trade.targetPrice
        ? "target_hit"
        : null;

    trade.lastPrice = bar.close;
    trade.lastPriceAt = at.toISOString();

    if (gap === "stop_hit") {
      closeAt(trade, bar.open, "stop_hit", at);
      return;
    }
    if (gap === "target_hit") {
      closeAt(trade, trade.targetPrice, "target_hit", at);
      return;
    }
  } else {
    trade.barsHeld = (trade.barsHeld ?? 0) + 1;
  }

  trade.lastPrice = bar.close;
  trade.lastPriceAt = at.toISOString();
  trade.pnlPctGross = grossPnlAt(trade, bar.close);
  trade.pnlPct = pnlAt(trade, bar.close);

  const hit = firstTouch(trade, bar);
  if (hit) {
    closeAt(trade, hit === "target_hit" ? trade.targetPrice : trade.stopLoss, hit, at);
    return;
  }

  maybeMoveToBreakeven(trade, bar, breakevenAtR);

  // Expiry after exactly durationDays held bars — the same bound the backtest
  // walk uses. A level touched on the last bar still counts (hit tested first).
  if ((trade.barsHeld ?? 0) >= trade.durationDays) {
    closeAt(trade, bar.close, "expired", at);
  }
}

/**
 * Opt-in breakeven: once a bar's favourable excursion reaches that multiple of
 * the initial risk, ratchet the stop to entry for later bars. Runs only after
 * the current bar's stop/target check, so a single bar never both triggers the
 * move and is stopped at the new level.
 *
 * The threshold comes from `breakevenAtR` (the config the backtest validated),
 * with `BREAKEVEN_AT_R` kept as a manual override. Reading only the env var —
 * as the old code did — meant live and backtest diverged the moment the config
 * enabled breakeven.
 */
function maybeMoveToBreakeven(trade: TrackedTrade, bar: Bar, breakevenAtR?: number): void {
  const envR = Number(process.env.BREAKEVEN_AT_R);
  const beR =
    Number.isFinite(envR) && envR > 0
      ? envR
      : breakevenAtR ?? 0;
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

// Paced at ~3 requests/second: Kite throttles the historical endpoint per API
// key, and the old unpaced loop through open symbols was a rate-limit magnet.
const REFRESH_PACE_MS = 340;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Re-price open trades. The API key has no quote access, so prices come from the
 * daily bars; the latest close is used to mark positions while each bar's
 * high/low is used to decide whether a stop or target was actually touched.
 * Only symbols with an open trade are fetched, so this stays cheap.
 */
export async function refreshPrices(
  tokens: KiteTokens,
  options: { signal?: AbortSignal } = {}
): Promise<{ updated: number; failed: number }> {
  const { signal } = options;
  const trades = loadTrades();
  const open = trades.filter((t) => t.status === "tracking" || t.status === "pending");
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
  let lastCall = 0;

  for (const [symbol, group] of bySymbol) {
    if (signal?.aborted) throw new Error("Price refresh cancelled after watchdog timeout.");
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

    const wait = Math.max(0, lastCall + REFRESH_PACE_MS - Date.now());
    if (wait) await sleep(wait);
    lastCall = Date.now();

    try {
      const res = await kiteGet<{ candles: any[][] }>(
        tokens,
        `/instruments/historical/${inst.token}/day`,
        { from: istDateStr(from), to: istDateStr(to) },
        { retries: 2, signal }
      );
      if (!res.ok || !res.data?.candles?.length) {
        failed++;
        continue;
      }
      const now = new Date();
      const bars: Bar[] = (res.data.candles as any[][])
        .map((c) => ({
          date: new Date(c[0] as string).getTime(),
          open: c[1] as number,
          high: c[2] as number,
          low: c[3] as number,
          close: c[4] as number,
        }))
        .sort((a, b) => a.date - b.date)
        // Resolve only on settled sessions. The scanner drops today's
        // in-progress candle; the tracker used to resolve on it, so a touch on a
        // half-formed bar could permanently close a position while the scanner
        // was still waiting for the session to finish.
        .filter((b) => !isSameISTDay(b.date, now));

      // Resolve under the same lock that recordCandidates uses, so a scan
      // logging new trades mid-refresh cannot have its write clobbered.
      await withLock(() => {
        const live = loadTrades();
        const strategy = loadStrategyConfig();
        const envBe = Number(process.env.BREAKEVEN_AT_R);
        const beR =
          Number.isFinite(envBe) && envBe > 0 ? envBe : strategy.breakevenAtR;
        for (const t of group) {
          const liveT = live.find((x) => x.id === t.id);
          if (!liveT) continue;
          const entryMs = new Date(liveT.entryAt).getTime();

          // Resolve against every bar since entry, oldest first, so the FIRST
          // level touched is the one that closes the trade.
          for (const bar of bars) {
            if (bar.date < entryMs) continue;
            applyBar(liveT, bar, undefined, beR);
            if (liveT.status !== "tracking" && liveT.status !== "pending") break;
          }

          // A still-open trade marks to the latest available close (today's
          // live bar), even when that bar predates the entry timestamp.
          if ((liveT.status === "tracking" || liveT.status === "pending") && bars.length) {
            const latest = bars[bars.length - 1];
            liveT.lastPrice = latest.close;
            liveT.lastPriceAt = new Date(latest.date).toISOString();
            liveT.pnlPctGross = grossPnlAt(liveT, latest.close);
            liveT.pnlPct = pnlAt(liveT, latest.close);
          }
          updated++;
        }
        saveTrades(live);
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      failed++;
    }
  }

  return { updated, failed };
}

export interface TradeSummary {
  total: number;
  open: number;
  pending: number;
  tracking: number;
  targetHit: number;
  stopHit: number;
  expired: number;
  resolved: number;
  /** Resolved trades that ended at a level other than the target: stops + expiries. */
  losses: number;
  /** Resolved trades whose net P&L was exactly zero (breakeven exits). */
  flats: number;
  winRate: number | null;
  /** Share of resolved trades that actually hit the target (complements win rate). */
  hitRate: number | null;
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
  /** Mean trading days held for resolved trades. */
  avgHoldDays: number | null;
}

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

/**
 * Realised R before trading costs. Falls back to the net figure for older
 * ledger rows that predate gross P&L being stored.
 */
export function realizedRGross(t: TrackedTrade): number | null {
  const rp = riskPct(t);
  const gross = t.pnlPctGross ?? t.pnlPct;
  if (rp === null || gross === null || rp === 0) return null;
  return gross / rp;
}

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

const isOpen = (t: TrackedTrade) => t.status === "tracking" || t.status === "pending";

/**
 * Book-wide summary. Wins/losses/flats share one definition with the scorecard:
 * a win is net P&L > 0, a loss < 0, a flat exactly 0 — the sign of the net
 * return, not the status label, so an expired trade that eked out a positive
 * move is honestly a win, and a target hit eaten by costs is honestly a loss.
 * `hitRate` reports how often the target itself was reached, so the barrier
 * geometry that flatters win rates stays visible.
 */
export function summarize(trades: TrackedTrade[]): TradeSummary {
  const resolved = trades.filter((t) => !isOpen(t));
  const open = trades.filter(isOpen);
  const wins = resolved.filter((t) => (t.pnlPct ?? 0) > 0);
  const losses = resolved.filter((t) => (t.pnlPct ?? 0) < 0);
  const flats = resolved.filter((t) => (t.pnlPct ?? 0) === 0);
  const targetHit = trades.filter((t) => t.status === "target_hit").length;

  const grossWin = wins.reduce((s, t) => s + (t.pnlPct ?? 0), 0);
  const grossLoss = losses.reduce((s, t) => s + (t.pnlPct ?? 0), 0);

  const rs = resolved
    .map(realizedR)
    .filter((r): r is number => r !== null);

  // Hold time in trading days (weekdays), matching the backtest's bar-count
  // horizon — calendar days quietly include weekends and never matched it.
  const holds = resolved
    .filter((t) => t.closedAt)
    .map((t) => tradingDaysBetween(new Date(t.entryAt), new Date(t.closedAt as string)));

  return {
    total: trades.length,
    open: open.length,
    pending: trades.filter((t) => t.status === "pending").length,
    tracking: trades.filter((t) => t.status === "tracking").length,
    targetHit,
    stopHit: trades.filter((t) => t.status === "stop_hit").length,
    expired: trades.filter((t) => t.status === "expired").length,
    resolved: resolved.length,
    losses: losses.length,
    flats: flats.length,
    winRate: resolved.length ? (wins.length / resolved.length) * 100 : null,
    hitRate: resolved.length ? (targetHit / resolved.length) * 100 : null,
    avgPnlPct: mean(resolved.map((t) => t.pnlPct ?? 0)),
    avgOpenPnlPct: mean(open.map((t) => t.pnlPct ?? 0)),
    avgWinPct: mean(wins.map((t) => t.pnlPct ?? 0)),
    avgLossPct: mean(losses.map((t) => t.pnlPct ?? 0)),
    // Distinguish "no resolved trades" (null) from "no losing trades"
    // (infinite profit factor), instead of collapsing both to null.
    profitFactor:
      resolved.length === 0
        ? null
        : grossLoss !== 0
        ? grossWin / Math.abs(grossLoss)
        : grossWin > 0
        ? Number.POSITIVE_INFINITY
        : 0,
    avgRiskPct: mean(resolved.map(riskPct).filter((r): r is number => r !== null)),
    expectancyR: mean(rs),
    totalR: rs.reduce((a, b) => a + b, 0),
    avgHoldDays: mean(holds),
  };
}

export { addTradingDays };
