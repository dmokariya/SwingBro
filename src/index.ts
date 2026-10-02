import "./config.js";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";
import scanRouter, { launchScan } from "./server/app.js";
import { startScheduler, setScanRunner } from "./scheduler/scan.js";
import { startAuthWatcher, checkAuth } from "./auth/watcher.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const PORT = 7070;

app.use(express.json());
app.use("/api", scanRouter);
app.use(express.static(path.join(__dirname, "server", "views")));

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "server", "views", "index.html"));
});

app.listen(PORT, async () => {
  console.log(`SwingBro running at http://localhost:${PORT}`);

  // Watch auth continuously: pick up a live session from a sibling app if one
  // is available, otherwise wait for a manual Kite login.
  startAuthWatcher();

  // Scheduled scans reuse the manual path so both persist results, log trades
  // and re-price the tracker.
  setScanRunner((trigger) => launchScan(trigger));

  // The scheduler always runs; each tick re-checks auth before doing any work.
  startScheduler();

  const auth = await checkAuth();
  console.log(auth.authenticated ? `Session ready: ${auth.message}` : auth.message);
});
