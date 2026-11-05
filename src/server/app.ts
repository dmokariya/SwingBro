import { Router } from "express";
import {
  loadTokens,
  saveTokens,
  exchangeToken,
  generateAuthUrl,
  getApiKey,
  isTokenLive,
} from "../auth/kite.js";
import { scanAll } from "../engine/data.js";
import type { Candidate } from "../engine/signals.js";
import type { MarketContext } from "../engine/context.js";
import { NIFTY_500 } from "../engine/nifty500.js";
import { buildScorecard } from "../analytics/scorecard.js";
import {
  launchBacktest,
  getBacktestJob,
  loadBacktestReport,
} from "../backtest/job.js";
import type { WalkForwardResult, SweepRow } from "../backtest/research.js";
import type { ForwardPaperResult } from "../backtest/forward.js";
import { buildBriefing } from "./briefing.js";
import { checkAuth } from "../auth/watcher.js";
import {
  loadTrades,
  recordCandidates,
  refreshPrices,
  summarize,
} from "../tracker/trades.js";
import { dataFile, readJson, writeJson } from "../storage.js";
import { loadStrategyConfig } from "../strategy/config.js";
import { notify } from "../notify.js";

const CANDIDATES_FILE = dataFile("candidates.json");
const HISTORY_FILE = dataFile("history.json");
const META_FILE = dataFile("scan-meta.json");
const SWEEP_FILE = dataFile("last-sweep.json");
const WF_FILE = dataFile("last-walkforward.json");
const FORWARD_FILE = dataFile("last-forward-paper.json");

// Derived from the bundled constituent list so the number can never drift from
// the universe actually scanned.
const UNIVERSE = NIFTY_500.length;

export interface ScanMeta {
  scannedAt: string;
  scanned: number;
  failed: number;
  errors: string[];
  /** Every symbol that could not be scanned, so partial coverage is visible. */
  failedSymbols?: string[];
  rateLimited: boolean;
  universe: number;
  candidateCount?: number;
  openTrades?: number;
  /** Market context computed from the scanned universe. */
  context?: MarketContext;
  gated?: number;
  liquidityFiltered?: number;
  confidenceFiltered?: number;
}

export interface HistoryEntry {
  scannedAt: string;
  count: number;
  scanned: number;
  failed: number;
  trigger: string;
}

export function saveCandidates(candidates: Candidate[]): void {
  writeJson(CANDIDATES_FILE, candidates);
}

export function loadCandidates(): Candidate[] {
  return readJson<Candidate[]>(CANDIDATES_FILE, []);
}

export function loadHistory(): HistoryEntry[] {
  return readJson<HistoryEntry[]>(HISTORY_FILE, []);
}

export function saveScanMeta(meta: ScanMeta): void {
  writeJson(META_FILE, meta);
}

export function loadScanMeta(): ScanMeta | null {
  return readJson<ScanMeta | null>(META_FILE, null);
}

export function appendHistory(entry: HistoryEntry): void {
  const history = loadHistory();
  history.push(entry);
  if (history.length > 500) history.shift();
  writeJson(HISTORY_FILE, history);
}

let scanInFlight = false;
export function isScanning() {
  return scanInFlight;
}

// A full scan is paced at ~3 requests/second, so ~3 minutes is normal. Ten
// minutes means the run is wedged (network stall, retry storm) and must not be
// allowed to block every later scheduled slot.
const SCAN_TIMEOUT_MS = Number(process.env.SCAN_TIMEOUT_MS) || 10 * 60 * 1000;

export interface ScanJob {
  id: string;
  state: "running" | "done" | "error";
  startedAt: string;
  finishedAt: string | null;
  trigger: string;
  meta: ScanMeta | null;
  error: string | null;
}

// Recent jobs by id, so a poll after a restart or a second scan completes
// still resolves instead of falling through to "the current job, whatever that
// happens to be". Bounded: old jobs fall out of the map.
const MAX_JOB_HISTORY = 20;
const jobsById = new Map<string, ScanJob>();
let currentJob: ScanJob | null = null;

function rememberJob(job: ScanJob) {
  jobsById.set(job.id, job);
  currentJob = job;
  if (jobsById.size > MAX_JOB_HISTORY) {
    const oldest = jobsById.keys().next().value;
    if (oldest !== undefined) jobsById.delete(oldest);
  }
}

export function getScanJob(id: string): ScanJob | null {
  return jobsById.get(id) ?? null;
}

function startScan(trigger: string): ScanJob {
  const job: ScanJob = {
    id: `scan-${Date.now()}`,
    state: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    trigger,
    meta: null,
    error: null,
  };
  rememberJob(job);
  return job;
}

async function runScanJob(job: ScanJob) {
  const controller = new AbortController();
  let timedOut = false;
  const watchdog = setTimeout(() => {
    timedOut = true;
    controller.abort();
    const minutes = Math.round(SCAN_TIMEOUT_MS / 60_000);
    console.error(`Scan watchdog: ${job.trigger} scan exceeded ${minutes} min; cancelling.`);
    notify("SwingBro: scan timed out", `A ${job.trigger} scan exceeded ${minutes} minutes and was cancelled.`);
  }, SCAN_TIMEOUT_MS);

  try {
    const auth = await checkAuth();
    if (!auth.authenticated) throw new Error(auth.message);

    const tokens = loadTokens();
    if (!tokens?.access_token) throw new Error("No token available.");

    const {
      candidates,
      scanned,
      failed,
      failedSymbols,
      errors,
      rateLimited,
      context,
      gated,
      liquidityFiltered,
      confidenceFiltered,
    } = await scanAll(tokens, { signal: controller.signal });
    const scannedAt = new Date().toISOString();
    const meta = {
      scannedAt,
      scanned,
      failed,
      failedSymbols,
      errors,
      rateLimited,
      universe: UNIVERSE,
      context,
      gated,
      liquidityFiltered,
      confidenceFiltered,
    };

    if (failed > 0) {
      console.warn(
        `Scan incomplete: ${failed}/${UNIVERSE} symbols failed; breadth and ` +
          `candidates use ${scanned}. First: ${failedSymbols.slice(0, 10).join(", ")}` +
          `${failed > 10 ? ", ..." : ""}`
      );
    }

    saveCandidates(candidates);
    saveScanMeta(meta);
    appendHistory({ scannedAt, count: candidates.length, scanned, failed, trigger: job.trigger });

    const trades = await recordCandidates(candidates);
    const openBeforeRefresh = trades.filter(
      (t) => t.status === "tracking" || t.status === "pending"
    ).length;

    // Re-price open trades so the tracker reflects the latest bar. A failure here
    // must not invalidate a scan that already succeeded — except a watchdog
    // abort, which must surface rather than be swallowed.
    try {
      await refreshPrices(tokens, { signal: controller.signal });
    } catch (e) {
      if (controller.signal.aborted) throw e;
      /* tracker stays at its last known prices */
    }

    // Read the ledger back after the refresh: resolutions that happened during
    // it must be reflected in the count we report, or the log and trades.json
    // disagree (which made a past scan look like it had lost entries).
    const openTrades = loadTrades().filter(
      (t) => t.status === "tracking" || t.status === "pending"
    ).length;
    if (openTrades !== openBeforeRefresh) {
      console.log(`Tracker resolved ${openBeforeRefresh - openTrades} trade(s) during this scan.`);
    }

    job.meta = { ...meta, candidateCount: candidates.length, openTrades };
    job.state = "done";
    console.log(
      `Scan complete (${job.trigger}): ${candidates.length} candidates from ${scanned}/${UNIVERSE} ` +
        `symbols, regime ${context.regime} (breadth ${context.breadth ?? "n/a"}), ` +
        `${gated} gated, ${liquidityFiltered} illiquid, ${openTrades} open trades`
    );
  } catch (e) {
    job.state = "error";
    const reason = e instanceof Error ? e.message : "Scan failed";
    job.error = timedOut
      ? `Scan exceeded ${Math.round(SCAN_TIMEOUT_MS / 60_000)} minutes and was cancelled.`
      : reason;
    console.error(`Scan failed (${job.trigger}):`, job.error);
  } finally {
    clearTimeout(watchdog);
    job.finishedAt = new Date().toISOString();
    scanInFlight = false;
  }
}

/**
 * Single entry point shared by the manual route and the scheduler, so both
 * paths get identical side effects (persist, log trades, re-price).
 */
export async function launchScan(trigger: string): Promise<ScanJob> {
  if (scanInFlight && currentJob?.state === "running") {
    return currentJob;
  }
  const job = startScan(trigger);
  scanInFlight = true;
  void runScanJob(job);
  return job;
}

const router = Router();

/**
 * Async errors used to vanish: an Express 4 handler that returns a rejected
 * promise is NOT caught by the framework, so `await checkAuth()` throwing left
 * the request hanging and, with an unhandledRejection listener absent, could
 * take the process down. Every async route goes through this wrapper.
 */
function route(fn: (req: any, res: any) => Promise<unknown> | unknown) {
  return (req: any, res: any) => {
    try {
      const out = fn(req, res);
      if (out && typeof (out as Promise<unknown>).catch === "function") {
        (out as Promise<unknown>).catch((e) => {
          console.error(`Unhandled route error on ${req.method} ${req.path}:`, e);
          if (!res.headersSent) {
            res.status(500).json({ error: e instanceof Error ? e.message : "Internal error" });
          }
        });
      }
    } catch (e) {
      console.error(`Route error on ${req.method} ${req.path}:`, e);
      if (!res.headersSent) {
        res.status(500).json({ error: e instanceof Error ? e.message : "Internal error" });
      }
    }
  };
}

router.get("/candidates", (_req, res) => {
  res.json({ candidates: loadCandidates(), meta: loadScanMeta() });
});

router.get("/history", (_req, res) => {
  res.json({ history: loadHistory() });
});

// A full-universe scan takes ~90s, well past a comfortable request timeout, so
// the job is detached and the client polls for completion.
router.post(
  "/scan",
  route(async (_req, res) => {
    if (scanInFlight) {
      return res.json({ error: "A scan is already running.", job: currentJob });
    }

    const auth = await checkAuth();
    if (!auth.authenticated) {
      return res.json({ error: auth.message });
    }

    const job = await launchScan("manual");
    res.json({ jobId: job.id, state: job.state, startedAt: job.startedAt });
  })
);

router.get("/scan/:id", (req, res) => {
  const job = getScanJob(String(req.params.id));
  if (!job) {
    return res.json({ state: "idle", error: "Unknown scan id (it may predate a restart)." });
  }
  res.json({
    jobId: job.id,
    state: job.state,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    trigger: job.trigger,
    meta: job.meta,
    error: job.error,
  });
});

router.get("/trades", (_req, res) => {
  const trades = loadTrades();
  res.json({ trades, summary: summarize(trades) });
});

// Per-engine / direction / confidence / duration scorecard, recomputed from the
// ledger on every request so it always reflects the latest resolutions.
router.get("/scorecard", (_req, res) => {
  res.json(buildScorecard(loadTrades()));
});

// Last backtest report plus the status of any run in flight.
router.get("/backtest", (_req, res) => {
  res.json({ job: getBacktestJob(), report: loadBacktestReport() });
});

router.post("/backtest", (req, res) => {
  const job = launchBacktest(req.body || {});
  res.json({ jobId: job.id, state: job.state, startedAt: job.startedAt, error: job.error });
});

// Saved research artefacts from the sweep / walk-forward CLI runs.
router.get("/sweep", (_req, res) => {
  res.json({ rows: readJson<SweepRow[]>(SWEEP_FILE, []) });
});

router.get("/walkforward", (_req, res) => {
  res.json(readJson<WalkForwardResult | null>(WF_FILE, null));
});

router.get("/forward", (_req, res) => {
  res.json(readJson<ForwardPaperResult | null>(FORWARD_FILE, null));
});

// Plain-English briefing: what happened today and what to expect.
router.get(
  "/briefing",
  route(async (_req, res) => {
    const auth = await checkAuth();
    const trades = loadTrades();
    res.json(
      buildBriefing({
        auth: {
          authenticated: auth.authenticated,
          message: auth.message,
          source: auth.source,
          userId: auth.userId,
          expiresAt: auth.expiresAt,
        },
        scan: loadScanMeta(),
        candidates: loadCandidates(),
        trades,
        summary: summarize(trades),
        scorecard: buildScorecard(trades),
        walkforward: readJson<WalkForwardResult | null>(WF_FILE, null),
        report: loadBacktestReport(),
        strategy: loadStrategyConfig(),
      })
    );
  })
);

router.post(
  "/trades/refresh",
  route(async (_req, res) => {
    const auth = await checkAuth();
    if (!auth.authenticated) {
      return res.json({ error: auth.message });
    }
    const tokens = loadTokens();
    if (!tokens?.access_token) {
      return res.json({ error: "No token available." });
    }
    const { updated, failed } = await refreshPrices(tokens);
    const trades = loadTrades();
    res.json({ trades, summary: summarize(trades), updated, failed });
  })
);

router.get("/auth/url", (_req, res) => {
  if (!getApiKey()) {
    return res.json({ error: "KITE_API_KEY missing from .env" });
  }
  res.json({ url: generateAuthUrl(), note: "Kite redirects to whatever URL is registered for this API key." });
});

router.post(
  "/auth/adopt",
  route(async (_req, res) => {
    const state = await checkAuth();
    res.json(state);
  })
);

router.get(
  "/auth/callback",
  route(async (req, res) => {
    const { request_token, status } = req.query as Record<string, string>;
    if (!request_token) return res.send("Missing request_token.");
    if (status === "error") return res.send("Login failed. Try again.");

    try {
      const tokens = await exchangeToken(request_token);
      saveTokens(tokens);
      await checkAuth();
      res.send(
        `<html><body style="font-family:system-ui;background:#0a0a0f;color:#00d4aa;padding:40px">
       <h2>Connected.</h2>
       <p style="color:#888">You can close this tab.</p></body></html>`
      );
    } catch (e) {
      // The failure message comes from Kite and is echoed back; escape it so a
      // crafted error string cannot inject markup into this page.
      const message = e instanceof Error ? e.message : "Login failed";
      const safe = message.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      res.send(
        `<html><body style="font-family:system-ui;padding:40px">
      <h2 style="color:#ef4444">Failed: ${safe}</h2></body></html>`
      );
    }
  })
);

router.get(
  "/status",
  route(async (_req, res) => {
    const auth = await checkAuth();
    const trades = loadTrades();
    res.json({
      ...auth,
      apiKeyConfigured: !!getApiKey(),
      tokenOnDisk: isTokenLive(loadTokens()),
      scanning: scanInFlight,
      scanState: currentJob?.state ?? "idle",
      candidateCount: loadCandidates().length,
      lastScan: loadScanMeta()?.scannedAt ?? null,
      universe: UNIVERSE,
      tradeSummary: summarize(trades),
    });
  })
);

export default router;
