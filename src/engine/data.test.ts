import test from "node:test";
import assert from "node:assert/strict";
import { scanAll } from "./data.js";
import type { KiteTokens } from "../auth/kite.js";

test("scanAll stops immediately when the watchdog signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();

  const tokens = {
    api_key: "test",
    access_token: "test",
    obtained_at: new Date().toISOString(),
    source: "test",
  } satisfies KiteTokens;

  await assert.rejects(
    () => scanAll(tokens, { signal: controller.signal }),
    /cancelled after watchdog timeout/
  );
});
