// Dip-recovery trend rider for the BTC 24h race (cbBTC/USDC, 1-minute bars).
//
// Idea: one-minute noise is ~7 bps while a full round trip costs ~30-40 bps,
// so the bot trades rarely. It waits for a medium-term uptrend to establish
// (EMA(30) crossing above EMA(120), confirmed by a positive 60-bar momentum),
// buys the recovery with all its cash, then holds: no exit on a cross back
// (that whipsaws), only a trailing stop 250 bps below the peak since entry
// and a hard stop 150 bps below cost. In a market that never trends up it
// stays in cash. Every rule is a level or a cross on closes alone, so two
// runs on the same bars give the same orders.
//
// An entry the market refuses (a price past the slippage cap at the next
// open) is retried on the following bars while the trend still holds, so one
// refused fill does not lose the whole entry.
//
// Amounts are bigints of micro-USDC (1 USDC = 1,000,000); prices are raw
// integers at price_scale 5. The SDK shim owns the wire protocol.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 30;
const SLOW_SPAN = 120;
const MOM_BARS = 60;
/** Enter only when the 60-bar return is above this (bps). */
const MOM_MIN_BPS = 0;
/** Exit when the close falls this far (bps) below the peak since entry. */
const TRAIL_BPS = 250;
/** Exit when the position is worth this far (bps) below its cost. */
const STOP_BPS = 150;
const MAX_SLIPPAGE_BPS = 100;

/** One EMA over closes, seeded at the first close, float64. */
interface Ema {
  span: number;
  k: number;
  value: number | null;
}

function stepEma(e: Ema, close: number): void {
  if (e.value === null) {
    e.value = close;
    return;
  }
  e.value += e.k * (close - e.value);
}

const closes: number[] = [];
const fast: Ema = { span: FAST_SPAN, k: 2 / (FAST_SPAN + 1), value: null };
const slow: Ema = { span: SLOW_SPAN, k: 2 / (SLOW_SPAN + 1), value: null };
/** fast - slow after the previous bar, once both EMAs exist. */
let prevGap: number | null = null;
/** Highest close since the current entry; null while flat. */
let peak: number | null = null;
/** A cross-up armed an entry that has not filled yet; retried while the trend holds. */
let entryArmed = false;

function push(bar: Bar): number | null {
  const close = Number(bar.c);
  closes.push(close);
  stepEma(fast, close);
  stepEma(slow, close);
  const gap = fast.value !== null && slow.value !== null ? fast.value - slow.value : null;
  const out = prevGap;
  prevGap = gap;
  return out;
}

/** 60-bar momentum in bps, or null before enough closes. */
function momentumBps(): number | null {
  if (closes.length <= MOM_BARS) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - MOM_BARS];
  return ((now - then) / then) * 10000;
}

await runBars({
  onBatch(state: BarsState, batch) {
    let gapBefore: number | null = null;
    let close = 0;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      gapBefore = push(bar);
      close = Number(bar.c);
    }
    if (state.warmingUp || close === 0) return [];
    const gapNow = prevGap;
    const mom = momentumBps();

    const held = state.positions.get(SYMBOL);
    if (held === undefined) {
      // Flat: arm on a fresh cross up, confirmed by momentum; buy while armed
      // and the trend holds, so a refused fill is retried on the next bar.
      if (gapBefore !== null && gapNow !== null && gapNow > 0 && gapBefore <= 0 && mom !== null && mom > MOM_MIN_BPS) {
        entryArmed = true;
      }
      if (entryArmed) {
        if (gapNow !== null && gapNow > 0 && mom !== null && mom > MOM_MIN_BPS) {
          const cash = state.cash;
          if (cash < BigInt(state.hello.fees.min_notional_quote_units)) return [];
          peak = close;
          const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [buy];
        }
        entryArmed = false;
      }
      return [];
    }

    // Holding: trail the peak, and stop out below cost. No cross-back exit.
    entryArmed = false;
    if (peak === null) peak = close;
    if (close > peak) peak = close;
    const value = state.value(SYMBOL, held.qty);
    const cost = held.cost;
    if (((peak - close) / peak) * 10000 >= TRAIL_BPS) {
      peak = null;
      const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [sell];
    }
    if (cost > 0n && Number(((cost - value) * 10000n) / cost) >= STOP_BPS) {
      peak = null;
      const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [sell];
    }
    return [];
  },
});
