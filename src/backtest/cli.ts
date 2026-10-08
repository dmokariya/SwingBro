import "../config.js";
import { NIFTY_500 } from "../engine/nifty500.js";
import { loadTokens } from "../auth/kite.js";
import { refreshFromSibling } from "../auth/sibling.js";
import { dataFile, writeJson } from "../storage.js";
import { loadDailyHistory } from "./fetch.js";
import { runBacktest, type BacktestInstrument } from "./run.js";
import { formatReport } from "./report.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

async function main() {
  // Borrow a live session if our own token is stale, same as the server does.
  refreshFromSibling();
  const tokens = loadTokens();
  if (!tokens?.access_token) {
    console.error("No Kite token available. Log in via the SwingBro UI, then retry.");
    process.exit(1);
  }

  const limit = Number(arg("limit")) || 50;
  const from = arg("from") ? new Date(arg("from") as string) : new Date(Date.now() - 2 * 365 * DAY_MS);
  const to = arg("to") ? new Date(arg("to") as string) : new Date();
  const entry = arg("entry") === "close" ? "close" : "nextOpen";
  const noCache = flag("no-cache");

  const wanted = arg("symbols")?.split(",").map((s) => s.trim().toUpperCase());
  const instruments: BacktestInstrument[] = NIFTY_500.filter(
    (i) => !wanted || wanted.includes(i.symbol)
  )
    .slice(0, limit)
    .map((i) => ({ symbol: i.symbol, token: i.token }));

  console.log(
    `Backtesting ${instruments.length} symbols ${from.toISOString().slice(0, 10)}..${to
      .toISOString()
      .slice(0, 10)} (entry=${entry})\n`
  );

  // Pace historical calls; Kite throttles per API key.
  let last = 0;
  const load = async (symbol: string, token: number) => {
    const wait = Math.max(0, last + 250 - Date.now());
    if (wait) await sleep(wait);
    last = Date.now();
    return loadDailyHistory(tokens, token, from, to, { noCache });
  };

  const report = await runBacktest({
    instruments,
    load,
    entry,
    breakevenAtR: Number(arg("breakeven-r") ?? process.env.BREAKEVEN_AT_R) || 0,
    onProgress: (done, total, symbol) => {
      if (done % 10 === 0 || done === total) {
        console.log(`  ${done}/${total} (${symbol})`);
      }
    },
  });

  writeJson(dataFile("backtest-report.json"), report);
  console.log(`\n${formatReport(report)}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
