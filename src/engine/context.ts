import type { Candle } from "./signals.js";

/**
 * Market context derived entirely from the scan itself — no index feed or extra
 * API calls. Breadth (how many names are above their 50-day average) and the
 * median 20-day return together answer "is this a market where long breakouts
 * are working?", which is the single biggest lever on a momentum scanner's
 * results.
 */
export interface SymbolStats {
  symbol: string;
  close: number;
  sma50: number;
  /** 20-session return, in %. */
  return20: number;
  /** Average daily turnover (close x volume) over the last 20 sessions. */
  turnover: number;
}

export interface MarketContext {
  /** Share of scored symbols trading above their 50-day SMA (0..1). */
  breadth: number | null;
  medianReturn20: number | null;
  regime: "risk-on" | "neutral" | "risk-off";
  symbolsScored: number;
}

/**
 * Per-symbol statistics. A symbol needs at least 50 closes for its 50-day SMA
 * to mean anything: the old floor of 21 let short-history names contribute a
 * "SMA" built from whatever bars happened to exist, quietly inflating or
 * deflating breadth. Names below the floor are excluded from context entirely
 * rather than scored on a lie.
 */
export function symbolStats(symbol: string, candles: Candle[]): SymbolStats | null {
  if (candles.length < 50) return null;
  const close = candles[candles.length - 1].close;
  if (!(close > 0)) return null;

  let smaSum = 0;
  for (let i = candles.length - 50; i < candles.length; i++) smaSum += candles[i].close;
  const sma50 = smaSum / 50;

  const ref = candles[Math.max(0, candles.length - 21)].close;
  const return20 = ref > 0 ? ((close - ref) / ref) * 100 : 0;
  if (!Number.isFinite(return20)) return null;

  const window = candles.slice(-20);
  const turnover = window.reduce((s, c) => s + c.close * c.volume, 0) / window.length;

  return { symbol, close, sma50, return20, turnover };
}

export function computeContext(stats: SymbolStats[]): MarketContext {
  const scored = stats.filter((s) => s.close > 0 && Number.isFinite(s.return20));
  if (!scored.length) {
    return { breadth: null, medianReturn20: null, regime: "neutral", symbolsScored: 0 };
  }

  const breadth = scored.filter((s) => s.close > s.sma50).length / scored.length;
  const returns = scored.map((s) => s.return20).sort((a, b) => a - b);
  // True median: average the two middle values on an even-length series. The
  // old floor index silently returned only the upper-middle value, biasing
  // relative strength upward for even universes.
  const mid = Math.floor(returns.length / 2);
  const medianReturn20 =
    returns.length % 2 === 1 ? returns[mid] : (returns[mid - 1] + returns[mid]) / 2;
  const regime = breadth >= 0.6 ? "risk-on" : breadth >= 0.4 ? "neutral" : "risk-off";

  return {
    breadth: Math.round(breadth * 1000) / 1000,
    medianReturn20: Math.round(medianReturn20 * 100) / 100,
    regime,
    symbolsScored: scored.length,
  };
}
