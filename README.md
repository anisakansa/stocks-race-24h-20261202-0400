[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/anisakansa/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/anisakansa/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Skyfall Stocks

A tokenized-stock trading bot for make.fun's `stocks-race-24h-20261202-0400`: it trades NVDAX, QQQX, SPYX and TSLAX on 1-minute on-chain bars with $1,000 of paper money.

## Strategy

The dev window is almost flat (+0.2% buy-and-hold) and choppy, and a full-size round trip costs ~42 bps in fees, slippage and impact — so every frequent-trading baseline loses money there (momentum -$36.40, ema-cross -$64.77). Dip-buying alone also fails: the first 12 hours rally, the second 12 fade, and re-entering after an exit gives the profit back.

So this bot buys once, rides the move with a ladder, and never re-enters:

- **Entry:** 12.5% of equity in each asset on the first tradeable batch; a second 12.5% pyramid tranche when tranche 1 is up 75 bps.
- **Ladder exit:** each lot sells 1/5 of its quantity at +75, +125, +175, +225 and +275 bps above its entry close (last rung sells the rest).
- **Trailing stop:** full exit 200 bps below the lot's trailing peak.
- **Hard stop:** full exit at -150 bps from entry.
- **No re-entry, no entries in the last 30 bars.**

## Verified (grade-local, dev window 1 Dec 11.00 WIB – 2 Dec 11.00 WIB)

- Net PnL **+$6.59**, 27 trades, max drawdown 0.39%
- Net PnL with every fee doubled: **+$4.82**
- Buy-and-hold on the same window: +$1.96 (4 trades); every frequent-trading baseline is negative.

## Run

```sh
node main.ts
```

Node 22, standard library only. No network, no wall clock, no randomness — every decision is integer (bigint) arithmetic on closes, so two runs on the same data reply byte for byte.
