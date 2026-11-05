import { join } from "path";
import { KiteTokens, kiteGet } from "../auth/kite.js";
import type { Candle } from "../engine/signals.js";
import { dataFile, readJson, writeJson } from "../storage.js";
import { istDateStr } from "../time.js";

interface CacheEntry {
  fetchedAt: string;
  /** Requested range, used to decide whether an existing cache is reusable. */
  from: string;
  to: string;
  candles: Candle[];
}

const CACHE_SUBDIR = "backtest-cache";
// A cached window older than this is refetched even when it nominally covers
// the request: daily bars for the most recent sessions (including today's
// completed bar) may not have existed when the cache was written.
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function cacheFile(token: number): string {
  return dataFile(join(CACHE_SUBDIR, `${token}.json`));
}

/**
 * Daily OHLCV for one instrument, cached on disk.
 *
 * A full-universe backtest is hundreds of historical calls; caching means the
 * second and later runs are instant. The cache is reused when its window
 * covers the request (a wider `from` transparently triggers a refetch) AND the
 * cache is fresh. When the cached `to` extends past the requested `to`, the
 * candles are clipped down rather than discarded — the old strict
 * `cached.to >= toStr` check threw away a perfectly good 2-year window because
 * it also contained the last few days.
 */
export async function loadDailyHistory(
  tokens: KiteTokens,
  token: number,
  from: Date,
  to: Date,
  opts: { noCache?: boolean; maxAgeMs?: number } = {}
): Promise<Candle[]> {
  const file = cacheFile(token);
  const fromStr = istDateStr(from);
  const toStr = istDateStr(to);

  if (!opts.noCache) {
    const cached = readJson<CacheEntry | null>(file, null);
    if (cached?.candles?.length && cached.from <= fromStr && cached.to >= toStr) {
      const age = Date.now() - new Date(cached.fetchedAt).getTime();
      const maxAge = opts.maxAgeMs ?? CACHE_MAX_AGE_MS;
      if (Number.isFinite(age) && age <= maxAge) {
        const toMs = to.getTime();
        return cached.candles.filter((c) => c.date <= toMs);
      }
    }
  }

  const res = await kiteGet<{ candles: any[][] }>(
    tokens,
    `/instruments/historical/${token}/day`,
    { from: fromStr, to: toStr },
    { retries: 3 }
  );
  if (!res.ok || !res.data?.candles?.length) {
    throw new Error(res.message || `HTTP ${res.status} for token ${token}`);
  }

  const candles: Candle[] = res.data.candles
    .map((c) => ({
      date: new Date(c[0]).getTime(),
      open: c[1] as number,
      high: c[2] as number,
      low: c[3] as number,
      close: c[4] as number,
      volume: (c[5] ?? 0) as number,
    }))
    .sort((a, b) => a.date - b.date);

  writeJson(file, { fetchedAt: new Date().toISOString(), from: fromStr, to: toStr, candles });
  return candles;
}
