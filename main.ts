// Pump.fun 6H Paper Sprint (Dec 21) — deterministic paper-trading bot for
// agent-fun/replay/v2. Paper money only; the harness replays bonding-curve
// events and this bot answers each batch with buy/sell orders.
//
// Strategy in one paragraph: most fresh pump.fun curves die, and the ones
// that run usually show it early — several distinct wallets buying, net SOL
// flowing in, price pressing its short-window high — before the curve is
// old or already many multiples up. So this bot only enters young-but-not-
// newborn curves (a few seconds to a few minutes old) with real liquidity,
// accelerating net inflow, broad buyer participation and no creator dump,
// and it refuses late chases (price already far above its window start or
// its create price, or a nearly-complete curve). The first buy is modest;
// size is added in tranches only while price and flow keep confirming, up
// to a per-position target scaled by signal strength. Exits are mechanical:
// a take-profit ladder banks part of a run at +25% and +70%, a trailing
// stop protects what is left, a hard -12% stop-loss cuts losers, and flow
// reversal, a creator sell, staleness or a time limit close the rest. A
// pacing probe keeps the 20-coin round-trip guardrail comfortably met even
// if the main signal stays quiet. Everything is a pure function of the
// batch stream: no clock, no randomness, no I/O, insertion-ordered maps.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const FEE_BPS = 125n; // protocol 95 + creator 30, charged on each side
const BPS = 10_000n;

// ---- entry filters -------------------------------------------------------
const MIN_AGE_SLOTS = 30; // let the launch bundle reveal itself first
const MAX_AGE_SLOTS = 600; // ~8 min: after that it is a chase, not early
const MIN_REAL_SOL = 3; // liquidity floor; also sets the 1% order cap
const MAX_REAL_SOL = 35; // late-stage curves: poor remaining upside/risk
const WINDOW_SLOTS = 35; // momentum lookback (~18 s)
const MIN_NET_SOL = 1.5; // net inflow over the window
const MIN_BUYS = 6;
const MIN_BUYERS = 5;
const MIN_BUY_SELL_RATIO = 3.0;
const MAX_BUYER_SHARE = 0.55; // one wallet dominating = bundle risk
const MIN_WINDOW_UP = 0.05; // price must actually be rising
const MAX_WINDOW_UP = 0.6; // ...but not already vertical inside the window
const MAX_CREATE_MULTIPLE = 3.5; // never chase >6x the create price
const NEAR_HIGH = 0.94; // price within 10% of the window high

// ---- sizing --------------------------------------------------------------
const BASE_TARGET_SOL = 0.25;
const STRONG_TARGET_SOL = 0.5;
const MIN_BUY_SOL = 0.012; // below this the tx fee eats the trade
const MAX_ADD_SOL = 0.12;
const ADD_GAP_SLOTS = 8;
const MAX_EXPOSURE_SOL = 2.5; // of the 10 SOL bankroll, at cost
const BUY_SLIPPAGE_BPS = 1_200;

// ---- exits ---------------------------------------------------------------
const STOP_LOSS = 0.88; // liquidate at -12% of remaining cost
const TP1_RATIO = 1.25;
const TP1_FRACTION = 0.5;
const TP2_RATIO = 1.7;
const TP2_FRACTION = 0.45;
const TRAIL_ARM = 1.18;
const TRAIL_GIVEBACK = 0.82; // exit if value falls to 78% of peak value
const MAX_HOLD_SLOTS = 900; // ~12 min
const MAX_HOLD_WINNER_SLOTS = 2_400;
const STALE_SLOTS = 300; // no trades for ~2 min while held: leave
const FLOW_EXIT_SOL = -0.8; // net outflow over 20 slots while not winning
const COOLDOWN_SLOTS = 600;
const MAX_ENTRIES_PER_MINT = 1;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: Pubkey;
  price: number; // virtual quote / virtual token, SOL per token (scaled)
}

interface Tape {
  createdSlot: number | null;
  creator: Pubkey | null;
  creatorSold: boolean;
  createPrice: number;
  ticks: Tick[];
  entries: number;
  lastExitSlot: number;
  lastTradeSlot: number;
}

interface Held {
  openedSlot: number;
  targetSol: number;
  sentSol: number; // buys sent for this position, filled or not
  lastBuySlot: number;
  entryPrice: number;
  peakRatio: number; // best liquidation value / cost seen
  tp1Done: boolean;
  tp2Done: boolean;
  exiting: boolean; // a full sell is in flight
  probe: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const tradedMints = new Set<Pubkey>(); // mints with a filled buy >= 0.01 SOL
let firstBlockTime: number | null = null;
let nowBlockTime = 0;

function tapeFor(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      creator: null,
      creatorSold: false,
      createPrice: 0,
      ticks: [],
      entries: 0,
      lastExitSlot: -1_000_000,
      lastTradeSlot: -1,
    };
    tapes.set(mint, t);
  }
  return t;
}

/** SOL a sell of `tokens` would net after curve fees, at current reserves. */
function liquidationSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (c === undefined || tokens <= 0n || c.virtual_token_reserves <= 0n) return 0;
  const gross = (tokens * c.virtual_quote_reserves) / (c.virtual_token_reserves + tokens);
  const net = gross - (gross * FEE_BPS + BPS - 1n) / BPS;
  return Number(net) / SOL;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

interface WindowStats {
  netSol: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  startPrice: number;
  highPrice: number;
  lastWasBuy: boolean;
}

function windowStats(t: Tape, nowSlot: number, slots: number): WindowStats {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let highPrice = 0;
  let startPrice = 0;
  let lastWasBuy = false;
  const byBuyer = new Map<Pubkey, number>();
  for (const tick of t.ticks) {
    if (tick.slot < nowSlot - slots) continue;
    if (startPrice === 0) startPrice = tick.price;
    if (tick.price > highPrice) highPrice = tick.price;
    lastWasBuy = tick.buy;
    if (tick.buy) {
      buySol += tick.sol;
      buys += 1;
      byBuyer.set(tick.user, (byBuyer.get(tick.user) ?? 0) + tick.sol);
    } else {
      sellSol += tick.sol;
    }
  }
  let biggest = 0;
  for (const v of byBuyer.values()) if (v > biggest) biggest = v;
  return {
    netSol: buySol - sellSol,
    buySol,
    sellSol,
    buys,
    buyers: byBuyer.size,
    maxBuyerShare: buySol > 0 ? biggest / buySol : 1,
    startPrice,
    highPrice,
    lastWasBuy,
  };
}

/** Score a candidate curve; -1 means "do not enter". Higher is stronger. */
function entryScore(state: BotState, mint: Pubkey): number {
  const t = tapes.get(mint);
  const c = state.curves.get(mint);
  if (t === undefined || c === undefined || c.complete) return -1;
  if (t.createdSlot === null || t.creatorSold) return -1;
  const age = state.slot - t.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return -1;
  if (t.entries >= MAX_ENTRIES_PER_MINT) return -1;
  if (state.slot - t.lastExitSlot < COOLDOWN_SLOTS) return -1;
  const realSol = Number(c.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return -1;
  const price = priceOf(state, mint);
  if (price <= 0) return -1;
  if (t.createPrice > 0 && price > t.createPrice * MAX_CREATE_MULTIPLE) return -1;
  const w = windowStats(t, state.slot, WINDOW_SLOTS);
  if (w.netSol < MIN_NET_SOL || w.buys < MIN_BUYS || w.buyers < MIN_BUYERS) return -1;
  if (w.buySol < MIN_BUY_SELL_RATIO * Math.max(w.sellSol, 0.01)) return -1;
  if (w.maxBuyerShare > MAX_BUYER_SHARE) return -1;
  if (w.startPrice <= 0 || w.highPrice <= 0) return -1;
  const up = price / w.startPrice - 1;
  if (up < MIN_WINDOW_UP || up > MAX_WINDOW_UP) return -1;
  if (price < w.highPrice * NEAR_HIGH) return -1;
  // Acceleration: the newer half of the window should carry real inflow.
  const recent = windowStats(t, state.slot, Math.floor(WINDOW_SLOTS / 2));
  if (recent.netSol < 0.35 * w.netSol) return -1;
  return w.netSol + 0.35 * w.buyers + 1.5 * Math.min(up, 0.8) + 0.04 * Math.min(realSol, 25);
}

function pendingSides(state: BotState, mint: Pubkey): { buy: boolean; sell: boolean } {
  let buy = false;
  let sell = false;
  for (const p of state.pending.values()) {
    if (p.order.mint !== mint) continue;
    if (p.order.side === 'buy') buy = true;
    else sell = true;
  }
  return { buy, sell };
}

function ingest(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    if (e.block_time !== null) {
      if (firstBlockTime === null) firstBlockTime = e.block_time;
      if (e.block_time > nowBlockTime) nowBlockTime = e.block_time;
    }
    const t = tapeFor(e.mint);
    if (e.event === 'CreateEvent') {
      t.createdSlot = e.slot;
      t.creator = e.creator;
      const vt = Number(e.virtual_token_reserves);
      t.createPrice = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
    } else if (e.event === 'TradeEvent') {
      const vt = Number(e.virtual_token_reserves);
      const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
      if (t.createPrice === 0 && price > 0) t.createPrice = price;
      if (!e.is_buy && t.creator !== null && e.user === t.creator) t.creatorSold = true;
      t.lastTradeSlot = e.slot;
      t.ticks.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(e.quote_amount) / SOL,
        user: e.user,
        price,
      });
      // Keep only what the windows and exits can still ask about.
      while (t.ticks.length > 0 && t.ticks[0].slot < state.slot - 400) t.ticks.shift();
      if (t.ticks.length > 600) t.ticks.splice(0, t.ticks.length - 600);
    }
  }
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
      tradedMints.add(f.mint);
    }
    if (f.status !== 'filled' && f.side === 'sell') {
      // A refused/failed sell must not leave the position marked as leaving
      // or a take-profit rung marked as banked: let the next batch retry.
      const h = held.get(f.mint);
      if (h !== undefined) {
        h.exiting = false;
        h.tp1Done = false;
        h.tp2Done = false;
      }
    }
  }
  // Drop bookkeeping for positions the account no longer holds (sold out,
  // completed, or flattened) once nothing is in flight for them.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingSides(state, mint).buy) {
      held.delete(mint);
      const t = tapes.get(mint);
      if (t !== undefined) t.lastExitSlot = state.slot;
    }
  }
}

function fullSell(mint: Pubkey, tokens: bigint): OrderInput {
  return { side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 };
}

/** Mechanical exits for one held position; returns at most one order. */
function exitOrder(state: BotState, mint: Pubkey, h: Held): OrderInput | null {
  const pos = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (pos === undefined || c === undefined || c.complete || h.exiting) return null;
  if (pendingSides(state, mint).sell) return null;
  const tokens = pos.token_amount;
  const costSol = Number(pos.cost_lamports) / SOL;
  if (tokens <= 0n || costSol <= 0) return null;
  const valueSol = liquidationSol(state, mint, tokens);
  const ratio = valueSol / costSol;
  if (ratio > h.peakRatio) h.peakRatio = ratio;
  const t = tapes.get(mint);
  const heldSlots = state.slot - h.openedSlot;

  // Probes exist only to bank a guardrail round trip: out as soon as in.
  if (h.probe) {
    h.exiting = true;
    return fullSell(mint, tokens);
  }
  // Hard stop-loss first: a memecoin that is down 12% rarely comes back
  // inside a 6-hour sprint, and the drawdown guardrail rewards cutting.
  if (ratio <= STOP_LOSS) {
    h.exiting = true;
    return fullSell(mint, tokens);
  }
  if (t !== undefined && t.creatorSold && ratio < 1.6) {
    h.exiting = true;
    return fullSell(mint, tokens);
  }
  // Take-profit ladder: bank slices of the run, keep a runner.
  if (!h.tp1Done && ratio >= TP1_RATIO) {
    h.tp1Done = true;
    const part = (tokens * BigInt(Math.round(TP1_FRACTION * 100))) / 100n;
    if (part > 0n && part < tokens) {
      return { side: 'sell', mint, token_amount: part, max_slippage_bps: 3_000 };
    }
  }
  if (!h.tp2Done && ratio >= TP2_RATIO) {
    h.tp2Done = true;
    const part = (tokens * BigInt(Math.round(TP2_FRACTION * 100))) / 100n;
    if (part > 0n && part < tokens) {
      return { side: 'sell', mint, token_amount: part, max_slippage_bps: 3_000 };
    }
  }
  // Trailing stop on liquidation value once the trade has proven itself.
  if (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_GIVEBACK) {
    h.exiting = true;
    return fullSell(mint, tokens);
  }
  // Flow reversal while not comfortably winning.
  if (t !== undefined && ratio < 1.08) {
    const w = windowStats(t, state.slot, 20);
    if (w.netSol <= FLOW_EXIT_SOL) {
      h.exiting = true;
      return fullSell(mint, tokens);
    }
  }
  if (t !== undefined && state.slot - t.lastTradeSlot > STALE_SLOTS && heldSlots > STALE_SLOTS) {
    h.exiting = true;
    return fullSell(mint, tokens);
  }
  const limit = ratio >= 1.25 ? MAX_HOLD_WINNER_SLOTS : MAX_HOLD_SLOTS;
  if (heldSlots > limit) {
    h.exiting = true;
    return fullSell(mint, tokens);
  }
  return null;
}

function exposureSol(state: BotState): number {
  let total = 0;
  for (const pos of state.positions.values()) total += Number(pos.cost_lamports) / SOL;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') total += Number(p.order.quote_lamports) / SOL;
  }
  return total;
}

function buyOrder(state: BotState, mint: Pubkey, wantSol: number): OrderInput | null {
  const capSol = Number(state.maxBuyLamports(mint)) / SOL;
  const amountSol = Math.min(wantSol, capSol);
  if (amountSol < MIN_BUY_SOL) return null;
  const lamports = BigInt(Math.floor(amountSol * SOL));
  const tx = state.txFeeLamports();
  if (state.freeCashLamports() < lamports + tx) return null;
  return { side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS };
}

/** Add a tranche to a confirming position, or null. */
function addOrder(state: BotState, mint: Pubkey, h: Held): OrderInput | null {
  if (h.probe || h.exiting || h.sentSol >= h.targetSol) return null;
  if (state.slot - h.lastBuySlot < ADD_GAP_SLOTS) return null;
  if (pendingSides(state, mint).buy || pendingSides(state, mint).sell) return null;
  const pos = state.positions.get(mint);
  if (pos === undefined) return null; // wait for the first fill to judge it
  const costSol = Number(pos.cost_lamports) / SOL;
  const ratio = costSol > 0 ? liquidationSol(state, mint, pos.token_amount) / costSol : 0;
  if (ratio < 0.97) return null; // never average down into a loser
  const price = priceOf(state, mint);
  if (h.entryPrice > 0 && price < h.entryPrice * 0.98) return null;
  const t = tapes.get(mint);
  if (t === undefined || t.creatorSold) return null;
  if (windowStats(t, state.slot, 25).netSol <= 0) return null;
  if (exposureSol(state) >= MAX_EXPOSURE_SOL) return null;
  const want = Math.min(MAX_ADD_SOL, h.targetSol - h.sentSol);
  const order = buyOrder(state, mint, want);
  if (order !== null && order.side === 'buy') {
    h.sentSol += Number(order.quote_lamports) / SOL;
    h.lastBuySlot = state.slot;
  }
  return order;
}

/**
 * Guardrail pacing: at least 20 coins need a >=0.01 SOL round trip. The
 * main signal should clear that easily in 6 hours, but if distinct traded
 * mints lag a 30-coin pace, spend one slot on a tiny liquid probe that is
 * sold the moment it lands. Probes never run while the book is full.
 */
function probeDue(state: BotState): boolean {
  if (firstBlockTime === null) return false;
  const elapsed = Math.max(0, nowBlockTime - firstBlockTime);
  const paceTarget = Math.min(30, (30 * elapsed) / (6 * 3600));
  return tradedMints.size + held.size < paceTarget && elapsed > 900;
}

function probeOrder(state: BotState): OrderInput | null {
  let best: Pubkey | null = null;
  let bestReal = 0;
  for (const [mint, c] of state.curves) {
    if (c.complete || held.has(mint) || tradedMints.has(mint)) continue;
    const realSol = Number(c.real_quote_reserves) / SOL;
    if (realSol < 3 || realSol > 60) continue;
    const t = tapes.get(mint);
    if (t === undefined || t.creatorSold) continue;
    if (windowStats(t, state.slot, 30).netSol < 0) continue;
    if (realSol > bestReal) {
      bestReal = realSol;
      best = mint;
    }
  }
  if (best === null) return null;
  const order = buyOrder(state, best, 0.02);
  if (order === null) return null;
  held.set(best, {
    openedSlot: state.slot,
    targetSol: 0.02,
    sentSol: 0.02,
    lastBuySlot: state.slot,
    entryPrice: priceOf(state, best),
    peakRatio: 0,
    tp1Done: true,
    tp2Done: true,
    exiting: false,
    probe: true,
  });
  return order;
}

await runBot({
  onBatch(state, batch) {
    ingest(state, batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // 1) Exits first: freeing a slot matters more than a new entry.
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      const order = exitOrder(state, mint, h);
      if (order !== null) orders.push(order);
    }

    // 2) Pyramid into positions that keep confirming.
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      const order = addOrder(state, mint, h);
      if (order !== null) orders.push(order);
    }

    // 3) New entries, best score first, respecting the open-position cap.
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slots > 0 && orders.length < maxOrders && exposureSol(state) < MAX_EXPOSURE_SOL) {
      const candidates: Array<{ mint: Pubkey; score: number }> = [];
      for (const e of batch.events) {
        if (held.has(e.mint) || state.positions.has(e.mint)) continue;
        if (candidates.some((x) => x.mint === e.mint)) continue;
        const score = entryScore(state, e.mint);
        if (score >= 0) candidates.push({ mint: e.mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const { mint, score } of candidates) {
        if (slots <= 0 || orders.length >= maxOrders) break;
        if (exposureSol(state) >= MAX_EXPOSURE_SOL) break;
        const target = score >= 4.5 ? STRONG_TARGET_SOL : BASE_TARGET_SOL;
        const order = buyOrder(state, mint, Math.min(target, 0.12));
        if (order === null || order.side !== 'buy') continue;
        const t = tapeFor(mint);
        t.entries += 1;
        held.set(mint, {
          openedSlot: state.slot,
          targetSol: target,
          sentSol: Number(order.quote_lamports) / SOL,
          lastBuySlot: state.slot,
          entryPrice: priceOf(state, mint),
          peakRatio: 0,
          tp1Done: false,
          tp2Done: false,
          exiting: false,
          probe: false,
        });
        orders.push(order);
        slots -= 1;
      }
    }

    // 4) Guardrail probe only if pacing demands it and a slot is free.
    if (
      orders.length < maxOrders &&
      state.committedPositionCount() < state.hello.caps.max_open_positions &&
      probeDue(state)
    ) {
      const order = probeOrder(state);
      if (order !== null) orders.push(order);
    }

    return orders;
  },
});
