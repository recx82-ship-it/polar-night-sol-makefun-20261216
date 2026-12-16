// Polar Night SOL Hourly Sprint — a patient cross-sectional momentum bot.
//
// Protocol: agent-fun/bars-replay/v1. The harness sends a hello, then one batch
// of hourly bars at a time; this bot answers each batch with orders that fill
// at the next bar's open. Nothing here reads the clock, the environment, the
// network, or any unseeded randomness, so two runs on the same bars produce
// byte-identical orders.
//
// Idea, in one paragraph: over a three-day window the expensive mistakes are
// (a) sitting fully invested through a broad slide, which is exactly what the
// equal-weight buy-and-hold baseline does, and (b) churning hourly, paying
// the 10 bps fee plus 5 bps slippage plus pool impact on every round trip.
// So this bot waits for the first few bars, scores every symbol on 12h/24h
// momentum with a volatility penalty, sizes total exposure off the *median*
// symbol's score (a broad-market regime gauge: strong median momentum means
// near-full investment, a falling median means mostly cash), concentrates in
// the four strongest names under the 25% weight cap, and then only rebalances
// every 12 bars — and only when a position is at least 4.5% of equity away
// from its target. Cash is a position: in a downtrend it beats buy-and-hold
// by simply not falling.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// --- tunables (chosen from first principles, sanity-checked on the dev bars)
const FIRST_ALLOCATION_BAR = 6; // bars of history before the first orders
const REBALANCE_EVERY = 12; // bars between target recomputations
const MAX_NAMES = 4; // strongest symbols held at once
const TRADE_BAND = 0.045; // ignore target gaps under 4.5% of equity (fees)
const BASE_EXPOSURE = 0.5; // invested fraction when median momentum is zero
const EXPOSURE_SLOPE = 22; // exposure gained per unit of median score
const MIN_EXPOSURE = 0.1; // keep a toe in the strongest names even in a slide
const VOL_PENALTY = 0.4; // score penalty per unit of hourly volatility
const BUY_SLIPPAGE_BPS = 250; // refuse a fill that gapped far from the signal bar
const SELL_SLIPPAGE_BPS = 500; // exits matter more than the last few bps
const CRASH_EXIT_RETURN = -0.045; // 6h fall that forces an exit between rebalances
const LATE_BAR = 67; // final window is 72 bars: late buys must clear a higher bar
const LATE_BUY_MIN_SCORE = 0.015;

const history = new Map<string, number[]>(); // symbol -> closes, oldest first
let pendingTargets: Map<string, number> | null = null; // retry after sells settle
let filledTrades = 0; // for the minimum-trades guardrail safeguard
const crashCooldownUntil = new Map<string, number>(); // symbol -> bar index

function closesOf(symbol: string): number[] {
  let closes = history.get(symbol);
  if (closes === undefined) {
    closes = [];
    history.set(symbol, closes);
  }
  return closes;
}

/** Return over the last `hours` bars (or as much history as exists). */
function trailingReturn(closes: number[], hours: number): number {
  const back = Math.min(hours, closes.length - 1);
  if (back <= 0) return 0;
  return closes[closes.length - 1]! / closes[closes.length - 1 - back]! - 1;
}

/** Standard deviation of hourly log returns over the last day of bars. */
function hourlyVolatility(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

/** Momentum score: half 12h, half 24h, minus a volatility penalty. */
function scoreOf(symbol: string): number {
  const closes = closesOf(symbol);
  const momentum = 0.5 * trailingReturn(closes, 12) + 0.5 * trailingReturn(closes, 24);
  return momentum - VOL_PENALTY * hourlyVolatility(closes);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Target weight (fraction of equity) per symbol for this rebalance.
 * Exposure follows the median score; the money goes to the strongest names
 * in proportion to their (floored) scores, each capped by the weight cap.
 */
function computeTargets(symbols: string[], maxWeight: number): Map<string, number> {
  const scores = new Map(symbols.map((s) => [s, scoreOf(s)]));
  const regime = median([...scores.values()]);
  const exposure = Math.min(1, Math.max(MIN_EXPOSURE, BASE_EXPOSURE + EXPOSURE_SLOPE * regime));
  const ranked = [...symbols].sort((a, b) => scores.get(b)! - scores.get(a)!);
  let chosen = ranked.filter((s) => scores.get(s)! > -0.002).slice(0, MAX_NAMES);
  if (chosen.length === 0) chosen = ranked.slice(0, 2); // never fully flat: keep optionality
  const raw = new Map(chosen.map((s) => [s, Math.max(scores.get(s)!, 0) + 0.004]));
  const rawTotal = [...raw.values()].reduce((a, b) => a + b, 0);
  const targets = new Map<string, number>();
  for (const symbol of symbols) {
    targets.set(symbol, raw.has(symbol) ? Math.min(maxWeight, (exposure * raw.get(symbol)!) / rawTotal) : 0);
  }
  return targets;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (info !== undefined) closesOf(bar.symbol).push(Number(BigInt(bar.c)) / 10 ** info.price_scale);
    }
    if (state.warmingUp) return [];
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

    const barIndex = state.seq - state.warmupBars;

    // Crash exit, checked every bar: a held name down hard over 6h and below
    // its 12-bar mean is breaking, not dipping — leave now rather than wait
    // for the next scheduled rebalance, and don't rebuy it for 12 bars.
    const crashOrders: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      if (position.qty === 0n) continue;
      const closes = closesOf(symbol);
      if (closes.length < 13) continue;
      const mean12 = closes.slice(-12).reduce((a, b) => a + b, 0) / 12;
      if (trailingReturn(closes, 6) <= CRASH_EXIT_RETURN && closes[closes.length - 1]! < mean12) {
        crashOrders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        crashCooldownUntil.set(symbol, barIndex + REBALANCE_EVERY);
      }
    }
    if (crashOrders.length > 0) return crashOrders;
    const isRebalance =
      barIndex >= FIRST_ALLOCATION_BAR && (barIndex - FIRST_ALLOCATION_BAR) % REBALANCE_EVERY === 0;
    let targets: Map<string, number> | null = null;
    if (isRebalance) {
      const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      targets = computeTargets(symbols, state.hello.caps.max_weight_bps / 10_000);
    } else if (pendingTargets !== null) {
      // A sell's proceeds cannot fund a buy in the same reply, so the bar
      // after a rotation we retry the same targets with the settled cash.
      targets = pendingTargets;
    }
    pendingTargets = null;
    if (targets === null) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    // Guardrail safeguard: if fills are somehow scarce late in the window,
    // narrow the trade band so rebalances actually transact (>= 8 trades).
    const tradeBand = barIndex >= 54 && filledTrades < 8 ? 0.01 : TRADE_BAND;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    let soldSomething = false;

    // Sells first: trim or exit anything materially above target.
    for (const [symbol, targetWeight] of targets) {
      const position = state.positions.get(symbol);
      if (position === undefined || position.qty === 0n) continue;
      const currentValue = Number(state.value(symbol, position.qty));
      const excess = currentValue - targetWeight * equity;
      if (excess <= tradeBand * equity) continue;
      const sellValue = Math.min(currentValue, excess);
      // Sell the same fraction of the quantity as of the value.
      let qty = (position.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(currentValue)));
      if (qty > position.qty) qty = position.qty;
      if (qty === 0n) continue;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      soldSomething = true;
    }

    // Then buys, bounded by cash on hand and the per-symbol weight cap.
    for (const [symbol, targetWeight] of targets) {
      const position = state.positions.get(symbol);
      const currentValue = position === undefined ? 0 : Number(state.value(symbol, position.qty));
      const deficit = targetWeight * equity - currentValue;
      if (deficit <= tradeBand * equity) continue;
      if ((crashCooldownUntil.get(symbol) ?? -1) > barIndex) continue; // just crash-exited
      // Late in the 72-bar final window a fresh buy has only a few bars to
      // earn back its round-trip cost, so demand a strong score for it.
      if (barIndex >= LATE_BAR && currentValue === 0 && scoreOf(symbol) < LATE_BUY_MIN_SCORE) continue;
      let spend = BigInt(Math.floor(deficit));
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend < minNotional) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashLeft -= spend;
    }

    if (soldSomething) pendingTargets = targets;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
