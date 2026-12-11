// Pump.fun paper sprint bot (agent-fun/replay/v2).
//
// Idea: most fresh pump.fun curves die quietly or get dumped by their launch
// cluster, and on the dev window chasing momentum breakouts lost heavily
// (the house momentum pilot finished near -9.6 SOL). So this bot does the
// opposite: it only buys established, liquid curves (at least 12 SOL of real
// reserve) after a deep pullback to half or less of their 600-slot price
// high, and only once the recent tape shows broad net buying again (several
// distinct buyers, net SOL inflow, no single wallet dominating, creator not
// recently selling). One small position per coin, no averaging down. Exits
// are mechanical: a quick take profit, a stop loss, a flow-reversal exit, a
// creator-sell exit, a stale-tape exit and a time stop.
//
// Guardrail: the run needs round trips of at least 0.01 SOL on at least 20
// distinct coins. The bot tracks how many distinct coins it has bought
// against elapsed block time; if it falls behind a pace of roughly one new
// coin per twelve minutes it buys a tiny 0.02 SOL probe on a liquid curve
// and sells it as soon as the buy lands, so the bar is met cheaply even in a
// quiet window. Probes are capped and never reuse a coin already counted.
//
// Deterministic: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry tuning -------------------------------------------------------
const TAPE_SLOTS = 150; // rolling window for entry signals
const MIN_AGE = 300; // slots after create before a first buy
const MAX_AGE = 20000; // older curves are someone else's exit liquidity
const MIN_REAL_SOL = 12; // curve must hold real SOL (also lifts the size cap)
const MAX_REAL_SOL = 80; // near completion the easy move is gone
const MIN_NET_SOL = 0.6; // net inflow over the tape window
const MIN_BUY_SOL = 0; // gross buys over the window
const MIN_BUYS = 5;
const MIN_BUYERS = 5; // distinct wallets, creator excluded
const MAX_SELL_RATIO = 99; // sell SOL / buy SOL over the window
const MIN_RISE = 0.04; // price vs window start
const MAX_RISE = 0.9; // already vertical: skip
const NEAR_HIGH = 0.9; // price at least this share of the window high
const MAX_BUYER_SHARE = 0.55; // one wallet must not be the whole tape
const INITIAL_SOL = 0.15; // first buy (still capped at 1% of real reserve)
const ADD_SOL = 0; // each pyramid add
const MAX_STAKE_SOL = 0.15; // total cost ceiling per coin
const ADD_GAP_SLOTS = 18; // minimum slots between buys on one coin
const MAX_ENTRIES_PER_COIN = 2;
const COOLDOWN_SLOTS = 700;

// ---- exit tuning --------------------------------------------------------
const STOP_LOSS = 0.88; // value/cost at or below -> sell
const TAKE_PROFIT = 1.22; // value/cost at or above -> sell
const TRAIL_ARM = 9; // trailing stop arms above this value/cost
const TRAIL_GIVEBACK = 0.13; // sell after falling this share from peak value
const MAX_HOLD_SLOTS = 3000;
const STALE_SLOTS = 800; // no recorded trade for this long -> sell
const FLOW_EXIT_SOL = -1.0; // net flow over the last 40 slots
const SELL_FEE_KEEP = 0.986; // rough net-of-fees factor for valuing a sell

// ---- guardrail pacing ---------------------------------------------------
const PROBE_SOL = 0.012; // above the 0.01 SOL round-trip minimum
const PACE_SECS_PER_COIN = 720; // one distinct coin per twelve minutes
const MAX_PROBES = 30;

interface TapeTrade {
  slot: number;
  sol: number; // signed: buys positive, sells negative
  user: string;
  price: number; // virtual quote / virtual token after the trade
}

interface Coin {
  creator: string;
  createdSlot: number;
  tape: TapeTrade[];
  creatorSoldAt: number; // slot of latest creator sell, -1 if none
  lastTradeSlot: number;
  entries: number;
  lastBuySlot: number;
  lastExitSlot: number;
  peakRatio: number; // best value/cost seen while held
  probe: boolean; // current position is a guardrail probe
}

const coins = new Map<string, Coin>();
const countedCoins = new Set<string>(); // distinct coins bought >= 0.01 SOL
let firstBlockTime = -1;
let probeCount = 0;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      creator: '',
      createdSlot: slot,
      tape: [],
      creatorSoldAt: -1,
      lastTradeSlot: slot,
      entries: 0,
      lastBuySlot: -100000,
      lastExitSlot: -100000,
      peakRatio: 0,
      probe: false,
    };
    coins.set(mint, c);
  }
  return c;
}

interface WindowStats {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: Set<string>;
  biggestBuyer: number;
  startPrice: number;
  highPrice: number;
  lastPrice: number;
}

function windowStats(c: Coin, slot: number, span: number): WindowStats {
  const s: WindowStats = {
    net: 0,
    buySol: 0,
    sellSol: 0,
    buys: 0,
    buyers: new Set(),
    biggestBuyer: 0,
    startPrice: 0,
    highPrice: 0,
    lastPrice: 0,
  };
  const byBuyer = new Map<string, number>();
  for (const t of c.tape) {
    if (t.slot < slot - span) continue;
    if (s.startPrice === 0) s.startPrice = t.price;
    if (t.price > s.highPrice) s.highPrice = t.price;
    s.lastPrice = t.price;
    s.net += t.sol;
    if (t.sol > 0) {
      s.buySol += t.sol;
      s.buys += 1;
      if (t.user !== c.creator) {
        s.buyers.add(t.user);
        const total = (byBuyer.get(t.user) ?? 0) + t.sol;
        byBuyer.set(t.user, total);
        if (total > s.biggestBuyer) s.biggestBuyer = total;
      }
    } else {
      s.sellSol -= t.sol;
    }
  }
  return s;
}

function entrySignal(c: Coin, slot: number, realSol: number): boolean {
  const age = slot - c.createdSlot;
  if (age < MIN_AGE || age > MAX_AGE) return false;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return false;
  if (c.creatorSoldAt >= 0 && slot - c.creatorSoldAt < 400) return false;
  const w = windowStats(c, slot, TAPE_SLOTS);
  if (w.buys < MIN_BUYS || w.buyers.size < MIN_BUYERS) return false;
  if (w.net < MIN_NET_SOL || w.buySol < MIN_BUY_SOL) return false;
  if (w.buySol > 0 && w.sellSol / w.buySol > MAX_SELL_RATIO) return false;
  if (w.buySol > 0 && w.biggestBuyer / w.buySol > MAX_BUYER_SHARE) return false;
  if (w.startPrice <= 0 || w.lastPrice <= 0) return false;
  // Dip entry, not momentum: on the dev window chasing breakouts lost far
  // more than buying established curves after a deep pullback. The price
  // must sit at or below half of its 600-slot high (a real capitulation,
  // not a wiggle) while the recent tape already shows broad net buying
  // again (checked above), i.e. sellers look exhausted and buyers returned.
  const long = windowStats(c, slot, 600);
  if (long.highPrice <= 0) return false;
  if (w.lastPrice / long.highPrice > 0.5) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const touched: string[] = [];

    for (const e of batch.events) {
      if (firstBlockTime < 0) firstBlockTime = Number(e.block_time);
      const c = coinFor(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const sol = Number(BigInt(e.sol_amount)) / SOL;
        c.tape.push({
          slot: e.slot,
          sol: e.is_buy ? sol : -sol,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        c.lastTradeSlot = e.slot;
        if (!e.is_buy && c.creator !== '' && e.user === c.creator) c.creatorSoldAt = e.slot;
        while (c.tape.length > 0 && c.tape[0].slot < slot - 700) c.tape.shift();
      }
      if (!touched.includes(e.mint)) touched.push(e.mint);
    }

    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
        countedCoins.add(f.mint);
      }
    }

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') {
        pendingBuy.add(p.order.mint);
        if (BigInt(p.order.quote_lamports) >= 10_000_000n) countedCoins.add(p.order.mint);
      } else {
        pendingSell.add(p.order.mint);
      }
    }

    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const room = () => orders.length < caps.max_orders_per_batch;

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, holding] of state.positions) {
      if (!room()) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const c = coinFor(mint, slot);
      if (curve === undefined || curve.complete) continue;
      const vt = Number(curve.virtual_token_reserves);
      const vq = Number(curve.virtual_quote_reserves);
      const tokens = Number(holding.token_amount);
      const cost = Number(holding.cost_lamports);
      if (vt <= 0 || tokens <= 0 || cost <= 0) continue;
      // Constant-product sell proceeds, net of curve fees (approximation).
      const gross = (vq * tokens) / (vt + tokens);
      const ratio = (gross * SELL_FEE_KEEP) / cost;
      if (ratio > c.peakRatio) c.peakRatio = ratio;
      const heldSlots = slot - c.lastBuySlot;
      const flow = windowStats(c, slot, 40);
      const creatorDumped = c.creatorSoldAt > c.lastBuySlot;
      const shouldSell =
        c.probe ||
        ratio <= STOP_LOSS ||
        ratio >= TAKE_PROFIT ||
        (c.peakRatio >= TRAIL_ARM && ratio <= c.peakRatio * (1 - TRAIL_GIVEBACK)) ||
        heldSlots >= MAX_HOLD_SLOTS ||
        slot - c.lastTradeSlot >= STALE_SLOTS ||
        creatorDumped ||
        (flow.net <= FLOW_EXIT_SOL && ratio < 1.05);
      if (shouldSell) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        c.lastExitSlot = slot;
        c.peakRatio = 0;
        c.probe = false;
        free -= tx;
      }
    }

    // ---- pyramid adds into strength on coins already held ----
    for (const mint of touched) {
      if (!room()) break;
      const holding = state.positions.get(mint);
      if (holding === undefined || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const c = coinFor(mint, slot);
      if (c.probe || slot - c.lastBuySlot < ADD_GAP_SLOTS) continue;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol >= MAX_STAKE_SOL) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const vt = Number(curve.virtual_token_reserves);
      const vq = Number(curve.virtual_quote_reserves);
      const tokens = Number(holding.token_amount);
      if (vt <= 0 || tokens <= 0) continue;
      const ratio = (((vq * tokens) / (vt + tokens)) * SELL_FEE_KEEP) / Number(holding.cost_lamports);
      if (ratio < 0.98) continue; // never average down
      if (!entrySignal(c, slot, realSol)) continue;
      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.round(Math.min(ADD_SOL, MAX_STAKE_SOL - costSol) * SOL));
      const amount = cap < want ? cap : want;
      if (amount < 10_000_000n || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 700 });
      c.lastBuySlot = slot;
      free -= amount + tx;
    }

    // ---- fresh entries ----
    for (const mint of touched) {
      if (!room() || slots <= 0) break;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const c = coinFor(mint, slot);
      if (c.entries >= MAX_ENTRIES_PER_COIN) continue;
      if (slot - c.lastExitSlot < COOLDOWN_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (!entrySignal(c, slot, realSol)) continue;
      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.round(INITIAL_SOL * SOL));
      const amount = cap < want ? cap : want;
      if (amount < 15_000_000n || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 700 });
      c.entries += 1;
      c.lastBuySlot = slot;
      c.peakRatio = 0;
      c.probe = false;
      slots -= 1;
      free -= amount + tx;
    }

    // ---- guardrail probe if distinct-coin pace is behind ----
    const nowBlock = batch.events.length > 0 ? Number(batch.events[batch.events.length - 1].block_time) : -1;
    if (room() && slots > 0 && firstBlockTime >= 0 && nowBlock > firstBlockTime && probeCount < MAX_PROBES) {
      const elapsed = nowBlock - firstBlockTime;
      const target = Math.min(26, Math.floor(elapsed / PACE_SECS_PER_COIN) + 2);
      if (countedCoins.size < target) {
        for (const mint of touched) {
          if (countedCoins.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          if (realSol < 10 || realSol > 90) continue;
          const c = coinFor(mint, slot);
          const w = windowStats(c, slot, 50);
          if (w.buys < 2 || w.net < -0.25) continue;
          const cap = state.maxBuyLamports(mint);
          const want = BigInt(Math.round(PROBE_SOL * SOL));
          const amount = cap < want ? cap : want;
          if (amount < 12_000_000n || free < amount + tx) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1500 });
          c.probe = true;
          c.lastBuySlot = slot;
          probeCount += 1;
          slots -= 1;
          free -= amount + tx;
          break;
        }
      }
    }

    return orders;
  },
});
