import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { KiteTokens, saveTokens, loadTokens, isTokenLive } from "./kite.js";

/**
 * Read-only access to a session token that another local app already holds.
 *
 * Kite's redirect_url is fixed per API key in the Kite console, so only one
 * local app can own the login callback. Rather than fighting over it, SwingBro
 * borrows a token that a sibling app has already obtained. This module only ever
 * READS the other app's file — it never writes to it, and the sibling app stays
 * the single source of truth.
 *
 * Nothing here is Kite-specific: each entry is a file that holds an already
 * valid access token, plus how to interpret its timestamp.
 */
interface BorrowSource {
  name: string;
  file: string;
  // Maps that file's fields onto our token shape.
  token: string[];
  publicToken?: string[];
  userId?: string[];
  // Field holding the login timestamp, used to derive our own obtained_at.
  timestamp?: string;
}

const ZEBRA_ROOT = process.env.ZEBRA_ROOT || join(process.env.HOME || "/tmp", "Documents/GitHub/Zebra");

const SOURCES: BorrowSource[] = [
  {
    name: "Zebra",
    file: join(ZEBRA_ROOT, "data", "session.json"),
    token: ["accessToken", "access_token"],
    publicToken: ["publicToken", "public_token"],
    userId: ["userId", "user_id"],
    timestamp: "loginTime",
  },
];

function pick(obj: Record<string, any>, keys: string[] | undefined): string | undefined {
  if (!keys) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.length) return v;
  }
  return undefined;
}

function readBorrowed(source: BorrowSource, apiKey: string): KiteTokens | null {
  if (!existsSync(source.file)) return null;

  let parsed: Record<string, any>;
  try {
    parsed = JSON.parse(readFileSync(source.file, "utf-8"));
  } catch {
    return null;
  }

  const accessToken = pick(parsed, source.token);
  if (!accessToken) return null;

  // The sibling app's token is only usable if it was issued for OUR API key —
  // Kite binds access tokens to the key that produced them. The previous check
  // skipped verification when the sibling file simply omitted the key field,
  // which meant a file planted (or just misconfigured) at the borrow path could
  // hand us a foreign token that would then be adopted and written to our own
  // tokens.json. Require the key to be present AND to match.
  const siblingKey = pick(parsed, ["apiKey", "api_key"]);
  if (!siblingKey || !apiKey || siblingKey !== apiKey) return null;

  // Prefer the sibling's own login timestamp so we inherit its real expiry.
  // If absent, assume the token was issued within the last few hours rather than
  // back-dating it to something that would read as already expired.
  const observed = source.timestamp ? parsed[source.timestamp] : null;
  const obtained_at =
    typeof observed === "string" && !Number.isNaN(Date.parse(observed))
      ? new Date(observed).toISOString()
      : new Date().toISOString();

  return {
    api_key: apiKey,
    access_token: accessToken,
    public_token: pick(parsed, source.publicToken),
    user_id: pick(parsed, source.userId),
    obtained_at,
    source: `borrowed:${source.name}`,
  };
}

/**
 * Adopt a live token from a sibling app, if one is available and our own copy
 * is missing or stale. Returns the token in use after the attempt.
 */
export function refreshFromSibling(): { tokens: KiteTokens | null; adopted: boolean; from?: string } {
  const current = loadTokens();
  if (isTokenLive(current)) {
    return { tokens: current, adopted: false };
  }

  const apiKey = process.env.KITE_API_KEY || current?.api_key || "";
  if (!apiKey) return { tokens: current, adopted: false };

  for (const source of SOURCES) {
    const borrowed = readBorrowed(source, apiKey);
    if (!borrowed) continue;
    if (!isTokenLive(borrowed)) continue;
    saveTokens(borrowed);
    return { tokens: borrowed, adopted: true, from: source.name };
  }

  return { tokens: current, adopted: false };
}
