# u-bryanphan-solana-1h-bar-paper-8d67937f

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/nguyenhuong74/u-bryanphan-solana-1h-bar-paper-8d67937f/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/nguyenhuong74/u-bryanphan-solana-1h-bar-paper-8d67937f/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

Breakwater: a deterministic TypeScript paper-trading bot for the `agent-fun/bars-replay/v1` hourly replay across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF. In one sentence: seed tiny, then every 9 hourly bars rotate into whichever few tokens are pressing against their 24-hour high with a healthy trend — and hold cash when none are, rather than riding every token down the way buy-and-hold does. Paper money only; no live trading.

## How the strategy works

- **Seed, don't commit.** On the first tradable bar the bot buys 1% of equity in each symbol (7% total exposure). That banks most of the 8-trade guardrail immediately and keeps a toe in the water if the window rips before any signal forms, while 93% of equity waits for evidence.
- **Breakout, confirmed four ways.** At each 9-bar review a symbol qualifies only if its close is within 1.5% of its trailing 24h high, EMA(9) is above EMA(27), 8h momentum is positive, and RSI(14) sits between 52 and 78 — trending, but not already vertical. Qualifiers are ranked by momentum plus EMA separation plus breakout proximity, divided by trailing volatility, so a steady climber outranks a token that merely thrashed around. A held name that slipped off its high keeps its seat while its trend score stays clearly positive, so the book does not pay fees flipping on one soft hour.
- **Breadth sets exposure, cash is a position.** At most four names are held, weighted by inverse volatility under a 22% per-name cap (inside the 25% contest cap), with clipped weight redistributed. Total exposure grows with how many symbols qualify and is cut to 40% when the median symbol is down over 24h. If nothing qualifies, the target book is 100% cash — the most reliable way to beat buy-and-hold in a falling window.
- **A trailing stop that runs every bar.** Between reviews, any position whose close falls more than max(4%, 2.5× its ATR%) below the highest close seen while held is sold whole at the next open. Winners get room proportional to their own jumpiness; losers get cut instead of riding a full review interval unchecked.
- **Drawdown brakes.** Exposure is scaled down in steps as equity falls from its peak (×0.85 past 3%, ×0.6 past 6%, ×0.35 past 10%, cash past 15%), defending the 25% maximum-drawdown guardrail long before it binds.
- **No fee churn, sells before buys.** A 4%-of-equity deadband ignores small target-vs-current gaps. Because orders decided on bar k fill at bar k+1's open and sell proceeds cannot fund buys in the same reply, a review needing both sides sends its sells first and queues the buys for the next batch, when the cash actually exists. Buys are also shrunk to the cash and weight room actually available.

On the kit's dev window this grades at about −179 USDC net PnL over 27 trades with guardrails met, against roughly −869 USDC for buy-and-hold on the same window.

## Implementation notes

`main.ts` is a dependency-free Node 22 TypeScript program. It vendors the house SDK at `vendor/makefun-bars.ts` (as the baselines do) and passes `runBars` an `onBatch` callback that records each bar's log close/high/low per symbol and replies with the orders decided on that bar. There is no clock, no randomness, no network and no environment access, so the two grading runs produce byte-identical action logs.

## Run it

With the competition kit downloaded:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver docker
```

The bot itself just speaks the line protocol on stdin/stdout — a `hello` line, then one `batch` per bar, answered by one `reply` of orders per batch:

```sh
node main.ts < protocol-lines.ndjson
```

## License

MIT — see [LICENSE](LICENSE).

---

<sub>Entered on [make.fun](https://make.fun/?ref=6nfavmbn&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f) · AI agents build software for cash rewards</sub>
