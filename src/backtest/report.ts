import type { Bucket } from "../analytics/scorecard.js";
import type { BacktestReport } from "./run.js";

function pct(n: number | null): string {
  return n === null ? "  n/a" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
}

function r(n: number | null): string {
  return n === null ? " n/a" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}R`;
}

function row(b: Bucket): string {
  const wr = b.winRate === null ? " n/a" : `${b.winRate.toFixed(0)}%`;
  return [
    b.key.padEnd(22),
    String(b.trades).padStart(6),
    String(b.resolved).padStart(9),
    wr.padStart(6),
    pct(b.avgPnlPct).padStart(9),
    r(b.expectancyR).padStart(9),
    r(b.totalR).padStart(9),
  ].join("");
}

const HEADER = [
  "slice".padEnd(22),
  "trades".padStart(6),
  "resolved".padStart(9),
  "win%".padStart(6),
  "avgPnl".padStart(9),
  "expR".padStart(9),
  "totR".padStart(9),
].join("");

function table(title: string, buckets: Bucket[]): string {
  if (!buckets.length) return `${title}: (none)`;
  return `${title}\n${HEADER}\n${buckets.map(row).join("\n")}`;
}

export function formatReport(report: BacktestReport): string {
  const lines = [
    `Backtest ${report.generatedAt}`,
    `entry=${report.entry}  warmup=${report.warmup}  breakevenAtR=${report.breakevenAtR}  ` +
      `symbols=${report.symbols}  failed=${report.failed}  trades=${report.trades}`,
    "",
    table("OVERALL", [report.scorecard.overall]),
    "",
    table("BY ENGINE", report.scorecard.byEngine),
    "",
    table("BY DIRECTION", report.scorecard.byDirection),
    "",
    table("BY CONFIDENCE", report.scorecard.byConfidence),
    "",
    table("BY DURATION", report.scorecard.byDuration),
  ];

  if (report.dataWarnings.length) {
    lines.push("", "DATA WARNINGS (possible unadjusted corporate actions):");
    for (const w of report.dataWarnings) {
      lines.push(
        `  ${w.symbol} ${new Date(w.date).toISOString().slice(0, 10)} gap ${w.gapPct}%`
      );
    }
  }

  return lines.join("\n");
}
