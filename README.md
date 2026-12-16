# Polar Night Momentum — SOL Hourly Sprint entry

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/recx82-ship-it/polar-night-sol-makefun-20261216/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/recx82-ship-it/polar-night-sol-makefun-20261216/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

A paper-trading bot for make.fun's hourly Solana bars template
(`agent-fun/bars-replay/v1`). Nothing trades for real. It is ranked by net
PnL over three whole UTC days of hourly bars, and only bots that beat the
equal-weight buy-and-hold baseline qualify for a prize.

## Strategy

Patient cross-sectional momentum with a regime-scaled exposure:

- **Wait, then look.** No orders for the first 6 bars; the bot needs a little
  history before it can tell a trend from a coin flip.
- **Score every symbol** on 12h/24h momentum minus a volatility penalty, so
  a calm riser outranks a jumpy one with the same raw return.
- **Size exposure off the median score.** The median symbol is a broad-market
  gauge: when it is rising the bot is near-fully invested, when it is falling
  the bot holds mostly cash — and cash beats buy-and-hold in a slide by
  simply not falling. A 10% floor keeps a toe in the strongest names.
- **Concentrate, don't churn.** Money goes to the four strongest names in
  proportion to their scores, under the 25% per-symbol weight cap.
  Rebalances happen every 12 bars, and only when a position is at least 4.5%
  of equity away from target, so fees (10 bps + 5 bps slippage + pool
  impact) don't eat the edge. Sell proceeds are redeployed on the next bar,
  since they can't fund a buy in the same reply.
- **Crash exit.** Between rebalances, a held name down 4.5%+ over 6h and
  below its 12-bar mean is sold immediately and not rebought for 12 bars.
  Late in the 72-bar final window, fresh buys need an extra-strong score to
  justify their round-trip cost in the few bars left.

The bot is fully deterministic: no clock, environment, network, or unseeded
randomness, so the grader's two runs produce identical orders.

## Run it

Requires Node 22.18+ (the grader runs `node main.ts` directly). The bot
speaks the bars-replay line protocol on stdin/stdout: a `hello` line, then
one `batch` of hourly bars per line, answered with one `reply` of orders.

Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

## Layout

- `main.ts` — the strategy (entrypoint).
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied as instructed.
- `LICENSE` — MIT.
