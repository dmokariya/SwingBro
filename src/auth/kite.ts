import { KiteConnect } from "kiteconnect";
import { existsSync, unlinkSync } from "fs";
import { dataFile, readJson, writeJson } from "../storage.js";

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
// IST is a fixed UTC+5:30, so this is a pure arithmetic check with no tz database.
export function tokenExpiry(obtainedAt: string): Date {
  const d = new Date(obtainedAt);
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + 24.5 * 3600 * 1000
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

function isRateLimited(message?: string): boolean {
  return !!message && /too many requests|rate limit/i.test(message);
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
  opts: { retries?: number } = {}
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
        signal: AbortSignal.timeout(15000),
      });

      const body: any = await http.json().catch(() => null);

      if (body?.status === "success" || http.ok) {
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
      res = { ok: false, status: 0, errorType: "NetworkException", message: e.message };
    }

    const rateLimited = !res.ok && isRateLimited(res.message);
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
