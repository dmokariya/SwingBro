# SwingBro

A local swing-trading candidate scanner and outcome tracker for the Nifty 500,
built on the Kite Connect historical-data API.

It scans the bundled Nifty 500 constituents on daily bars, runs seven technical
engines, resolves their votes into a BUY / SELL / CONFLICT call with a target,
stop and expected hold, then logs every suggestion and grades it against what
actually happened. A scorecard and a historical backtest make the edge (or lack
of one) measurable.

This is a research tool. It is not investment advice, and the backtest is not a
promise. Read **Known limitations** before trusting any number it prints.

## Features

- **Seven engines**, weighted-vote resolution: EMA/RSI pullback, RSI reversal,
  Bollinger breakout, MACD cross, volume/momentum, anchored VWAP, liquidity
  sweep. Targets/stops are level-based (swing extremes + Wilder ATR), and the
  resolver takes target and stop from the *same* representative engine so it
  never forges a setup no engine proposed.
- **Market context**: breadth and median 20-day return are computed from the
  scanned universe itself (no index feed). A regime gate withholds fresh BUY
  signals when breadth has broadly broken down, in both live and backtest.
- **Filters & sizing**: liquidity floor, relative strength, ATR-derived
  per-share risk, and a suggested position size bounded by the capital base and
  the maximum concurrent positions.
- **Outcome tracker**: logs a `pending` call and fills it at the next session's
  open, resolves intrabar on settled bars (high/low), applies the same
  round-trip cost model as the backtest, and persists the ledger under a lock.
- **Scorecard**: win rate, average P&L, expectancy (R) and total R sliced by
  engine, direction, confidence, duration and regime. Wins/losses/flats share
  one definition across the tracker and scorecard.
- **Backtest**: replays the real `detectSignal` + exit logic over cached daily
  history, with costs, gap-through-stop handling, a regime gate and a
  portfolio-level concurrency cap.
- **Web dashboard** with auth status, candidates, tracked trades, scorecard and
  backtest.

## Requirements

- Node.js 20+
- A Kite Connect app (API key + secret) and a daily login
- Optionally, the **Zebra** app running locally: SwingBro can borrow its live
  Kite session when both apps share the same API key. If you do not use Zebra,
  register your own redirect URL and log in from the dashboard.

## Setup

```bash
npm install
cp .env.example .env   # fill in KITE_API_KEY / KITE_API_SECRET
npm run dev            # http://127.0.0.1:7070
```

Log in to Kite from the dashboard (or let SwingBro adopt a sibling session),
then click **Scan Now**.

The server binds to `127.0.0.1` by default and rejects requests whose `Host` or
`Origin` is not loopback (guards against DNS-rebinding / CSRF from a web page).
There is **no user authentication** — do not expose it beyond loopback without
putting your own auth in front of it.

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Run with file watching |
| `npm start` | Run once |
| `npm run typecheck` | Type-check source **and tests** |
| `npm test` | Unit + integration tests (no network) |
| `npm run smoke` | Boot the HTTP router and hit its read routes |
| `npm run check` | typecheck + tests + smoke |
| `npm run build` | Compile to `dist/` **and copy the dashboard** |
| `npm run start:dist` | Build, then run the compiled server |
| `npm run backtest -- --limit 100` | Backtest N symbols and print a report |

Backtest flags: `--limit N`, `--symbols A,B,C`, `--from YYYY-MM-DD`,
`--to YYYY-MM-DD`, `--entry nextOpen\|close`, `--no-cache`, `--offline`
(reuse an expired cache), `--cache-max-age-days N`. When `--limit` is used
without `--symbols`, the sample is a **seeded random draw** (not the first N
alphabetically). History is cached in `~/.swingbro/backtest-cache/`, clips to
the requested window, and normally expires after 24h.

## Strategy & research

Every knob that shapes signals into trades lives in one `StrategyConfig`:
engine on/off and weights, stop/target multiples, per-day **top-N** selectivity,
a score floor, a confidence floor, a maximum-concurrent-positions cap, the
liquidity floor, the regime gate and breakeven. The live scanner reads
`~/.swingbro/strategy.json` (falling back to defaults), so the config a backtest
selects is the config the scanner runs.

```bash
# Rank a grid of configs by in-sample expectancy (stop x target x topN)
npm run backtest -- --limit 100 --from 2022-01-01 --sweep

# Pick a config on in-sample data, then judge it held-out, once
npm run backtest -- --limit 100 --from 2022-01-01 --walkforward --split 2025-01-01

# Forward-paper the top 3-engine s1/t1 configs for at least 6 months
npm run backtest -- --limit 499 --from 2023-01-01 --to 2026-10-12 \
  --forward --since 2025-01-01 --plan-engines 3 --plan-stop 1 --plan-target 1 \
  --plan-topk 3 --offline
```

**Read the walk-forward output correctly.** Selection is in-sample only. The
out-of-sample column is a *held-out check* — it is displayed and recorded but is
never used to rank or pick a config. Reusing OOS for selection turns it back
into training data. If you iterate against it, it is no longer out-of-sample.

`sweep` and `walk-forward` cache raw signal generation per engine variant, so
only the cheap axes (stops, targets, selectivity) are re-run.

### Forward paper

`--forward` selects the top-K configs *by in-sample expectancy only*, then
scores them on entries from `--since` onward. The forward window must be at
least `--min-forward-months` (6 by default); a shorter window is rejected rather
than reported as validation. `--plan-engines`, `--plan-stop`, `--plan-target`
and `--plan-topn` choose which configs are eligible; `--plan-topk` sets how many
are carried forward. The result is written to
`~/.swingbro/last-forward-paper.json`, exposed at `GET /api/forward`, and shown
on the dashboard's Research panel. It is a retrospective forward replay over
cached bars, not live trading.

### Costs

Both the backtest and the live tracker deduct a **realistic Indian equity
delivery round trip** from every return. The model itemises brokerage, STT,
exchange transaction charges, GST, SEBI fees, stamp duty, the flat DP charge per
sell and one tick of slippage per side. On a ₹1L position the default is roughly
**0.34%** (≈0.32% variable plus DP), and the DP component is amortised against
the notional implied by the configured risk budget. Reports print `costR`, the
expectancy given up to costs, alongside net `expR`, so the drag is explicit
rather than hidden. Each component is overridable (`SWINGBRO_STT_PCT`,
`SWINGBRO_SLIPPAGE_PCT`, `SWINGBRO_DP_CHARGE`, …), and `SWINGBRO_COST_PCT`
still forces a blunt flat percentage. A strategy that survives only at 0% cost
is not a strategy.

### Slippage and fills

Entries fill at the **next session's open** in both live and backtest. If that
open is already through the stop or target, the trade is priced at the open
(a gap-through-stop no longer books a phantom win). Targets/stops are touched
intrabar via high/low, and when one bar spans both levels the stop is assumed
first.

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
| `BREAKEVEN_AT_R` | `0` | Manual override for moving the stop to entry (config value is used otherwise) |
| `SWINGBRO_COST_PCT` | — | Flat round-trip override; unset uses the itemised model |
| `SWINGBRO_BROKERAGE_PCT` | `0` | Brokerage per side (Zerodha delivery is free) |
| `SWINGBRO_STT_PCT` | `0.1` | STT per side |
| `SWINGBRO_SLIPPAGE_PCT` | `0.05` | Slippage per side |
| `SWINGBRO_DP_CHARGE` | `13.5` | Flat DP charge per sell (₹, plus GST) |
| `SCAN_TIMEOUT_MS` | `600000` | Cancel a scan that runs longer than this (10 min); a notification is sent |
| `SWINGBRO_NOTIFY` | `on` | Set `off` to suppress macOS desktop notifications |
| `SWINGBRO_BACKUP_DIR` | `~/Documents/TradingBackups/SwingBro` | Where ledger backups are written |
| `SWINGBRO_SCAN_DISABLED` | — | Set to `1` to stop automatic scans while keeping the server up |

State lives in `~/.swingbro/` (tokens, candidates, trades, history, backtest
report, sweep, walk-forward, forward-paper and cache). Backups go to
`~/Documents/TradingBackups/SwingBro/` so they survive losing the state
directory. Corrupt JSON is quarantined as `*.corrupt-<timestamp>` rather
than silently overwritten.

## HTTP API

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/status` | Auth + scan + trade summary |
| `POST` | `/api/scan` | Start a scan job |
| `GET` | `/api/scan/:id` | Status of a specific scan job |
| `GET` | `/api/candidates` | Last scan's candidates + meta |
| `GET` | `/api/history` | Scan history |
| `GET` | `/api/trades` | Tracked trades + summary |
| `POST` | `/api/trades/refresh` | Re-price open trades |
| `GET` | `/api/scorecard` | Per-engine/-direction/-confidence/-duration scorecard |
| `GET` | `/api/backtest` | Last backtest report + job status |
| `POST` | `/api/backtest` | Start a bounded backtest (`{ limit }`) |
| `GET` | `/api/sweep` | Last saved parameter sweep |
| `GET` | `/api/walkforward` | Last saved walk-forward result |
| `GET` | `/api/forward` | Last saved forward-paper result |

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
  time.ts      IST date/trading-day helpers (single timezone source)
  costs.ts     round-trip cost model
  storage.ts   atomic, corruption-quarantining JSON store
launchd/       portable run.sh + launchd plist (log rotation included)
.github/       CI: typecheck, tests, smoke, build, boot-check
```

## Tests

`npm test` covers indicators (including the pivot-high path that once made the
AVWAP short engine dead), the resolver, costs, gap handling, tracker fills /
expiry / breakeven, scorecard definitions, IST date math, config-grid dedupe,
storage and the HTTP router. `npm run smoke` boots the real router on an
ephemeral port; CI additionally builds `dist/` and boots the compiled server so
a non-runnable build cannot pass.

## Running under launchd

macOS TCC denies launchd access to `~/Documents`, so the runner must live
outside the checkout (installing it in the repo fails with `Operation not
permitted`, exit 126):

```bash
mkdir -p ~/Library/Application\ Support/SwingBro
cp launchd/run.sh ~/Library/Application\ Support/SwingBro/run.sh
chmod +x ~/Library/Application\ Support/SwingBro/run.sh
cp launchd/com.swingbro.server.plist ~/Library/LaunchAgents/
# edit the two absolute paths in the installed plist to match your checkout
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.swingbro.server.plist
```

The runner resolves Node at runtime, takes the checkout path as its first
argument, and rotates logs at 5 MB. Logs are written to `~/Library/Logs/SwingBro/`
(not the checkout, for the same TCC reason).

## Known limitations

These are real and intentionally disclosed rather than hidden:

- **Survivorship bias.** The constituent list is a *current* snapshot. Applying
  it to 2023–2026 keeps names that survived and omits demoted/delisted ones, and
  gives post-inclusion history to names that were promoted after big runs. This
  biases backtests upward for momentum strategies. A correct study needs
  point-in-time constituents.
- **In-sample selection noise.** A positive out-of-sample number from a grid
  search is not evidence until it survives a genuinely untouched holdout. The
  app's own research logs show a headline edge that did not replicate when the
  winning config was fed back as the base.
- **Barrier geometry.** With a target at distance *d* and a stop at *2d*, a
  zero-skill random walk wins ≈ 2/3 of the time and has ≈ 0 expectancy. A high
  win rate alone is not an edge; use expectancy/R and costs.
- **Costs are modelled, fills are still optimistic.** The delivery cost model
  itemises the real charges, but intrabar fills still assume the level is
  available and slippage is a flat per-side tick rather than order-book,
  volatility- or size-dependent.
- **No authentication, loopback only.** The Host/Origin check is not a
  substitute for auth on a shared or remote host.
- **Holidays are not modelled.** Trading-day arithmetic skips weekends only, so
  expiry horizons can over-count sessions (the safe direction for an expiry).
- **Sibling-session borrowing is a convenience, not a security boundary.** Both
  apps must share the same API key.

## Caution

This is a research tool, not investment advice. The live sample is small; judge
any configuration by expectancy and R-multiples over a meaningful number of
backtested trades, with costs, and paper-trade before risking capital.
