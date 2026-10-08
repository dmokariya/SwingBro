# SwingBro

A local swing-trading candidate scanner and outcome tracker for the Nifty 500,
built on the Kite Connect historical-data API.

It scans all 499 Nifty 500 constituents on daily bars, runs seven technical
engines, resolves their votes into a single BUY / SELL / CONFLICT call with a
target, stop, expected hold, then logs every suggestion and grades it against
what actually happened. A scorecard and a historical backtest make the edge (or
lack of one) measurable.

## Features

- **Seven engines**, weighted-vote resolution: EMA/RSI divergence, RSI reversal,
  Bollinger breakout, MACD cross, volume/momentum, anchored VWAP, liquidity
  sweep. Targets/stops are level-based (swing extremes + ATR).
- **Market context**: breadth and median 20-day return are computed from the
  scanned universe itself (no index feed). A regime gate withholds fresh BUY
  signals when breadth has broadly broken down.
- **Filters & sizing**: liquidity floor, relative strength, ATR-derived
  per-share risk, and a suggested position size from a capital/risk budget.
- **Outcome tracker**: resolves each logged call intrabar (high/low), computes
  R-multiples and P&L, and persists the ledger.
- **Scorecard**: win rate, average P&L, expectancy (R) and total R sliced by
  engine, direction, confidence, duration and regime.
- **Backtest**: replays the real `detectSignal` + exit logic over cached daily
  history, so you get a real sample instead of waiting weeks.
- **Web dashboard** with auth status, candidates, tracked trades, scorecard and
  backtest.

## Requirements

- Node.js 20+ (see `.nvmrc`)
- A Kite Connect app (API key + secret) and a daily login
- Optionally, the **Zebra** app running locally: SwingBro borrows its live Kite
  session instead of fighting over the fixed `redirect_url`.

## Setup

```bash
npm install
cp .env.example .env   # fill in KITE_API_KEY / KITE_API_SECRET
npm run dev            # http://127.0.0.1:7070
```

Log in to Kite from the dashboard (or let SwingBro adopt Zebra's session). Then
click **Scan Now**.

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Run with file watching |
| `npm start` | Run once |
| `npm run build` | Type-check and emit to `dist/` |
| `npm test` | Run the unit tests (no network) |
| `npm run backtest -- --limit 100` | Backtest the first N symbols and print a report |

Backtest flags: `--limit N`, `--symbols A,B,C`, `--from YYYY-MM-DD`,
`--to YYYY-MM-DD`, `--entry nextOpen\|close`, `--no-cache`. History is cached in
`~/.swingbro/backtest-cache/`.

## Strategy & research

Every knob that shapes signals into trades lives in one `StrategyConfig`:
engine on/off and weights, stop/target multiples, per-day **top-N** selectivity,
a score floor, the liquidity floor, the regime gate and breakeven. The live
scanner reads `~/.swingbro/strategy.json` (falling back to defaults), so the
config a backtest selects is the config the scanner runs.

```bash
# Rank a grid of configs by expectancy (stop x target x topN)
npm run backtest -- --limit 100 --from 2022-01-01 --sweep

# Pick a config on in-sample data, then judge it out-of-sample
npm run backtest -- --limit 100 --from 2022-01-01 --walkforward --split 2025-01-01
```

Single-run overrides: `--stop`, `--target`, `--topn`, `--min-score`,
`--breakeven-r`, `--no-regime`.

`sweep` and `walk-forward` cache raw signal generation per engine variant, so
only the cheap axes (stops, targets, selectivity) are re-run. Select on the
in-sample period and judge on the out-of-sample period — never both at once.

## Configuration (.env)

| Variable | Default | Purpose |
| --- | --- | --- |
| `KITE_API_KEY` / `KITE_API_SECRET` | — | Kite Connect credentials |
| `ZEBRA_ROOT` | `~/Documents/GitHub/Zebra` | Sibling app to borrow a session from |
| `PORT` / `HOST` | `7070` / `127.0.0.1` | HTTP bind |
| `MIN_TURNOVER` | `20000000` | Liquidity floor (avg daily ₹ turnover) |
| `CAPITAL` | `100000` | Capital base for position sizing |
| `RISK_PER_TRADE_PCT` | `1` | Risk per trade, in % of capital |
| `REGIME_GATE` | `on` | Set `off` to keep BUY signals in risk-off markets |
| `BREAKEVEN_AT_R` | `0` | Move the stop to entry once a trade reaches this R (0 disables) |

State lives in `~/.swingbro/` (tokens, candidates, trades, history, backtest
report and cache).

## HTTP API

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/status` | Auth + scan + trade summary |
| `POST` | `/api/scan` | Start a scan job |
| `GET` | `/api/scan/:id` | Scan job status |
| `GET` | `/api/candidates` | Last scan's candidates + meta |
| `GET` | `/api/history` | Scan history |
| `GET` | `/api/trades` | Tracked trades + summary |
| `POST` | `/api/trades/refresh` | Re-price open trades |
| `GET` | `/api/scorecard` | Per-engine/-direction/-confidence/-duration scorecard |
| `GET` | `/api/backtest` | Last backtest report + job status |
| `POST` | `/api/backtest` | Start a bounded backtest (`{ limit }`) |

## Layout

```
src/
  auth/       Kite client, sibling-session borrowing, auth watcher
  engine/      signal engines, indicators, universe, market context
  analytics/   scorecard
  backtest/    simulate(), data cache, runner, CLI, job
  tracker/     trade ledger, exit rules, summaries
  scheduler/   market-hours scan scheduler
  server/      express app + dashboard
  storage.ts   atomic JSON store
```

## Caution

This is a research tool, not investment advice. The live sample is small;
judge any configuration by expectancy and R-multiples over a meaningful number
of backtested trades, and paper-trade before risking capital.
