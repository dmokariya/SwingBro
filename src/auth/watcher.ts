import {
  isTokenLive,
  tokenExpiry,
  verifyToken,
  KiteTokens,
} from "../auth/kite.js";
import { refreshFromSibling } from "../auth/sibling.js";

const CHECK_INTERVAL_MS = 5 * 60 * 1000;

export interface AuthState {
  configured: boolean;
  authenticated: boolean;
  /** True when the token is past its 06:00 IST expiry boundary. */
  expired: boolean;
  /** True when Kite actively rejected an otherwise unexpired token. */
  rejected: boolean;
  source: string | null;
  userId: string | null;
  obtainedAt: string | null;
  expiresAt: string | null;
  checkedAt: string;
  message: string;
}

let state: AuthState = {
  configured: false,
  authenticated: false,
  expired: false,
  rejected: false,
  source: null,
  userId: null,
  obtainedAt: null,
  expiresAt: null,
  checkedAt: new Date(0).toISOString(),
  message: "Not checked yet",
};

let timer: ReturnType<typeof setInterval> | null = null;
/**
 * In-flight check, shared by concurrent callers. The old `if (checking) return
 * state` returned a possibly-stale snapshot and — worse — let a second caller
 * proceed while the first was mid-verification, so two checks could interleave
 * their writes to `state`. Callers now await the same promise.
 */
let inFlight: Promise<AuthState> | null = null;

function describe(tokens: KiteTokens | null): string {
  if (!tokens?.access_token) return "No token. Log in to Kite.";
  const expiry = tokenExpiry(tokens.obtained_at);
  if (Number.isNaN(expiry.getTime())) {
    // A corrupt obtained_at must not crash the watcher: tokenExpiry returns
    // epoch for unparseable input, which reads as expired rather than throwing
    // in toISOString().
    return "Token has an unreadable timestamp; log in again.";
  }
  if (Date.now() >= expiry.getTime()) {
    return `Token expired at ${expiry.toISOString()} (06:00 IST).`;
  }
  const source = tokens.source?.startsWith("borrowed:")
    ? `borrowed from ${tokens.source.split(":")[1]}`
    : tokens.source;
  return `Token valid until ${expiry.toISOString()} (${source}).`;
}

async function doCheck(): Promise<AuthState> {
  // Re-read the sibling session first; if that app has re-logged in, the token
  // in our own file is stale and should be replaced.
  const { tokens, adopted, from } = refreshFromSibling();

  if (!tokens?.access_token) {
    state = {
      ...state,
      configured: !!process.env.KITE_API_KEY,
      authenticated: false,
      expired: false,
      rejected: false,
      source: null,
      userId: null,
      obtainedAt: null,
      expiresAt: null,
      checkedAt: new Date().toISOString(),
      message: "No token. Log in to Kite.",
    };
    return state;
  }

  const expired = !isTokenLive(tokens);

  let rejected = false;
  let message = describe(tokens);
  if (!expired) {
    const check = await verifyToken(tokens);
    rejected = !check.valid;
    if (rejected) message = check.reason || "Token rejected by Kite.";
  }

  if (adopted) message = `Adopted live session from ${from}. ${message}`;

  const expiry = tokenExpiry(tokens.obtained_at);
  state = {
    configured: true,
    authenticated: !expired && !rejected,
    expired,
    rejected,
    source: tokens.source,
    userId: tokens.user_id ?? null,
    obtainedAt: tokens.obtained_at,
    expiresAt: Number.isNaN(expiry.getTime()) ? null : expiry.toISOString(),
    checkedAt: new Date().toISOString(),
    message,
  };
  return state;
}

export function checkAuth(): Promise<AuthState> {
  if (!inFlight) {
    inFlight = doCheck().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

export function getAuthState(): AuthState {
  return state;
}

export function startAuthWatcher() {
  if (timer) return;
  checkAuth().catch(() => {});
  timer = setInterval(() => {
    checkAuth().catch(() => {});
  }, CHECK_INTERVAL_MS);
}
