import {
  KiteNetworkError,
  KiteTokens,
  KiteRateLimitError,
  RATE_LIMITED,
} from "../auth/kite.js";
import { fetchCandles, detectSignal, Candle, Candidate } from "./signals.js";
import { NIFTY_500 } from "./nifty500.js";
import { computeContext, symbolStats, MarketContext } from "./context.js";
import { applyMultiples, loadStrategyConfig } from "../strategy/config.js";
import { scoreCandidate } from "../strategy/score.js";

// Filters and sizing. All overridable from .env; defaults are deliberately
// conservative for a ₹1L risk capital base.
const MIN_TURNOVER = Number(process.env.MIN_TURNOVER) || 2e7; // ₹2 crore avg daily
const CAPITAL = Number(process.env.CAPITAL) || 100_000;
const RISK_PER_TRADE_PCT = Number(process.env.RISK_PER_TRADE_PCT) || 1;
const SPARK_BARS = 30;

const round2 = (n: number) => Math.round(n * 100) / 100;

// Kite throttles historical-data calls per API key, so a full-universe scan is
// paced deliberately and retried on a slower second pass. THROTTLE_MS is the
// floor delay between two outbound requests: ~3 requests/second, Kite's
// comfortable ceiling for the historical endpoint. The old 180ms pace (~5.5 rps)
// reliably tripped rate limits part-way through a 499-symbol scan.
const THROTTLE_MS = 340;
const SLOW_THROTTLE_MS = 1400;
const FAST_RETRIES = 2;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let nextSlot = 0;
let paceMs = THROTTLE_MS;

async function pace() {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + paceMs;
  const wait = slot - now;
  if (wait > 0) await sleep(wait);
}

// Slow down permanently for the rest of the scan once Kite pushes back.
function backOff() {
  paceMs = SLOW_THROTTLE_MS;
}

function resetPace() {
  paceMs = THROTTLE_MS;
}

export interface ScanResult {
  candidates: Candidate[];
  scanned: number;
  failed: number;
  rateLimited: boolean;
  /** First few error messages, for display. */
  errors: string[];
  /** Every symbol that could not be scanned, so partial coverage is explicit. */
  failedSymbols: string[];
  /** Market context computed from the scanned universe. */
  context: MarketContext;
  /** BUY candidates withheld because the market was risk-off. */
  gated: number;
  /** Candidates dropped for failing the liquidity floor. */
  liquidityFiltered: number;
  /** Candidates dropped for failing the confidence floor. */
  confidenceFiltered: number;
}

export interface ScanOptions {
  /** Watchdog signal; aborts the scan if the caller's deadline expires. */
  signal?: AbortSignal;
}

export async function scanAll(tokens: KiteTokens, options: ScanOptions = {}): Promise<ScanResult> {
  const { signal } = options;
  const assertLive = () => {
    if (signal?.aborted) throw new Error("Scan cancelled after watchdog timeout.");
  };

  nextSlot = 0;
  resetPace();

  // The active strategy drives the scan: engine weights, stop/target
  // multipliers, score floor and per-scan top-N. Defaults reproduce the
  // baseline behaviour, so an absent strategy.json changes nothing.
  const config = loadStrategyConfig();
  const minTurnover = process.env.MIN_TURNOVER ? MIN_TURNOVER : config.minTurnover;
  const regimeGate =
    process.env.REGIME_GATE !== undefined ? process.env.REGIME_GATE !== "off" : config.regimeGate;

  let pending = [...NIFTY_500];
  const candlesBySymbol = new Map<string, Candle[]>();
  const failedSymbols = new Set<string>();
  const errors: string[] = [];
  let rateLimited = false;
  let networkErrors = 0;

  // Each pass walks the symbols still missing data, paced and retried.
  for (let pass = 0; pass < 3 && pending.length; pass++) {
    const retryList = pending;
    pending = [];

    for (const inst of retryList) {
      assertLive();
      await pace();
      try {
        const candles = await fetchCandles(tokens, inst.token, undefined, FAST_RETRIES, signal);
        if (candles) {
          candlesBySymbol.set(inst.symbol, candles);
          failedSymbols.delete(inst.symbol);
        } else {
          pending.push(inst);
        }
      } catch (e) {
        assertLive();
        const message = e instanceof Error ? e.message : String(e);
        if (e instanceof KiteRateLimitError || message === RATE_LIMITED) {
          rateLimited = true;
          backOff();
          pending.push(inst);
        } else if (e instanceof KiteNetworkError) {
          // Transient transport failure: retry on the next scan pass instead of
          // permanently dropping the symbol from breadth and candidate ranking.
          networkErrors++;
          pending.push(inst);
          if (pass === 0 && errors.length < 20) errors.push(`${inst.symbol}: ${message}`);
        } else {
          failedSymbols.add(inst.symbol);
          // Keep a bounded sample of messages for the dashboard; the full
          // failed-symbol list is returned separately so a 67-symbol partial
          // scan is not reduced to five anonymous failures.
          if (errors.length < 20) errors.push(`${inst.symbol}: ${message}`);
        }
      }
    }
  }

  // A credential failure is different from a per-symbol miss and must not be
  // reported as a quiet "no candidates" result.
  if (candlesBySymbol.size === 0 && rateLimited) {
    throw new Error("Kite rate limited every request. Try again in a few minutes.");
  }

  // Score the whole universe first so each candidate can be judged against the
  // market it lives in.
  const stats = [...candlesBySymbol.entries()]
    .map(([symbol, candles]) => symbolStats(symbol, candles))
    .filter((s): s is NonNullable<typeof s> => s !== null);
  const context = computeContext(stats);
  const statsBySymbol = new Map(stats.map((s) => [s.symbol, s]));

  const riskBudget = (CAPITAL * RISK_PER_TRADE_PCT) / 100;

  const candidates: Candidate[] = [];
  let gated = 0;
  let liquidityFiltered = 0;
  let confidenceFiltered = 0;

  const CONF_RANK: Record<string, number> = { high: 3, medium: 2, low: 1 };
  const minConf =
    config.minConfidence === "off" ? 0 : CONF_RANK[config.minConfidence] ?? 0;

  for (const inst of NIFTY_500) {
    const candles = candlesBySymbol.get(inst.symbol);
    if (!candles) continue;
    const raw = detectSignal(candles, config.engines);
    if (!raw) continue;

    const s = statsBySymbol.get(inst.symbol);

    // Liquidity floor: a signal on an untradeable name is not actionable.
    if (s && s.turnover < minTurnover) {
      liquidityFiltered++;
      continue;
    }

    // Confidence floor: the strategy may refuse to act on low-conviction calls.
    if (minConf > 0 && (CONF_RANK[raw.confidence] ?? 0) < minConf) {
      confidenceFiltered++;
      continue;
    }

    const adjusted = applyMultiples(raw, config);
    const candidate: Candidate = {
      ...raw,
      ...adjusted,
      symbol: inst.symbol,
      regime: context.regime,
      breadth: context.breadth ?? undefined,
      relStrength:
        s && context.medianReturn20 !== null
          ? round2(s.return20 - context.medianReturn20)
          : undefined,
      turnover: s ? Math.round(s.turnover) : undefined,
      spark: candles.slice(-SPARK_BARS).map((c) => round2(c.close)),
    };

    const riskPerShare =
      candidate.finalSignal === "BUY"
        ? candidate.currentPrice - candidate.stopLoss
        : candidate.stopLoss - candidate.currentPrice;
    candidate.riskPerShare = riskPerShare > 0 ? round2(riskPerShare) : undefined;
    if (riskPerShare > 0) {
      // Risk-based sizing alone is unbounded: a stop a few paise away from
      // entry implies a position worth crores on a ₹1L risk budget. Cap the
      // notional at the capital base so the suggestion is always tradeable.
      const riskSize = Math.floor(riskBudget / riskPerShare);
      const notionalSize = Math.floor(CAPITAL / candidate.currentPrice);
      candidate.positionSize = Math.max(0, Math.min(riskSize, notionalSize));
    }

    const score = scoreCandidate(candidate, config);
    if (score < config.minScore) continue;
    candidate.score = round2(score);

    // Regime gate: don't originate long breakouts while the market is broadly
    // broken. Shorts are left alone (the book is long-biased).
    if (regimeGate && context.regime === "risk-off" && candidate.finalSignal === "BUY") {
      gated++;
      continue;
    }

    candidates.push(candidate);
  }

  // Selectivity: keep only the day's best N by score when the strategy asks.
  let selected = candidates;
  if (config.topNPerDay > 0) {
    selected = [...candidates]
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, config.topNPerDay);
  }

  if (config.minScore > 0 || config.topNPerDay > 0) {
    selected.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    candidates.splice(0, candidates.length, ...selected);
  } else {
    const confOrder: Record<string, number> = { high: 3, medium: 2, low: 1 };
    // Conflicts sort LAST, not first: they are no-trade rows kept for
    // transparency, and leading with them pushed actionable signals off the
    // top of a truncated view.
    candidates.sort((a, b) => {
      if (a.finalSignal === "CONFLICT" && b.finalSignal !== "CONFLICT") return 1;
      if (b.finalSignal === "CONFLICT" && a.finalSignal !== "CONFLICT") return -1;
      return confOrder[b.confidence] - confOrder[a.confidence];
    });
  }

  const missing = [...new Set([...failedSymbols, ...pending.map((inst) => inst.symbol)])];

  return {
    candidates,
    scanned: candlesBySymbol.size,
    failed: missing.length,
    failedSymbols: missing,
    rateLimited,
    errors,
    context,
    gated,
    liquidityFiltered,
    confidenceFiltered,
  };
}
