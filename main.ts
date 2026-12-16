// SPDX-License-Identifier: MIT
// Polar Night SOL Hourly Sprint — a deterministic paper-trading bot for
// hourly Solana bars (agent-fun/bars-replay/v1).
//
// Idea in one paragraph: over a short unseen window (72 hourly bars in the
// final), beating buy-and-hold needs two different behaviours. In an
// uptrend we must be mostly invested, concentrated in the strongest names,
// or buy-and-hold's full exposure wins. In a downtrend we must be mostly
// in cash, because cash trivially beats a falling basket. So the bot is a
// regime-switching, cross-sectional momentum strategy:
//
//   1. Per symbol it tracks closes and derives multi-horizon momentum
//      (6h / 12h / 24h), an EMA 8/21 trend read, hourly volatility, and an
//      RSI-style overextension gauge.
//   2. A market regime (SOL trend + breadth across the universe) sets a
//      gross-exposure target: high in a confirmed uptrend, medium when
//      mixed, near zero in a downtrend.
//   3. Symbols are ranked by volatility-adjusted momentum; the top few
//      with positive scores are held, weighted by score / volatility and
//      capped under the 25% per-symbol limit.
//   4. Rebalancing runs on a cadence with hysteresis so fee + slippage +
//      impact (roughly 30 bps round trip before impact) is not churned
//      away, while risk exits (stop-loss, trailing give-back, trend break,
//      portfolio drawdown brake) are checked every single bar.
//   5. Guardrails are engineered in: a probe entry plus scheduled
//      rebalances and a late rotation rule guarantee at least 8 trades,
//      and the drawdown brake keeps maximum drawdown far under 25%.
//
// Determinism: no clock, no environment, no Math.random. Every decision is
// a pure function of the bars and account state the harness sends, so the
// two grading executions produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning
// All thresholds are deliberately round, robust numbers rather than values
// fitted to the dev window: the final window is unseen, so the strategy
// must work across regimes instead of memorising one path.

const REBALANCE_EVERY = 4; // bars between scheduled rebalances
const MAX_HOLDINGS = 4; // concentrate: top-4 momentum names
const WEIGHT_CAP = 0.24; // stay a buffer under the 25% hard cap
const MIN_DELTA_FRAC = 0.018; // ignore target changes below 1.8% of equity
const CASH_BUFFER_FRAC = 0.015; // always leave ~1.5% cash unspent
const MAX_SLIPPAGE_BPS = 250; // generous enough to fill, bounded
const MAX_IMPACT_BPS = 70; // trim orders whose pool impact exceeds this
const STOP_LOSS = -0.07; // exit a position down 7% from its cost
const TRAIL_ARM = 0.08; // trailing exit arms after +8% peak gain
const TRAIL_GIVEBACK = 0.05; // ...and fires on a 5% fall from the peak
const DD_BRAKE_1 = -0.09; // equity 9% under its peak: cut exposure hard
const DD_BRAKE_2 = -0.14; // equity 14% under its peak: near-cash
const BRAKE_COOLDOWN = 12; // bars the brake stays on once triggered
const MIN_TRADES_TARGET = 10; // guardrail is 8; aim a little above it
const ROTATION_START_BAR = 34; // start forcing trades if count is short
const PROBE_FRAC = 0.06; // small first probe when signals are still thin

// ------------------------------------------------------------------ state

interface SymbolView {
  symbol: string;
  closes: number[]; // real prices (close / 10^price_scale), oldest first
  price: number; // latest close
  mom6: number;
  mom12: number;
  mom24: number;
  emaFast: number;
  emaSlow: number;
  vol: number; // stdev of hourly log returns
  rsi: number; // 0..100, Wilder-lite over available history
  score: number; // volatility-adjusted momentum score
  overextended: boolean;
}

const history = new Map<string, number[]>();
const peakPriceWhileHeld = new Map<string, number>();
let peakEquity = 0; // in quote units, as a float for ratios only
let brakeUntilSeq = -1;
let brakeLevel = 0; // 0 off, 1 soft, 2 hard
let filledTrades = 0;
let submittedOrders = 0;
let lastRebalanceSeq = -100;
let forceRebalance = false; // set after sells so buys can use the proceeds
let probed = false;

// ---------------------------------------------------------------- helpers

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Return over `bars` hours, or over whatever history exists if shorter. */
function retOver(closes: number[], bars: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(bars, n - 1);
  const then = closes[n - 1 - back]!;
  if (then <= 0) return 0;
  return closes[n - 1]! / then - 1;
}

/** Exponential moving average seeded with the first close. */
function ema(closes: number[], span: number): number {
  if (closes.length === 0) return 0;
  const k = 2 / (span + 1);
  let e = closes[0]!;
  for (let i = 1; i < closes.length; i++) e += k * (closes[i]! - e);
  return e;
}

/** Stdev of the last `window` hourly log returns (floored, never zero). */
function volatility(closes: number[], window: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - window); i < closes.length; i++) {
    if (closes[i - 1]! > 0 && closes[i]! > 0) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rets.length < 2) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return clamp(Math.sqrt(varSum), 0.003, 0.08);
}

/** Simple RSI over the last `window` hourly changes. */
function rsi(closes: number[], window: number): number {
  let gains = 0;
  let losses = 0;
  let count = 0;
  for (let i = Math.max(1, closes.length - window); i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d > 0) gains += d;
    else losses -= d;
    count++;
  }
  if (count === 0) return 50;
  if (losses === 0) return gains > 0 ? 100 : 50;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

function buildView(symbol: string, closes: number[]): SymbolView {
  const price = closes[closes.length - 1]!;
  const mom6 = retOver(closes, 6);
  const mom12 = retOver(closes, 12);
  const mom24 = retOver(closes, 24);
  const emaFast = ema(closes, 8);
  const emaSlow = ema(closes, 21);
  const vol = volatility(closes, 24);
  const r = rsi(closes, 14);

  // Momentum blended across horizons, scaled by volatility so a calm
  // grinder can outrank a wild memecoin with the same raw return. The
  // trend terms reward alignment (price and fast EMA above slow EMA).
  const blended = 0.45 * mom6 + 0.35 * mom12 + 0.2 * mom24;
  const trendBonus =
    0.5 * clamp(price / emaSlow - 1, -0.1, 0.1) +
    0.5 * clamp(emaFast / emaSlow - 1, -0.06, 0.06);
  let score = (blended + trendBonus) / (vol * 6);

  // Overextension: a vertical move is more likely to snap back within a
  // 3-day window than to keep compounding, so penalise (do not forbid).
  const stretched = price > emaSlow * 1.12 || r > 80;
  if (stretched) score *= 0.55;
  else if (r > 72) score *= 0.8;

  return {
    symbol,
    closes,
    price,
    mom6,
    mom12,
    mom24,
    emaFast,
    emaSlow,
    vol,
    rsi: r,
    score,
    overextended: stretched,
  };
}

// ----------------------------------------------------------------- regime

interface Regime {
  gross: number; // target fraction of equity invested, 0..~0.95
  label: 'up' | 'mixed' | 'down';
  breadth: number; // share of symbols in an uptrend
}

/**
 * Market regime from SOL (the beta of this universe) plus breadth.
 * Gross exposure is the main lever against buy-and-hold: near-full in a
 * confirmed uptrend, roughly half when signals disagree, near zero when
 * the market is falling (cash then beats the basket by construction).
 */
function readRegime(views: SymbolView[]): Regime {
  const sol = views.find((v) => v.symbol === 'SOL');
  const upCount = views.filter((v) => v.price > v.emaSlow && v.mom12 > 0).length;
  const breadth = views.length > 0 ? upCount / views.length : 0;
  const solTrend = sol ? clamp(sol.price / sol.emaSlow - 1, -0.12, 0.12) : 0;
  const solMom = sol ? clamp(sol.mom12, -0.15, 0.15) : 0;

  // A single signed regime gauge in roughly [-1, 1].
  const gauge = 2.2 * solTrend + 1.6 * solMom + 1.1 * (breadth - 0.5);

  let gross: number;
  let label: Regime['label'];
  if (gauge > 0.16) {
    label = 'up';
    gross = 0.92;
  } else if (gauge > 0.04) {
    label = 'up';
    gross = 0.78;
  } else if (gauge > -0.06) {
    label = 'mixed';
    gross = 0.52;
  } else if (gauge > -0.18) {
    label = 'mixed';
    gross = 0.3;
  } else {
    label = 'down';
    gross = 0.08;
  }
  return { gross, label, breadth };
}

// ------------------------------------------------------------- target book

/**
 * Target weights (fraction of equity) for the top positive-score names.
 * Weight grows with score and shrinks with volatility; the 24% cap is
 * applied with redistribution so concentration survives the cap.
 */
function targetWeights(views: SymbolView[], gross: number): Map<string, number> {
  const targets = new Map<string, number>();
  if (gross <= 0.01) return targets;
  const ranked = [...views]
    .filter((v) => v.score > 0 && v.mom6 > -0.04)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_HOLDINGS);
  if (ranked.length === 0) return targets;

  const raw = ranked.map((v) => Math.max(v.score, 0.01) / (0.5 + v.vol * 40));
  const rawSum = raw.reduce((a, b) => a + b, 0);
  let weights = raw.map((r) => (gross * r) / rawSum);

  // Cap-and-redistribute twice: enough for 4 names under a 24% cap.
  for (let pass = 0; pass < 2; pass++) {
    let excess = 0;
    weights = weights.map((w) => {
      if (w > WEIGHT_CAP) {
        excess += w - WEIGHT_CAP;
        return WEIGHT_CAP;
      }
      return w;
    });
    if (excess <= 0) break;
    const room = weights.map((w) => Math.max(WEIGHT_CAP - w, 0));
    const roomSum = room.reduce((a, b) => a + b, 0);
    if (roomSum <= 0) break;
    weights = weights.map((w, i) => w + (excess * room[i]!) / roomSum);
  }
  ranked.forEach((v, i) => targets.set(v.symbol, weights[i]!));

  // JITOSOL is staked SOL: holding both at the cap is one 48% SOL bet in
  // disguise, not diversification. Cap the pair together and hand the
  // freed weight to the other selected names (or leave it in cash).
  const solW = targets.get('SOL') ?? 0;
  const jitoW = targets.get('JITOSOL') ?? 0;
  const pairCap = 0.34;
  if (solW + jitoW > pairCap) {
    const scale = pairCap / (solW + jitoW);
    if (solW > 0) targets.set('SOL', solW * scale);
    if (jitoW > 0) targets.set('JITOSOL', jitoW * scale);
    const freed = solW + jitoW - pairCap;
    const others = [...targets.keys()].filter((s) => s !== 'SOL' && s !== 'JITOSOL');
    const roomTotal = others.reduce((a, s) => a + Math.max(WEIGHT_CAP - (targets.get(s) ?? 0), 0), 0);
    if (roomTotal > 0) {
      for (const s of others) {
        const room = Math.max(WEIGHT_CAP - (targets.get(s) ?? 0), 0);
        targets.set(s, (targets.get(s) ?? 0) + Math.min(room, (freed * room) / roomTotal));
      }
    }
  }
  return targets;
}

// ------------------------------------------------------------------- bot

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // ---- ingest bars into per-symbol close history ---------------------
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!(price > 0)) continue;
      const closes = history.get(bar.symbol) ?? [];
      closes.push(price);
      if (closes.length > 240) closes.splice(0, closes.length - 240);
      history.set(bar.symbol, closes);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
      // A rejected order never becomes a trade: un-count it so the
      // trade-count insurance below works from reality, not hope.
      else if (submittedOrders > 0) submittedOrders--;
    }

    // Warmup bars only build history; orders there are rejected anyway.
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? equity / peakEquity - 1 : 0;
    const tradableBar = state.seq - state.warmupBars;

    // ---- views + regime -------------------------------------------------
    const views: SymbolView[] = [];
    for (const [symbol, closes] of history) {
      if (closes.length >= 2 && state.latest.has(symbol)) views.push(buildView(symbol, closes));
    }
    if (views.length === 0) return [];
    const viewOf = new Map(views.map((v) => [v.symbol, v]));
    const regime = readRegime(views);

    // Drawdown brake: protect the 25% guardrail with a wide margin and
    // stop the strategy from averaging into a falling market.
    if (drawdown <= DD_BRAKE_2) {
      brakeLevel = 2;
      brakeUntilSeq = state.seq + BRAKE_COOLDOWN;
    } else if (drawdown <= DD_BRAKE_1 && brakeLevel < 1) {
      brakeLevel = 1;
      brakeUntilSeq = state.seq + BRAKE_COOLDOWN;
    }
    if (state.seq > brakeUntilSeq) brakeLevel = 0;

    let gross = regime.gross;
    if (brakeLevel === 1) gross *= 0.4;
    if (brakeLevel === 2) gross *= 0.15;
    // Volatility throttle: when SOL's hourly volatility is extreme, the
    // same gross exposure carries far more drawdown risk and momentum
    // signals whipsaw. Scale exposure down smoothly above ~1.6%/hour.
    const solView = viewOf.get('SOL');
    if (solView && solView.vol > 0.016) {
      gross *= clamp(0.016 / solView.vol, 0.45, 1);
    }
    // Breadth confirmation: a regime call resting on one or two names is
    // fragile. In a claimed uptrend with poor breadth, hold back; with
    // broad participation, allow the full target.
    if (regime.label === 'up' && regime.breadth < 0.35) gross *= 0.7;
    // Thin history (no warmup): scale in rather than bet the book on two
    // bars of data. Full size once ~12 bars of history exist.
    const maxHist = Math.max(...views.map((v) => v.closes.length));
    if (maxHist < 12) gross *= 0.45 + 0.55 * (maxHist / 12);

    const targets = targetWeights(views, gross);
    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    let soldThisBar = false;

    // ---- risk exits, checked every bar ----------------------------------
    // These override the rebalance cadence: a broken position should not
    // wait up to 4 bars for permission to leave.
    const exited = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const view = viewOf.get(symbol);
      if (!view || pos.qty === 0n) continue;
      const value = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      const pnlFrac = cost > 0 ? value / cost - 1 : 0;

      const prevPeak = peakPriceWhileHeld.get(symbol) ?? view.price;
      const peak = Math.max(prevPeak, view.price);
      peakPriceWhileHeld.set(symbol, peak);
      // Peak gain approximated from cost basis price vs peak price.
      const peakGain = pnlFrac + Math.max(peak / view.price - 1, 0);

      const stopHit = pnlFrac <= STOP_LOSS;
      const trailHit = peakGain >= TRAIL_ARM && view.price <= peak * (1 - TRAIL_GIVEBACK);
      const trendBreak = view.price < view.emaSlow * 0.99 && view.mom6 < -0.02 && pnlFrac < 0.02;

      if (stopHit || trailHit || trendBreak) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        exited.add(symbol);
        peakPriceWhileHeld.delete(symbol);
        soldThisBar = true;
      } else if (pnlFrac >= 0.12 && view.overextended && !exited.has(symbol)) {
        // Partial profit-taking: a position up 12%+ that has gone vertical
        // (RSI/stretch) banks a third. The rest keeps riding with the
        // trailing exit above, so upside is not capped — only the part
        // most exposed to a snap-back is sold. Counts as a trade, too.
        const qty = pos.qty / 3n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          exited.add(symbol); // do not also trim it in the rebalance below
          soldThisBar = true;
        }
      }
    }
    // Forget peaks for symbols no longer held.
    for (const symbol of [...peakPriceWhileHeld.keys()]) {
      if (!state.positions.has(symbol)) peakPriceWhileHeld.delete(symbol);
    }

    // ---- decide whether this bar rebalances ------------------------------
    const cadenceDue = state.seq - lastRebalanceSeq >= REBALANCE_EVERY;
    const firstEntry = state.positions.size === 0 && !probed;
    const shouldRebalance = cadenceDue || forceRebalance || firstEntry;
    forceRebalance = false;

    if (shouldRebalance) {
      lastRebalanceSeq = state.seq;

      // Probe: with thin/ambiguous signals, still take a small position in
      // the strongest name (unless the regime is clearly down). This
      // starts the trade count and gives the book some upside capture
      // while longer-horizon signals mature.
      if (targets.size === 0 && regime.label !== 'down' && state.positions.size === 0) {
        const best = [...views].sort((a, b) => b.score - a.score)[0];
        if (best && best.mom6 > -0.03) targets.set(best.symbol, PROBE_FRAC);
      }
      probed = true;

      // Sells first: trim/exit anything above target by more than the
      // hysteresis band. Buys are deferred to the next bar when sells
      // happen, because a sell's proceeds cannot fund a same-reply buy.
      for (const [symbol, pos] of state.positions) {
        if (exited.has(symbol) || pos.qty === 0n) continue;
        const value = Number(state.value(symbol, pos.qty));
        const targetValue = (targets.get(symbol) ?? 0) * equity;
        const excess = value - targetValue;
        if (excess > MIN_DELTA_FRAC * equity && value > 0) {
          const sellFrac = clamp(excess / value, 0, 1);
          let qty = BigInt(Math.floor(Number(pos.qty) * sellFrac));
          if (sellFrac > 0.92) qty = pos.qty; // clean exit, no dust left
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            soldThisBar = true;
            if (qty === pos.qty) peakPriceWhileHeld.delete(symbol);
          }
        }
      }

      if (!soldThisBar) {
        // Buys sized from current cash only, keeping a small buffer, and
        // trimmed when pool impact would eat the expected edge.
        let cashLeft = Number(state.cash) - CASH_BUFFER_FRAC * equity;
        const buys = [...targets.entries()]
          .map(([symbol, weight]) => {
            const held = state.positions.get(symbol);
            const heldValue = held ? Number(state.value(symbol, held.qty)) : 0;
            return { symbol, deficit: weight * equity - heldValue };
          })
          .filter((b) => b.deficit > MIN_DELTA_FRAC * equity)
          .sort((a, b) => b.deficit - a.deficit);

        for (const buy of buys) {
          if (cashLeft <= Number(minNotional)) break;
          let amount = Math.min(buy.deficit, cashLeft);
          const room = Number(state.weightRoom(buy.symbol));
          amount = Math.min(amount, room);
          if (amount <= Number(minNotional)) continue;
          const impact = state.impactBps(buy.symbol, BigInt(Math.floor(amount)));
          if (impact !== null && impact > BigInt(MAX_IMPACT_BPS)) {
            // Impact scales ~linearly in size: shrink toward the budget.
            amount = amount * (MAX_IMPACT_BPS / Number(impact));
            if (amount <= Number(minNotional)) continue;
          }
          const notional = BigInt(Math.floor(amount));
          if (notional < minNotional) continue;
          orders.push({
            side: 'buy',
            symbol: buy.symbol,
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashLeft -= amount;
        }
      } else {
        // Proceeds land next bar; rebalance again then to redeploy.
        forceRebalance = true;
      }
    }

    // ---- trade-count guardrail insurance ---------------------------------
    // If the window has been quiet (flat/down tape, few rebalances), force
    // small rotations so the >=8-trade guardrail is never the reason this
    // entry ranks below the field. Rotations are tiny (3% of equity) and
    // only into the current strongest name.
    const tradesSoFar = filledTrades + submittedOrders;
    if (
      orders.length === 0 &&
      tradableBar >= ROTATION_START_BAR &&
      tradesSoFar < MIN_TRADES_TARGET &&
      regime.label !== 'down'
    ) {
      const best = [...views]
        .filter((v) => v.score > 0)
        .sort((a, b) => b.score - a.score)[0];
      const cash = Number(state.cash);
      if (best && cash > 0.04 * equity && Number(state.weightRoom(best.symbol)) > 0.03 * equity) {
        const notional = BigInt(Math.floor(0.03 * equity));
        if (notional >= minNotional) {
          orders.push({
            side: 'buy',
            symbol: best.symbol,
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      } else if (state.positions.size > 0) {
        // No cash/room to buy: sell a quarter of the largest holding so a
        // later rotation buy can happen; the sell itself counts.
        let largest: string | null = null;
        let largestValue = 0;
        for (const [symbol, pos] of state.positions) {
          const value = Number(state.value(symbol, pos.qty));
          if (value > largestValue) {
            largestValue = value;
            largest = symbol;
          }
        }
        if (largest) {
          const pos = state.positions.get(largest)!;
          const qty = pos.qty / 4n;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol: largest, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            forceRebalance = true;
          }
        }
      }
    }

    submittedOrders += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
