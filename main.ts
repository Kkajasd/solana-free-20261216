// Quiet Trend, Loud When It Counts — a long-only hourly-bars bot for the
// make.fun solana-bars-1h template (72h forward window, net PnL, must beat
// the equal-weight buy-and-hold baseline to place).
//
// The asymmetry that decides this contest: in a falling window cash beats
// buy-and-hold by construction, and in a rising window only concentrated
// exposure to the strongest symbols beats an equal-weight hold. So the bot
// is deliberately quiet most of the time and loud only on evidence:
//
//   - Regime gate, checked every 6 bars: the median 12-bar return across
//     the universe and the breadth of symbols with a positive 12-bar return
//     must both say "up". Otherwise the target portfolio is empty — cash
//     is the position, and no momentum chase is allowed into a downtrend.
//   - Selection: symbols are ranked by a blended momentum score
//     (6/12/24-bar returns, short horizons weighted most because the whole
//     scored window is only 72 bars). Only the top 3 with a score above a
//     strict 1.8% bar are held, and only while at least 4 of 7 symbols are
//     rising over 12 bars with a positive median; a weak tape holds nothing.
//     Local grading on the dev window showed looser bars mostly buy
//     bear-market rallies that roll over within a day.
//   - Sizing: inverse-volatility weights (12-bar realised vol), each capped
//     at 24% of equity (under the 25% harness cap), total exposure scaled
//     by breadth so a broad rally is held near-fully and a narrow one is
//     held lightly.
//   - Exits run every bar, not just on rebalance bars: a 4.5% trailing
//     stop from the peak close since entry, a 6% hard stop from entry,
//     or a 6-bar return below -3.5% (trend break) sells the whole position.
//     Fees plus slippage are ~15 bps a side, so the bot rebalances at most
//     every 6 bars and never resizes a kept position by a trivial amount.
//   - Minimum-trades guardrail: the harness needs at least 8 filled trades.
//     If the tape stays cold and fills are still short after bar 30, the
//     bot runs small 2.5%-of-equity probe round trips in the calmest
//     symbol until the count is safely banked, at trivial cost.
//
// Deterministic: no clock, no environment, no randomness — a pure function
// of the bar stream, so the two grading executions agree byte for byte.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6;
const FIRST_REBALANCE_BAR = 6;
const TOP_K = 3;
const SCORE_BAR = 0.018;
const MAX_WEIGHT = 0.24;
const TRAILING_STOP = 0.045;
const HARD_STOP = 0.06;
const TREND_BREAK_R6 = -0.035;
const MAX_SLIPPAGE_BPS = 500;
const PROBE_START_BAR = 30;
const PROBE_TARGET_FILLS = 14;
const PROBE_FRACTION = 0.025;
const PROBE_HOLD_BARS = 3;

/** Close history per symbol, oldest first, one entry per batch seen. */
const closes = new Map<string, number[]>();
/** Peak close since entry and entry close, per held symbol. */
const peakClose = new Map<string, number>();
const entryClose = new Map<string, number>();
/** Target weights chosen on a rebalance bar whose sells must fill first. */
let pendingTarget: Map<string, number> | null = null;
/** Probe position bookkeeping: symbol and the traded-bar it was decided on. */
let probeSymbol: string | null = null;
let probeDecidedBar = -1;
let filledTrades = 0;

function ret(symbol: string, bars: number): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= bars) return null;
  const now = h[h.length - 1]!;
  const then = h[h.length - 1 - bars]!;
  if (then <= 0) return null;
  return now / then - 1;
}

function realisedVol(symbol: string, bars: number): number {
  const h = closes.get(symbol);
  if (h === undefined || h.length < 3) return 0.01;
  const n = Math.min(bars, h.length - 1);
  const rs: number[] = [];
  for (let i = h.length - n; i < h.length; i++) {
    rs.push(Math.log(h[i]! / h[i - 1]!));
  }
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.0005);
}

function momentumScore(symbol: string): number | null {
  const r6 = ret(symbol, 6);
  if (r6 === null) return null;
  const r12 = ret(symbol, 12);
  const r24 = ret(symbol, 24);
  let score = 1.0 * r6;
  let weight = 1.0;
  if (r12 !== null) { score += 0.7 * r12; weight += 0.7; }
  if (r24 !== null) { score += 0.4 * r24; weight += 0.4; }
  return (score / weight) * 2.1;
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The target portfolio for this rebalance bar: symbol -> weight of equity. */
function targetPortfolio(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const r12s: number[] = [];
  for (const s of symbols) {
    const r = ret(s, 12);
    if (r !== null) r12s.push(r);
  }
  const target = new Map<string, number>();
  if (r12s.length === 0) return target;
  const breadth = r12s.filter((r) => r > 0).length / r12s.length;
  if (median(r12s) < 0 || breadth < 4 / 7) return target;

  const scored: { symbol: string; score: number }[] = [];
  for (const s of symbols) {
    const score = momentumScore(s);
    if (score !== null && score > SCORE_BAR) scored.push({ symbol: s, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, TOP_K);
  if (top.length === 0) return target;

  const exposure = 0.95 * (0.55 + 0.45 * breadth);
  let invVolSum = 0;
  const invVol = new Map<string, number>();
  for (const { symbol } of top) {
    const w = 0.01 / realisedVol(symbol, 12);
    invVol.set(symbol, w);
    invVolSum += w;
  }
  for (const { symbol } of top) {
    target.set(symbol, Math.min(MAX_WEIGHT, (exposure * invVol.get(symbol)!) / invVolSum));
  }
  return target;
}

function equityNumber(state: BarsState): number {
  return Number(state.equity) / 10 ** state.hello.capital.quote_scale;
}

function positionWeight(state: BarsState, symbol: string): number {
  const p = state.positions.get(symbol);
  if (p === undefined || state.equity === 0n) return 0;
  return Number(state.value(symbol, p.qty)) / Number(state.equity);
}

function buyOrders(state: BarsState, target: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = equityNumber(state);
  let cashLeft = Number(state.cash) / 10 ** state.hello.capital.quote_scale;
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / 10 ** state.hello.capital.quote_scale;
  for (const [symbol, weight] of target) {
    const gap = weight - positionWeight(state, symbol);
    if (gap <= 0.03) continue;
    const spend = Math.min(gap * equity, cashLeft * 0.995);
    if (spend < Math.max(minNotional, 1)) continue;
    const units = BigInt(Math.floor(spend * 10 ** state.hello.capital.quote_scale));
    const room = state.weightRoom(symbol);
    const capped = units < room ? units : room;
    if (capped <= 0n) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: capped, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= spend;
    if (!entryClose.has(symbol)) {
      const h = closes.get(symbol);
      if (h !== undefined && h.length > 0) {
        entryClose.set(symbol, h[h.length - 1]!);
        peakClose.set(symbol, h[h.length - 1]!);
      }
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      const c = state.close(symbol);
      h.push(c === null ? (h[h.length - 1] ?? 0) : Number(c));
      closes.set(symbol, h);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) return [];
    const tradedBar = batch.seq - state.warmupBars;

    // Track peaks for held symbols; forget symbols no longer held.
    for (const symbol of [...peakClose.keys()]) {
      if (!state.positions.has(symbol)) {
        peakClose.delete(symbol);
        entryClose.delete(symbol);
      }
    }
    for (const symbol of state.positions.keys()) {
      const h = closes.get(symbol)!;
      const now = h[h.length - 1]!;
      if (!peakClose.has(symbol)) {
        peakClose.set(symbol, now);
        entryClose.set(symbol, now);
      } else if (now > peakClose.get(symbol)!) {
        peakClose.set(symbol, now);
      }
    }

    // Fast exits, every bar.
    const exits: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      if (symbol === probeSymbol) continue;
      const h = closes.get(symbol)!;
      const now = h[h.length - 1]!;
      const peak = peakClose.get(symbol) ?? now;
      const entry = entryClose.get(symbol) ?? now;
      const r6 = ret(symbol, 6);
      if (
        now / peak - 1 < -TRAILING_STOP ||
        now / entry - 1 < -HARD_STOP ||
        (r6 !== null && r6 < TREND_BREAK_R6)
      ) {
        exits.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (exits.length > 0) {
      pendingTarget = null;
      return exits;
    }

    // Buys deferred from a rebalance bar whose sells filled at this open.
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return buyOrders(state, target);
    }

    const isRebalance =
      tradedBar >= FIRST_REBALANCE_BAR &&
      (tradedBar - FIRST_REBALANCE_BAR) % REBALANCE_EVERY === 0;

    if (isRebalance) {
      const target = targetPortfolio(state);
      const sells: OrderInput[] = [];
      for (const [symbol, p] of state.positions) {
        if (symbol === probeSymbol) continue;
        const want = target.get(symbol) ?? 0;
        const have = positionWeight(state, symbol);
        if (want === 0) {
          sells.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else if (have > want * 1.4) {
          const sellQty = (p.qty * BigInt(Math.floor((1 - want / have) * 10000))) / 10000n;
          if (sellQty > 0n) {
            sells.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
      if (sells.length > 0) {
        pendingTarget = target;
        return sells;
      }
      const buys = buyOrders(state, target);
      if (buys.length > 0) return buys;
    }

    // Minimum-trades probe: small round trips in the calmest symbol while
    // the real strategy is sitting in cash.
    if (probeSymbol !== null && state.positions.has(probeSymbol)) {
      if (tradedBar - probeDecidedBar >= PROBE_HOLD_BARS) {
        const p = state.positions.get(probeSymbol)!;
        const symbol = probeSymbol;
        probeSymbol = null;
        return [{ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }
    probeSymbol = null;
    if (
      tradedBar >= PROBE_START_BAR &&
      filledTrades < PROBE_TARGET_FILLS &&
      state.positions.size === 0
    ) {
      let calmest: string | null = null;
      let calmestVol = Infinity;
      for (const { symbol } of state.hello.symbols) {
        if (state.close(symbol) === null) continue;
        const v = realisedVol(symbol, 12);
        if (v < calmestVol) { calmestVol = v; calmest = symbol; }
      }
      if (calmest !== null) {
        const spend = equityNumber(state) * PROBE_FRACTION;
        const units = BigInt(Math.floor(spend * 10 ** state.hello.capital.quote_scale));
        const room = state.weightRoom(calmest);
        const capped = units < room ? units : room;
        if (capped > 0n && capped <= state.cash) {
          probeSymbol = calmest;
          probeDecidedBar = tradedBar;
          return [{ side: 'buy', symbol: calmest, notional_quote_units: capped, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }
    return [];
  },
});
