import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import router from "./app.js";
import { NIFTY_500 } from "../engine/nifty500.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

// Boot the real router on an ephemeral port. This is the check the old CI
// lacked: it would catch a router that fails to mount, a handler that throws at
// request time, and (see the last test) a build that omits the dashboard.
test("the API mounts and serves its read routes", async (t) => {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use("/api", router);
  app.use(express.static(path.join(ROOT, "src", "server", "views")));

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  for (const route of [
    "/api/candidates",
    "/api/history",
    "/api/trades",
    "/api/scorecard",
    "/api/sweep",
    "/api/walkforward",
    "/api/forward",
    "/api/backtest",
  ]) {
    const res = await fetch(base + route);
    assert.equal(res.status, 200, `${route} returned ${res.status}`);
    assert.match(res.headers.get("content-type") ?? "", /json/, `${route} was not JSON`);
  }

  const page = await fetch(base + "/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /text\/html/);
  assert.ok((await page.text()).includes("SwingBro"), "dashboard HTML missing");
});

test("the bundled universe is non-empty", () => {
  assert.ok(NIFTY_500.length >= 400, `universe shrank to ${NIFTY_500.length}`);
});

test("a built dist, when present, ships the dashboard next to the JS", () => {
  const distEntry = path.join(ROOT, "dist", "index.js");
  if (!existsSync(distEntry)) return; // source checkout where build has not run
  assert.ok(
    existsSync(path.join(ROOT, "dist", "server", "views", "index.html")),
    "dist/server/views/index.html is missing — the built server cannot serve the dashboard"
  );
});
