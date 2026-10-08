import type { Candle } from "./signals.js";
import { calculateSMA } from "./signals.js";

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

export function symbolStats(symbol: string, candles: Candle[]): SymbolStats | null {
  if (candles.length < 21) return null;
  const close = candles[candles.length - 1].close;
  const sma50 = calculateSMA(candles, 50);
  const ref = candles[Math.max(0, candles.length - 21)].close;
  const return20 = ref > 0 ? ((close - ref) / ref) * 100 : 0;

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
  const medianReturn20 = returns[Math.floor(returns.length / 2)];
  const regime = breadth >= 0.6 ? "risk-on" : breadth >= 0.4 ? "neutral" : "risk-off";

  return {
    breadth: Math.round(breadth * 1000) / 1000,
    medianReturn20: Math.round(medianReturn20 * 100) / 100,
    regime,
    symbolsScored: scored.length,
  };
}
