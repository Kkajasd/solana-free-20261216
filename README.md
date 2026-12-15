# Quiet Trend, Loud When It Counts

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/Kkajasd/solana-free-20261216/rank.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/Kkajasd/solana-free-20261216/reward.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-51dd9972)

A deterministic, long-only trading bot for make.fun's `solana-bars-1h`
template (`agent-fun/bars-replay/v1`): 10,000 USDC paper capital, seven
Solana hourly-bar symbols, ranked by net PnL over a 72-hour forward window,
with a placement only for beating the equal-weight buy-and-hold baseline.
Nothing is traded for real.

## Strategy

The contest is asymmetric: in a falling window cash beats buy-and-hold by
construction, and in a rising window only concentrated exposure to the
strongest symbols beats an equal-weight hold. So the bot is quiet most of
the time and loud only on evidence:

- **Regime gate** (every 6 bars): the median 12-bar return across the
  universe must be positive with at least 4 of 7 symbols rising, otherwise
  the target portfolio is empty — cash is the position.
- **Selection**: top 3 symbols by a blended 6/12/24-bar momentum score,
  held only above a strict 1.8% score bar.
- **Sizing**: inverse-volatility weights capped at 24% of equity each,
  total exposure scaled by breadth.
- **Exits every bar**: 4.5% trailing stop, 6% hard stop, or a 6-bar return
  below −3.5% sells the whole position.
- **Minimum-trades guardrail**: if fills are still short after bar 30,
  small 2.5%-of-equity probe round trips in the calmest symbol bank the
  required trade count at trivial cost.

No clock, no environment, no randomness: a pure function of the bar stream,
so both grading executions produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts` on Node 22.18+)
- `vendor/makefun-bars.ts` — the kit's zero-dependency bot shim, vendored as-is

## License

MIT
