import type { Candidate } from "../engine/signals.js";
import type { MarketContext } from "../engine/context.js";
import type { TrackedTrade, TradeSummary } from "../tracker/trades.js";
import type { Scorecard } from "../analytics/scorecard.js";
import type { WalkForwardResult } from "../backtest/research.js";
import type { BacktestReport } from "../backtest/run.js";
import { strategyFingerprint, type StrategyConfig } from "../strategy/config.js";
import { isSameISTDay, tradingDaysBetween } from "../time.js";

export interface BriefingScan {
  scannedAt: string;
  scanned: number;
  failed: number;
  failedSymbols?: string[];
  universe?: number;
  context?: MarketContext;
  gated?: number;
  liquidityFiltered?: number;
}

export interface BriefingInput {
  auth: {
    authenticated: boolean;
    message: string;
    source: string | null;
    userId: string | null;
    expiresAt: string | null;
  };
  scan: BriefingScan | null;
  candidates: Candidate[];
  trades: TrackedTrade[];
  summary: TradeSummary;
  scorecard: Scorecard;
  walkforward: WalkForwardResult | null;
  report: BacktestReport | null;
  strategy: StrategyConfig | null;
}

export interface BriefingSection {
  title: string;
  lines: string[];
}

export interface Briefing {
  asOf: string;
  headline: string;
  sections: BriefingSection[];
}

// "Today" is an IST calendar day, not the host timezone's — the trades were
// opened against NSE sessions.
const isToday = (iso: string | null | undefined) => !!iso && isSameISTDay(new Date(iso), new Date());

const signed = (n: number, unit = "", digits = 2) =>
  `${n >= 0 ? "+" : ""}${n.toFixed(digits)}${unit}`;

/**
 * Turn the current state into a plain-English briefing: what happened today,
 * what the book looks like, and what to watch next. Deliberately cautious in
 * tone — it is an interpretation of the numbers, not a recommendation.
 */
export function buildBriefing(input: BriefingInput): Briefing {
  const { auth, scan, candidates, trades, summary } = input;
  const sections: BriefingSection[] = [];
  const log: string[] = [];

  if (!auth.authenticated) {
    log.push(`You are not connected to Kite: ${auth.message}`);
  } else {
    log.push(
      `Connected${auth.userId ? ` as ${auth.userId}` : ""}${
        auth.source ? ` (${auth.source.replace("borrowed:", "session from ")})` : ""
      }.`
    );
  }

  // --- Market ---
  if (scan) {
    const when = new Date(scan.scannedAt);
    const ctx = scan.context;
    const bits = [
      `Last scan ran ${when.toLocaleString()} over ${scan.scanned} symbols.`,
    ];
    if (ctx) {
      const breadthPct = Math.round((ctx.breadth ?? 0) * 100);
      bits.push(
        `Breadth is ${breadthPct}% (share of names above their 50-day average), ` +
          `so the tape reads ${ctx.regime}.`
      );
    }
    if (scan.failed > 0) {
      const missing = scan.failedSymbols?.slice(0, 5).join(", ");
      bits.push(
        `Scan was partial: ${scan.failed} of ${
          scan.universe ?? scan.scanned + scan.failed
        } symbols failed${missing ? ` (${missing}${scan.failed > 5 ? ", ..." : ""})` : ""}. ` +
          `Breadth and candidates use ${scan.scanned} names.`
      );
    }
    if (scan.gated) {
      bits.push(`${scan.gated} BUY setups were held back by the regime gate.`);
    }
    sections.push({ title: "Market", lines: bits });
  } else {
    sections.push({
      title: "Market",
      lines: ["No scan has been run yet — press Scan Now to get today's read."],
    });
  }

  // --- Signals ---
  const buys = candidates.filter((c) => c.finalSignal === "BUY").length;
  const sells = candidates.filter((c) => c.finalSignal === "SELL").length;
  const conflicts = candidates.filter((c) => c.finalSignal === "CONFLICT").length;
  const top = [...candidates]
    .filter((c) => c.finalSignal === "BUY" || c.finalSignal === "SELL")
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    .slice(0, 3)
    .map(
      (c) =>
        `${c.symbol} (${c.finalSignal}, ${c.confidence} confidence, ` +
        `${c.agreeCount}/${c.totalEngines} engines${
          c.relStrength !== undefined ? `, RS ${signed(c.relStrength)}` : ""
        })`
    );
  sections.push({
    title: "Signals",
    lines: [
      `This scan produced ${candidates.length} candidates: ${buys} buy, ${sells} sell, ${conflicts} conflicted.`,
      ...(top.length ? [`Strongest: ${top.join("; ")}.`] : ["Nothing stood out."]),
    ],
  });

  // --- Today's activity + tracker ---
  const openedToday = trades.filter((t) => isToday(t.entryAt));
  const closedToday = trades.filter((t) => isToday(t.closedAt));
  const hits = closedToday.filter((t) => t.status === "target_hit").length;
  const stops = closedToday.filter((t) => t.status === "stop_hit").length;

  const activity: string[] = [];
  activity.push(openedToday.length ? `${openedToday.length} new trades logged today.` : "No new trades today.");
  if (closedToday.length) {
    activity.push(
      `${closedToday.length} trades closed: ${hits} hit target, ${stops} hit stop, ` +
        `${closedToday.length - hits - stops} timed out.`
    );
  } else {
    activity.push("No trades closed today.");
  }
  sections.push({ title: "Today", lines: activity });

  const wr = summary.winRate;
  const exp = summary.expectancyR;
  sections.push({
    title: "Tracker",
    lines: [
      `${summary.open} trades open. ${summary.resolved} resolved so far.`,
      wr === null
        ? "Win rate not yet measurable."
        : `Win rate ${wr.toFixed(0)}% with expectancy ${
            exp === null ? "n/a" : signed(exp, "R")
          } across resolved trades.`,
      summary.totalR
        ? `Cumulative ${signed(summary.totalR, "R")} of risk-adjusted P&L.`
        : "Cumulative R is flat.",
    ],
  });

  // --- What to expect ---
  const expect: string[] = [];
  const regime = scan?.context?.regime;
  if (regime === "risk-off") {
    expect.push(
      "The tape is risk-off, so fresh long setups are being suppressed and existing longs face headwinds. Expect fewer, lower-quality buy signals until breadth recovers."
    );
  } else if (regime === "risk-on") {
    expect.push("The tape is risk-on, which historically favours the momentum-style engines.");
  } else if (regime) {
    expect.push("The tape is neutral — expect mixed follow-through.");
  }

  // Expiring soon = 3 or fewer TRADING days left before the horizon; the old
  // calendar-day comparison miscounted every weekend.
  const expiringSoon = trades.filter(
    (t) =>
      (t.status === "tracking" || t.status === "pending") &&
      tradingDaysBetween(new Date(), new Date(t.expectedBy)) <= 3
  ).length;
  if (expiringSoon) {
    expect.push(`${expiringSoon} open trades hit their expected horizon within 3 trading days.`);
  }
  const overdue = trades.filter(
    (t) =>
      (t.status === "tracking" || t.status === "pending") &&
      new Date(t.expectedBy).getTime() < Date.now()
  ).length;
  if (overdue) {
    expect.push(
      `${overdue} open trade(s) are past their expected horizon — they only stay open because no refresh has resolved them yet.`
    );
  }
  if (auth.expiresAt) {
    expect.push(`Kite session expires ${new Date(auth.expiresAt).toLocaleString()}; you will need to re-login after that.`);
  }
  sections.push({ title: "What to expect", lines: expect.length ? expect : ["Not much to call right now."] });

  // --- Research ---
  const wf = input.walkforward;
  const research: string[] = [];
  if (wf) {
    // Report the config chosen on IN-SAMPLE expectancy and its out-of-sample
    // result as a held-out check. The old briefing ranked the whole pool by
    // OOS expectancy and named the winner "best", which reuses the holdout for
    // selection — the exact overfitting a walk-forward split exists to prevent.
    const selectedRow = wf.rows.find((r) => r.config.name === wf.selectedConfig.name);
    if (selectedRow) {
      research.push(
        `Walk-forward split at ${wf.splitDate.slice(0, 10)}. Selected ${selectedRow.config.name} ` +
          `(${selectedRow.label}) on in-sample expectancy ${selectedRow.isExpectancyR?.toFixed(2) ?? "n/a"}R ` +
          `over ${selectedRow.isTrades} trades. Held-out out-of-sample: ` +
          `${selectedRow.oosExpectancyR?.toFixed(2) ?? "n/a"}R over ${selectedRow.oosTrades} trades` +
          `${selectedRow.oosWinRate != null ? `, ${selectedRow.oosWinRate.toFixed(0)}% wins` : ""}. ` +
          `OOS is a check, not a ranking — a weak OOS number means the in-sample edge did not generalize.`
      );
      if (selectedRow.isExpectancyR === null || selectedRow.isExpectancyR <= 0) {
        research.push(
          "No config cleared a positive in-sample expectancy floor under the current simulator. " +
            "Treat every live setup as unvalidated and paper-trade only until a fresh walk-forward finds an edge."
        );
      }
    } else {
      research.push(
        `Walk-forward split at ${wf.splitDate.slice(0, 10)}; no config cleared the in-sample trade floor.`
      );
    }
  }
  if (wf && input.strategy) {
    const live = strategyFingerprint(input.strategy);
    if (live !== strategyFingerprint(wf.selectedConfig)) {
      research.push(
        `Live strategy ${input.strategy.name} differs from the walk-forward selection ` +
          `${wf.selectedConfig.name}; live results may not match the validated config.`
      );
    }
  }
  if (input.report) {
    const o = input.report.scorecard.overall;
    research.push(
      `Last backtest: ${input.report.trades} trades, expectancy ${
        o.expectancyR === null ? "n/a" : signed(o.expectancyR, "R")
      }. Sample is the current Nifty 500 list replayed over history (survivorship bias), ` +
        `with realistic delivery costs (STT, exchange, GST, stamp, DP and slippage) deducted.`
    );
    if (input.strategy && strategyFingerprint(input.report.config) !== strategyFingerprint(input.strategy)) {
      research.push(
        `Note: that backtest used ${input.report.config.name}, not the live ${input.strategy.name}; ` +
          `rerun it to validate the live config.`
      );
    }
  }
  if (research.length) sections.push({ title: "Research", lines: research });

  // Headline: the one sentence that matters most.
  let headline: string;
  if (!auth.authenticated) {
    headline = "Not connected to Kite — log in to run today's scan.";
  } else if (regime === "risk-off") {
    headline = `Risk-off tape (breadth ${Math.round((scan?.context?.breadth ?? 0) * 100)}%): ${buys} buy setups found, but the odds favour patience.`;
  } else {
    headline = `${candidates.length} setups today — ${buys} buy, ${sells} sell; ${summary.open} trades open.`;
  }

  return { asOf: new Date().toISOString(), headline, sections };
}
