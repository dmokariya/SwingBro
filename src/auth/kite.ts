import { KiteConnect } from "kiteconnect";
import { unlinkSync } from "fs";
import { dataFile, readJson, writeJson } from "../storage.js";
import { toIST } from "../time.js";

const TOKENS_FILE = dataFile("tokens.json");

const KITE_ROOT = "https://api.kite.trade";
const KITE_VERSION = "3";

export interface KiteTokens {
  api_key: string;
  access_token: string;
  public_token?: string;
  user_id?: string;
  obtained_at: string;
  source: string;
}

export function getApiKey(): string {
  return process.env.KITE_API_KEY || "";
}

export function getApiSecret(): string {
  return process.env.KITE_API_SECRET || "";
}

export function saveTokens(tokens: KiteTokens): void {
  writeJson(TOKENS_FILE, tokens);
}

export function loadTokens(): KiteTokens | null {
  return readJson<KiteTokens | null>(TOKENS_FILE, null);
}

export function deleteTokens(): void {
  try {
    unlinkSync(TOKENS_FILE);
  } catch {
    /* already gone */
  }
}

// Kite access tokens expire at 06:00 IST on the day after they were issued.
// The old implementation anchored to the UTC calendar day of the login instant,
// which is a full day off whenever the login happens between 00:00 and 05:30
// IST (18:30-23:30 UTC the previous day) — exactly the window when a token
// obtained the previous evening would first be checked. Anchoring to the IST
// calendar day of the login makes the boundary correct for every hour.
export function tokenExpiry(obtainedAt: string): Date {
  const d = new Date(obtainedAt);
  if (Number.isNaN(d.getTime())) return new Date(0);
  const ist = toIST(d);
  // Midnight IST of the IST day *after* the login day, plus 6h = 06:00 IST.
  return new Date(
    Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1) +
      6 * 3600 * 1000 -
      5.5 * 3600 * 1000
  );
}

export function isTokenLive(tokens: KiteTokens | null): boolean {
  if (!tokens?.access_token) return false;
  return Date.now() < tokenExpiry(tokens.obtained_at).getTime();
}

export interface KiteResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  errorType?: string;
  message?: string;
}

export function getKiteInstance(tokens: KiteTokens): KiteConnect {
  const kite = new KiteConnect(tokens.api_key);
  kite.setAccessToken(tokens.access_token);
  return kite;
}

// Kite's historical-data endpoint is rate limited per API key. A silent
// "Too many requests" mid-scan would silently shrink the universe, so surface it
// as a distinct retryable error instead of a generic failure.
export const RATE_LIMITED = "RATE_LIMITED";

export class KiteRateLimitError extends Error {
  constructor() {
    super(RATE_LIMITED);
    this.name = "KiteRateLimitError";
  }
}

/** A transient transport failure, safe to retry in the next scan pass. */
export class KiteNetworkError extends Error {
  constructor(message: string) {
    super(message || "Kite API unreachable");
    this.name = "KiteNetworkError";
  }
}

function isRateLimited(status: number, message?: string, errorType?: string): boolean {
  return status === 429 || errorType === "TooManyRequests" || (!!message && /too many requests|rate limit/i.test(message));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The bundled kiteconnect 1.2.2 SDK passes access_token/api_key as query
// parameters, which Kite no longer accepts ("Invalid api_key or access_token").
// All data calls therefore go through this client, which uses the documented
// `Authorization: token <api_key>:<access_token>` header.
export async function kiteGet<T = any>(
  tokens: KiteTokens,
  path: string,
  params: Record<string, string | number> = {},
  opts: { retries?: number; signal?: AbortSignal } = {}
): Promise<KiteResult<T>> {
  const retries = opts.retries ?? 0;
  const qs = new URLSearchParams(
    Object.entries(params).map(([k, v]) => [k, String(v)])
  ).toString();

  const url = `${KITE_ROOT}${path}${qs ? `?${qs}` : ""}`;

  for (let attempt = 0; ; attempt++) {
    let res: KiteResult<T>;

    try {
      const http = await fetch(url, {
        headers: {
          Authorization: `token ${tokens.api_key}:${tokens.access_token}`,
          "X-Kite-Version": KITE_VERSION,
          Accept: "application/json",
        },
        // Per-request timeout plus an optional scan-level signal, so a hung
        // scan can be cancelled instead of blocking the next scheduled slot.
        signal: opts.signal
          ? AbortSignal.any([AbortSignal.timeout(15000), opts.signal])
          : AbortSignal.timeout(15000),
      });

      const body: any = await http.json().catch(() => null);

      // Kite returns HTTP 200 with status:"error" in the body for auth failures
      // (TokenException etc). Trust the body's status when it is present; the
      // old `body?.status === "success" || http.ok` accepted every 2xx as a
      // success, so a rejected token was read as an empty successful payload.
      const bodySaysError = body != null && body.status === "error";
      if (!bodySaysError && (body?.status === "success" || http.ok)) {
        res = { ok: true, status: http.status, data: body?.data ?? body };
      } else {
        res = {
          ok: false,
          status: http.status,
          errorType: body?.error_type,
          message: body?.message,
        };
      }
    } catch (e: any) {
      // A watchdog abort is final; do not retry it like a transient network
      // error, or cancellation would just extend the hang.
      if (opts.signal?.aborted) throw new Error("Scan cancelled after watchdog timeout.");
      res = { ok: false, status: 0, errorType: "NetworkException", message: e.message };
    }

    const rateLimited = !res.ok && isRateLimited(res.status, res.message, res.errorType);
    const retryable = rateLimited || res.errorType === "NetworkException";

    if (!retryable || attempt >= retries) {
      if (rateLimited) throw new KiteRateLimitError();
      return res;
    }

    // Back off, growing with each attempt.
    await sleep(600 * 2 ** attempt);
  }
}

// A single cheap call that only succeeds when the token is still accepted.
export async function verifyToken(
  tokens: KiteTokens
): Promise<{ valid: boolean; userId?: string; reason?: string }> {
  const res = await kiteGet<any>(tokens, "/portfolio/holdings");
  if (res.ok) return { valid: true };
  if (res.errorType === "NetworkException") {
    return { valid: false, reason: "Kite API unreachable" };
  }
  return { valid: false, reason: res.message || "Token rejected by Kite" };
}

export function generateAuthUrl(): string {
  const kite = new KiteConnect(getApiKey());
  return kite.loginUrl();
}

export async function exchangeToken(requestToken: string): Promise<KiteTokens> {
  const kite = new KiteConnect(getApiKey());
  const res = await kite.requestAccessToken(requestToken, getApiSecret());
  return {
    api_key: getApiKey(),
    access_token: res.access_token,
    public_token: res.public_token,
    user_id: res.user_id,
    obtained_at: new Date().toISOString(),
    source: "kite_login",
  };
}
