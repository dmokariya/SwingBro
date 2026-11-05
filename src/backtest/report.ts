import type { Bucket } from "../analytics/scorecard.js";
import type { BacktestReport } from "./run.js";
import type { SweepRow, WalkForwardResult } from "./research.js";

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
    r(b.costR).padStart(7),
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
  "costR".padStart(7),
  "totR".padStart(9),
].join("");

function table(title: string, buckets: Bucket[]): string {
  if (!buckets.length) return `${title}: (none)`;
  return `${title}\n${HEADER}\n${buckets.map(row).join("\n")}`;
}

export function formatReport(report: BacktestReport): string {
  const cfg = report.config;
  const lines = [
    `Backtest ${report.generatedAt}`,
    `config=${cfg.name}  entry=${report.entry}  stop=${cfg.stopMultiple}x  target=${cfg.targetMultiple}x  ` +
      `topN=${cfg.topNPerDay}  minScore=${cfg.minScore}  minConf=${cfg.minConfidence}  ` +
      `maxOpen=${cfg.maxConcurrentPositions}  breakeven=${cfg.breakevenAtR}R  regimeGate=${cfg.regimeGate}`,
    `symbols=${report.symbols}  failed=${report.failed}  trades=${report.trades}`,
    "",
    ...(report.notes?.length ? report.notes.map((n) => `NOTE: ${n}`) : []),
    ...(report.notes?.length ? [""] : []),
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

const SWEEP_HEADER = [
  "config".padEnd(12),
  "stop".padStart(5),
  "tgt".padStart(4),
  "topN".padStart(5),
  "trades".padStart(7),
  "win%".padStart(6),
  "avgPnl".padStart(9),
  "expR".padStart(9),
  "costR".padStart(7),
  "totR".padStart(9),
].join("");

function sweepRow(rw: SweepRow): string {
  const c = rw.config;
  const wr = rw.winRate == null ? " n/a" : `${rw.winRate.toFixed(0)}%`;
  return [
    c.name.padEnd(12),
    String(c.stopMultiple).padStart(5),
    String(c.targetMultiple).padStart(4),
    String(c.topNPerDay).padStart(5),
    String(rw.trades).padStart(7),
    wr.padStart(6),
    pct(rw.avgPnlPct).padStart(9),
    r(rw.expectancyR).padStart(9),
    r(rw.costR).padStart(7),
    r(rw.totalR).padStart(9),
  ].join("");
}

export function formatSweep(rows: SweepRow[]): string {
  return `SWEEP (ranked by expectancy)\n${SWEEP_HEADER}\n${rows.map(sweepRow).join("\n")}`;
}

export function formatWalkForward(result: WalkForwardResult): string {
  const header = [
    "config".padEnd(12),
    "shape".padEnd(20),
    "IS n".padStart(6),
    "IS expR".padStart(9),
    "OOS n".padStart(6),
    "OOS win%".padStart(9),
    "OOS expR".padStart(9),
    "trust".padStart(6),
  ].join("");

  const lines = result.rows.map((row) => {
    const mark = row.config.name === result.selectedConfig.name ? "  <== selected" : "";
    const wr = row.oosWinRate == null ? " n/a" : `${row.oosWinRate.toFixed(0)}%`;
    return (
      [
        row.config.name.padEnd(12),
        row.label.padEnd(20),
        String(row.isTrades).padStart(6),
        r(row.isExpectancyR).padStart(9),
        String(row.oosTrades).padStart(6),
        wr.padStart(9),
        r(row.oosExpectancyR).padStart(9),
        (row.trusted ? "yes" : "-").padStart(6),
      ].join("") + mark
    );
  });

  const trusted = result.rows.filter((row) => row.trusted);
  const summary = trusted.length
    ? [
        "",
        `SELECTED ON IN-SAMPLE (positive IS expectancy, >=${result.minIsTrades} trades):`,
        ...trusted.map(
          (row) =>
            `  ${row.config.name} (${row.label})  IS ${r(row.isExpectancyR)} ` +
              `(cost ${r(row.isCostR)})  OOS ${r(row.oosExpectancyR)} ` +
              `(cost ${r(row.oosCostR)}) [OOS reported, not selected on]`
        ),
      ]
    : ["", "IN-SAMPLE: nothing cleared the expectancy floor — no config is worth trading."];

  return [
    `WALK-FORWARD  split=${result.splitDate.slice(0, 10)}  minIStrades=${result.minIsTrades}`,
    header,
    ...lines,
    ...summary,
    "",
    `SELECTED: ${result.selectedConfig.name} — chosen by in-sample expectancy alone.`,
  ].join("\n");
}
