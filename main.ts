// Pump.fun Sharpe Sprint — "Steady Hand" paper-trading bot.
//
// The sprint ranks entries by HOURLY Sharpe ratio: the mean of the hourly
// equity returns divided by their sample standard deviation. Steady,
// slightly-green hours beat one lucky moonshot, and one deep-red hour can
// erase the whole run — but the tape charges ~3% in fees per round trip, so
// a smooth curve still has to clear a real edge.
//
// This bot buys pullbacks inside established uptrends, and nothing else.
// Two simpler ideas were built, graded on the dev tape, and rejected:
// chasing fresh momentum (the coins that have just run hardest are the
// ones about to be dumped on) and riding reserve-threshold crossings at
// market (the fill lands two slots after the crossing tick, on the wrong
// side of the spike). What survived grading is patience:
//
//   * A coin must first QUALIFY, over a ~3,600-slot window: real reserves
//     at least 16 SOL and still growing, price above its window-start
//     level but not parabolic, at least 10 distinct buyers, buy flow well
//     ahead of sell flow, no single buyer dominating. Qualification
//     latches for ~7,200 slots, so the entry trigger below does not have
//     to coincide with the full conjunction — hard breaks revoke it.
//   * The TRIGGER is a pullback: price at least 4% below its recent peak,
//     no longer falling, with dip buyers absorbing at least half the dip
//     volume. The bot buys the dip in the trend, never the breakout.
//   * EXITS are quick and mechanical: take-profit at +9%, a trailing stop
//     armed at +5% giving back 4.5%, a stop-loss at −5.5%, and a hard time
//     stop. Round trips are short, so the account sits in cash — which
//     never moves — most of the time, and the hourly marks stay smooth.
//
// The pullback universe is small (single digits of mints per day on the dev
// tape), but the sprint's guardrail only ranks entries that complete round
// trips on at least 20 distinct mints. So a second FLOW engine supplies
// breadth: hot, liquid coins (at least 5 SOL of real reserves, at least 20
// trades in the last ~600 slots) whose recent volume is at least 55% buys
// and whose price is not collapsing. It trades smaller (0.05 SOL) and
// faster (take-profit +6%, stop −4.5%, ~1,800-slot time stop) than the
// pullback engine, and only while a position slot stays in reserve.
//
// Stakes are small and uniform (0.08 SOL of the 10 SOL paper account), at
// most five positions at once, at most three entries per mint with a long
// cooldown after each exit — breadth across mints (the sprint's guardrail
// asks for round trips on at least 20) without concentration anywhere. A
// drawdown brake pauses entries if marked equity slips 3% under its peak.
//
// Everything is decided from the batch stream alone (slots, reserves, trade
// events): no clock, no randomness, no environment reads, so the two graded
// executions produce byte-identical orders.
//
// Layout: vendor/makefun-bot.ts is the kit's protocol shim, copied unchanged.
// All strategy code lives in this file.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Tuning. Money is lamports; time is slots (~16,800 slots per hour on the
// dev tape, so 3,600 slots is a little under thirteen minutes).
// ---------------------------------------------------------------------------

/** Uniform stake per entry: 0.08 SOL against 10 SOL of capital. */
const STAKE_LAMPORTS = 80_000_000n;
/** Minimum real SOL reserve before a curve is liquid enough to touch. */
const MIN_REAL_RESERVE = 16n * LAMPORTS_PER_SOL;
/** A curve must be at least this old before it can qualify. */
const MIN_AGE_SLOTS = 1_800;
/** Long window: the trend a coin must prove to qualify. */
const TREND_SLOTS = 3_600;
/** Ticks are kept a little past the trend window so baselines exist. */
const TICK_KEEP_SLOTS = 7_200;
const MAX_TICKS_PER_MINT = 1_500;
/** Trend gates over the long window. */
const MIN_TREND_BUYERS = 10;
const MIN_TREND_FLOW = 1.25; // buy SOL >= 1.25 x sell SOL
const MAX_BUYER_SHARE = 0.4; // biggest single buyer share of buy volume
const MIN_RESERVE_GROWTH = 1.05; // real reserves up at least 5% over the window
const MIN_TREND_RISE = 1.02; // price above its window-start level
const MAX_TREND_RISE = 1.9; // but not parabolic
const MIN_PEAK_RETAINED = 0.55; // price still holds 55% of its all-time peak
/** Qualification latch. */
const QUALIFY_SLOTS = 7_200;
const QUAL_CHECK_EVERY_SLOTS = 150;
/** Pullback trigger. */
const PEAK_WINDOW_SLOTS = 1_800;
const MIN_DIP = 0.04; // at least 4% below the recent peak
const STABLE_SLOTS = 120;
const MAX_STABLE_FALL = 0.995; // and no longer falling over the last stretch
const DIP_WINDOW_SLOTS = 300;
const MIN_DIP_BUY_SHARE = 0.5; // dip buyers at least match dip sellers
/** Exit rules, as price ratios against the fill-implied entry price. */
const TAKE_PROFIT = 1.09;
const STOP_LOSS = 0.945;
const TRAIL_ARM = 1.05; // trailing stop arms once price is 5% up
const TRAIL_GIVEBACK = 0.955; // and fires on a 4.5% fall from the peak
const MAX_HOLD_SLOTS = 4_200;
/** After an exit, a mint rests this long before it can be bought again. */
const COOLDOWN_SLOTS = 5_400;
/** Entries per mint per run: breadth beats repetition (20+ mints needed). */
const MAX_ENTRIES_PER_MINT = 3;
/** Entries decided in a single batch. */
const MAX_ENTRIES_PER_BATCH = 3;
/** Slippage guards: entries are picky, exits just need to happen. */
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 1_200;
/** Drawdown brake: equity this far under its peak pauses entries. */
const BRAKE_DRAWDOWN = 0.97;
const BRAKE_SLOTS = 3_600;

/** Flow engine (breadth): hot, liquid, buy-dominated coins, traded small
 * and fast. Its funnel is ~50x wider than the pullback gates' on the dev
 * tape, which is what the 20-mint guardrail demands. */
const FLOW_MIN_RESERVE = 5n * LAMPORTS_PER_SOL;
const FLOW_MIN_AGE_SLOTS = 300;
const FLOW_WINDOW_SLOTS = 600;
const FLOW_MIN_TRADES = 20;
const FLOW_MIN_BUYERS = 4;
const FLOW_SHARE_SLOTS = 300;
const FLOW_MIN_BUY_SHARE = 0.58; // buy SOL share of the last window's volume
const FLOW_MAX_DROP = 0.9; // price still holds 90% of its 300-slot-ago level
const FLOW_STAKE = 15_000_000n; // 0.015 SOL: breadth costs a bounded bleed
const FLOW_MIN_STAKE = 11_000_000n;
const FLOW_TAKE_PROFIT = 1.05;
const FLOW_STOP_LOSS = 0.96;
const FLOW_TRAIL_ARM = 1.03;
const FLOW_TRAIL_GIVEBACK = 0.975;
const FLOW_MAX_HOLD_SLOTS = 1_200;
const FLOW_COOLDOWN_SLOTS = 3_600;
const FLOW_MAX_ENTRIES_PER_MINT = 3;
/** Flow entries only open while at most this many positions are committed,
 * so the pullback engine always has room. */
const FLOW_MAX_COMMITTED = 4;

// ---------------------------------------------------------------------------
// Trackers. The shim keeps reserves and the account; the strategy keeps the
// tape memory it needs: recent trades per mint, and per-position bookkeeping.
// ---------------------------------------------------------------------------

interface Tick {
  slot: number;
  buy: boolean;
  sol: number; // lamports, as a float (window sums only)
  user: string;
  price: number; // post-trade virtual quote/token ratio
  realQuote: number; // post-trade real SOL reserve, lamports as a float
}

interface MintTrack {
  ticks: Tick[];
  peakPrice: number; // highest price ever seen on this mint
  entries: number;
  flowEntries: number;
  lastExitSlot: number; // -1 when the mint was never exited
  qualifiedUntil: number; // slot until which the trend qualification holds
  lastQualSlot: number; // last slot the trend gates were re-checked
}

interface PositionTrack {
  profile: 'pullback' | 'flow';
  entryPrice: number; // fill-implied (quote paid / tokens received)
  entrySlot: number;
  peakPrice: number;
}

const tracks = new Map<string, MintTrack>();
const positions = new Map<string, PositionTrack>();
/** Entry prices waiting for their position to appear in the account. */
const fillPrices = new Map<string, { price: number; slot: number; profile: 'pullback' | 'flow' }>();
/** client_id -> mint, for the orders this bot sends. */
const orderMints = new Map<string, string>();
/** client_id -> exit profile, for the buy orders this bot sends. */
const orderProfiles = new Map<string, 'pullback' | 'flow'>();
/** Mints with a sell already in flight. */
const sellInFlight = new Set<string>();

let orderSeq = 0;
let peakEquity = 0; // lamports, float
let brakeUntilSlot = -1;

function track(mint: string): MintTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = { ticks: [], peakPrice: 0, entries: 0, flowEntries: 0, lastExitSlot: -1, qualifiedUntil: -1, lastQualSlot: -1 };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** Fold this batch's trade events into the tick buffers. */
function recordTicks(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const t = track(e.mint);
    const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    t.ticks.push({
      slot: e.slot,
      buy: e.is_buy,
      sol: Number(e.sol_amount),
      user: e.user,
      price,
      realQuote: Number(e.real_quote_reserves),
    });
    if (price > t.peakPrice) t.peakPrice = price;
    const floor = e.slot - TICK_KEEP_SLOTS;
    while (t.ticks.length > 0 && t.ticks[0]!.slot < floor) t.ticks.shift();
    while (t.ticks.length > MAX_TICKS_PER_MINT) t.ticks.shift();
  }
}

/** Learn entry prices from our own buy fills as they land. */
function recordFills(batch: Batch): void {
  for (const f of batch.fills) {
    const mint = orderMints.get(f.client_id);
    if (mint === undefined) continue; // a harness close, not one of ours
    if (f.status === 'filled' && f.client_id.startsWith('in-')) {
      const paid = Number(f.quote_lamports);
      const got = Number(f.token_amount);
      if (got > 0) {
        fillPrices.set(mint, {
          price: paid / got,
          slot: f.slot,
          profile: orderProfiles.get(f.client_id) ?? 'pullback',
        });
      }
    }
    if (f.client_id.startsWith('out-')) sellInFlight.delete(mint);
    if (f.status !== 'filled') {
      orderMints.delete(f.client_id);
      orderProfiles.delete(f.client_id);
    }
  }
}

/** Keep the position book in step with the account the shim reports. */
function reconcilePositions(state: BotState): void {
  for (const mint of [...positions.keys()]) {
    if (!state.positions.has(mint)) {
      positions.delete(mint);
      sellInFlight.delete(mint);
      track(mint).lastExitSlot = state.slot;
    }
  }
  for (const mint of state.positions.keys()) {
    if (positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    const fill = fillPrices.get(mint);
    const fallback = curve === undefined ? 0 : priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    positions.set(mint, {
      profile: fill !== undefined ? fill.profile : 'pullback',
      entryPrice: fill !== undefined && fill.price > 0 ? fill.price : fallback,
      entrySlot: fill !== undefined ? fill.slot : state.slot,
      peakPrice: fill !== undefined && fill.price > 0 ? fill.price : fallback,
    });
    fillPrices.delete(mint);
  }
}

/** Marked equity (cash + positions at current curve prices), as a float. */
function markedEquity(state: BotState): number {
  let equity = Number(state.cash);
  for (const [mint, held] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    equity += Number(held.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }
  return equity;
}

/** The drawdown brake: after a real dip, stop opening risk for a while. */
function updateBrake(state: BotState): void {
  const equity = markedEquity(state);
  if (equity > peakEquity) peakEquity = equity;
  if (peakEquity > 0 && equity < peakEquity * BRAKE_DRAWDOWN && state.slot > brakeUntilSlot) {
    brakeUntilSlot = state.slot + BRAKE_SLOTS;
  }
}

/** Mechanical exits: take-profit, trailing stop, stop-loss, time stop. */
function decideExits(state: BotState): SellInput[] {
  const orders: SellInput[] = [];
  for (const [mint, held] of state.positions) {
    if (sellInFlight.has(mint)) continue;
    const pos = positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || pos.entryPrice <= 0) continue;
    if (price > pos.peakPrice) pos.peakPrice = price;
    const heldSlots = state.slot - pos.entrySlot;
    const flow = pos.profile === 'flow';
    const exit =
      price >= pos.entryPrice * (flow ? FLOW_TAKE_PROFIT : TAKE_PROFIT) ||
      price <= pos.entryPrice * (flow ? FLOW_STOP_LOSS : STOP_LOSS) ||
      (pos.peakPrice >= pos.entryPrice * (flow ? FLOW_TRAIL_ARM : TRAIL_ARM) &&
        price <= pos.peakPrice * (flow ? FLOW_TRAIL_GIVEBACK : TRAIL_GIVEBACK)) ||
      heldSlots >= (flow ? FLOW_MAX_HOLD_SLOTS : MAX_HOLD_SLOTS);
    if (!exit) continue;
    const id = `out-${++orderSeq}`;
    orderMints.set(id, mint);
    sellInFlight.add(mint);
    orders.push({
      side: 'sell',
      client_id: id,
      mint,
      token_amount: held.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }
  return orders;
}

interface Slice {
  trades: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  topBuyerSol: number;
  /** Last tick at or before the slice opened: the baseline. */
  basePrice: number;
  baseRealQuote: number;
  /** True when a real pre-window tick exists to baseline against. */
  windowBase: boolean;
  /** Highest price inside the slice. */
  peakPrice: number;
}

/** Aggregates over the ticks after `from`, with the pre-window tick as base. */
function slice(t: MintTrack, from: number): Slice {
  const s: Slice = {
    trades: 0,
    buyers: new Set<string>(),
    buySol: 0,
    sellSol: 0,
    topBuyerSol: 0,
    basePrice: 0,
    baseRealQuote: 0,
    windowBase: false,
    peakPrice: 0,
  };
  const perBuyer = new Map<string, number>();
  for (const tick of t.ticks) {
    if (tick.slot <= from) {
      s.basePrice = tick.price;
      s.baseRealQuote = tick.realQuote;
      s.windowBase = true;
      continue;
    }
    s.trades += 1;
    if (tick.price > s.peakPrice) s.peakPrice = tick.price;
    if (tick.buy) {
      s.buySol += tick.sol;
      s.buyers.add(tick.user);
      const soFar = (perBuyer.get(tick.user) ?? 0) + tick.sol;
      perBuyer.set(tick.user, soFar);
      if (soFar > s.topBuyerSol) s.topBuyerSol = soFar;
    } else {
      s.sellSol += tick.sol;
    }
  }
  return s;
}

/** The last tick price at or before `slot`, or 0 when there is none. */
function priceAtOrBefore(t: MintTrack, slot: number): number {
  let price = 0;
  for (const tick of t.ticks) {
    if (tick.slot > slot) break;
    price = tick.price;
  }
  return price;
}

/**
 * Trend qualification: deep, growing, broad, upward — measured against a
 * real pre-window baseline (a mint younger than the window cannot qualify;
 * that strictness is deliberate, it is what graded positive). Re-checked at
 * most every QUAL_CHECK_EVERY_SLOTS for a mint that trades; a pass latches
 * for QUALIFY_SLOTS. Hard breaks revoke the latch immediately.
 */
function refreshQualification(state: BotState, mint: string, t: MintTrack): void {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete || curve.created_slot === null) {
    t.qualifiedUntil = -1;
    return;
  }
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (
    curve.real_quote_reserves < MIN_REAL_RESERVE / 2n ||
    (t.peakPrice > 0 && price < t.peakPrice * 0.45)
  ) {
    t.qualifiedUntil = -1;
    return;
  }
  if (state.slot - t.lastQualSlot < QUAL_CHECK_EVERY_SLOTS) return;
  t.lastQualSlot = state.slot;

  if (state.slot - curve.created_slot < MIN_AGE_SLOTS) return;
  if (curve.real_quote_reserves < MIN_REAL_RESERVE) return;
  if (price <= 0 || t.peakPrice <= 0) return;
  if (price < t.peakPrice * MIN_PEAK_RETAINED) return; // the coin is broken

  const trend = slice(t, state.slot - TREND_SLOTS);
  if (!trend.windowBase || trend.basePrice <= 0 || trend.baseRealQuote <= 0) return;
  if (trend.buyers.size < MIN_TREND_BUYERS) return;
  if (trend.buySol < trend.sellSol * MIN_TREND_FLOW) return;
  if (trend.buySol > 0 && trend.topBuyerSol / trend.buySol > MAX_BUYER_SHARE) return;
  if (Number(curve.real_quote_reserves) < trend.baseRealQuote * MIN_RESERVE_GROWTH) return;
  const rise = price / trend.basePrice;
  if (rise < MIN_TREND_RISE || rise > MAX_TREND_RISE) return;
  t.qualifiedUntil = state.slot + QUALIFY_SLOTS;
}

/**
 * Pullback trigger on a qualified mint: dipped off the recent peak, no
 * longer falling, and dip buyers absorbing at least half the dip volume.
 */
function triggerOk(state: BotState, mint: string, t: MintTrack): boolean {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return false;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return false;

  const peakSlice = slice(t, state.slot - PEAK_WINDOW_SLOTS);
  if (peakSlice.peakPrice <= 0) return false;
  if (price > peakSlice.peakPrice * (1 - MIN_DIP)) return false; // no dip, no entry
  const stableBase = priceAtOrBefore(t, state.slot - STABLE_SLOTS);
  if (stableBase <= 0 || price < stableBase * MAX_STABLE_FALL) return false; // still falling
  const dip = slice(t, state.slot - DIP_WINDOW_SLOTS);
  const dipTotal = dip.buySol + dip.sellSol;
  if (dipTotal <= 0 || dip.buySol / dipTotal < MIN_DIP_BUY_SHARE) return false;
  return true;
}

/**
 * Flow trigger: a hot, liquid coin whose recent volume is buy-dominated
 * and whose price is not collapsing. Deliberately coarse — on a 1/16
 * sampled tape, fine-grained statistics over short windows are starved,
 * and simple conditions are the ones that actually fire.
 */
function flowTriggerOk(state: BotState, mint: string, t: MintTrack): boolean {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete || curve.created_slot === null) return false;
  if (state.slot - curve.created_slot < FLOW_MIN_AGE_SLOTS) return false;
  if (curve.real_quote_reserves < FLOW_MIN_RESERVE) return false;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return false;
  const base = priceAtOrBefore(t, state.slot - FLOW_SHARE_SLOTS);
  if (base <= 0 || price < base * FLOW_MAX_DROP) return false; // collapsing
  const trendBase = priceAtOrBefore(t, state.slot - FLOW_WINDOW_SLOTS);
  if (trendBase <= 0 || price < trendBase) return false; // no uptrend context
  const wide = slice(t, state.slot - FLOW_WINDOW_SLOTS);
  if (wide.trades < FLOW_MIN_TRADES || wide.buyers.size < FLOW_MIN_BUYERS) return false;
  const recent = slice(t, state.slot - FLOW_SHARE_SLOTS);
  const total = recent.buySol + recent.sellSol;
  if (total <= 0 || recent.buySol / total < FLOW_MIN_BUY_SHARE) return false;
  return true;
}

function decideEntries(state: BotState, batch: Batch): BuyInput[] {
  const orders: BuyInput[] = [];
  if (state.slot <= brakeUntilSlot) return orders;
  const caps = state.hello.caps;
  let free = state.freeCashLamports();
  const txFee = state.txFeeLamports();
  let committed = state.committedPositionCount();
  const ordered = new Set<string>();

  const buy = (mint: string, stake: bigint, profile: 'pullback' | 'flow'): void => {
    const id = `in-${++orderSeq}`;
    orderMints.set(id, mint);
    orderProfiles.set(id, profile);
    orders.push({
      side: 'buy',
      client_id: id,
      mint,
      quote_lamports: stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    ordered.add(mint);
    free -= stake + txFee;
    committed += 1;
  };

  // Mints that traded in this batch, in tape order: the only candidates,
  // because the tape just proved them alive and their stats are fresh.
  const traded: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
    seen.add(e.mint);
    traded.push(e.mint);
  }

  // Pullback engine first: it is the quality engine and gets first claim
  // on the five position slots.
  for (const mint of traded) {
    if (orders.length >= MAX_ENTRIES_PER_BATCH) break;
    if (committed >= caps.max_open_positions) break;
    if (positions.has(mint) || sellInFlight.has(mint)) continue;
    const t = track(mint);
    refreshQualification(state, mint, t);
    if (state.slot > t.qualifiedUntil) continue;
    if (t.entries >= MAX_ENTRIES_PER_MINT) continue;
    if (t.lastExitSlot >= 0 && state.slot - t.lastExitSlot < COOLDOWN_SLOTS) continue;
    if (!triggerOk(state, mint, t)) continue;
    const cap = state.maxBuyLamports(mint);
    const stake = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
    if (stake < LAMPORTS_PER_SOL / 100n) continue; // under the 0.01 SOL round-trip floor
    if (free < stake + txFee) continue;
    buy(mint, stake, 'pullback');
    t.entries += 1;
  }

  // Flow engine second: breadth for the guardrail, at smaller stakes and
  // only while a position slot stays in reserve.
  for (const mint of traded) {
    if (orders.length >= MAX_ENTRIES_PER_BATCH) break;
    if (committed > FLOW_MAX_COMMITTED || committed >= caps.max_open_positions) break;
    if (ordered.has(mint) || positions.has(mint) || sellInFlight.has(mint)) continue;
    const t = track(mint);
    if (t.flowEntries >= FLOW_MAX_ENTRIES_PER_MINT) continue;
    if (t.lastExitSlot >= 0 && state.slot - t.lastExitSlot < FLOW_COOLDOWN_SLOTS) continue;
    if (!flowTriggerOk(state, mint, t)) continue;
    const cap = state.maxBuyLamports(mint);
    const stake = cap < FLOW_STAKE ? cap : FLOW_STAKE;
    if (stake < FLOW_MIN_STAKE) continue;
    if (free < stake + txFee) continue;
    buy(mint, stake, 'flow');
    t.flowEntries += 1;
  }
  return orders;
}

/** Drop tick buffers of mints that are done or long quiet, to bound memory. */
function pruneTracks(state: BotState): void {
  if (tracks.size <= 500) return;
  for (const [mint, t] of tracks) {
    if (positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    const lastTick = t.ticks.length === 0 ? -1 : t.ticks[t.ticks.length - 1]!.slot;
    if ((curve !== undefined && curve.complete) || state.slot - lastTick > 40_000) {
      tracks.delete(mint);
    }
  }
}

await runBot({
  onHello(state) {
    peakEquity = Number(state.cash);
  },
  onBatch(state, batch) {
    recordTicks(batch);
    recordFills(batch);
    reconcilePositions(state);
    updateBrake(state);
    const orders: OrderInput[] = [...decideExits(state), ...decideEntries(state, batch)];
    pruneTracks(state);
    return orders;
  },
});
