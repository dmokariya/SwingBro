import type { Candidate, EngineName } from "../engine/signals.js";
import type { StrategyConfig } from "./config.js";

const CONF_SCORE: Record<string, number> = { high: 3, medium: 2, low: 1 };

/**
 * A single ranking number for a candidate, used to pick the day's best signals.
 * It blends how much weight agrees, how unanimous the engines are, confidence,
 * and the reward:risk the setup offers. Deliberately additive and inspectable
 * rather than a black box, so it can be sanity-checked and tuned.
 */
export function scoreCandidate(c: Candidate, config: StrategyConfig): number {
  if (c.finalSignal !== "BUY" && c.finalSignal !== "SELL") return 0;

  const agreeing = c.signals.filter((s) => s.signal === c.finalSignal);
  const weighted = agreeing.reduce(
    (sum, s) => sum + (config.engines[s.engine as EngineName] ?? 0),
    0
  );
  const agreement = c.totalEngines > 0 ? c.agreeCount / c.totalEngines : 0;
  const confidence = CONF_SCORE[c.confidence] ?? 1;

  const risk = Math.abs(c.currentPrice - c.stopLoss);
  const reward = Math.abs(c.targetPrice - c.currentPrice);
  const rr = risk > 0 ? reward / risk : 0;

  return weighted + agreement * 2 + confidence * 0.5 + rr;
}
