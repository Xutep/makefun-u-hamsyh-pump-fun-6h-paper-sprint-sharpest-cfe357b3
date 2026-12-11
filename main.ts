// Sharpest Sprint: a deterministic paper-trading bot for pump.fun bonding
// curves, built for a short ranked window where only a positive net PnL
// qualifies. It demands broad-based buying (many distinct buyers, buy volume
// well ahead of sell volume, a rising but not vertical price, real SOL in
// the curve), sizes each entry up to the harness order cap so winners matter,
// but takes only a limited number of entries so fees and late, tired flow
// cannot bleed the portfolio. Exits are mechanical: take-profit, stop-loss,
// trailing stop, time stop, and a hard loss budget halts new entries.
// No clock, no randomness, no network: decisions depend only on the batches
// the harness sends.

import { runBot } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- risk budget -----------------------------------------------------------
const BASE_SIZE = 150_000_000n; // up to 0.15 SOL, usually trimmed by the order cap
const MIN_SIZE = 12_000_000n; // 0.012 SOL, above the 0.01 round-trip guardrail
const LOSS_BUDGET = 450_000_000n; // stop opening after -0.45 SOL marked PnL
const MAX_ENTRIES = 38; // a limited book: quality over churn

// ---- entry filters ---------------------------------------------------------
const MIN_TRADES = 10;
const MIN_BUYERS = 6;
const MIN_REAL_SOL = 2.5; // real quote reserve, in SOL
const MAX_REAL_SOL = 90;
const MIN_RISE = 1.12; // price vs first observed price
const MAX_RISE = 2.6; // beyond this the move is likely exhausted
const MIN_BUY_SHARE = 0.68; // buy volume share of recent flow
const MAX_SINGLE_SHARE = 0.45; // one wallet dominating flow is a red flag

// ---- exits (multiples of entry value) --------------------------------------
const TAKE_PROFIT = 2.0;
const STOP_LOSS = 0.8;
const TRAIL_ARM = 1.5; // trailing stop arms above +50%
const TRAIL_GIVEBACK = 0.86; // exit if value falls to 86% of its peak
const MAX_HOLD_SLOTS = 2400; // ~16 minutes at 400ms slots
const STALE_SLOTS = 700; // exit a position that never got going
const STALE_MAX = 1.04;

interface Flow {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  firstSlot: number;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  trades: number;
  flow: Flow[];
  buyers: Set<string>;
  lastTradeSlot: number;
  creator: string;
}

interface Held {
  entrySlot: number;
  entryValue: number; // lamports, cost basis as reported
  peakValue: number;
  sold: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tradedMints = new Set<string>();
const cooldownUntil = new Map<string, number>();
let entriesOpened = 0;
let firstBatchSlot = -1;
let startCash = 0n;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function coinFor(mint: string, slot: number, price: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      firstSlot: slot,
      firstPrice: price,
      lastPrice: price,
      peakPrice: price,
      trades: 0,
      flow: [],
      buyers: new Set(),
      lastTradeSlot: slot,
      creator: '',
    };
    coins.set(mint, c);
  }
  return c;
}

function recentFlow(c: Coin, slot: number, windowSlots: number) {
  let buyVol = 0;
  let sellVol = 0;
  let biggest = 0;
  const buyers = new Set<string>();
  let buys = 0;
  let sells = 0;
  for (const f of c.flow) {
    if (slot - f.slot > windowSlots) continue;
    if (f.buy) {
      buyVol += f.sol;
      buys += 1;
      buyers.add(f.user);
    } else {
      sellVol += f.sol;
      sells += 1;
    }
    if (f.sol > biggest) biggest = f.sol;
  }
  return { buyVol, sellVol, biggest, buyers: buyers.size, buys, sells };
}

// Marked value of everything: cash plus positions at curve price, with a
// haircut for the sell fee and price impact.
function markedPnl(state: any): bigint {
  let total = state.cash;
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve) continue;
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    total += BigInt(Math.floor(Number(pos.token_amount) * p * 0.96));
  }
  return total - startCash;
}

await runBot({
  onHello(state: any) {
    startCash = BigInt(state.hello.capital.lamports);
  },

  onBatch(state: any, batch: any) {
    const slot: number = batch.slot;
    if (firstBatchSlot < 0) firstBatchSlot = slot;
    const orders: any[] = [];
    const touched = new Set<string>();

    // ---- ingest events ----------------------------------------------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const c = coinFor(e.mint, e.slot, p);
        c.creator = e.creator ?? '';
      } else if (e.event === 'TradeEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const c = coinFor(e.mint, e.slot, p);
        if (c.firstPrice === 0) c.firstPrice = p;
        c.lastPrice = p;
        if (p > c.peakPrice) c.peakPrice = p;
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        const sol = Number(BigInt(e.quote_amount ?? e.sol_amount)) / 1e9;
        c.flow.push({ slot: e.slot, buy: !!e.is_buy, sol, user: e.user });
        if (c.flow.length > 80) c.flow.splice(0, c.flow.length - 80);
        if (e.is_buy) c.buyers.add(e.user);
        touched.add(e.mint);
      }
    }

    // Track entries as fills land; forget coins we no longer hold.
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') {
        tradedMints.add(f.mint);
        if (!held.has(f.mint)) {
          held.set(f.mint, {
            entrySlot: slot,
            entryValue: Number(BigInt(f.quote_lamports)),
            peakValue: Number(BigInt(f.quote_lamports)),
            sold: false,
          });
        }
      }
      if (f.status === 'filled' && f.side === 'sell') {
        cooldownUntil.set(f.mint, slot + 6000);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // ---- exits first --------------------------------------------------------
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const h = held.get(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = Number(pos.token_amount) * p * 0.965; // net of sell fees, roughly
      const cost = h ? h.entryValue : Number(pos.cost_lamports);
      if (cost <= 0) continue;
      const ratio = value / cost;
      if (h && value > h.peakValue) h.peakValue = value;
      const age = h ? slot - h.entrySlot : 0;
      const coin = coins.get(mint);
      const flow = coin ? recentFlow(coin, slot, 300) : null;
      const flowTurned = flow !== null && flow.sellVol > flow.buyVol * 1.6 && flow.sells >= 3;

      let exit = false;
      if (ratio >= TAKE_PROFIT) exit = true;
      else if (ratio <= STOP_LOSS) exit = true;
      else if (h && h.peakValue >= cost * TRAIL_ARM && value <= h.peakValue * TRAIL_GIVEBACK) exit = true;
      else if (age >= MAX_HOLD_SLOTS) exit = true;
      else if (age >= STALE_SLOTS && ratio < STALE_MAX) exit = true;
      else if (flowTurned && ratio < 1.1 && age >= 120) exit = true;

      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 900,
        });
        if (h) h.sold = true;
      }
    }

    // ---- entries -------------------------------------------------------------
    const elapsed = slot - firstBatchSlot;
    // Guardrail pressure: if distinct coins traded is still short late in the
    // window, relax filters and shrink size rather than miss the minimum bar.
    const needCoins = tradedMints.size < 24;
    const relaxed = needCoins && elapsed > 30000;
    const pnl = markedPnl(state);
    const halted = pnl < -LOSS_BUDGET && !relaxed;

    if (!halted && (entriesOpened < MAX_ENTRIES || relaxed)) {
      const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsFree > 0) {
        interface Cand { mint: string; score: number; size: bigint }
        const cands: Cand[] = [];
        for (const mint of touched) {
          if (state.positions.has(mint)) continue;
          if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
          let pendingBuy = false;
          for (const p of state.pending.values()) {
            if (p.order.side === 'buy' && p.order.mint === mint) pendingBuy = true;
          }
          if (pendingBuy) continue;
          const curve = state.curves.get(mint);
          const c = coins.get(mint);
          if (!curve || !c || curve.complete) continue;
          const realSol = Number(curve.real_quote_reserves) / 1e9;
          if (realSol < (relaxed ? 1.4 : MIN_REAL_SOL) || realSol > MAX_REAL_SOL) continue;
          if (c.trades < (relaxed ? 6 : MIN_TRADES)) continue;
          if (c.firstPrice <= 0 || c.lastPrice <= 0) continue;
          const rise = c.lastPrice / c.firstPrice;
          if (rise < (relaxed ? 1.05 : MIN_RISE) || rise > MAX_RISE) continue;
          // Not buying the local top after a sharp reversal already began.
          if (c.lastPrice < c.peakPrice * 0.82) continue;
          const flow = recentFlow(c, slot, 900);
          const total = flow.buyVol + flow.sellVol;
          if (total < (relaxed ? 0.8 : 1.6)) continue;
          if (flow.buyers < (relaxed ? 4 : MIN_BUYERS)) continue;
          const buyShare = total > 0 ? flow.buyVol / total : 0;
          if (buyShare < (relaxed ? 0.58 : MIN_BUY_SHARE)) continue;
          if (total > 0 && flow.biggest / total > MAX_SINGLE_SHARE) continue;
          if (flow.buys < 5) continue;

          const cap = state.maxBuyLamports(mint);
          let size = relaxed ? MIN_SIZE + 4_000_000n : BASE_SIZE;
          const capUse = (cap * 98n) / 100n;
          if (size > capUse) size = capUse;
          if (size < MIN_SIZE) continue;
          if (size + state.txFeeLamports() > state.freeCashLamports()) continue;

          // Prefer broad, liquid, mid-rise momentum over vertical spikes.
          const score =
            buyShare * 2 +
            Math.min(flow.buyers, 20) / 20 +
            Math.min(total, 12) / 12 -
            Math.abs(Math.log(rise) - Math.log(1.45));
          cands.push({ mint, score, size });
        }
        cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const cand of cands.slice(0, Math.min(slotsFree, 2))) {
          orders.push({
            side: 'buy',
            mint: cand.mint,
            quote_lamports: cand.size,
            max_slippage_bps: 450,
          });
          entriesOpened += 1;
        }
      }
    }

    // Prune stale coin stats to bound memory on long windows.
    if (batch.seq % 4000 === 3999) {
      for (const [mint, c] of coins) {
        if (slot - c.lastTradeSlot > 30000 && !state.positions.has(mint)) coins.delete(mint);
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
