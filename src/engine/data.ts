import { KiteTokens, KiteRateLimitError, RATE_LIMITED } from "../auth/kite.js";
import { fetchCandles, detectSignal, Candle, Candidate } from "./signals.js";
import { NIFTY_500 } from "./nifty500.js";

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

  const candidates: Candidate[] = [];
  for (const inst of NIFTY_500) {
    const candles = candlesBySymbol.get(inst.symbol);
    if (!candles) continue;
    const candidate = detectSignal(candles);
    if (candidate) candidates.push({ ...candidate, symbol: inst.symbol });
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
  };
}
