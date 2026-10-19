import { Candle } from "./signals.js";

/**
 * Anchored VWAP and liquidity-sweep detection, both computed from OHLCV bars only.
 *
 * Deliberately absent here: order flow and volume profile. Those need per-trade
 * direction (delta, CVD) and volume-at-price buckets respectively. Daily bars
 * carry neither, so approximating them would produce confident-looking numbers
 * with no real meaning. Kite exposes no trade tape, so they cannot be done here
 * at all.
 */

// Typical price is the standard VWAP input: (high + low + close) / 3.
function typicalPrice(c: Candle): number {
  return (c.high + c.low + c.close) / 3;
}

/**
 * Find a swing pivot to anchor VWAP to.
 *
 * A pivot low/high needs `strength` bars on BOTH sides, so it is only
 * detectable once `strength` bars have closed since. The most recent
 * confirmed pivot wins, because VWAP is most meaningful anchored to the
 * most recent structural event.
 */
export function findSwingPivot(
  candles: Candle[],
  kind: "low" | "high",
  strength = 3
): number | null {
  for (let i = candles.length - strength - 1; i >= strength; i--) {
    const window = candles.slice(i - strength, i + strength + 1);
    // The pivot candidate itself must be compared on the same axis as its
    // neighbours: a pivot HIGH is a bar whose HIGH exceeds every other high in
    // the window, a pivot LOW is a bar whose LOW is below every other low.
    // Reading the low for both made every high-pivot check compare lows, so
    // findSwingPivot(_, "high") never fired and the AVWAP short engine was dead.
    const value = kind === "low" ? candles[i].low : candles[i].high;
    const isPivot = window.every(
      (c, idx) =>
        idx === strength ||
        (kind === "low" ? value <= c.low : value >= c.high)
    );
    if (isPivot) return i;
  }
  return null;
}

export interface AnchoredVwap {
  value: number;
  anchorIndex: number;
  anchorDate: number;
  barsFromAnchor: number;
}

/**
 * Anchored VWAP: cumulative sum of (typical price x volume) divided by cumulative
 * volume, measured from an anchor bar. Returns null when no pivot exists.
 */
export function calculateAnchoredVwap(
  candles: Candle[],
  kind: "low" | "high" = "low",
  strength = 3
): AnchoredVwap | null {
  const anchorIndex = findSwingPivot(candles, kind, strength);
  if (anchorIndex === null || anchorIndex >= candles.length - 1) return null;

  let cumPV = 0;
  let cumV = 0;
  for (let i = anchorIndex; i < candles.length; i++) {
    const c = candles[i];
    const v = c.volume || 0;
    cumPV += typicalPrice(c) * v;
    cumV += v;
  }

  if (cumV <= 0) return null;

  return {
    value: cumPV / cumV,
    anchorIndex,
    anchorDate: candles[anchorIndex].date,
    barsFromAnchor: candles.length - 1 - anchorIndex,
  };
}

/**
 * Liquidity sweep: price trades through a recent swing extreme but closes back
 * inside the prior range. This is a failed breakout — the side that pushed
 * through got absorbed, which is the invalidation many swing traders watch for.
 *
 * "Recent" means the prior `lookback` bars excluding the current one, so the
 * level being swept is genuinely established structure, not the current bar.
 */
export interface SweepResult {
  side: "low" | "high";
  sweptLevel: number;
  close: number;
  penetrationPct: number;
  volumeRatio: number;
}

export function detectLiquiditySweep(
  candles: Candle[],
  lookback = 20
): SweepResult | null {
  if (candles.length < lookback + 6) return null;

  const current = candles[candles.length - 1];
  const prior = candles.slice(-(lookback + 1), -1);

  const priorLow = Math.min(...prior.map((c) => c.low));
  const priorHigh = Math.max(...prior.map((c) => c.high));

  const avgVol =
    Math.max(1, prior.reduce((s, c) => s + c.volume, 0) / prior.length);
  // Cap the multiple: a single-share prior bar makes avgVol ~1, and the raw
  // ratio would read "millions x avg", falsely promoting a sweep to high
  // confidence. 100x is already an extraordinary session.
  const volumeRatio = Math.min(current.volume / avgVol, 100);

  // Swept the low but the close did not follow through.
  if (current.low < priorLow && current.close > priorLow) {
    return {
      side: "low",
      sweptLevel: priorLow,
      close: current.close,
      penetrationPct: ((priorLow - current.low) / priorLow) * 100,
      volumeRatio,
    };
  }

  // Swept the high but the close did not follow through.
  if (current.high > priorHigh && current.close < priorHigh) {
    return {
      side: "high",
      sweptLevel: priorHigh,
      close: current.close,
      penetrationPct: ((current.high - priorHigh) / priorHigh) * 100,
      volumeRatio,
    };
  }

  return null;
}