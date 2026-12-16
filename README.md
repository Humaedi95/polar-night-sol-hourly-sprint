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
  the book is invested at all — about 90% in a confirmed uptrend, at most
  about 38% when signals disagree (15% when they lean down), and about 3%
  in a confirmed downtrend, where cash beats the falling basket by
  construction. Extreme SOL volatility throttles exposure further, and
  thin early history scales entries in gradually.
- **Selection and sizing:** only names actually in an uptrend are bought —
  price above the slow EMA, positive 12h momentum, no deep 24h hole, and
  a clear volatility-adjusted score — so the expected move can clear the
  roughly 30–50 bps round-trip cost. The top names (four in an uptrend,
  fewer otherwise) are weighted by score over volatility, capped at 24%
  each in an uptrend and tighter outside one, with SOL + JITOSOL capped
  together since JITOSOL is staked SOL, not diversification. Orders are
  trimmed when estimated pool price impact would eat the edge.
- **Cadence and costs:** rebalancing runs every seven bars with a 3.5%
  hysteresis band, a six-bar minimum holding period for soft exits and
  trims, and an eight-bar cooldown before re-buying a symbol just exited,
  so target-weight wiggles are not churned into fees. Sells and the buys
  they fund are sequenced across bars, since a sell's proceeds cannot
  fund a same-reply buy; proceeds are redeployed promptly only in an
  uptrend.
- **Risk exits (checked every bar):** a 6.5% stop-loss from cost, a
  trailing exit after a 10% peak gain gives back 6%, a confirmed
  trend-break exit (two closes under the slow EMA with negative 6h and
  12h momentum), one partial profit-take on a truly vertical winner, and
  a portfolio drawdown brake that cuts exposure hard at 9% and to
  near-cash at 14% below the equity peak — keeping maximum drawdown far
  inside the 25% guardrail.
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
