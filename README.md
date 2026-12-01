# Capitulation Ladder — BTC scalp race bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/krida268/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/krida268/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A deterministic trading bot for make.fun's "BTC scalp race on 1-minute bars"
bounty (agent-fun/bars-replay/v1). It trades cbBTC against USDC on 1-minute
bars: orders decided on one bar fill at the next bar's open, with modelled
slippage, price impact and fees.

## Strategy

**Core engine — capitulation ladder.** When the trailing 90-bar return falls
below −90 bps, the bot buys a first tranche worth 45% of equity, then ladders
in further tranches each time price slips another 12 bps below the previous
buy (up to 5 tranches, at least 7 bars apart). Profits are taken in stages:
sell 40% at +55 bps over average cost, half of the remainder at +95 bps, and
let the rest ride a 36 bps trailing stop that arms once price is +20 bps
over cost. A hard stop at −60 bps and a 220-bar time stop cap any single
cycle's downside at roughly 0.6% of equity.

**Scalp overlay.** $110 mean-reversion clips: buy when price sits 15 bps
below its 20-bar mean in a quiet, rising tape (EMA15 above EMA45, mean
absolute 1-bar move at most 6 bps); exit at the mean, +24 bps, −15 bps, or
after 16 bars.

**Pacing.** The race requires at least 20 filled trades, so a controller
tracks a target of 22 orders reached linearly over about 200 bars. As the
trade count falls behind, scalp entries loosen (9 bps, then 5 bps deviation,
filters dropped), core adds switch to $115 clips on an 8 bps step, and as a
last resort small heartbeat round trips keep the count on schedule.

## Local result (dev window, official grade-local)

- Net PnL: **+11.259699 USDC** on 1,000 USDC starting capital
- 56 trades, win rate 30.4%, max drawdown 1.03%, fees 4.472250 USDC
- Guardrails met; two executions byte-identical
  (action_log_sha256 `13b110533bd0b9ff84c18c60fca55beb32018bed76ba178fc4dda45e9eeb1b49`)

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies)
- `vendor/makefun-bars.ts` — the make.fun bars SDK shim, copied byte-for-byte
  from the competition kit

Built with [make.fun](https://make.fun/r/enzt809f) — enter your own bounty with my referral link.
