import { join } from "path";
import { KiteTokens, kiteGet } from "../auth/kite.js";
import type { Candle } from "../engine/signals.js";
import { dataFile, readJson, writeJson } from "../storage.js";

interface CacheEntry {
  fetchedAt: string;
  /** Requested range, used to decide whether an existing cache is reusable. */
  from: string;
  to: string;
  candles: Candle[];
}

const CACHE_SUBDIR = "backtest-cache";

function toDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

function cacheFile(token: number): string {
  return dataFile(join(CACHE_SUBDIR, `${token}.json`));
}

/**
 * Daily OHLCV for one instrument, cached on disk.
 *
 * A full-universe backtest is hundreds of historical calls; caching means the
 * second and later runs are instant. Cache is reused only when it covers the
 * requested window, so a wider `from` transparently triggers a refetch.
 */
export async function loadDailyHistory(
  tokens: KiteTokens,
  token: number,
  from: Date,
  to: Date,
  opts: { noCache?: boolean } = {}
): Promise<Candle[]> {
  const file = cacheFile(token);
  const fromStr = toDateStr(from);
  const toStr = toDateStr(to);

  if (!opts.noCache) {
    const cached = readJson<CacheEntry | null>(file, null);
    if (cached?.candles?.length && cached.from <= fromStr && cached.to >= toStr) {
      return cached.candles;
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
