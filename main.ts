// Drift Core + Runner Churn — BTC 4h scalp bot
//
// Competition: make.fun btc-race-4h-20261201-1000 — "BTC scalp race on 1-minute bars".
// One asset (CBBTC/USDC), long only, $1,000 paper, 1-minute bars; every order decided
// on a bar fills at the next bar's open, paying 4 bps fee + 2 bps slippage + pool impact.
//
// Strategy in brief:
// - Core: $880 of BTC bought in eight $110 slices from bar 30, never sold; it rides
//   the window's drift and is flattened at the end by the harness. $120 of cash stays
//   in reserve so the churn can always afford its $100 minimum.
// - Churn: $100 slices on short momentum (EMA3 above EMA8 with a >= 3 bps 3-bar burst
//   and a non-negative 10-bar return, or EMA8 above EMA21 and rising), only while the
//   60-bar return is >= -30 bps. Tight exits while the trade is small (-12 bps hard
//   stop, 8 bps trailing stop once 10 bps ahead, 10-bar time stop); a trade 20 bps
//   ahead becomes a runner (25 bps trailing stop, -30 bps stop, 60-bar hold) so it can
//   ride a block. A short cooldown follows each exit, longer after losing round trips.
// - Count guard: if fewer than 16 trades landed in the trailing 240 bars, entries
//   loosen to EMA3 above EMA8 alone, so the 20-trades-per-240-bars bar stays in reach.
//
// Local results (official grader, dev window, 1,440 bars, 2026-12-01): net PnL
// +10.998 USDC, 130 trades, max drawdown 3.25%, return 1.10%, compliant;
// 240-bar slices: 24-34 trades each, max drawdown <= 1.6% per slice.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- parameters ------------------------------------------------------------
// EMA spans in bars.
const EMA_FAST = 3;
const EMA_MID = 8;
const EMA_SLOW = 21;
// Bars of history before any entry.
const MIN_HISTORY = 30;
// Core: eight $110 slices make the $880 core.
const CORE_SLICES = 8;
const CORE_SLICE_USDC = 110_000_000n; // quote units; 1 USDC = 1,000,000 units
// Own-impact budget for one core slice, in bps of pool depth.
const CORE_IMPACT_BPS = 120n;
// Churn notional per round trip.
const CHURN_USDC = 100_000_000n;
// Entry filters.
const BURST_BARS = 3;
const BURST_MIN_BPS = 3;
const RET10_MIN_BPS = 0;
const REGIME_BARS = 60;
const REGIME_MIN_BPS = -30;
// Exits while the churn trade is small.
const CHURN_STOP_BPS = 12;
const TRAIL_ARM_BPS = 10;
const TRAIL_BPS = 8;
const CHURN_MAX_HOLD = 10;
// Runner: a trade this far ahead gets room to run.
const RUNNER_ARM_BPS = 20;
const RUNNER_TRAIL_BPS = 25;
const RUNNER_STOP_BPS = 30;
const RUNNER_MAX_HOLD = 60;
// Cooldown after a churn exit: 1 bar, +2 per consecutive losing round trip,
// the extra capped at 3 bars.
const COOLDOWN_BARS = 1;
const LOSS_COOLDOWN_BARS = 2;
const LOSS_COOLDOWN_CAP = 3;
// Trade-count guard window / threshold.
const GUARD_WINDOW = 240;
const GUARD_MIN_TRADES = 16;
// Slippage bound on every order, measured from the latest close.
const MAX_SLIPPAGE_BPS = 100;

// --- state -----------------------------------------------------------------
const closes: number[] = [];
let emaFast: number | null = null;
let emaMid: number | null = null;
let emaSlow: number | null = null;
let prevEmaMid: number | null = null;
let barsSeen = 0;

// Core bookkeeping.
let coreSlicesFilled = 0;
let corePending = false;
let coreQty = 0n;
let coreSeq = 0;

// One churn trade at a time.
type ChurnPhase = 'none' | 'buyPending' | 'open' | 'sellPending';
let churnPhase: ChurnPhase = 'none';
let churnQty = 0n;
let churnTopUpQty = 0n; // sliver of core added to a churn sell to clear $100
let churnEntryPrice = 0; // raw price units (price_scale 5), from the buy fill
let churnPeak = 0; // highest close seen since the buy fill, raw price units
let churnHoldBars = 0;
let churnRunner = false;
let churnBuyNotional = 0n;
let churnBuyFee = 0n;
let churnBuySeq = 0;
let churnSellSeq = 0;

// Cooldown and trade-count guard.
let consecLosses = 0;
let cooldownUntilSeq = 0;
const tradeBars: number[] = []; // decided_bar of every filled order

// --- helpers ---------------------------------------------------------------
function emaUpdate(prev: number | null, close: number, span: number): number {
  if (prev === null) return close;
  const alpha = 2 / (span + 1);
  return prev + alpha * (close - prev);
}

/** Return from `then` to `now` in basis points, as a float. */
function retBps(now: number, then: number): number {
  return (now / then - 1) * 10_000;
}

/**
 * Return over the last `barsBack` bars in bps, using however much history exists
 * when fewer bars have been seen. Null before the second close.
 */
function retOverBps(barsBack: number): number | null {
  if (closes.length < 2) return null;
  const back = Math.min(barsBack, closes.length - 1);
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - back];
  if (now === undefined || then === undefined) return null;
  return retBps(now, then);
}

/**
 * Asset quantity worth `valueQuoteUnits` at `priceRaw` (latest close), rounded up
 * one qty unit so a sell sized this way clears the $100 minimum at that close.
 */
function qtyForValue(state: BarsState, valueQuoteUnits: bigint, priceRaw: bigint): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined || priceRaw <= 0n) return 0n;
  const numerator = valueQuoteUnits * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const denominator = priceRaw * 10n ** BigInt(state.hello.capital.quote_scale);
  return numerator / denominator + 1n;
}

/** Filled trades decided in the trailing `GUARD_WINDOW` bars. */
function recentTradeCount(seq: number): number {
  let count = 0;
  for (const decided of tradeBars) {
    if (decided > seq - GUARD_WINDOW) count += 1;
  }
  return count;
}

// --- strategy --------------------------------------------------------------
function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // 1. Settle the fills of the orders decided on the previous bar.
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.status === 'filled') {
      tradeBars.push(fill.decided_bar);
      if (fill.client_id.startsWith('core')) {
        coreQty += BigInt(fill.qty);
        coreSlicesFilled += 1;
        corePending = false;
      } else if (fill.client_id.startsWith('cb')) {
        churnQty = BigInt(fill.qty);
        churnEntryPrice = Number(BigInt(fill.price));
        churnPeak = churnEntryPrice;
        churnHoldBars = 0;
        churnRunner = false;
        churnBuyNotional = BigInt(fill.notional_quote_units);
        churnBuyFee = BigInt(fill.fee_quote_units);
        churnPhase = 'open';
      } else if (fill.client_id.startsWith('cs')) {
        // A round trip loses when the sell's net proceeds fall short of the buy's
        // notional; losing streaks lengthen the cooldown after the exit.
        const sellNet = BigInt(fill.notional_quote_units) - BigInt(fill.fee_quote_units);
        consecLosses = sellNet < churnBuyNotional ? consecLosses + 1 : 0;
        const extra = Math.min(LOSS_COOLDOWN_CAP, LOSS_COOLDOWN_BARS * consecLosses);
        cooldownUntilSeq = state.seq + COOLDOWN_BARS + extra;
        coreQty -= churnTopUpQty;
        churnQty = 0n;
        churnTopUpQty = 0n;
        churnPhase = 'none';
      }
    } else {
      // Rejected: free the pending slot so the slice or trade can be retried.
      if (fill.client_id.startsWith('core')) corePending = false;
      else if (fill.client_id.startsWith('cb')) churnPhase = 'none';
      else if (fill.client_id.startsWith('cs')) {
        churnPhase = 'open';
        churnTopUpQty = 0n;
      }
    }
  }

  // 2. Fold the new close into the indicators.
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const closeRaw = BigInt(bar.c);
  const close = Number(closeRaw);
  closes.push(close);
  barsSeen += 1;
  prevEmaMid = emaMid;
  emaFast = emaUpdate(emaFast, close, EMA_FAST);
  emaMid = emaUpdate(emaMid, close, EMA_MID);
  emaSlow = emaUpdate(emaSlow, close, EMA_SLOW);
  if (state.warmingUp) return [];

  const orders: OrderInput[] = [];
  let spend = 0n; // buys already promised in this reply

  // 3. Core: one $110 slice per bar from bar 30 until eight have filled.
  if (coreSlicesFilled < CORE_SLICES && !corePending && barsSeen >= MIN_HISTORY) {
    const impact = state.impactBps(SYMBOL, CORE_SLICE_USDC);
    if ((impact === null || impact <= CORE_IMPACT_BPS) && state.cash >= CORE_SLICE_USDC) {
      coreSeq += 1;
      orders.push({
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: CORE_SLICE_USDC,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `core${coreSeq}`,
      });
      corePending = true;
      spend += CORE_SLICE_USDC;
    }
  }

  // 4. Churn exit: tight while small, room to run once it is a runner.
  if (churnPhase === 'open' && churnQty > 0n) {
    churnHoldBars += 1;
    if (close > churnPeak) churnPeak = close;
    const retEntry = retBps(close, churnEntryPrice);
    const drawFromPeak = retBps(close, churnPeak);
    if (!churnRunner && retEntry >= RUNNER_ARM_BPS) churnRunner = true;
    let exit = false;
    if (churnRunner) {
      exit =
        drawFromPeak <= -RUNNER_TRAIL_BPS ||
        retEntry <= -RUNNER_STOP_BPS ||
        churnHoldBars >= RUNNER_MAX_HOLD;
    } else {
      const peakRet = retBps(churnPeak, churnEntryPrice);
      exit =
        retEntry <= -CHURN_STOP_BPS ||
        (peakRet >= TRAIL_ARM_BPS && drawFromPeak <= -TRAIL_BPS) ||
        churnHoldBars >= CHURN_MAX_HOLD;
    }
    if (exit) {
      const position = state.positions.get(SYMBOL);
      const totalQty = position === undefined ? 0n : BigInt(position.qty);
      let sellQty = churnQty;
      churnTopUpQty = 0n;
      // A sell must be worth >= $100 at the latest close unless it empties the
      // position, so top a slice that lost value up with a sliver of core.
      const churnValue = state.value(SYMBOL, churnQty);
      if (churnValue < CHURN_USDC && totalQty > churnQty) {
        const topUp = qtyForValue(state, CHURN_USDC - churnValue, closeRaw);
        const room = totalQty - churnQty;
        churnTopUpQty = topUp > room ? room : topUp;
        sellQty = churnQty + churnTopUpQty;
      }
      if (sellQty > 0n) {
        churnSellSeq += 1;
        orders.push({
          side: 'sell',
          symbol: SYMBOL,
          qty: sellQty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `cs${churnSellSeq}`,
        });
        churnPhase = 'sellPending';
      }
    }
  }

  // 5. Churn entry: short momentum, gated by regime — or EMA3 > EMA8 alone when
  // the trade-count guard says the 240-bar pace is falling behind.
  if (churnPhase === 'none' && barsSeen >= MIN_HISTORY && state.seq >= cooldownUntilSeq) {
    let enter = false;
    if (emaFast !== null && emaMid !== null && emaSlow !== null) {
      if (recentTradeCount(state.seq) < GUARD_MIN_TRADES) {
        enter = emaFast > emaMid;
      } else {
        const burst = retOverBps(BURST_BARS);
        const ret10 = retOverBps(10);
        const ret60 = retOverBps(REGIME_BARS);
        const momentum =
          burst !== null &&
          ret10 !== null &&
          emaFast > emaMid &&
          burst >= BURST_MIN_BPS &&
          ret10 >= RET10_MIN_BPS;
        const trend = emaMid > emaSlow && prevEmaMid !== null && emaMid > prevEmaMid;
        const regimeOk = ret60 !== null && ret60 >= REGIME_MIN_BPS;
        enter = (momentum || trend) && regimeOk;
      }
    }
    if (enter && state.cash - spend >= CHURN_USDC) {
      churnBuySeq += 1;
      orders.push({
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: CHURN_USDC,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `cb${churnBuySeq}`,
      });
      churnPhase = 'buyPending';
    }
  }

  return orders;
}

await runBars({ onBatch });
