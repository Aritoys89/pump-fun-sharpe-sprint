// Pump.fun Sharpe Sprint — "Steady Hand" paper-trading bot.
//
// The sprint ranks entries by HOURLY Sharpe ratio: the mean of the hourly
// equity returns divided by their sample standard deviation. That flips the
// usual objective. A single moonshot hour is worth less than six boring,
// slightly-green hours, and one deep-red hour can erase the whole run. So
// this bot is built to make the equity curve climb in small, even steps.
//
// Strategy: buy pullbacks inside established uptrends. A coin first has to
// prove itself over a long window — real SOL reserves deep and still
// growing, price clearly above where it was, buying spread across many
// wallets. Only then, when its price dips off the local peak and the dip is
// being absorbed by other buyers, does the bot step in. Chasing fresh pumps
// was tested and rejected: on this tape a coin that has just run hard is
// more likely to be dumped on than to keep running.
//
// Risk is managed the way the metric wants it: small uniform stakes, at
// most five positions, quick mechanical exits (a modest take-profit, a
// trailing stop, a tight stop-loss, a hard time stop), and a drawdown brake
// that pauses entries after a bad patch. Most of the time the account sits
// in cash, which never moves.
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
const MIN_REAL_RESERVE = 10n * LAMPORTS_PER_SOL;
/** A curve must be at least this old before it can be bought. */
const MIN_AGE_SLOTS = 1_200;
/** Long window: the trend a coin must prove before it is a candidate. */
const TREND_SLOTS = 3_600;
/** Ticks are kept a little past the trend window so baselines exist. */
const TICK_KEEP_SLOTS = 7_200;
const MAX_TICKS_PER_MINT = 1_500;
/** Trend gates over the long window. */
const MIN_TREND_BUYERS = 8;
const MIN_TREND_FLOW = 1.15; // buy SOL >= 1.15 x sell SOL
const MAX_BUYER_SHARE = 0.4; // biggest single buyer share of buy volume
const MIN_RESERVE_GROWTH = 1.02; // real reserves up at least 2% over the window
const MIN_TREND_RISE = 1.0; // price at or above its window-start level
const MAX_TREND_RISE = 2.2; // but not parabolic
const MIN_PEAK_RETAINED = 0.55; // price still holds 55% of its all-time peak
/** Pullback trigger. */
const PEAK_WINDOW_SLOTS = 1_800;
const MIN_DIP = 0.03; // at least 3% below the recent peak
const MIN_PEAK_AGE_SLOTS = 240; // the peak is not fresh: distribution has passed
const STABLE_SLOTS = 120;
const MAX_STABLE_FALL = 0.995; // and no longer falling over the last stretch
const BOUNCE_SLOTS = 60;
const MIN_BOUNCE = 1.008; // and the bounce has actually begun (up 0.8%)
const DIP_WINDOW_SLOTS = 300;
const MIN_DIP_BUY_SHARE = 0.45; // dip buyers nearly match dip sellers
/** Qualification latch: a mint that passes the trend gates stays qualified
 * this long, so the dip trigger does not have to coincide with them. */
const QUALIFY_SLOTS = 7_200;
const QUAL_CHECK_EVERY_SLOTS = 150;
/** Exit rules, as price ratios against the fill-implied entry price. */
const TAKE_PROFIT = 1.07;
const STOP_LOSS = 0.96;
const TRAIL_ARM = 1.035; // trailing stop arms once price is 3.5% up
const TRAIL_GIVEBACK = 0.97; // and fires on a 3% fall from the peak
const MAX_HOLD_SLOTS = 3_000;
/** After an exit, a mint rests this long before it can be bought again. */
const COOLDOWN_SLOTS = 2_700;
/** Entries per mint per run: breadth beats repetition (20+ mints needed). */
const MAX_ENTRIES_PER_MINT = 4;
/** Entries decided in a single batch. */
const MAX_ENTRIES_PER_BATCH = 3;
/** Slippage guards: entries are picky, exits just need to happen. */
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 1_200;
/** Drawdown brake: equity this far under its peak pauses entries. */
const BRAKE_DRAWDOWN = 0.97;
const BRAKE_SLOTS = 3_600;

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
  lastExitSlot: number; // -1 when the mint was never exited
  qualifiedUntil: number; // slot until which the trend qualification holds
  lastQualSlot: number; // last slot the trend gates were re-checked
}

interface PositionTrack {
  entryPrice: number; // fill-implied (quote paid / tokens received)
  entrySlot: number;
  peakPrice: number;
}

const tracks = new Map<string, MintTrack>();
const positions = new Map<string, PositionTrack>();
/** Entry prices waiting for their position to appear in the account. */
const fillPrices = new Map<string, { price: number; slot: number }>();
/** client_id -> mint, for the orders this bot sends. */
const orderMints = new Map<string, string>();
/** Mints with a sell already in flight. */
const sellInFlight = new Set<string>();

let orderSeq = 0;
let peakEquity = 0; // lamports, float
let brakeUntilSlot = -1;

function track(mint: string): MintTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = { ticks: [], peakPrice: 0, entries: 0, lastExitSlot: -1, qualifiedUntil: -1, lastQualSlot: -1 };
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
      if (got > 0) fillPrices.set(mint, { price: paid / got, slot: f.slot });
    }
    if (f.client_id.startsWith('out-')) sellInFlight.delete(mint);
    if (f.status !== 'filled') orderMints.delete(f.client_id);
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
    const exit =
      price >= pos.entryPrice * TAKE_PROFIT ||
      price <= pos.entryPrice * STOP_LOSS ||
      (pos.peakPrice >= pos.entryPrice * TRAIL_ARM && price <= pos.peakPrice * TRAIL_GIVEBACK) ||
      heldSlots >= MAX_HOLD_SLOTS;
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
  /** True when the baseline is a real pre-window tick; false when the mint
   * is younger than the window and the baseline is its first tick. */
  windowBase: boolean;
  /** Highest price inside the slice. */
  peakPrice: number;
  /** Slot at which that peak was set. */
  peakSlot: number;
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
    peakSlot: -1,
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
    if (tick.price > s.peakPrice) {
      s.peakPrice = tick.price;
      s.peakSlot = tick.slot;
    }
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
  // A mint younger than the window has no pre-window tick: fall back to its
  // first tick as the baseline, so youth alone never disqualifies it.
  if (!s.windowBase && t.ticks.length > 0) {
    s.basePrice = t.ticks[0]!.price;
    s.baseRealQuote = t.ticks[0]!.realQuote;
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
 * Trend qualification: deep, growing, broad, upward — over the long window.
 * Re-checked at most every QUAL_CHECK_EVERY_SLOTS for a mint that trades;
 * a pass latches for QUALIFY_SLOTS so the dip trigger need not coincide
 * with the full conjunction. Hard breaks (reserve collapse, price broken
 * against its all-time peak) revoke the latch immediately.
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
  if (t.ticks.length === 0 || t.ticks[0]!.slot > state.slot - 600) return; // too little history

  const trend = slice(t, state.slot - TREND_SLOTS);
  if (trend.basePrice <= 0) return;
  if (trend.buyers.size < MIN_TREND_BUYERS) return;
  if (trend.buySol < trend.sellSol * MIN_TREND_FLOW) return;
  if (trend.buySol > 0 && trend.topBuyerSol / trend.buySol > MAX_BUYER_SHARE) return;
  if (trend.baseRealQuote > 0 && Number(curve.real_quote_reserves) < trend.baseRealQuote * MIN_RESERVE_GROWTH) {
    return;
  }
  if (trend.windowBase) {
    const rise = price / trend.basePrice;
    if (rise < MIN_TREND_RISE || rise > MAX_TREND_RISE) return;
  } else {
    // Young mint, baseline is its birth: instead of a window rise, require
    // the price to be holding up over the last stretch of its short life.
    const recentBase = priceAtOrBefore(t, state.slot - 600);
    if (recentBase <= 0 || price < recentBase) return;
  }
  t.qualifiedUntil = state.slot + QUALIFY_SLOTS;
}

/**
 * Pullback trigger on a qualified mint: dipped off an aged peak, no longer
 * falling, the bounce begun, and dip buyers absorbing the selling.
 */
function triggerOk(state: BotState, mint: string, t: MintTrack): boolean {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return false;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return false;

  const peakSlice = slice(t, state.slot - PEAK_WINDOW_SLOTS);
  if (peakSlice.peakPrice <= 0 || peakSlice.peakSlot < 0) return false;
  if (price > peakSlice.peakPrice * (1 - MIN_DIP)) return false; // no dip, no entry
  if (state.slot - peakSlice.peakSlot < MIN_PEAK_AGE_SLOTS) return false; // peak too fresh
  const stableBase = priceAtOrBefore(t, state.slot - STABLE_SLOTS);
  if (stableBase <= 0 || price < stableBase * MAX_STABLE_FALL) return false; // still falling
  const bounceBase = priceAtOrBefore(t, state.slot - BOUNCE_SLOTS);
  if (bounceBase <= 0 || price < bounceBase * MIN_BOUNCE) return false; // bounce not begun
  const dip = slice(t, state.slot - DIP_WINDOW_SLOTS);
  const dipTotal = dip.buySol + dip.sellSol;
  if (dipTotal <= 0 || dip.buySol / dipTotal < MIN_DIP_BUY_SHARE) return false;
  return true;
}

function decideEntries(state: BotState, batch: Batch): BuyInput[] {
  const orders: BuyInput[] = [];
  if (state.slot <= brakeUntilSlot) return orders;
  const caps = state.hello.caps;
  let free = state.freeCashLamports();
  const txFee = state.txFeeLamports();
  let committed = state.committedPositionCount();

  // Only mints that traded in this batch can be candidates: the tape just
  // proved them alive, and their window stats are fresh.
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (orders.length >= MAX_ENTRIES_PER_BATCH) break;
    if (e.event !== 'TradeEvent') continue;
    const mint = e.mint;
    if (seen.has(mint)) continue;
    seen.add(mint);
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

    const id = `in-${++orderSeq}`;
    orderMints.set(id, mint);
    orders.push({
      side: 'buy',
      client_id: id,
      mint,
      quote_lamports: stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    t.entries += 1;
    free -= stake + txFee;
    committed += 1;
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
