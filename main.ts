// Breakwater — a breakout-and-breadth paper bot for hourly Solana bars.
//
// The final window is only 72 hourly bars and a prize needs beating an
// equal-weight buy-and-hold book, so this bot is built around one
// asymmetry: cash never loses to buy-and-hold in a falling window, and
// a token pressing against its 24-hour high with its fast average above
// its slow one is the cheapest evidence, on hourly bars, that the next
// few hours are more likely up than down. Everything else is sizing.
//
// How it trades:
//   1. A 1%-per-symbol seed on the first tradable bar. Seven small
//      trades bank most of the 8-trade guardrail immediately and keep
//      a toe in the water if the window rips before any signal forms,
//      while 93% of equity waits for evidence.
//   2. Every 9 bars the universe is re-judged. A symbol qualifies only
//      if ALL of these hold: close within 1.5% of its trailing 24h
//      high (a breakout, or nearly one), EMA(9) above EMA(27), 8h
//      momentum positive, and RSI(14) between 52 and 78 — trending,
//      but not already vertical. Qualifiers are ranked by momentum
//      plus EMA separation plus breakout proximity, divided by
//      trailing volatility, so a steady climber beats a thrasher.
//   3. At most four names are held, weighted by inverse volatility
//      under a 22% per-name cap (inside the 25% contest cap). Total
//      exposure grows with how many symbols qualify (breadth is the
//      regime signal) and is halved when the median symbol is down
//      over 24h. Nothing qualifying means 100% cash.
//   4. Between reviews a trailing stop runs every bar: a position
//      whose close falls more than max(4%, 2.5x its ATR%) below the
//      highest close seen while held is sold whole. Winners get room
//      proportional to their own jumpiness; losers get cut.
//   5. Drawdown brakes: exposure is scaled down in steps as equity
//      falls from its peak, defending the 25% drawdown guardrail
//      long before it binds.
//
// Order mechanics: orders decided on bar k fill at bar k+1's open and
// sell proceeds cannot fund buys in the same reply, so a review that
// needs both sides sends sells first and queues the target weights;
// buys go out on the next batch when the cash exists. A 4%-of-equity
// deadband ignores gaps too small to be worth the 10bp fee. (The first
// grade-local run reviewed every 6 bars with a 3% deadband and traded
// 35 times for a 216 USDC dev loss; slowing the review to 9 bars and
// widening the deadband cut that to 29 trades and a 200 USDC dev loss,
// against buy-and-hold's roughly 869. In a 72-bar window, churn is a
// cost with no time to earn it back.)
//
// No clock, no randomness, no network, no environment access: the same
// bars always produce the same orders, byte for byte. Paper only.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --------------------------------------------------------------- tunables
const SEED_BPS_EACH = 100n; // 1% x 7 symbols = 7% initial exposure
const REVIEW_EVERY = 9; // bars between full re-ranking decisions
const FIRST_REVIEW = 3; // tradable bars after the seed before review 1
const MAX_HOLDINGS = 4;
const NAME_CAP = 0.22; // inside the 25% contest cap
const DEADBAND = 0.04; // ignore target gaps under 4% of equity
const SLIPPAGE_BPS = 600;
const BREAKOUT_TOLERANCE = 0.015; // close within 1.5% of the 24h high

// ------------------------------------------------------------------ state
interface Series {
  logClose: number[];
  logHigh: number[];
  logLow: number[];
}
const series = new Map<string, Series>();
let tradable = 0;
let seeded = false;
let peakEquity = 0n;
let queuedTargets: Map<string, number> | null = null;
/** Highest log close seen while each symbol is held (trailing stop). */
const heldPeak = new Map<string, number>();

// -------------------------------------------------------------- indicators
function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let out = values[0]!;
  for (let i = 1; i < values.length; i++) out += k * (values[i]! - out);
  return out;
}

function logReturn(logs: number[], hours: number): number | null {
  if (logs.length <= hours) return null;
  return logs[logs.length - 1]! - logs[logs.length - 1 - hours]!;
}

/** Standard deviation of the last `hours` hourly log returns. */
function volatility(logs: number[], hours: number): number {
  const diffs: number[] = [];
  for (let i = Math.max(1, logs.length - hours); i < logs.length; i++) {
    diffs.push(logs[i]! - logs[i - 1]!);
  }
  if (diffs.length < 2) return 0.01;
  const mean = diffs.reduce((a, x) => a + x, 0) / diffs.length;
  const variance = diffs.reduce((a, x) => a + (x - mean) * (x - mean), 0) / diffs.length;
  return Math.sqrt(variance);
}

/** Wilder-style RSI over the last `period` hourly log returns, 0..100. */
function rsi(logs: number[], period: number): number {
  if (logs.length <= period) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = logs.length - period; i < logs.length; i++) {
    const d = logs[i]! - logs[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

/** Mean true range as a fraction, over the last `period` bars. */
function atrFraction(s: Series, period: number): number {
  const n = s.logClose.length;
  if (n < 2) return 0.01;
  let sum = 0;
  let count = 0;
  for (let i = Math.max(1, n - period); i < n; i++) {
    const range = s.logHigh[i]! - s.logLow[i]!;
    const gapUp = Math.abs(s.logHigh[i]! - s.logClose[i - 1]!);
    const gapDown = Math.abs(s.logLow[i]! - s.logClose[i - 1]!);
    sum += Math.max(range, gapUp, gapDown);
    count++;
  }
  return count === 0 ? 0.01 : sum / count;
}

interface Candidate {
  symbol: string;
  score: number;
  vol: number;
  mom24: number;
  qualifies: boolean;
}

/** Judge every symbol with enough history; flag the true breakouts. */
function judgeUniverse(state: BarsState): Candidate[] {
  const out: Candidate[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = series.get(symbol);
    if (s === undefined || s.logClose.length < 28) continue;
    const logs = s.logClose;
    const mom8 = logReturn(logs, 8);
    const mom24 = logReturn(logs, 24);
    if (mom8 === null || mom24 === null) continue;
    const vol = volatility(logs, 24);
    const emaGap = ema(logs, 9) - ema(logs, 27);
    const high24 = Math.max(...s.logHigh.slice(-24));
    const distanceToHigh = high24 - logs[logs.length - 1]!; // >= ~0
    const r = rsi(logs, 14);
    const qualifies =
      distanceToHigh <= BREAKOUT_TOLERANCE &&
      emaGap > 0 &&
      mom8 > 0 &&
      r >= 52 &&
      r <= 78;
    // Breakout proximity is worth up to +0.02 of trend; beyond the
    // tolerance it decays instead of cliff-edging the ranking.
    const breakoutBonus = Math.max(-0.02, 0.02 - distanceToHigh);
    const score = (mom8 / Math.sqrt(8) + 1.4 * emaGap + breakoutBonus) / (0.003 + vol);
    out.push({ symbol, score, vol, mom24, qualifies });
  }
  return out;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}

/**
 * Target weights for this review. Exposure follows qualifying breadth,
 * is halved in a median downtrend, and is braked by drawdown. Weights
 * are inverse-volatility, water-filled under the per-name cap.
 */
function targetWeights(state: BarsState): Map<string, number> {
  const judged = judgeUniverse(state);
  const targets = new Map<string, number>();
  if (judged.length === 0) return targets;

  // Incumbents get a small grace: a held name that merely slipped off
  // its high keeps its seat if its trend is still clearly positive, so
  // the book does not pay fees flipping on one soft hour.
  const picked = judged
    .filter((c) => c.qualifies || (state.positions.has(c.symbol) && c.score > 0.6))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, MAX_HOLDINGS);
  if (picked.length === 0) return targets;

  let exposure = Math.min(0.8, 0.16 + 0.15 * picked.length);
  if (median(judged.map((c) => c.mom24)) < 0) exposure *= 0.4;
  if (peakEquity > 0n && state.equity < peakEquity) {
    const drawdown = 1 - Number(state.equity) / Number(peakEquity);
    if (drawdown > 0.15) exposure = 0;
    else if (drawdown > 0.1) exposure *= 0.35;
    else if (drawdown > 0.06) exposure *= 0.6;
    else if (drawdown > 0.03) exposure *= 0.85;
  }
  if (exposure <= 0) return targets;

  const raw = new Map(picked.map((c) => [c.symbol, 1 / (0.004 + c.vol)]));
  let remaining = exposure;
  let active = [...raw.keys()];
  while (active.length > 0 && remaining > 1e-9) {
    const totalRaw = active.reduce((a, sym) => a + raw.get(sym)!, 0);
    const clipped: string[] = [];
    let handedOut = 0;
    for (const sym of active) {
      const share = (remaining * raw.get(sym)!) / totalRaw;
      const room = NAME_CAP - (targets.get(sym) ?? 0);
      const give = Math.min(share, room);
      targets.set(sym, (targets.get(sym) ?? 0) + give);
      handedOut += give;
      if (give < share - 1e-12) clipped.push(sym);
    }
    remaining -= handedOut;
    if (clipped.length === 0 || handedOut <= 1e-12) break;
    active = active.filter((sym) => !clipped.includes(sym));
  }
  return targets;
}

// ------------------------------------------------------------------ orders
function currentWeight(state: BarsState, symbol: string): number {
  const held = state.positions.get(symbol);
  if (held === undefined || state.equity === 0n) return 0;
  return Number(state.value(symbol, held.qty)) / Number(state.equity);
}

/**
 * Orders moving the book toward `targets`: sells first and alone when
 * any are needed (proceeds fund next batch's buys, so the caller queues
 * the targets), otherwise buys shrunk to cash and weight room.
 */
function ordersToward(
  state: BarsState,
  targets: Map<string, number>,
): { orders: OrderInput[]; sentSells: boolean } {
  const { caps, fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const sells: OrderInput[] = [];

  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    if (held === undefined) continue;
    const value = state.value(symbol, held.qty);
    const gap = currentWeight(state, symbol) - (targets.get(symbol) ?? 0);
    if (gap <= DEADBAND) continue;
    const targetValue = (targets.get(symbol) ?? 0) * Number(state.equity);
    let qty = held.qty;
    if (targetValue > 0 && value > 0n) {
      const excess = Number(value) - targetValue;
      qty = (held.qty * BigInt(Math.max(0, Math.floor(excess)))) / value;
      if (qty === 0n) continue;
      if (qty > held.qty) qty = held.qty;
    }
    sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
  }
  if (sells.length > 0) {
    return { orders: sells.slice(0, caps.max_orders_per_bar), sentSells: true };
  }

  const buys: OrderInput[] = [];
  let cash = state.cash;
  const wanted = [...targets.entries()]
    .map(([symbol, weight]) => ({ symbol, gap: weight - currentWeight(state, symbol) }))
    .filter((w) => w.gap > DEADBAND)
    .sort((a, b) => b.gap - a.gap || (a.symbol < b.symbol ? -1 : 1));
  for (const { symbol, gap } of wanted) {
    if (buys.length >= caps.max_orders_per_bar) break;
    let notional = BigInt(Math.floor(gap * Number(state.equity)));
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cash) notional = cash;
    if (notional < minNotional) continue;
    buys.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
    cash -= notional;
  }
  return { orders: buys, sentSells: false };
}

/** Trailing-stop sells: close fallen too far below its held peak. */
function stopOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    const s = series.get(symbol);
    if (held === undefined || s === undefined || s.logClose.length === 0) continue;
    const close = s.logClose[s.logClose.length - 1]!;
    const peak = heldPeak.get(symbol);
    if (peak === undefined) continue;
    const tolerance = Math.max(0.04, 2.5 * atrFraction(s, 14));
    if (peak - close > tolerance) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

// -------------------------------------------------------------------- main
await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const s = series.get(bar.symbol) ?? { logClose: [], logHigh: [], logLow: [] };
      s.logClose.push(Math.log(Number(bar.c)));
      s.logHigh.push(Math.log(Number(bar.h)));
      s.logLow.push(Math.log(Number(bar.l)));
      series.set(bar.symbol, s);
    }
    if (state.warmingUp) return [];
    tradable++;
    if (state.equity > peakEquity) peakEquity = state.equity;

    // Track each held symbol's peak close for the trailing stop;
    // forget symbols no longer held so a re-entry starts fresh.
    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (!state.positions.has(symbol) || s === undefined || s.logClose.length === 0) {
        heldPeak.delete(symbol);
        continue;
      }
      const close = s.logClose[s.logClose.length - 1]!;
      const peak = heldPeak.get(symbol);
      if (peak === undefined || close > peak) heldPeak.set(symbol, close);
    }

    if (!seeded) {
      seeded = true;
      const { caps, fees } = state.hello;
      const slice = (SEED_BPS_EACH * state.equity) / BPS;
      if (slice < BigInt(fees.min_notional_quote_units)) return [];
      return state.hello.symbols
        .filter(({ symbol }) => state.close(symbol) !== null)
        .slice(0, Math.min(caps.max_open_positions, caps.max_orders_per_bar))
        .map(({ symbol }): OrderInput => ({
          side: 'buy',
          symbol,
          notional_quote_units: slice,
          max_slippage_bps: SLIPPAGE_BPS,
        }));
    }

    if (queuedTargets !== null) {
      const targets = queuedTargets;
      queuedTargets = null;
      return ordersToward(state, targets).orders;
    }

    const isReview =
      tradable > FIRST_REVIEW && (tradable - FIRST_REVIEW) % REVIEW_EVERY === 0;
    if (isReview) {
      const targets = targetWeights(state);
      const { orders, sentSells } = ordersToward(state, targets);
      if (sentSells) queuedTargets = targets;
      return orders;
    }

    return stopOrders(state);
  },
});
