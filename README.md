# Polar Night SOL Hourly Sprint

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Humaedi95/polar-night-sol-hourly-sprint/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Humaedi95/polar-night-sol-hourly-sprint/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

A deterministic paper-trading bot for the make.fun hourly Solana bars
template (`agent-fun/bars-replay/v1`): FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH and WIF on hourly bars, 10,000 USDC of paper capital, no shorts or
leverage, at most 25% of equity in any one symbol. The final is scored on
three unseen UTC days after entries close, ranked by Net PnL, and a prize
requires beating the buy-and-hold baseline while meeting the guardrails
(at least 8 trades, maximum drawdown at most 25%).

## Strategy

Beating buy-and-hold over 72 hours needs opposite behaviour in opposite
markets, so the bot is a regime-switching, cross-sectional momentum system:

- **Signals (per symbol):** 6h / 12h / 24h momentum, EMA 8/21 trend
  alignment, hourly return volatility, and an RSI/stretch overextension
  gauge. The ranking score is momentum adjusted for volatility, so a calm
  grinder can outrank a wild memecoin with the same raw return, and
  vertical moves are penalised rather than chased.
- **Regime (gross exposure):** SOL's trend plus market breadth (share of
  symbols above their slow EMA with positive 12h momentum) set how much of
  the book is invested at all, asymmetrically — 78–90% only in a confirmed
  uptrend (SOL above its slow EMA, positive 12h and 24h SOL momentum, at
  least half the universe participating), at most about 18% across at most
  two names when signals disagree (10% when they lean down), and zero in a
  confirmed downtrend, where cash beats the falling basket by construction.
  Extreme SOL volatility throttles exposure further, and thin early
  history scales entries in gradually.
- **Selection and sizing:** outside a confirmed uptrend the entry gate is
  absolute — positive 24h momentum, positive 12h momentum and price above
  the slow EMA, no exceptions — so capital is never deployed into a name
  in a 24h hole just because its last 12 hours bounced. Inside a confirmed
  uptrend the 24h allowance widens so an early reversal is not missed.
  The top names (four in an uptrend, at most two otherwise) are weighted
  by score over volatility, capped at 24% each in an uptrend and 10%
  outside one, with SOL + JITOSOL capped together since JITOSOL is staked
  SOL, not diversification. First entries scale in at about 60% of target
  weight; the rest is added at a later rebalance only if the name still
  passes the gate and is not underwater by more than 2% — never averaging
  down. Orders are trimmed when estimated pool price impact would eat
  the edge.
- **Cadence and costs:** rebalancing runs every seven bars with a 3.5%
  hysteresis band, a six-bar minimum holding period for trims and
  rotations only, and an eight-bar cooldown before re-buying a symbol just
  exited, so target-weight wiggles are not churned into fees. Sells and
  the buys they fund are sequenced across bars, since a sell's proceeds
  cannot fund a same-reply buy; proceeds are redeployed promptly only in
  an uptrend, while a down regime or an active drawdown brake forces an
  immediate rebalance toward cash instead of waiting for the cadence.
- **Risk exits (checked every bar, overriding the minimum hold):**
  losers are cut fast — a 4% stop-loss from cost, a trend-break exit on a
  single close below the slow EMA with negative 6h momentum (no
  two-close confirmation), and a trailing exit that arms after a 6% peak
  gain and fires on a 3.5% give-back — plus one partial profit-take on a
  truly vertical winner and a portfolio drawdown brake that cuts exposure
  hard at 6% and to near-cash at 10% below the equity peak, keeping
  maximum drawdown far inside the 25% guardrail.
- **Trade-count guardrail:** if normal trading has not reached nine
  trades by bar 40 of the window, tiny 1.5%-of-equity round trips in a
  calm liquid name top the count up at a paced interval — enough for the
  at-least-8 guardrail even in a falling window spent mostly in cash,
  at a cost of a few dollars at most.

The bot is fully deterministic — no clock, environment or randomness — so
both grading executions produce identical action logs. Warmup bars, when
present, are used only to build history.

## Running / grading

The entry is a single Node 22 TypeScript file speaking the bars-replay
protocol on stdin/stdout, using the vendored protocol shim:

```sh
node main.ts   # reads hello/batch/done JSON lines, replies per batch
```

With the competition kit, grade locally against the dev window using the
kit's local grader (see the kit's RULES), pointing it at this repository.
No dependencies, no network, no build step.

## Layout

- `main.ts` — the strategy.
- `vendor/makefun-bars.ts` — the make.fun bars-replay protocol shim.
- `.makefun/owner.json` — payout wallet declaration.

## License

MIT — see [LICENSE](LICENSE).
