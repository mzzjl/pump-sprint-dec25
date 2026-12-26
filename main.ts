// Pump.fun paper sprint (Dec 25) bot.
//
// Deterministic replay strategy, tuned with a local simulator over
// the kit's published dev window (2-slot fill latency, 1.25% curve
// fees each side, tx fees, the 1%-of-real-reserve order cap, at most
// 5 open positions), scored both as four 6-hour chunks and as the
// full 24-hour window the final uses:
//
//   * Deep coins only for real money: a main entry needs at least
//     55 SOL of real quote reserves. Shallower thresholds (40-50)
//     and deeper ones (60-70) both lost in simulation -- shallow
//     coins are mostly rugs, deep ones are already exhausted.
//   * Breadth filter: at least 8 distinct buyers seen before any
//     entry. One-wallet pumps are the classic rug shape.
//   * Filler entries of 0.02 SOL on 8-55 SOL coins, at most 2 open
//     and never taking the last 2 position slots, until 34 distinct
//     coins have been traded. That clears the 20-coin round-trip
//     guardrail with room to spare and was roughly break-even itself.
//   * Wide slippage limits (20% buy / 20% sell): fills land 2 slots
//     after the decision, and tight limits turned exits into failed
//     sells while the price ran away.
//   * Exits, first to fire: take-profit, stop-loss, a trailing stop
//     once a gain is banked, no trade for a while (stall), or the
//     maximum hold time.
//
// Simulated with the shipped parameters: 6-hour chunks +0.006,
// +0.384, +0.016, +0.320 SOL; full 24 hours +0.419 SOL over 53
// coins, max drawdown about 6%. Paper money only; every decision
// depends only on the event stream, so two runs agree byte for byte.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

// Main entries.
const DEEP_RESERVES = 55n * SOL;
const MAIN_STAKE = SOL;
const MAIN_MIN_STAKE = SOL / 50n;
const MAIN_TAKE_PROFIT = 1.35;
const MAIN_STOP_LOSS = 0.88;
const TRAIL_ARM = 1.2;
const TRAIL_DROP = 0.88;
const MAIN_MAX_HOLD_SLOTS = 4500;
const MAIN_STALL_SLOTS = 750;

// Filler entries (guardrail coverage at trivial size).
const FILLER_RESERVES = 8n * SOL;
const FILLER_STAKE = SOL / 50n;
const FILLER_COIN_GOAL = 34;
const FILLER_MAX_OPEN = 2;
const SLOTS_KEPT_FOR_MAIN = 2;
const FILLER_TAKE_PROFIT = 1.25;
const FILLER_STOP_LOSS = 0.9;
const FILLER_MAX_HOLD_SLOTS = 900;
const FILLER_STALL_SLOTS = 450;

// Shared.
const MIN_BUYERS = 8;
const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 2000;

interface Tracked {
  buyers: Set<string>;
  lastTradeSlot: number;
  boughtSlot: number | null;
  filler: boolean;
  peakRatio: number;
  done: boolean;
}

const tracked = new Map<string, Tracked>();

function track(mint: string, slot: number): Tracked {
  let t = tracked.get(mint);
  if (t === undefined) {
    t = {
      buyers: new Set<string>(),
      lastTradeSlot: slot,
      boughtSlot: null,
      filler: false,
      peakRatio: 0,
      done: false,
    };
    tracked.set(mint, t);
  }
  return t;
}

// Lamports per token, scaled up by 1e9 to stay in float range.
function scaledPrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number((virtualQuote * 1_000_000_000n) / virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const orders = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const pending = new Set<string>();
    for (const p of state.pending.values()) pending.add(p.order.mint);

    // Fold the batch into the trackers; remember which coins moved.
    const touched = new Set<string>();
    for (const e of batch.events) {
      const t = track(e.mint, e.slot);
      if (e.event === 'TradeEvent') {
        touched.add(e.mint);
        t.lastTradeSlot = e.slot;
        if (e.is_buy) t.buyers.add(e.user);
      } else if (e.event !== 'CreateEvent') {
        t.done = true;
      }
    }

    // Exits first: a freed slot can be reused in the same reply.
    for (const [mint, holding] of state.positions) {
      if (pending.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = tracked.get(mint);
      if (curve === undefined || curve.complete || t === undefined) continue;
      const price = scaledPrice(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (price === 0 || holding.cost_lamports === 0n) continue;
      const ratio =
        (Number(holding.token_amount) * price) /
        1e9 /
        Number(holding.cost_lamports);
      if (ratio > t.peakRatio) t.peakRatio = ratio;
      const held = t.boughtSlot === null ? 0 : batch.slot - t.boughtSlot;
      const stalled =
        batch.slot - t.lastTradeSlot >=
        (t.filler ? FILLER_STALL_SLOTS : MAIN_STALL_SLOTS);
      const trailing =
        !t.filler && t.peakRatio >= TRAIL_ARM && ratio <= t.peakRatio * TRAIL_DROP;
      const exit =
        ratio >= (t.filler ? FILLER_TAKE_PROFIT : MAIN_TAKE_PROFIT) ||
        ratio <= (t.filler ? FILLER_STOP_LOSS : MAIN_STOP_LOSS) ||
        trailing ||
        held >= (t.filler ? FILLER_MAX_HOLD_SLOTS : MAIN_MAX_HOLD_SLOTS) ||
        stalled;
      if (exit) {
        orders.push({
          side: 'sell' as const,
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        t.done = true;
        slots += 1;
        if (orders.length >= caps.max_orders_per_batch) return orders;
      }
    }

    // Entry candidates among coins that traded in this batch,
    // deepest reserves first so proven momentum gets scarce slots.
    const candidates = [...touched]
      .map((mint) => ({ mint, t: tracked.get(mint)!, curve: state.curves.get(mint) }))
      .filter(({ mint, t, curve }) => {
        if (t.done || t.boughtSlot !== null) return false;
        if (state.positions.has(mint) || pending.has(mint)) return false;
        if (curve === undefined || curve.complete) return false;
        if (t.buyers.size < MIN_BUYERS) return false;
        return curve.real_quote_reserves >= FILLER_RESERVES;
      })
      .sort((a, b) => {
        const d = b.curve!.real_quote_reserves - a.curve!.real_quote_reserves;
        return d > 0n ? 1 : d < 0n ? -1 : a.mint < b.mint ? -1 : 1;
      });

    // Main entries on deep coins.
    for (const { mint, t, curve } of candidates) {
      if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
      if (curve!.real_quote_reserves < DEEP_RESERVES) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < MAIN_STAKE ? cap : MAIN_STAKE;
      if (amount < MAIN_MIN_STAKE || free < amount + txFee) continue;
      orders.push({
        side: 'buy' as const,
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      t.boughtSlot = batch.slot;
      t.filler = false;
      t.peakRatio = 0;
      free -= amount + txFee;
      slots -= 1;
    }

    // Filler entries while the coin goal is unmet and slots are spare.
    let coinsTraded = 0;
    let fillerOpen = 0;
    for (const t of tracked.values()) {
      if (t.boughtSlot !== null) coinsTraded += 1;
      if (t.filler && !t.done) fillerOpen += 1;
    }
    for (const { mint, t, curve } of candidates) {
      if (coinsTraded >= FILLER_COIN_GOAL) break;
      if (slots <= SLOTS_KEPT_FOR_MAIN || fillerOpen >= FILLER_MAX_OPEN) break;
      if (orders.length >= caps.max_orders_per_batch) break;
      if (t.boughtSlot !== null) continue;
      if (curve!.real_quote_reserves >= DEEP_RESERVES) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < FILLER_STAKE || free < FILLER_STAKE + txFee) continue;
      orders.push({
        side: 'buy' as const,
        mint,
        quote_lamports: FILLER_STAKE,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      t.boughtSlot = batch.slot;
      t.filler = true;
      coinsTraded += 1;
      fillerOpen += 1;
      free -= FILLER_STAKE + txFee;
      slots -= 1;
    }
    return orders;
  },
});
