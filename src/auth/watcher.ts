import {
  isTokenLive,
  tokenExpiry,
  verifyToken,
  KiteTokens,
} from "../auth/kite.js";
import { refreshFromSibling } from "../auth/sibling.js";
import { notify } from "../notify.js";

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const INITIAL_CHECKED_AT = new Date(0).toISOString();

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
  checkedAt: INITIAL_CHECKED_AT,
  message: "Not checked yet",
};

let timer: ReturnType<typeof setInterval> | null = null;
let lastExpiryWarnedFor: string | null = null;

function logAuthTransition(
  wasAuthenticated: boolean,
  next: AuthState,
  tokens: KiteTokens | null
) {
  if (wasAuthenticated && !next.authenticated) {
    console.warn(`Kite session lost: ${next.message}`);
  }

  if (!next.authenticated || !next.expiresAt) return;
  const msLeft = new Date(next.expiresAt).getTime() - Date.now();
  const tokenKey = tokens?.obtained_at ?? next.obtainedAt;
  if (msLeft > 0 && msLeft <= 2 * 60 * 60 * 1000 && tokenKey && tokenKey !== lastExpiryWarnedFor) {
    const minutes = Math.max(1, Math.round(msLeft / 60_000));
    console.warn(
      `Kite session expires in ${minutes} min ` +
        `(${next.expiresAt}); re-login before then or scheduled scans will stop.`
    );
    notify(
      "SwingBro: Kite session expires soon",
      `The Kite session expires in ${minutes} min (${next.expiresAt}). Re-login before then or scheduled scans will be skipped.`
    );
    lastExpiryWarnedFor = tokenKey;
  }
}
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

// Alert once per losing transition. A daily Kite token expiring is normal, but
// silently losing the session means every scheduled scan is skipped until a
// human notices — exactly what happened while the app was left unattended.
let lastAlertKey: string | null = null;

function alertIfSessionLost(previous: AuthState, next: AuthState): void {
  if (next.authenticated) {
    lastAlertKey = null;
    return;
  }
  if (!next.configured) return;

  const key = next.expired
    ? `expired:${next.expiresAt ?? "unknown"}`
    : next.rejected
    ? `rejected:${next.message}`
    : null;
  if (!key || key === lastAlertKey) return;

  // Skip the first check when the app boots with no token at all; that is a
  // normal fresh install, not a lost session. A token that was live and has
  // now expired/rejected still alerts.
  const firstCheck = previous.checkedAt === INITIAL_CHECKED_AT;
  if (firstCheck && !next.expired && !next.rejected) return;

  lastAlertKey = key;
  notify(
    "SwingBro: Kite session lost",
    `${next.message} Scheduled scans will be skipped until a live session is available.`
  );
}

async function doCheck(): Promise<AuthState> {
  const previous = state;
  const wasAuthenticated = state.authenticated;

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
    logAuthTransition(wasAuthenticated, state, null);
    alertIfSessionLost(previous, state);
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
  logAuthTransition(wasAuthenticated, state, tokens);
  alertIfSessionLost(previous, state);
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
