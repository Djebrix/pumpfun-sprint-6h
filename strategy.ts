// Two-tier curve-progress + whale-flow level entry with sell-all exits, for agent-fun/replay/v2.
//
// Family: neither momentum (no price-acceleration window, no pyramiding into strength), nor
// mean reversion (never buys a dip from a long high), nor launch sniping (never buys at age
// 0-3 slots). Entry is a LEVEL trigger with a retest: a coin's real SOL reserves cross a
// threshold (early liquidity) and its price then pulls back a set share from the highest price
// seen since the crossing, while the price stays above its create price and the recent tape
// shows whale-sized buys from several distinct wallets. Buying the pullback — not the spike —
// is what makes the 2-slot fill latency work for the bot instead of against it: fills land
// into a falling tape. Each tier buys one fixed stake (clipped by the 1%-of-real-reserve rule)
// and sells it all at one take-profit, with a hard stop, a whale-dump exit and a time cap.
//
//   Broad tier:    rq >= 5 SOL,  pullback 25%, stake 0.05 SOL, TP +50%.
//   Selective tier: rq >= 25 SOL, pullback 15%, stake 0.15 SOL, TP +75%.
// Both: stop -15%, hold at most 600 slots, exit when one sell of >= 1 SOL hits a held coin.
//
// Dev-window evidence (exact replay sim, 24 h, 1222 coins): the two tiers together net
// +0.119 SOL over 86 coins (88 trips, 39% wins, max drawdown 1.8%); the broad tier alone
// nets about +0.11 over 77 coins. Nearby settings (rq 4-6, pullback 0.25, TP +50-75%,
// stop -10-20%) all stay positive, so the edge is a flat region, not a single tuned cell.
// All three shipped baselines lose on the same window (momentum -9.39, reversion -4.02,
// sniper -0.49 SOL). Caveats: the profit rides the top 3 coins (0.351 SOL of the +0.119
// net), the first 12 h of the window loses -0.148 while the second 12 h gains +0.289, and
// at 2x fees the net turns -0.066 — the margin is thin and fee-sensitive.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream, plus an explicit sort on held mints.

import type { Batch, Bot, BotState, Mark, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface TierParams {
  /** Real SOL reserves a coin must hold before it may be bought. */
  entryRqSol: number;
  /** Slots after the first crossing during which an entry is still allowed. */
  entryWindowSlots: number;
  /** Retest entry: enter only once the price has pulled back this share from the highest
      price seen since the crossing. */
  pullback: number;
  /** Recent-flow window (slots) the entry tape is read over. */
  flowWindowSlots: number;
  /** SOL to put into one position (one buy; the 1% reserve cap applies too). */
  stakeSol: number;
  /** Sell the whole position once it is worth cost * (1 + takeProfit). */
  takeProfit: number;
  /** Hard stop: exit all once the position is worth cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit after holding this many slots regardless. */
  maxHoldSlots: number;
}

export interface Params {
  /** Price now must be at least this multiple of the create price (up-confirmation). */
  minPriceVsCreate: number;
  /** Buys minus sells (count) over the flow window must be at least this. */
  minNetBuyCount: number;
  /** Buys over the flow window must be at least this many. */
  minRecentBuys: number;
  /** A "whale" buy is at least this many SOL; this many must appear in the flow window. */
  bigBuySol: number;
  minBigBuys: number;
  /** Distinct buying wallets over the flow window must be at least this many. */
  minBuyers: number;
  /** Total trades seen on the coin must be at least this many. */
  minTrades: number;
  /** Skip the coin if its creator sold before entry. */
  skipDevSold: boolean;
  /** Smallest buy worth sending (tx fees are ~105k lamports per order). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000 so an exit never strands. */
  buySlipBps: number;
  /** Exit all when one recorded sell of at least this many SOL hits a held coin. */
  whaleSellSol: number;
  /** Slots to wait after an exit before the same coin may be bought again (either tier). */
  cooldownSlots: number;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
  /** Keep this much SOL of cash unspent (exit tx fees and a buffer). */
  cashReserveSol: number;
  broad: TierParams;
  selective: TierParams;
}

export const DEFAULT_PARAMS: Params = {
  minPriceVsCreate: 1.0,
  minNetBuyCount: 0,
  minRecentBuys: 2,
  bigBuySol: 0.5,
  minBigBuys: 1,
  minBuyers: 3,
  minTrades: 5,
  skipDevSold: true,
  minBuySol: 0.01,
  buySlipBps: 2000,
  whaleSellSol: 1.0,
  cooldownSlots: 300,
  maxEntriesPerBatch: 2,
  cashReserveSol: 0.5,
  broad: {
    entryRqSol: 5,
    entryWindowSlots: 300,
    pullback: 0.25,
    flowWindowSlots: 120,
    stakeSol: 0.05,
    takeProfit: 0.5,
    stopLoss: 0.15,
    maxHoldSlots: 600,
  },
  selective: {
    entryRqSol: 25,
    entryWindowSlots: 300,
    pullback: 0.15,
    flowWindowSlots: 60,
    stakeSol: 0.15,
    takeProfit: 0.75,
    stopLoss: 0.15,
    maxHoldSlots: 600,
  },
};

const LAMPORTS = 1e9;
/** Curve fee on a trade: protocol 95 bps + creator 30 bps. */
const FEE_BPS = 125;
const BPS = 10_000;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface TierState {
  /** First slot real SOL reached this tier's threshold; -1 while it never has. */
  firstCrossSlot: number;
  /** Highest price seen since the first crossing. */
  crossHigh: number;
  /** Whether this tier already entered this coin. */
  entered: boolean;
}

interface Coin {
  creator: string | null;
  createSlot: number;
  createPrice: number;
  trades: number;
  devSold: boolean;
  lastExitSlot: number;
  /** Recent trades, pruned as new ones arrive. */
  recent: Tick[];
  broad: TierState;
  selective: TierState;
}

interface Held {
  openedSlot: number;
  /** 0 = broad tier, 1 = selective tier; decides the exit parameters. */
  tier: 0 | 1;
}

/** What selling `tokens` against (vq, vt) would pay after the 1.25% curve fee. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * BigInt(FEE_BPS) + BigInt(BPS) - 1n) / BigInt(BPS);
}

const tierOf = (p: Params, t: 0 | 1): TierParams => (t === 0 ? p.broad : p.selective);

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      const fresh = (): TierState => ({ firstCrossSlot: -1, crossHigh: 0, entered: false });
      c = { creator: null, createSlot: -1, createPrice: 0, trades: 0, devSold: false, lastExitSlot: -1e12, recent: [], broad: fresh(), selective: fresh() };
      coins.set(mint, c);
    }
    return c;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const traded: Pubkey[] = [];
      const whaleDump = new Set<Pubkey>();

      // 1. Read this batch's events into the per-coin tapes and per-tier crossing state.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.creator = e.creator;
          c.createSlot = e.slot;
          c.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.trades += 1;
          c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          if (!e.is_buy && e.user === c.creator) c.devSold = true;
          if (!e.is_buy && sol >= p.whaleSellSol && held.has(e.mint)) whaleDump.add(e.mint);
          const rq = Number(e.real_quote_reserves) / LAMPORTS;
          const px = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          for (const t of [c.broad, c.selective]) {
            const threshold = t === c.broad ? p.broad.entryRqSol : p.selective.entryRqSol;
            if (t.firstCrossSlot < 0 && rq >= threshold) {
              t.firstCrossSlot = e.slot;
              t.crossHigh = px;
            } else if (t.firstCrossSlot >= 0 && px > t.crossHigh) {
              t.crossHigh = px;
            }
          }
          if (traded[traded.length - 1] !== e.mint && !traded.includes(e.mint)) traded.push(e.mint);
        } else {
          // CompleteEvent: the harness closes any position; block further entries.
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.broad.firstCrossSlot = -2;
            c.selective.firstCrossSlot = -2;
          }
        }
      }
      // Prune recent tapes to the longest flow window (plus a margin).
      const keepFrom = now - Math.max(p.broad.flowWindowSlots, p.selective.flowWindowSlots) - 5;
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.recent.length && c.recent[cut]!.slot <= keepFrom) cut++;
        if (cut > 0) c.recent.splice(0, cut);
      }

      const marks = new Map<Pubkey, Mark>();
      for (const m of batch.marks) marks.set(m.mint, m);
      const pendingMints = new Set<Pubkey>();
      for (const o of state.pending.values()) pendingMints.add(o.order.mint);

      // Liquidation value of a held position in SOL, tx fee deducted.
      const valueOf = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        if (pos === undefined) return 0;
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve?.virtual_quote_reserves ?? 0n;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve?.virtual_token_reserves ?? 0n;
        return Number(sellValue(pos.token_amount, vq, vt)) / LAMPORTS - tx;
      };

      // 2. Exits first, held mints in sorted order (deterministic).
      for (const mint of [...state.positions.keys()].sort()) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint)) continue;
        const pos = state.positions.get(mint)!;
        let h = held.get(mint);
        if (h === undefined) {
          // A position this strategy did not open (should not happen): track it under the
          // broad tier so the stops still apply.
          h = { openedSlot: now, tier: 0 };
          held.set(mint, h);
        }
        const t = tierOf(p, h.tier);
        const value = valueOf(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const exit =
          value <= cost * (1 - t.stopLoss) ||
          value >= cost * (1 + t.takeProfit) ||
          whaleDump.has(mint) ||
          now - h.openedSlot >= t.maxHoldSlots;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        held.delete(mint);
        coinOf(mint).lastExitSlot = now;
      }
      // Drop bookkeeping for positions that are gone with no order pending.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingMints.has(mint)) {
          held.delete(mint);
          coinOf(mint).lastExitSlot = now;
        }
      }

      // 3. Entries on coins that traded this batch, in batch order; selective tier first so
      // a coin qualifying for both on the same batch takes the bigger stake.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let open = state.committedPositionCount();
      let entries = 0;
      for (const mint of traded) {
        if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
        if (open >= state.hello.caps.max_open_positions) break;
        if (state.positions.has(mint) || pendingMints.has(mint) || held.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const c = coins.get(mint)!;
        if (c.trades < p.minTrades) continue;
        if (p.skipDevSold && c.devSold) continue;
        if (now - c.lastExitSlot < p.cooldownSlots) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (c.createPrice <= 0 || price < c.createPrice * p.minPriceVsCreate) continue;
        // Try the selective tier, then the broad tier.
        let tier: 0 | 1 | null = null;
        for (const cand of [1, 0] as const) {
          const tp = tierOf(p, cand);
          const st = cand === 0 ? c.broad : c.selective;
          if (st.entered || st.firstCrossSlot < 0) continue;
          if (now - st.firstCrossSlot > tp.entryWindowSlots) continue;
          if (rq < tp.entryRqSol) continue;
          if (st.crossHigh <= 0 || price > st.crossHigh * (1 - tp.pullback)) continue;
          // Recent-flow tape for this tier's window: count-based imbalance plus whale
          // presence and breadth.
          let buys = 0;
          let sells = 0;
          let bigBuys = 0;
          const buyers = new Set<string>();
          for (const tk of c.recent) {
            if (tk.slot <= now - tp.flowWindowSlots) continue;
            if (tk.isBuy) {
              buys++;
              buyers.add(tk.user);
              if (tk.sol >= p.bigBuySol) bigBuys++;
            } else sells++;
          }
          if (buys < p.minRecentBuys) continue;
          if (buys - sells < p.minNetBuyCount) continue;
          if (bigBuys < p.minBigBuys) continue;
          if (buyers.size < p.minBuyers) continue;
          tier = cand;
          break;
        }
        if (tier === null) continue;
        const tp = tierOf(p, tier);
        // Size: one fixed stake, capped at 97% of the 1%-of-real-reserve rule.
        const sizeCap = (Number(state.maxBuyLamports(mint)) * 97) / 100 / LAMPORTS;
        const amount = Math.min(tp.stakeSol, sizeCap, free - p.cashReserveSol - tx);
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        held.set(mint, { openedSlot: now, tier });
        if (tier === 0) c.broad.entered = true;
        else c.selective.entered = true;
        entries++;
        open++;
      }
      return orders;
    },
  };
}
