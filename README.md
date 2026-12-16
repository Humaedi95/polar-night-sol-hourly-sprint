# Polar Night SOL Hourly Sprint

![make.fun bounty](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)
![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Humaedi95/polar-night-sol-hourly-sprint/rank.svg)
![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Humaedi95/polar-night-sol-hourly-sprint/reward.svg)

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
  the book is invested at all — near-full in a confirmed uptrend, about
  half when signals disagree, near zero in a downtrend, where cash beats
  the falling basket by construction. Extreme SOL volatility throttles
  exposure further, and thin early history scales entries in gradually.
- **Selection and sizing:** the top four positive-score names are held,
  weighted by score over volatility, capped at 24% each (a buffer under
  the hard cap), with SOL + JITOSOL capped together since JITOSOL is
  staked SOL, not diversification. Orders are trimmed when estimated pool
  price impact would eat the edge.
- **Cadence and costs:** rebalancing runs every four bars with a 1.8%
  hysteresis band, so the roughly 30 bps round-trip cost (fees, slippage,
  impact) is not churned away. Sells and the buys they fund are sequenced
  across bars, since a sell's proceeds cannot fund a same-reply buy.
- **Risk exits (checked every bar):** a 7% stop-loss from cost, a trailing
  exit after an 8% peak gain gives back 5%, a trend-break exit, partial
  profit-taking on overextended winners, and a portfolio drawdown brake
  that cuts exposure hard at 9% and to near-cash at 14% below the equity
  peak — keeping maximum drawdown far inside the 25% guardrail.
- **Trade-count guardrail:** a small probe position, scheduled rebalances
  and a late small-rotation rule (counting only fills that actually
  landed) make sure at least 8 trades happen even in a flat or falling
  window.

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
