import { KiteNetworkError, KiteTokens, kiteGet } from "../auth/kite.js";
import { calculateAnchoredVwap, detectLiquiditySweep } from "./avwap.js";
import { istDateStr, isSameISTDay } from "../time.js";

export interface Candle {
  date: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface SignalResult {
  engine: string;
  signal: "BUY" | "SELL";
  targetPrice: number;
  stopLoss: number;
  durationDays: number;
  confidence: "high" | "medium" | "low";
  reason: string;
  /** How strongly this engine's vote counts against the others. */
  weight: number;
}

export interface Candidate {
  symbol: string;
  signals: SignalResult[];
  finalSignal: "BUY" | "SELL" | "CONFLICT" | "NONE";
  /** True when a one-vote tie was settled by engine weighting, not by count. */
  resolvedByWeight?: boolean;
  targetPrice: number;
  stopLoss: number;
  durationDays: number;
  currentPrice: number;
  confidence: "high" | "medium" | "low";
  /** Engines backing finalSignal. */
  agreeCount: number;
  /** Engines that fired at all (agreeing + opposing). */
  totalEngines: number;
  lastUpdated: string;

  // --- Market-context fields attached by the scanner (data.ts) ---
  /** Market regime in force when the scan ran: risk-on / neutral / risk-off. */
  regime?: string;
  /** Share of the scanned universe trading above its 50-day SMA (0..1). */
  breadth?: number;
  /** 20-day return relative to the universe median, in percentage points. */
  relStrength?: number;
  /** Average daily turnover (price x volume) over the last 20 sessions. */
  turnover?: number;
  /** Per-share risk (entry to stop) used for position sizing. */
  riskPerShare?: number;
  /** Suggested quantity for the configured capital / risk per trade. */
  positionSize?: number;
  /** Last N closes, for a sparkline. */
  spark?: number[];
  /** True when this candidate is new versus the previous scan. */
  isNew?: boolean;
  /** Composite ranking score from the active strategy. */
  score?: number;
}

// Every engine needs enough history for its longest indicator: EMA(50) is
// meaningless below ~50 bars and the AVWAP pivot needs 3 bars of room either
// side. 65 bars (~3 months) is the unified floor for both live scans and the
// backtest warmup, so neither path silently evaluates a different signal
// function than the other.
export const MIN_CANDLES = 65;

export async function fetchCandles(
  tokens: KiteTokens,
  token: number,
  days: number = 120,
  retries: number = 0,
  signal?: AbortSignal
): Promise<Candle[] | null> {
  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - days);

  const res = await kiteGet<{ candles: any[][] }>(
    tokens,
    `/instruments/historical/${token}/day`,
    { from: istDateStr(from), to: istDateStr(to) },
    { retries, signal }
  );

  if (!res.ok) {
    // Preserve transport failures as a distinct type: the scanner retries
    // those on its next pass, while a permanent per-symbol error is not
    // retried. Losing the type here turned a transient network blip into 67
    // permanently missing symbols.
    if (res.errorType === "NetworkException") {
      throw new KiteNetworkError(res.message || "Kite API unreachable");
    }
    throw new Error(res.message || `HTTP ${res.status}`);
  }

  const candles: Candle[] = (res.data?.candles || []).map((c: any[]) => ({
    date: new Date(c[0]).getTime(),
    open: c[1],
    high: c[2],
    low: c[3],
    close: c[4],
    volume: c[5] ?? 0,
  }));

  // The live (in-progress) candle is not a settled bar; indicators built on it
  // flip intraday, so drop it and work on completed sessions only. Day identity
  // is IST, not the host timezone.
  const now = new Date();
  const last = candles[candles.length - 1];
  if (last && isSameISTDay(last.date, now)) {
    candles.pop();
  }

  return candles.length >= MIN_CANDLES ? candles : null;
}

// Wilder's RSI: the first average is a simple mean over `period` changes, then
// each subsequent change is smoothed with the recursive 1/period weighting.
export function calculateRSI(candles: Candle[], period: number = 14): number {
  if (candles.length < period + 1) return 50;

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff > 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;

  for (let i = period + 1; i < candles.length; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

// Exponential MA seeded with the SMA of the first `period` closes, which is the
// standard construction. Seeding from candles[0] instead biases recent values.
export function calculateEMA(candles: Candle[], period: number): number {
  // Not enough history to seed the average: return NaN rather than echoing the
  // last close. The old fallback made a short series look like a flat EMA that
  // equalled price, which inverted `ema20 > ema50` comparisons and let
  // "price below its 20-EMA" fire on names with no 50-bar history at all.
  // NaN comparisons are false, so callers simply do not act on missing data.
  if (candles.length < period) return NaN;

  const k = 2 / (period + 1);
  let ema = candles.slice(0, period).reduce((s, c) => s + c.close, 0) / period;
  for (let i = period; i < candles.length; i++) {
    ema = (candles[i].close - ema) * k + ema;
  }
  return ema;
}

// EMA over a raw numeric series. Values before index `period - 1` are NaN.
function emaSeries(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = ema;
  for (let i = period; i < values.length; i++) {
    ema = (values[i] - ema) * k + ema;
    out[i] = ema;
  }
  return out;
}

// Wilder's ATR: first value is the simple average of the first `period` true
// ranges, then each subsequent value is smoothed as
// (prev * (period - 1) + tr) / period. The previous implementation averaged
// only the last `period` true ranges, which discards almost all history and
// makes ATR jump around bar to bar — exactly what a stop derived from it
// should not do.
export function calculateATR(candles: Candle[], period: number = 14): number {
  if (candles.length < period + 1) return 0;

  const trueRanges: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    trueRanges.push(
      Math.max(
        candles[i].high - candles[i].low,
        Math.abs(candles[i].high - candles[i - 1].close),
        Math.abs(candles[i].low - candles[i - 1].close)
      )
    );
  }

  let atr = trueRanges.slice(0, period).reduce((s, tr) => s + tr, 0) / period;
  for (let i = period; i < trueRanges.length; i++) {
    atr = (atr * (period - 1) + trueRanges[i]) / period;
  }
  return atr;
}

export function calculateAvgVolume(
  candles: Candle[],
  period: number = 20
): number {
  if (candles.length < period) return 0;
  const recent = candles.slice(-period);
  return recent.reduce((s, c) => s + c.volume, 0) / period;
}

/** Volume relative to average, guarding the divide-by-zero that printed "Infinity x". */
function volumeMultiple(currentVol: number, avgVol: number): number {
  return avgVol > 0 ? currentVol / avgVol : 0;
}

export function calculateSMA(candles: Candle[], period: number): number {
  // Same contract as calculateEMA: null data is NaN, never a fabricated price.
  if (candles.length < period) return NaN;
  const recent = candles.slice(-period);
  return recent.reduce((s, c) => s + c.close, 0) / period;
}

export function calculateStdDev(candles: Candle[], period: number): number {
  if (candles.length < period) return 0;
  const mean = calculateSMA(candles, period);
  const variance =
    candles.slice(-period).reduce((s, c) => s + (c.close - mean) ** 2, 0) / period;
  return Math.sqrt(variance);
}

// Real Bollinger Bands: SMA +/- 2 standard deviations of closing price.
export function calculateBollinger(candles: Candle[], period: number = 20) {
  const mid = calculateSMA(candles, period);
  const sd = calculateStdDev(candles, period);
  return { upper: mid + 2 * sd, mid, lower: mid - 2 * sd };
}

export interface MacdPoint {
  macd: number;
  signal: number;
  histogram: number;
}

// MACD line = EMA(fast) - EMA(slow); signal line = EMA(signalPeriod) of the
// MACD line. Computed once over the whole series (O(n)) rather than rebuilding
// an EMA from scratch for every bar.
export function calculateMACDSeries(
  candles: Candle[],
  fast = 12,
  slow = 26,
  signalPeriod = 9
): MacdPoint[] {
  const closes = candles.map((c) => c.close);
  const fastEma = emaSeries(closes, fast);
  const slowEma = emaSeries(closes, slow);

  const macdLine: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    if (!Number.isNaN(fastEma[i]) && !Number.isNaN(slowEma[i])) {
      macdLine.push(fastEma[i] - slowEma[i]);
    }
  }

  const signalLine = emaSeries(macdLine, signalPeriod);
  const points: MacdPoint[] = [];
  for (let i = 0; i < macdLine.length; i++) {
    if (!Number.isNaN(signalLine[i])) {
      points.push({
        macd: macdLine[i],
        signal: signalLine[i],
        histogram: macdLine[i] - signalLine[i],
      });
    }
  }
  return points;
}

export function calculateMACD(candles: Candle[]): MacdPoint {
  const points = calculateMACDSeries(candles);
  return points.length ? points[points.length - 1] : { macd: 0, signal: 0, histogram: 0 };
}

// Expected hold time for a 1-10 day swing. Uses the stock's own realised daily
// range (its volatility) to gauge how long a meaningful move typically takes:
// low-volatility names grind, high-volatility names resolve fast.
export function estimateDurationDays(candles: Candle[]): number {
  if (candles.length < 20) return 3;
  const window = candles.slice(-20);
  const closes = window.map((c) => c.close);
  const high = Math.max(...window.map((c) => c.high));
  const low = Math.min(...window.map((c) => c.low));
  const rangePct = ((high - low) / low) * 100;

  // Per-bar movement as a share of the 20-day range.
  const moves: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    moves.push(Math.abs(closes[i] - closes[i - 1]) / (high - low || 1));
  }
  moves.sort((a, b) => a - b);
  const typicalMove = moves[Math.floor(moves.length / 2)] || 0.02;

  // Sessions to cover ~40% of the 20-day range, then widen a little for
  // low-volatility names so the estimate lands inside the 1-10 day band.
  const sessions = 0.4 / (typicalMove || 0.02);
  const adjusted = sessions * (rangePct < 8 ? 1.35 : 1);

  return Math.min(10, Math.max(2, Math.round(adjusted)));
}

// Baseline engine weights. Not all engines are equally reliable:
//   1.0 — structural, multi-factor engines that confirm with volume
//   0.8 — well-established standalone indicators
//   0.6 — narrow single-condition triggers
export const ENGINE_WEIGHTS = {
  EMA_RSI_DIVERGENCE: 1.0,
  LIQUIDITY_SWEEP: 1.0,
  ANCHORED_VWAP: 0.8,
  BB_BREAKOUT: 0.8,
  MACD_CROSS: 0.7,
  RSI_REVERSAL: 0.6,
  VOLUME_MOMENTUM: 0.6,
} as const;

export type EngineName = keyof typeof ENGINE_WEIGHTS;

/** Per-engine weight overrides. A weight of 0 disables the engine entirely. */
export type EngineWeights = Partial<Record<EngineName, number>>;

export function detectSignal(candles: Candle[], weights?: EngineWeights): Candidate | null {
  if (candles.length < MIN_CANDLES) return null;

  const current = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  const rsi = calculateRSI(candles);
  const ema20 = calculateEMA(candles, 20);
  const ema50 = calculateEMA(candles, 50);
  const sma20 = calculateSMA(candles, 20);
  const atr = calculateATR(candles);
  const avgVol = calculateAvgVolume(candles);
  const currentVol = current.volume;

  const price = current.close;
  const swingHigh = Math.max(...candles.slice(-10).map((c) => c.high));
  const swingLow = Math.min(...candles.slice(-10).map((c) => c.low));
  const range = swingHigh - swingLow;

  const signals: SignalResult[] = [];

  // Effective weight for each engine: an override if supplied, otherwise the
  // baseline. A weight of 0 both silences the engine and skips its computation.
  const weightOf = (name: EngineName) => weights?.[name] ?? ENGINE_WEIGHTS[name];
  const enabled = (name: EngineName) => weightOf(name) > 0;

  // Engine 1: EMA alignment + RSI pullback.
  // NOTE: despite the historical name `EMA_RSI_DIVERGENCE`, no divergence is
  // computed — this is a trend-alignment + oversold-pullback test, and the
  // reason string says so. The key is kept for strategy.json compatibility.
  if (enabled("EMA_RSI_DIVERGENCE") && ema20 > ema50 && prev.close <= prev.open && rsi < 40 && currentVol > avgVol * 1.5) {
    signals.push({
      engine: "EMA_RSI_DIVERGENCE",
      signal: "BUY",
      targetPrice: Math.round((price + range * 1.5) * 100) / 100,
      stopLoss: Math.round((swingLow - atr) * 100) / 100,
      durationDays: estimateDurationDays(candles),
      confidence: rsi < 30 ? "high" : "medium",
      weight: weightOf("EMA_RSI_DIVERGENCE"),
      reason: `EMA(20/50) bullish alignment + RSI pullback (${Math.round(rsi)}), volume ${Math.round(volumeMultiple(currentVol, avgVol))}x`,
    });
  }

  // Engine 2: RSI Overbought/Oversold Reversal
  if (enabled("RSI_REVERSAL") && rsi < 25 && currentVol > avgVol * 1.3) {
    signals.push({
      engine: "RSI_REVERSAL",
      signal: "BUY",
      targetPrice: Math.round((price + range * 1.2) * 100) / 100,
      stopLoss: Math.round((swingLow - atr * 0.5) * 100) / 100,
      durationDays: estimateDurationDays(candles),
      confidence: rsi < 20 ? "high" : "medium",
      weight: weightOf("RSI_REVERSAL"),
      reason: `RSI extreme oversold (${Math.round(rsi)}), volume elevated`,
    });
  } else if (enabled("RSI_REVERSAL") && rsi > 75 && currentVol > avgVol * 1.3) {
    signals.push({
      engine: "RSI_REVERSAL",
      signal: "SELL",
      targetPrice: Math.round((price - range * 1.2) * 100) / 100,
      stopLoss: Math.round((swingHigh + atr * 0.5) * 100) / 100,
      durationDays: estimateDurationDays(candles),
      confidence: rsi > 80 ? "high" : "medium",
      weight: weightOf("RSI_REVERSAL"),
      reason: `RSI extreme overbought (${Math.round(rsi)}), volume elevated`,
    });
  }

  // Engine 3: Bollinger Band Breakout (SMA 20 +/- 2 standard deviations)
  const bb = calculateBollinger(candles, 20);
  if (enabled("BB_BREAKOUT") && current.close > bb.upper && currentVol > avgVol * 1.5) {
    signals.push({
      engine: "BB_BREAKOUT",
      signal: "BUY",
      targetPrice: Math.round((current.close + range * 0.8) * 100) / 100,
      stopLoss: Math.round((bb.mid - atr) * 100) / 100,
      durationDays: estimateDurationDays(candles),
      confidence: "medium",
      weight: weightOf("BB_BREAKOUT"),
      reason: `Price broke above upper Bollinger Band (${bb.upper.toFixed(2)}), volume spike`,
    });
  } else if (enabled("BB_BREAKOUT") && current.close < bb.lower && currentVol > avgVol * 1.5) {
    signals.push({
      engine: "BB_BREAKOUT",
      signal: "SELL",
      targetPrice: Math.round((current.close - range * 0.8) * 100) / 100,
      stopLoss: Math.round((bb.mid + atr) * 100) / 100,
      durationDays: estimateDurationDays(candles),
      confidence: "medium",
      weight: weightOf("BB_BREAKOUT"),
      reason: `Price broke below lower Bollinger Band (${bb.lower.toFixed(2)}), volume spike`,
    });
  }

  // Engine 4: MACD histogram cross (MACD line crossing its 9-period signal line)
  const macdPoints = calculateMACDSeries(candles);
  const macd = macdPoints[macdPoints.length - 1] ?? { histogram: 0 };
  // A cross requires TWO points. The old `?? { histogram: 0 }` invented a
  // previous histogram of 0, so any positive histogram on a just-warmed-up
  // series registered as a bullish cross that never happened.
  const prevMacd = macdPoints.length >= 2 ? macdPoints[macdPoints.length - 2] : null;
  const macdUp = prevMacd !== null && macd.histogram > 0 && prevMacd.histogram <= 0;
  const macdDown = prevMacd !== null && macd.histogram < 0 && prevMacd.histogram >= 0;

  if (enabled("MACD_CROSS") && macdUp && ema20 > ema50) {
    signals.push({
      engine: "MACD_CROSS",
      signal: "BUY",
      targetPrice: Math.round((price + range * 1.0) * 100) / 100,
      stopLoss: Math.round((swingLow - atr * 0.8) * 100) / 100,
      durationDays: estimateDurationDays(candles),
      confidence: "medium",
      weight: weightOf("MACD_CROSS"),
      reason: `MACD bullish cross, EMA(20/50) aligned, RSI ${Math.round(rsi)}`,
    });
  } else if (enabled("MACD_CROSS") && macdDown && ema20 < ema50) {
    signals.push({
      engine: "MACD_CROSS",
      signal: "SELL",
      targetPrice: Math.round((price - range * 1.0) * 100) / 100,
      stopLoss: Math.round((swingHigh + atr * 0.8) * 100) / 100,
      durationDays: estimateDurationDays(candles),
      confidence: "medium",
      weight: weightOf("MACD_CROSS"),
      reason: `MACD bearish cross, EMA(20/50) aligned, RSI ${Math.round(rsi)}`,
    });
  }

  // Engine 5: Volume surge + momentum
  if (enabled("VOLUME_MOMENTUM") && currentVol > avgVol * 2.5 && price > sma20 && rsi > 50 && rsi < 65) {
    signals.push({
      engine: "VOLUME_MOMENTUM",
      signal: "BUY",
      targetPrice: Math.round((price + range * 0.7) * 100) / 100,
      stopLoss: Math.round((sma20 - atr) * 100) / 100,
      durationDays: estimateDurationDays(candles),
      confidence: "medium",
      weight: weightOf("VOLUME_MOMENTUM"),
      reason: `Massive volume surge (${Math.round(volumeMultiple(currentVol, avgVol))}x avg), price above SMA(20)`,
    });
  } else if (enabled("VOLUME_MOMENTUM") && currentVol > avgVol * 2.5 && price < sma20 && rsi < 50 && rsi > 35) {
    signals.push({
      engine: "VOLUME_MOMENTUM",
      signal: "SELL",
      targetPrice: Math.round((price - range * 0.7) * 100) / 100,
      stopLoss: Math.round((sma20 + atr) * 100) / 100,
      durationDays: estimateDurationDays(candles),
      confidence: "medium",
      weight: weightOf("VOLUME_MOMENTUM"),
      reason: `Massive volume surge (${Math.round(volumeMultiple(currentVol, avgVol))}x avg), price below SMA(20)`,
    });
  }

  // Engine 6: Anchored VWAP reclaim / rejection
  // Price reclaiming the anchored VWAP of the last swing low is treated as
  // demand returning; rejection from above is the mirror case.
  const avwapLow = calculateAnchoredVwap(candles, "low");
  const avwapHigh = calculateAnchoredVwap(candles, "high");

  if (enabled("ANCHORED_VWAP") && avwapLow && price > avwapLow.value && prev.close <= avwapLow.value && rsi < 65) {
    signals.push({
      engine: "ANCHORED_VWAP",
      signal: "BUY",
      targetPrice: Math.round((price + range * 1.2) * 100) / 100,
      stopLoss: Math.round((avwapLow.value - atr * 0.5) * 100) / 100,
      durationDays: estimateDurationDays(candles),
      confidence: avwapLow.barsFromAnchor <= 10 ? "high" : "medium",
      weight: weightOf("ANCHORED_VWAP"),
      reason: `Reclaimed swing-low anchored VWAP (${avwapLow.value.toFixed(2)}, ${avwapLow.barsFromAnchor} bars since anchor), RSI ${Math.round(rsi)}`,
    });
  } else if (enabled("ANCHORED_VWAP") && avwapHigh && price < avwapHigh.value && prev.close >= avwapHigh.value && rsi > 35) {
    signals.push({
      engine: "ANCHORED_VWAP",
      signal: "SELL",
      targetPrice: Math.round((price - range * 1.2) * 100) / 100,
      stopLoss: Math.round((avwapHigh.value + atr * 0.5) * 100) / 100,
      durationDays: estimateDurationDays(candles),
      confidence: avwapHigh.barsFromAnchor <= 10 ? "high" : "medium",
      weight: weightOf("ANCHORED_VWAP"),
      reason: `Rejected from swing-high anchored VWAP (${avwapHigh.value.toFixed(2)}, ${avwapHigh.barsFromAnchor} bars since anchor), RSI ${Math.round(rsi)}`,
    });
  }

  // Engine 7: Liquidity sweep
  // A failed breakout through a recent extreme, ideally on expanding volume.
  const sweep = detectLiquiditySweep(candles, 20);
  if (enabled("LIQUIDITY_SWEEP") && sweep) {
    // A swept LOW is a bullish invalidation (bears were caught);
    // a swept HIGH is bearish.
    const direction = sweep.side === "low" ? "BUY" : "SELL";
    const strongVolume = sweep.volumeRatio > 1.2;
    signals.push({
      engine: "LIQUIDITY_SWEEP",
      signal: direction,
      targetPrice:
        direction === "BUY"
          ? Math.round((price + range * 1.3) * 100) / 100
          : Math.round((price - range * 1.3) * 100) / 100,
      // Stop goes on the far side of the swept level: above the high for a
      // short, below the low for a long. A fixed "-" put short stops on the
      // wrong side of entry.
      stopLoss:
        Math.round(
          (direction === "BUY"
            ? sweep.sweptLevel - atr * 0.5
            : sweep.sweptLevel + atr * 0.5) * 100
        ) / 100,
      durationDays: estimateDurationDays(candles),
      confidence: strongVolume ? "high" : "medium",
      weight: weightOf("LIQUIDITY_SWEEP"),
      reason: `Swept ${sweep.side} at ${sweep.sweptLevel.toFixed(2)} (${sweep.penetrationPct.toFixed(2)}% through) but closed back inside at ${sweep.close.toFixed(2)}; volume ${sweep.volumeRatio.toFixed(2)}x avg`,
    });
  }

  // Every engine above has now had a chance to fire. Only if none did is there
  // nothing to report. This guard must stay after ALL engines (including the
  // AVWAP and liquidity-sweep engines below Engine 5), otherwise a stock that
  // only trips those two is silently dropped.
  if (signals.length === 0) return null;

  // Resolve conflicts and determine final signal
  const buyCount = signals.filter((s) => s.signal === "BUY").length;
  const sellCount = signals.filter((s) => s.signal === "SELL").length;

  let finalSignal: "BUY" | "SELL" | "CONFLICT" | "NONE";
  let finalConfidence: "high" | "medium" | "low" = "low";
  let finalTarget = 0;
  let finalStopLoss = 0;
  let finalDuration = 0;
  let agreeCount = 0;
  let resolvedByWeight = false;

  const buySignals = signals.filter((s) => s.signal === "BUY");
  const sellSignals = signals.filter((s) => s.signal === "SELL");

  const buyWeight = buySignals.reduce((s, sig) => s + sig.weight, 0);
  const sellWeight = sellSignals.reduce((s, sig) => s + sig.weight, 0);

  // Weighted vote settles the direction. A vote count is no longer required to
  // differ: a lone high-weight engine (e.g. LIQUIDITY_SWEEP at 1.0) outranks a
  // lone low-weight one (e.g. RSI_REVERSAL at 0.6). CONFLICT is now reserved for
  // a true dead heat, where equal weight still fails to separate the sides.
  // Compare with an epsilon: weights are summed floats, so an "exact" equality
  // test is one strategy.json edit away from a directionally random tiebreak.
  const tie =
    buySignals.length > 0 &&
    sellSignals.length > 0 &&
    Math.abs(buyWeight - sellWeight) < 1e-9;

  if (tie) {
    finalSignal = "CONFLICT";
    finalConfidence = "low";
    finalTarget = 0;
    finalStopLoss = 0;
    finalDuration = 0;
    agreeCount = buySignals.length;
  } else {
    const winner = buyWeight > sellWeight ? "BUY" : "SELL";
    const winningSignals = winner === "BUY" ? buySignals : sellSignals;
    const agreeing = winningSignals.length;
    const dissenting = winner === "BUY" ? sellSignals.length : buySignals.length;

    finalSignal = winner;
    // Confidence reflects how much of the total weight backs the chosen side.
    const totalWeight = buyWeight + sellWeight;
    const backing = (winner === "BUY" ? buyWeight : sellWeight) / totalWeight;
    finalConfidence =
      agreeing >= 3 && backing >= 0.7 ? "high" : backing >= 0.6 ? "medium" : "low";

    // Pick ONE agreeing engine as the representative for BOTH the target and
    // the stop: the engine whose entry-to-target distance is closest to the
    // median of the winning side. The old code averaged every target but took
    // the single tightest stop, which forged a setup no engine actually
    // proposed — a far target paired with the most pessimistic invalidation,
    // systematically understating R and distorting win rate.
    const entry = price;
    const dists = winningSignals.map((s) => Math.abs(s.targetPrice - entry));
    const sorted = [...dists].sort((a, b) => a - b);
    const medianDist = sorted[Math.floor(sorted.length / 2)];
    let rep = winningSignals[0];
    let bestGap = Infinity;
    for (let i = 0; i < winningSignals.length; i++) {
      const gap = Math.abs(dists[i] - medianDist);
      if (gap < bestGap) {
        bestGap = gap;
        rep = winningSignals[i];
      }
    }
    finalTarget = rep.targetPrice;
    finalStopLoss = rep.stopLoss;

    finalDuration = Math.round(
      winningSignals.reduce((s, sig) => s + sig.durationDays, 0) / winningSignals.length
    );
    agreeCount = agreeing;
    resolvedByWeight = dissenting > 0 && buyCount === sellCount;
  }

  return {
    symbol: "", // Will be set by caller
    signals,
    finalSignal,
    resolvedByWeight,
    targetPrice: finalTarget,
    stopLoss: finalStopLoss,
    durationDays: finalDuration,
    currentPrice: price,
    confidence: finalConfidence,
    agreeCount,
    totalEngines: signals.length,
    lastUpdated: new Date().toISOString(),
  };
}