[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![make.fun rank · hakeno337](https://make.fun/badge/btc-race-4h-20261201-1000/hakeno337/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![make.fun reward · hakeno337](https://make.fun/badge/btc-race-4h-20261201-1000/hakeno337/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# BTC 4-hour scalp bot

A fast scalp bot for the make.fun "BTC scalp race on 1-minute bars"
(`btc-race-4h-20261201-1000`): one asset (cbBTC/USDC), long only, $1,000
paper, 1-minute bars, orders fill at the next bar's open.

## How it trades

The tape is close to a random walk (per-bar return sd ~6 bps, a third of the
bars flat), so no short-horizon signal earns much: a $100 round trip costs
about 15 bps in fee, slippage and impact, while the best measured 10-bar
entries average only a few bps gross. The bot is built around two facts.
First, the window drifts (the dev window rose about 2.9%), so a mostly-long
core earns the drift while the churn pays for the trade count. Second, the
big moves come in blocks, so a trade that is already ahead gets to run
instead of being sold at a fixed target.

- **Core:** $880 of BTC, bought in eight $110 slices from bar 30 (small
  slices pay less impact than one big buy, and each slice is a trade). It
  never exits: it rides the window's drift and is flattened at the end.
  $120 of cash stays back so the churn can always afford its $100 minimum
  even after a losing round trip.
- **Churn:** $100 slices on short momentum (EMA 3 above EMA 8 with a 3-bar
  burst of at least 3 bps and a non-negative 10-bar return, or EMA 8 above
  EMA 21 and rising), only while the 60-bar return is no worse than
  -30 bps. Exits are tight while the trade is small (a -12 bps stop, an
  8 bps trail once 10 bps ahead, a 10-bar time stop), but once a trade is
  20 bps ahead it becomes a runner: a 25 bps trailing stop, a -30 bps stop
  and a 60-bar hold, so it can ride a block. After a churn exit a short
  cooldown runs, longer after each losing round trip in a row. A churn
  sell must be worth at least $100 at the latest close unless it empties
  the position, so a slice that lost value is topped up with a sliver of
  core on the sell.
- **Count guard:** the race needs at least 20 trades per 240 bars, so if
  fewer than 16 trades landed in the trailing 240 bars the entry loosens
  to EMA 3 above EMA 8 alone, ignoring the burst and regime filters.

## Local results (official grader, dev window, 1,440 bars)

- Net PnL **+11.00 USDC**, 130 trades, max drawdown 3.25%
- 240-bar slices: 24–34 trades each, max drawdown ≤ 1.6% per slice

## Run

`node main.ts` (Node 22, standard library only, via `vendor/makefun-bars.ts`).
Deterministic: no clock, no environment, no randomness.
