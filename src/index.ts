import "./config.js";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";
import scanRouter, { launchScan, loadHistory } from "./server/app.js";
import { startScheduler, setScanRunner, setLastScanAtProvider } from "./scheduler/scan.js";
import { startAuthWatcher, checkAuth } from "./auth/watcher.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// The API has no authentication and can trigger scans / read the trade ledger,
// so anything beyond loopback must be an explicit opt-in. DNS rebinding and
// CSRF against a loopback service are real: a hostile web page can make the
// browser send requests to 127.0.0.1:7070, and with no Host check the server
// answers them. Reject requests whose Host header is not this loopback
// endpoint, and reject cross-origin requests that could ride cookies (none are
// used here, but the check is cheap and future-proof).
const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${process.env.PORT || 7070}`,
  `localhost:${process.env.PORT || 7070}`,
  `[::1]:${process.env.PORT || 7070}`,
]);

const app = express();
const PORT = Number(process.env.PORT) || 7070;
// Bind loopback by default. Override with HOST=0.0.0.0 only if remote access
// is genuinely wanted; the Host check then accepts any host so the app remains
// usable from the LAN (put it behind your own reverse proxy for auth).
const HOST = process.env.HOST || "127.0.0.1";
const enforceHost = HOST === "127.0.0.1" || HOST === "localhost";

app.use((req, res, next) => {
  if (enforceHost && req.headers.host && !ALLOWED_HOSTS.has(req.headers.host)) {
    return res.status(403).json({ error: "Invalid Host header." });
  }
  const origin = req.headers.origin;
  if (origin) {
    try {
      const u = new URL(origin);
      if (enforceHost && !ALLOWED_HOSTS.has(u.host)) {
        return res.status(403).json({ error: "Cross-origin requests are not allowed." });
      }
    } catch {
      return res.status(400).json({ error: "Malformed Origin header." });
    }
  }
  next();
});

app.use(express.json({ limit: "1mb" }));
app.use("/api", scanRouter);
app.use(express.static(path.join(__dirname, "server", "views")));

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "server", "views", "index.html"));
});

// An unhandled rejection used to be silent in Node 15+ default mode and fatal
// in --unhandled-rejections=strict; either way the process's fate was
// accidental. Log it and keep serving.
process.on("unhandledRejection", (reason) => {
  console.error(
    "Unhandled promise rejection:",
    reason instanceof Error ? reason.stack ?? reason.message : reason
  );
});

app.listen(PORT, HOST, async () => {
  console.log(`SwingBro running at http://${HOST}:${PORT}`);

  // Watch auth continuously: pick up a live session from a sibling app if one
  // is available, otherwise wait for a manual Kite login.
  startAuthWatcher();

  // Scheduled scans reuse the manual path so both persist results, log trades
  // and re-price the tracker.
  setScanRunner((trigger) => launchScan(trigger));

  // A successful scan after a slot means that slot is already covered, even if
  // it was a manual one. This also stops a restart from re-running the slot.
  setLastScanAtProvider(() => {
    const history = loadHistory();
    const last = history[history.length - 1];
    return last ? new Date(last.scannedAt) : null;
  });

  // The scheduler always runs; each tick re-checks auth before doing any work.
  startScheduler();

  const auth = await checkAuth();
  console.log(auth.authenticated ? `Session ready: ${auth.message}` : auth.message);
});
