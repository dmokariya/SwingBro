import { KiteTokens, KiteRateLimitError, RATE_LIMITED } from "../auth/kite.js";
import { fetchCandles, detectSignal, Candle, Candidate } from "./signals.js";
import { NIFTY_500 } from "./nifty500.js";
import { computeContext, symbolStats, MarketContext } from "./context.js";

// Filters and sizing. All overridable from .env; defaults are deliberately
// conservative for a ₹1L risk capital base.
const MIN_TURNOVER = Number(process.env.MIN_TURNOVER) || 2e7; // ₹2 crore avg daily
const CAPITAL = Number(process.env.CAPITAL) || 100_000;
const RISK_PER_TRADE_PCT = Number(process.env.RISK_PER_TRADE_PCT) || 1;
// Suppress fresh BUY signals when breadth has broadly broken down.
const REGIME_GATE = (process.env.REGIME_GATE || "on") !== "off";
const SPARK_BARS = 30;

const round2 = (n: number) => Math.round(n * 100) / 100;

// Kite throttles historical-data calls per API key, so a full-universe scan is
// paced deliberately and retried on a slower second pass. THROTTLE_MS is the
// floor delay between two outbound requests.
const THROTTLE_MS = 180;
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
  errors: string[];
  /** Market context computed from the scanned universe. */
  context: MarketContext;
  /** BUY candidates withheld because the market was risk-off. */
  gated: number;
  /** Candidates dropped for failing the liquidity floor. */
  liquidityFiltered: number;
}

export async function scanAll(tokens: KiteTokens): Promise<ScanResult> {
  nextSlot = 0;
  resetPace();

  let pending = [...NIFTY_500];
  const candlesBySymbol = new Map<string, Candle[]>();
  const failedSymbols = new Set<string>();
  const errors: string[] = [];
  let rateLimited = false;

  // Each pass walks the symbols still missing data, paced and retried.
  for (let pass = 0; pass < 3 && pending.length; pass++) {
    const retryList = pending;
    pending = [];

    for (const inst of retryList) {
      await pace();
      try {
        const candles = await fetchCandles(tokens, inst.token, undefined, FAST_RETRIES);
        if (candles) {
          candlesBySymbol.set(inst.symbol, candles);
          failedSymbols.delete(inst.symbol);
        } else {
          pending.push(inst);
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (e instanceof KiteRateLimitError || message === RATE_LIMITED) {
          rateLimited = true;
          backOff();
          pending.push(inst);
        } else {
          failedSymbols.add(inst.symbol);
          if (errors.length < 5) errors.push(`${inst.symbol}: ${message}`);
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

  for (const inst of NIFTY_500) {
    const candles = candlesBySymbol.get(inst.symbol);
    if (!candles) continue;
    const raw = detectSignal(candles);
    if (!raw) continue;

    const s = statsBySymbol.get(inst.symbol);

    // Liquidity floor: a signal on an untradeable name is not actionable.
    if (s && s.turnover < MIN_TURNOVER) {
      liquidityFiltered++;
      continue;
    }

    const riskPerShare =
      raw.finalSignal === "BUY"
        ? raw.currentPrice - raw.stopLoss
        : raw.stopLoss - raw.currentPrice;

    const candidate: Candidate = {
      ...raw,
      symbol: inst.symbol,
      regime: context.regime,
      breadth: context.breadth ?? undefined,
      relStrength:
        s && context.medianReturn20 !== null
          ? round2(s.return20 - context.medianReturn20)
          : undefined,
      turnover: s ? Math.round(s.turnover) : undefined,
      riskPerShare: riskPerShare > 0 ? round2(riskPerShare) : undefined,
      positionSize: riskPerShare > 0 ? Math.floor(riskBudget / riskPerShare) : undefined,
      spark: candles.slice(-SPARK_BARS).map((c) => round2(c.close)),
    };

    // Regime gate: don't originate long breakouts while the market is broadly
    // broken. Shorts are left alone (the book is long-biased).
    if (REGIME_GATE && context.regime === "risk-off" && candidate.finalSignal === "BUY") {
      gated++;
      continue;
    }

    candidates.push(candidate);
  }

  const confOrder: Record<string, number> = { high: 3, medium: 2, low: 1 };
  candidates.sort((a, b) => {
    if (a.finalSignal === "CONFLICT" && b.finalSignal !== "CONFLICT") return -1;
    if (b.finalSignal === "CONFLICT" && a.finalSignal !== "CONFLICT") return 1;
    return confOrder[b.confidence] - confOrder[a.confidence];
  });

  return {
    candidates,
    scanned: candlesBySymbol.size,
    failed: failedSymbols.size + pending.length,
    rateLimited,
    errors,
    context,
    gated,
    liquidityFiltered,
  };
}
