# SwingBro — A Nifty 500 scanner that grades its own calls

> Seven technical engines vote on daily bars, every suggestion is tracked to resolution, and a backtest says whether any of it beats doing nothing.

**Status:** Active — research tool; no order placement.

## What it is

SwingBro scans the 500 Nifty constituents through the Kite Connect historical-data API, runs seven signal engines over daily bars, resolves their votes into a BUY / SELL / CONFLICT call with a target, stop and expected hold, and logs every suggestion as a trade so it can be graded later. A scorecard slices outcomes by engine, direction, confidence, duration and market regime; a backtest replays the same signal and exit code over cached history with realistic costs.

It is a candidate scanner and measurement harness. There is no order-placement path anywhere in the source: it reads market data, writes JSON ledgers, and stops there.

## Why I built it

Screenshot trading is easy to fake. I wanted a system where the scanner has to publish its call before the outcome is known, then live with the score. The interesting part is not the indicators — those are textbook — it is the plumbing that keeps the score honest: fills at the next open, costs taken out of every trade, a stop that assumes the worse outcome when one bar spans both levels, and a walk-forward split that is never allowed to select parameters.

## How it works

```
Kite Connect ──> auth/ (token + read-only sibling borrow)
                   │
                   ▼
              scheduler/scan.ts ──> engine/signals.ts (7 engines, weighted resolver)
                   │                     │
                   │                     └── engine/context.ts (breadth, regime)
                   ▼
              tracker/trades.ts ──> analytics/scorecard.ts
                   │
                   ├── backtest/ (simulate, sweep, walk-forward, forward paper)
                   └── server/ (Express API + dashboard on 127.0.0.1:7070)
```

- **`engine/signals.ts`** holds the indicators and the seven engines: EMA/RSI pullback, RSI reversal, Bollinger breakout, MACD cross, volume/momentum, anchored VWAP and liquidity sweep. Each engine returns its own target, stop, duration, confidence and weight; the resolver picks a direction by weighted vote and takes the target *and* stop from one representative engine.
- **`engine/context.ts`** computes breadth and median 20-day return from the scanned universe itself, with no index feed. The regime gate can withhold fresh BUYs in a broken tape, in both live and backtest.
- **`tracker/trades.ts`** persists a ledger under a promise-chain lock, fills pending entries at the next session's open, resolves intrabar on high/low, applies the same cost model as the backtest, and expires trades that run past their horizon.
- **`backtest/`** replays the real `detectSignal` and exit logic over a cached daily history, with a concurrency cap, gap handling and the itemised Indian delivery cost model. `sweep`, `walkforward` and `forward` are separate research modes with their own cached signal sets.
- **`storage.ts`** writes 0600 JSON into `~/.swingbro`, quarantines corrupt files as `*.corrupt-<timestamp>` instead of overwriting them, and keeps backups outside the state directory.
- **`scheduler/scan.ts`** fires at fixed IST slots (09:25, 12:15, 15:15), supports catch-up for a missed slot, and honours a kill switch.
- **`server/`** is an Express app and a single-page dashboard; it binds to `127.0.0.1` by default and rejects any request whose `Host` or `Origin` is not loopback.

## Engineering log

**2026-10-02 — Scanner and a server that cannot be walked into**
- Initial Nifty 500 scanner with seven engines, weighted resolution and a JSON trade ledger.
- Hardened server exposure with loopback host/origin checks, and fixed trade expiry and resolution so a trade cannot resolve on its own signal bar.

**2026-10-09 — Making the edge measurable**
- Added the scorecard, the historical backtest harness and market-context filters (breadth and a regime gate).
- Added a single `StrategyConfig` for engine weights, stops, targets, top-N selectivity and concurrency, plus parameter sweeps and walk-forward validation.
- Built the tabbed dashboard, a plain-English briefing generated from live state, and the research views for sweep/walk-forward output.

**2026-10-12 → 2026-10-19 — Correctness audit**
- Fixed the liquidity-sweep short stop and capped target distance.
- Changed the briefing to name the best out-of-sample config while keeping selection strictly in-sample.
- Worked through an audit pass on correctness, costs, IST handling, tests and CI; added the compiled-build boot check.
- Moved the launchd runner out of the checkout because macOS TCC denies launchd access to `~/Documents`.

**2026-10-21 → 2026-11-09 — Unattended operation**
- Restored sibling-session borrowing when the sibling omits the API key, with an explicit key check before adopting a token.
- Added auth-expiry alerts, a scan watchdog and slot catch-up so a sleeping laptop does not silently skip the day.
- Itemised the cost model, added forward-paper validation, and moved backups off the state directory.
- Added `SWINGBRO_SCAN_DISABLED` as a kill switch and made PowerStation, not launchd, the authority for starting and stopping the service.

## Hard problems and how I solved them

- **The resolver was inventing setups.** It averaged every engine's target but took the single tightest stop, producing a far target paired with the most pessimistic invalidation — a trade no engine had proposed, with systematically understated R. The fix picks one agreeing engine whose entry-to-target distance is closest to the median of the winning side, then takes both levels from that engine. Tests now assert the pair is internally consistent.
- **Out-of-sample data quietly becoming training data.** A grid search that ranks on held-out results has no holdout left. The sweep ranks on in-sample expectancy only; the out-of-sample column is displayed and recorded but never used for selection; forward paper refuses a window shorter than the configured minimum instead of calling it validation. The README states the rule because the code cannot enforce discipline forever.
- **Gap-through-stop booking phantom wins.** A stop touched overnight is not filled at the stop. Entries fill at the next session's open, and when that open is already through the stop or target the trade is priced at the open. When one bar spans both levels the stop is assumed first.
- **Unattended scans failing quietly.** An expired Kite token at 09:25 used to mean no scan and no signal that anything was wrong. Now an auth watcher raises a desktop notification, the scheduler catches up a missed slot, a scan that exceeds its timeout is cancelled with a notification, and a corrupt JSON file is quarantined rather than replaced.

## What I would do next

- Build a point-in-time constituent list; today's Nifty 500 applied to 2023–2026 is survivorship-biased upward.
- Record forward-paper results over a fixed multi-month window and publish the outcome whichever way it goes.
- Replace flat per-side slippage with a size- and volatility-aware estimate.
- Add the NSE holiday calendar to trading-day arithmetic instead of skipping weekends only.

## Stack

TypeScript, Node.js 20+, Express 4, `kiteconnect`, dotenv, tsx, the built-in `node:test` runner, launchd for unattended operation.

## Running it

```bash
npm install
cp .env.example .env     # KITE_API_KEY, KITE_API_SECRET
npm run dev              # http://127.0.0.1:7070
```

Log in to Kite from the dashboard, or let SwingBro adopt an existing local session when both apps share the same API key. Useful commands:

```bash
npm run check                                   # typecheck + tests + smoke
npm run backtest -- --limit 100                 # seeded random sample
npm run backtest -- --limit 100 --sweep
npm run backtest -- --limit 100 --walkforward --split 2025-01-01
```

Environment variables: `KITE_API_KEY`, `KITE_API_SECRET`, `ZEBRA_ROOT` (optional sibling session), `PORT`, `HOST`, `MIN_TURNOVER`, `CAPITAL`, `RISK_PER_TRADE_PCT`, `REGIME_GATE`, `SWINGBRO_SCAN_DISABLED`, `SWINGBRO_BACKUP_DIR`, `SCAN_TIMEOUT_MS`, and the cost overrides `SWINGBRO_COST_PCT`, `SWINGBRO_STT_PCT`, `SWINGBRO_SLIPPAGE_PCT`, `SWINGBRO_DP_CHARGE`. Tokens live in `~/.swingbro`; backups default to `~/Documents/TradingBackups/SwingBro`.

> Research tool, not investment advice. The backtest's known limitations, survivorship bias among them, are listed under "What I would do next".

Built with AI-assisted development under my direction.
