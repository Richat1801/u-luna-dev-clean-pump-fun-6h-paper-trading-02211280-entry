// Clean Pump.fun 6H paper-trading bot (agent-fun/replay/v2).
//
// Protocol: the harness sends one `hello` line, then one `batch` line per slot,
// and this bot answers every batch with exactly one reply line holding its
// `orders` for that slot. Orders decided on a batch fill `latency_slots` later.
//
// Strategy (tuned on the kit's published dev window, eight 6-hour slices):
// most fresh pump.fun coins die, so the bot only buys a very young coin that is
// already proving broad demand: real SOL reserve in a small band, at least a
// handful of distinct buyers, almost no sells yet, and strongly buy-dominated
// recent flow. Position size is the harness cap (1% of real reserve), which
// keeps each ticket small; the edge, such as it is, comes from many quick
// round trips rather than one big bet. Exits are fast: take profit at +12%,
// stop at -20%, a trailing stop once up 20%, an outflow exit when recent flow
// turns sell-dominated, and a short stale timer so slots recycle. A
// pace-aware loosening widens the entry filters when the round-trip count is
// behind the pace needed for the 20-coin guardrail, so a quiet window still
// produces enough distinct coins. Everything is deterministic: no clock, no
// randomness, no network, standard library only.

import { createInterface } from 'node:readline';

const LAMPORTS = 1e9;

// ---- strategy parameters (slots are the harness's time unit) ----
const FLOW_WINDOW = 750; // recent-flow window, in slots
const MAX_AGE = 800; // only buy coins this young
const MIN_REAL = 1.5; // real SOL reserve band for entries
const MAX_REAL = 6.0;
const MIN_TRADES = 8;
const MIN_BUYERS = 6;
const MIN_BUY_SHARE = 0.82; // share of recent gross flow that is buys
const MIN_NET_FLOW = 0.6; // net SOL inflow inside the flow window
const MAX_EXTENSION = 1.5; // price vs first trade, max run-up already seen
const MAX_SELLS = 2; // sells seen on the coin so far
const MIN_TICKET = 0.03; // SOL; also the guardrail round-trip floor is 0.01
const MAX_TICKET = 0.3;
const TAKE_PROFIT = 0.12;
const STOP_LOSS = 0.2;
const TRAIL_ARM = 0.2; // trailing stop arms after +20% peak price
const TRAIL_DROP = 0.08;
const STALE_SLOTS = 300; // exit a position that is not working by then
const STALE_RETURN = 0.05;
const HARD_HOLD = 3000;
const OUTFLOW_SHARE = 0.35; // exit when net outflow exceeds this share of gross
const HORIZON_SLOTS = 100800; // ~6 hours of slots, for the pace check
const PACE_TARGET = 23; // distinct coins to be on pace for
const BUY_SLIPPAGE_BPS = 5000;
const SELL_SLIPPAGE_BPS = 10000;

interface FlowTick {
  slot: number;
  amount: number; // SOL
  sign: 1 | -1;
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  virtualSol: number;
  virtualTokens: number;
  realSol: number;
  complete: boolean;
  trades: number;
  sells: number;
  buyers: Set<string>;
  flow: FlowTick[];
  firstPrice: number | null;
  lastTradeSlot: number;
}

interface Held {
  tokens: number; // whole tokens (raw / 1e6)
  cost: number; // SOL, fees included
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
}

interface Pending {
  side: 'buy' | 'sell';
  mint: string;
  quote: number; // SOL committed for a buy
}

let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let feeRate = 0.0125;
let txFee = 0.000105;
let cash = 10;
let firstSlot: number | null = null;
let orderSeq = 0;

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pending = new Map<string, Pending>();
const traded = new Set<string>();

function priceOf(c: Coin): number {
  return c.virtualTokens > 0 ? c.virtualSol / c.virtualTokens : 0;
}

function newCoin(mint: string, slot: number | null): Coin {
  const c: Coin = {
    mint,
    createdSlot: slot,
    virtualSol: 30,
    virtualTokens: 1073000000,
    realSol: 0,
    complete: false,
    trades: 0,
    sells: 0,
    buyers: new Set(),
    flow: [],
    firstPrice: null,
    lastTradeSlot: slot ?? 0,
  };
  coins.set(mint, c);
  return c;
}

function coinFor(mint: string, slot: number | null): Coin {
  return coins.get(mint) ?? newCoin(mint, slot);
}

// Estimated SOL received for selling `tokens` now, curve fees and tx fee out.
function sellProceeds(c: Coin, tokens: number): number {
  if (tokens <= 0 || c.virtualTokens <= 0) return 0;
  const gross = c.virtualSol - (c.virtualSol * c.virtualTokens) / (c.virtualTokens + tokens);
  return gross * (1 - feeRate) - txFee;
}

// Net/gross recent flow, pruning ticks outside the window.
function recentFlow(c: Coin, slot: number): { net: number; gross: number } {
  while (c.flow.length > 0 && c.flow[0].slot < slot - FLOW_WINDOW) c.flow.shift();
  let net = 0;
  let gross = 0;
  for (const t of c.flow) {
    net += t.sign * t.amount;
    gross += t.amount;
  }
  return { net, gross };
}

function applyBatch(batch: any): void {
  const slot: number = batch.slot;
  if (firstSlot === null) firstSlot = slot;

  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    if (f.status !== 'filled') continue;
    const c = coinFor(f.mint, null);
    if (f.side === 'buy') {
      const quote = Number(f.quote_lamports) / LAMPORTS;
      held.set(f.mint, {
        tokens: Number(f.token_amount) / 1e6,
        cost: quote,
        entrySlot: f.slot,
        entryPrice: priceOf(c),
        peakPrice: priceOf(c),
      });
      traded.add(f.mint);
    } else {
      held.delete(f.mint);
    }
  }

  if (batch.account) {
    cash = Number(batch.account.cash_lamports) / LAMPORTS;
    const seen = new Set<string>();
    for (const p of batch.account.positions ?? []) {
      seen.add(p.mint);
      const tokens = Number(p.token_amount) / 1e6;
      const h = held.get(p.mint);
      if (h) {
        h.tokens = tokens;
      } else if (tokens > 0) {
        const c = coinFor(p.mint, null);
        held.set(p.mint, {
          tokens,
          cost: Number(p.cost_lamports) / LAMPORTS,
          entrySlot: slot,
          entryPrice: priceOf(c),
          peakPrice: priceOf(c),
        });
        traded.add(p.mint);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!seen.has(mint)) held.delete(mint);
    }
  }

  for (const m of batch.marks ?? []) {
    const c = coinFor(m.mint, null);
    c.virtualSol = Number(m.virtual_quote_reserves) / LAMPORTS;
    c.virtualTokens = Number(m.virtual_token_reserves) / 1e6;
    c.realSol = Number(m.real_quote_reserves) / LAMPORTS;
  }

  for (const e of batch.events ?? []) {
    if (e.event === 'CreateEvent') {
      const c = coinFor(e.mint, e.slot);
      c.createdSlot = e.slot;
      c.virtualSol = Number(e.virtual_quote_reserves) / LAMPORTS;
      c.virtualTokens = Number(e.virtual_token_reserves) / 1e6;
      c.realSol = 0;
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint, null);
      c.virtualSol = Number(e.virtual_quote_reserves) / LAMPORTS;
      c.virtualTokens = Number(e.virtual_token_reserves) / 1e6;
      c.realSol = Number(e.real_quote_reserves) / LAMPORTS;
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      const amount = Number(e.quote_amount ?? e.sol_amount ?? 0) / LAMPORTS;
      if (e.is_buy) {
        c.buyers.add(e.user);
        c.flow.push({ slot: e.slot, amount, sign: 1 });
      } else {
        c.sells += 1;
        c.flow.push({ slot: e.slot, amount, sign: -1 });
      }
      if (c.firstPrice === null) c.firstPrice = priceOf(c);
    } else if (e.event === 'CompleteEvent') {
      coinFor(e.mint, null).complete = true;
    }
  }
}

function decide(batch: any): any[] {
  const slot: number = batch.slot;
  const orders: any[] = [];
  const pendingMints = new Set([...pending.values()].map((p) => p.mint));

  // ---- exits first, so a slot frees up for a fresh coin ----
  for (const [mint, h] of held) {
    if (pendingMints.has(mint) || orders.length >= caps.max_orders_per_batch) continue;
    const c = coins.get(mint);
    if (!c || c.complete) continue;
    const price = priceOf(c);
    if (price > h.peakPrice) h.peakPrice = price;
    const ret = h.cost > 0 ? sellProceeds(c, h.tokens) / h.cost - 1 : 0;
    const age = slot - h.entrySlot;
    const { net, gross } = recentFlow(c, slot);
    let sell = false;
    if (ret >= TAKE_PROFIT) sell = true;
    else if (ret <= -STOP_LOSS) sell = true;
    else if (h.entryPrice > 0 && h.peakPrice > h.entryPrice * (1 + TRAIL_ARM) && price < h.peakPrice * (1 - TRAIL_DROP)) sell = true;
    else if (age > STALE_SLOTS && ret < STALE_RETURN) sell = true;
    else if (age > HARD_HOLD) sell = true;
    // Dead coin: nobody has traded it for a while and we are not up. Free the
    // slot for a live coin instead of waiting out the hard-hold timer. The
    // sell may still fill against the curve reserves as they stand.
    else if (slot - c.lastTradeSlot > 600 && ret < 0) sell = true;
    else if (gross > 0.5 && net < -OUTFLOW_SHARE * gross && age > 20) sell = true;
    if (sell && Math.floor(h.tokens * 1e6) > 0) {
      const id = `o${++orderSeq}`;
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: String(Math.floor(h.tokens * 1e6)),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pending.set(id, { side: 'sell', mint, quote: 0 });
      pendingMints.add(mint);
    }
  }

  // ---- entries ----
  const pendingBuys = [...pending.values()].filter((p) => p.side === 'buy');
  let slotsFree = caps.max_open_positions - held.size - pendingBuys.length;
  if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) return orders;

  // Pace check: behind on distinct coins -> widen the filters a notch.
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;
  const expected = PACE_TARGET * Math.min(1, elapsed / HORIZON_SLOTS);
  const loose = elapsed > 12000 && traded.size < expected;
  const maxAge = loose ? 1200 : MAX_AGE;
  const maxReal = loose ? 8 : MAX_REAL;
  const minBuyers = loose ? 5 : MIN_BUYERS;
  const minBuyShare = loose ? 0.74 : MIN_BUY_SHARE;
  const maxSells = loose ? 4 : MAX_SELLS;

  interface Candidate {
    score: number;
    mint: string;
    coin: Coin;
  }
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  for (const e of batch.events ?? []) {
    const mint: string = e.mint;
    if (seen.has(mint)) continue;
    seen.add(mint);
    if (held.has(mint) || pendingMints.has(mint) || traded.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.complete || c.createdSlot === null) continue;
    const age = slot - c.createdSlot;
    if (age < 0 || age > maxAge) continue;
    if (c.realSol < MIN_REAL || c.realSol > maxReal) continue;
    if (c.trades < MIN_TRADES) continue;
    if (c.buyers.size < minBuyers) continue;
    if (c.sells > maxSells) continue;
    const { net, gross } = recentFlow(c, slot);
    if (gross <= 0) continue;
    const buyShare = (net / gross + 1) / 2;
    if (buyShare < minBuyShare) continue;
    if (net < MIN_NET_FLOW) continue;
    if (c.firstPrice !== null && c.firstPrice > 0 && priceOf(c) / c.firstPrice - 1 > MAX_EXTENSION) continue;
    const score =
      (net / Math.max(c.realSol, 1)) * 2 + buyShare + Math.min(c.buyers.size, 30) / 30 + Math.min(net, 5) / 5;
    candidates.push({ score, mint, coin: c });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let free = cash - pendingBuys.reduce((s, p) => s + p.quote + txFee, 0);
  for (const cand of candidates) {
    if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
    const cap = (cand.coin.realSol * caps.max_order_bps_of_real_reserve) / 10000;
    const quote = Math.min(MAX_TICKET, cap);
    if (quote < MIN_TICKET) continue;
    if (free < quote + txFee) continue;
    const id = `o${++orderSeq}`;
    orders.push({
      side: 'buy',
      client_id: id,
      mint: cand.mint,
      quote_lamports: String(Math.floor(quote * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pending.set(id, { side: 'buy', mint: cand.mint, quote });
    free -= quote + txFee;
    slotsFree -= 1;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    caps = msg.caps ?? caps;
    if (msg.fees) {
      feeRate = ((msg.fees.protocol_bps_fallback ?? 95) + (msg.fees.creator_bps_fallback ?? 30)) / 10000;
      txFee =
        (Number(msg.fees.base_fee_lamports ?? 5000) + Number(msg.fees.priority_fee_lamports ?? 100000)) / LAMPORTS;
    }
    if (msg.capital) cash = Number(msg.capital.lamports) / LAMPORTS;
  } else if (msg.type === 'batch') {
    applyBatch(msg);
    const orders = decide(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    // Bound memory: forget old coins we neither hold nor have orders on.
    if (coins.size > 4000) {
      for (const [mint, c] of coins) {
        if (held.has(mint)) continue;
        if (c.createdSlot !== null && msg.slot - c.createdSlot > 20000) coins.delete(mint);
      }
    }
  } else if (msg.type === 'done') {
    break;
  }
}
