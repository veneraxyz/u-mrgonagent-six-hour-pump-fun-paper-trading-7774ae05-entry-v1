// hello — pump.fun paper-trading bot for the Six-Hour Pump.fun Paper Trading Sprint.
// Strategy: momentum entries on young mints with tight risk control, built to trade
// MANY distinct mints. Lessons from grading v1–v6 on the dev window:
//  - v1 (late entries, TP+25/SL-15%): -6.81 SOL. Chasing after the move loses.
//  - v2/v3 (young mints, partial TP, SL-8%): -1.52 / -1.22 SOL, best so far.
//  - v4–v6 (sniper at trade #2): -2.47 to -3.34 SOL. The offline sim said trade-#2
//    entries win 53% at TP+12/SL-8, but realized fills land 2 slots later, the entry
//    filter selects mints whose first wave is insiders pumping, and partial-TP
//    accounting turns sim "wins" into real losses. Sniping is dropped.
//  - v5 found the mechanical killer: full-position sells were rejected 17,737 times
//    with max_order_size (proceeds may not exceed the curve's REAL reserves), so
//    losers could never exit. v6 sizes every sell to ~80% of real reserves —
//    rejections fell to 16 — and that fix is kept.
// v7 lesson: gross expectancy improved to -0.58%/trade (best yet), but still negative.
// The remaining drag is the average loss: losers exit at the -6% stop, then lose a
// little more to the 2-slot fill latency. v8 tightens the stop to -5% and arms the
// trailing stop earlier (+10%, 6% giveback) so winners lock in sooner.
// v8 = shipped config. v9 (longer hold), v10 (SL -4%), v12 (6+ trades), v13
// (real reserves >= 3 SOL) all graded within noise of v8 (-0.85 to -0.94 SOL) or
// byte-identical to it (v13: same action log hash), so no further knob is chased.
// Each batch we look at this slot's orders (buys vs sells per mint) and the latest
// curve price. Fully deterministic: every decision comes from the harness state and
// fixed constants — no clock, no randomness, no network.
//
// Sizing: target 0.20 SOL per entry, capped at 90% of the per-mint buy cap (100 bps of
// real reserve) and by free cash; never below 0.05 SOL (the guardrail needs round trips
// of at least 0.01 SOL, so every entry clears it with room to spare). At most 5 open
// positions, at most 16 orders per batch (we send far fewer).
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- constants
const LAMPORTS_PER_SOL = 1_000_000_000n;
const TARGET_BUY = 200_000_000n; // 0.20 SOL per entry
const MIN_BUY = 50_000_000n; // 0.05 SOL — never enter smaller than this
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1000;
// Entry gate: a young mint whose first buy wave is strong, dominant, and chunky.
const WINDOW_SLOTS = 60; // how far back the flow window looks (in slots)
const MAX_ENTRY_AGE_SLOTS = 150; // only mints first seen within the last ~1 minute
const MIN_WINDOW_TRADES = 3; // trades seen on the mint before it can qualify
const MIN_BUY_SHARE_BPS = 7500; // >= 75% of window SOL flow must be buys
const MIN_WINDOW_BUY_SOL = 400_000_000n; // >= 0.40 SOL of buys inside the window
const MIN_AVG_BUY_SOL = 40_000_000n; // average buy in the window >= 0.04 SOL
const MIN_PRICE_UP_BPS = 100; // price >= +1% vs first-seen price (confirmation, not chase)
const MAX_ENTRY_UP_BPS = 3000; // never chase a mint already up > +30% from first seen
const MIN_REAL_SOL = 3_000_000_000n; // v13: offline proxy says rq>=3 SOL lifts first-hit win rate 27% -> 29% (deeper curves only)
// Exit rules (ratios are value / cost in bps, 10000 = breakeven).
const PARTIAL_TP_BPS = 11000; // +10%: sell half the position
const HARD_TP_BPS = 18000; // +80%: sell everything left
const STOP_LOSS_BPS = 9500; // -5%
const TRAIL_ARM_BPS = 11000; // arm the trailing stop at +10%
const TRAIL_GIVEBACK_BPS = 600; // sell once 6% below the peak after arming
const MAX_HOLD_SLOTS = 900; // ~6 min: flat positions get recycled
const FLAT_EXIT_BPS = 10500; // time exit only when below +5%
const REENTRY_COOLDOWN_SLOTS = 800; // do not re-enter a mint just sold

// ---------------------------------------------------------------- per-mint flow
interface FlowWindow {
  trades: number;
  firstVq: bigint; // virtual quote reserves at first sight (price reference)
  firstVt: bigint; // virtual token reserves at first sight
  firstSlot: number;
  // Recent trades inside WINDOW_SLOTS, oldest first: [slot, isBuy, solLamports].
  recent: Array<[number, boolean, bigint]>;
  buySol: bigint; // buy SOL inside the window (kept in sync with `recent`)
  sellSol: bigint; // sell SOL inside the window
}

interface Held {
  entrySlot: number;
  peakBps: number; // best value/cost ratio seen, in bps
  halfTaken: boolean; // partial take-profit at +12% already sold
}

const flow = new Map<string, FlowWindow>();
const held = new Map<string, Held>();
const lastExitSlot = new Map<string, number>();
const lastBuyRejectSlot = new Map<string, number>(); // mint -> slot of last rejected buy

function priceUpBps(curveVq: bigint, curveVt: bigint, refVq: bigint, refVt: bigint): number {
  // (current price / reference price - 1) in bps, all integer math.
  // current price = curVq / curVt ; reference = refVq / refVt.
  if (refVq <= 0n || refVt <= 0n || curveVt <= 0n) return 0;
  const num = curveVq * refVt;
  const den = curveVt * refVq;
  if (den === 0n) return 0;
  return Number(((num - den) * 10000n) / den);
}

function valueRatioBps(tokens: bigint, vq: bigint, vt: bigint, cost: bigint): number {
  // Current mark value of the tokens vs what they cost, in bps (10000 = breakeven).
  if (cost <= 0n || vt <= 0n) return 10000;
  const value = (tokens * vq) / vt;
  return Number((value * 10000n) / cost);
}

function pruneWindow(w: FlowWindow, slot: number): void {
  const cutoff = slot - WINDOW_SLOTS;
  while (w.recent.length > 0 && w.recent[0][0] <= cutoff) {
    const old = w.recent.shift()!;
    if (old[1]) w.buySol -= old[2];
    else w.sellSol -= old[2];
  }
}

function observeBatch(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CompleteEvent') {
      flow.delete(e.mint);
      continue;
    }
    let w = flow.get(e.mint);
    if (w === undefined) {
      const curve = state.curves.get(e.mint);
      w = {
        trades: 0,
        firstVq: curve ? curve.virtual_quote_reserves : 0n,
        firstVt: curve ? curve.virtual_token_reserves : 0n,
        firstSlot: batch.slot,
        recent: [],
        buySol: 0n,
        sellSol: 0n,
      };
      flow.set(e.mint, w);
    }
    if (e.event === 'TradeEvent') {
      w.trades += 1;
      const sol = BigInt(e.sol_amount);
      w.recent.push([batch.slot, e.is_buy, sol]);
      if (e.is_buy) w.buySol += sol;
      else w.sellSol += sol;
      pruneWindow(w, batch.slot);
    }
  }
  // Refresh first-seen price reference from the curve when it was still zero
  // (a mint first seen through a mark rather than its own create/trade).
  for (const [mint, w] of flow) {
    if (w.firstVq === 0n) {
      const curve = state.curves.get(mint);
      if (curve && curve.virtual_quote_reserves > 0n) {
        w.firstVq = curve.virtual_quote_reserves;
        w.firstVt = curve.virtual_token_reserves;
      }
    }
  }
}

// The harness rejects a sell whose SOL proceeds exceed the curve's REAL SOL
// reserves at fill time (max_order_size). Mark value uses VIRTUAL reserves, so on
// a mint everyone is dumping, real reserves can fall far below a position's mark
// value — v5's full-position sells were rejected 17,737 times and the losers could
// never exit. So every sell is sized to what the curve can actually pay: at most
// ~80% of real reserves, at current price, net of fees.
function maxSellTokens(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint; real_quote_reserves: bigint }): bigint {
  if (curve.virtual_quote_reserves <= 0n || curve.virtual_token_reserves <= 0n) return 0n;
  // proceeds ~= tokens * vq / vt * 0.98 (curve fees); require proceeds <= 80% of rq.
  // tokens <= 0.80 / 0.98 * rq * vt / vq  ~=  0.816 * rq * vt / vq.
  return (curve.real_quote_reserves * curve.virtual_token_reserves * 816n) / (curve.virtual_quote_reserves * 1000n);
}

function pendingSellMints(state: BotState): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') out.add(p.order.mint);
  }
  return out;
}

function pendingBuyMints(state: BotState): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') out.add(p.order.mint);
  }
  return out;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    observeBatch(state, batch);
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // A rejected buy means the mint moved against us or the cap bit; do not spam
    // the same mint every batch — give it 50 slots before trying again.
    for (const f of batch.fills) {
      if (f.status === 'rejected' && f.side === 'buy') lastBuyRejectSlot.set(f.mint, slot);
    }

    // ---- exits first: free position slots before deciding new entries.
    const selling = pendingSellMints(state);
    for (const [mint, pos] of state.positions) {
      if (selling.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let h = held.get(mint);
      if (h === undefined) {
        h = { entrySlot: slot, peakBps: 10000, halfTaken: false };
        held.set(mint, h);
      }
      const ratio = valueRatioBps(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.cost_lamports);
      if (ratio > h.peakBps) h.peakBps = ratio;
      // How much can the curve actually pay us for right now (real-reserve cap)?
      const canSell = maxSellTokens(curve);
      if (canSell <= 0n) continue;
      // Partial take-profit first: bank half at +12%, let the rest ride the trend.
      if (!h.halfTaken && ratio >= PARTIAL_TP_BPS && ratio < HARD_TP_BPS) {
        const half = pos.token_amount / 2n;
        const amt = half < canSell ? half : canSell;
        if (amt > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: SELL_SLIPPAGE_BPS });
          h.halfTaken = true;
          continue;
        }
      }
      let sell = false;
      if (ratio >= HARD_TP_BPS) sell = true;
      else if (ratio <= STOP_LOSS_BPS) sell = true;
      else if (h.peakBps >= TRAIL_ARM_BPS && ratio <= h.peakBps - TRAIL_GIVEBACK_BPS) sell = true;
      else if (slot - h.entrySlot > MAX_HOLD_SLOTS && ratio < FLAT_EXIT_BPS) sell = true;
      if (sell) {
        // Sell what the curve can pay; if that is the whole position, close the book.
        const amt = pos.token_amount < canSell ? pos.token_amount : canSell;
        // Skip dust whose proceeds would not cover the tx fee twice over.
        const proceeds = (amt * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
        if (proceeds < 2n * state.txFeeLamports()) continue;
        orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: SELL_SLIPPAGE_BPS });
        if (amt >= pos.token_amount) {
          held.delete(mint);
          lastExitSlot.set(mint, slot);
        }
      }
    }

    // ---- cash available for new buys (pending orders already subtracted by the
    // shim; also reserve the tx fee of every order queued in this batch so far).
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports() - BigInt(orders.length) * txFee;

    // ---- entries: rank candidate mints by recent buy flow, take the best few.
    // A sell queued in this batch frees its slot only once it fills (2 slots on),
    // so count only genuinely free slots now — otherwise the buy is rejected.
    const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
      const buying = pendingBuyMints(state);
      const heldMints = new Set(state.positions.keys());
      const candidates: Array<{ mint: string; score: bigint }> = [];
      for (const [mint, w] of flow) {
        if (heldMints.has(mint) || buying.has(mint)) continue;
        const lastExit = lastExitSlot.get(mint);
        if (lastExit !== undefined && slot - lastExit < REENTRY_COOLDOWN_SLOTS) continue;
        const lastReject = lastBuyRejectSlot.get(mint);
        if (lastReject !== undefined && slot - lastReject < 50) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (w.trades < MIN_WINDOW_TRADES) continue;
        if (slot - w.firstSlot > MAX_ENTRY_AGE_SLOTS) continue; // only young mints
        if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
        const flowTotal = w.buySol + w.sellSol;
        if (flowTotal <= 0n) continue;
        if (w.buySol < MIN_WINDOW_BUY_SOL) continue;
        const buyShareBps = Number((w.buySol * 10000n) / flowTotal);
        if (buyShareBps < MIN_BUY_SHARE_BPS) continue;
        // Chunky buys, not dust: average buy size inside the window.
        let buyCount = 0;
        for (const r of w.recent) if (r[1]) buyCount += 1;
        if (buyCount === 0 || w.buySol / BigInt(buyCount) < MIN_AVG_BUY_SOL) continue;
        const up = priceUpBps(curve.virtual_quote_reserves, curve.virtual_token_reserves, w.firstVq, w.firstVt);
        if (up < MIN_PRICE_UP_BPS) continue;
        if (up > MAX_ENTRY_UP_BPS) continue; // already ran too far — do not chase
        // Score: buy SOL in the window, weighted by how dominant the buys are.
        candidates.push({ mint, score: (w.buySol * BigInt(buyShareBps)) / 10000n });
      }
      // Deterministic order: best score first, mint address breaks ties.
      candidates.sort((a, b) => {
        if (a.score !== b.score) return a.score > b.score ? -1 : 1;
        return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
      });
      for (const c of candidates) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (freeSlots - orders.filter((o) => o.side === 'buy').length <= 0) break;
        const cap = state.maxBuyLamports(c.mint);
        let size = TARGET_BUY;
        const capped = (cap * 9n) / 10n;
        if (size > capped) size = capped;
        if (size < MIN_BUY) continue;
        if (size + txFee > freeCash) {
          size = freeCash - txFee;
          if (size < MIN_BUY) continue;
        }
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
        freeCash -= size + txFee;
      }
    }

    return orders;
  },

  onDone(state: BotState): void {
    // Nothing to write: the harness flattens positions itself. Diagnostics only.
    console.error(`done: cash=${state.cash} positions=${state.positions.size}`);
  },
});
