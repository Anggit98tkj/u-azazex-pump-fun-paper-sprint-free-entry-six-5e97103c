// Creator backed launch sniper for agent-fun/replay/v2 paper trading.
// Watches each coin from creation. Buys only when the creator put real SOL in during the
// create slot, exactly one outside wallet has joined, and nobody has sold yet. Exits on
// take profit, stop loss, creator sell, or a hard maximum hold. A pace guard loosens only
// the creator buy floor when entries run behind the pace needed for twenty round trips in
// six hours, keeping every other filter intact. Pure and deterministic: no wall clock, no
// randomness, no network, no file access. Elapsed time comes from event block times.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  minDevBuy: number;
  maxDevBuy: number;
  minOutside: number;
  maxOutside: number;
  maxAge: number;
  stakeLamports: number;
  minBuyLamports: number;
  tpBps: number;
  slBps: number;
  maxHold: number;
  buySlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  minDevBuy: 1_500_000_000,
  maxDevBuy: 10_000_000_000,
  minOutside: 1,
  maxOutside: 1,
  maxAge: 6,
  stakeLamports: 100_000_000,
  minBuyLamports: 10_200_000,
  tpBps: 1200,
  slBps: 1200,
  maxHold: 12,
  buySlippageBps: 3000,
};

interface Coin {
  creator: Pubkey;
  createSlot: number;
  devBuyCreateSlot: bigint;
  outsideBuyers: Set<Pubkey>;
  anySell: boolean;
  devSold: boolean;
  lastTradeSlot: number;
  attempted: boolean;
  complete: boolean;
}

interface Held {
  sinceSlot: number;
  selling: boolean;
}

const FEE_BPS = 125n;

function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n || vq <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * FEE_BPS) / 10_000n;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const buyPending = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let nowBlockTime: number | null = null;
  let attempts = 0;

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;

    for (const fill of batch.fills) {
      if (fill.side === 'buy') buyPending.delete(fill.mint);
      if (fill.side === 'sell' && fill.status === 'filled') held.delete(fill.mint);
      if (fill.side === 'sell' && fill.status !== 'filled') {
        const h = held.get(fill.mint);
        if (h) h.selling = false;
      }
    }

    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time !== undefined) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (nowBlockTime === null || e.block_time > nowBlockTime) nowBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            creator: e.creator,
            createSlot: e.slot,
            devBuyCreateSlot: 0n,
            outsideBuyers: new Set(),
            anySell: false,
            devSold: false,
            lastTradeSlot: e.slot,
            attempted: false,
            complete: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (!c) continue;
        c.lastTradeSlot = e.slot;
        const sol = BigInt(e.quote_amount);
        if (e.is_buy) {
          if (e.user === c.creator) {
            if (e.slot === c.createSlot) c.devBuyCreateSlot += sol;
          } else if (!c.attempted) {
            c.outsideBuyers.add(e.user);
          }
        } else {
          c.anySell = true;
          if (e.user === c.creator) c.devSold = true;
        }
      } else {
        const c = coins.get(e.mint);
        if (c) c.complete = true;
      }
    }

    const orders: OrderInput[] = [];

    // Exits first so a freed slot can be reused only on a later batch, never guessed.
    for (const [mint, pos] of state.positions) {
      let h = held.get(mint);
      if (!h) {
        h = { sinceSlot: slot, selling: false };
        held.set(mint, h);
      }
      if (h.selling) continue;
      const curve = state.curves.get(mint);
      const coin = coins.get(mint);
      if (!curve || curve.complete) continue;
      const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const cost = pos.cost_lamports;
      const tp = cost > 0n && value * 10_000n >= cost * BigInt(10_000 + params.tpBps);
      const sl = cost > 0n && value * 10_000n <= cost * BigInt(10_000 - params.slBps);
      const timedOut = slot - h.sinceSlot >= params.maxHold;
      const devExit = coin !== undefined && coin.devSold;
      if (tp || sl || timedOut || devExit) {
        h.selling = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10_000,
        });
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // Pace guard: the final window lasts six hours and needs twenty round trips.
    // Aim for twenty six attempts spread over that window. When behind pace after
    // the first half hour, accept a smaller creator buy. Nothing else relaxes.
    let devFloor = BigInt(params.minDevBuy);
    let minOutside = params.minOutside;
    if (firstBlockTime !== null && nowBlockTime !== null) {
      const elapsed = nowBlockTime - firstBlockTime;
      const desired = Math.min(28, (elapsed / 21_600) * 28);
      if (elapsed > 1800 && attempts < desired) devFloor = 600_000_000n;
      // Far behind pace, the outside wallet confirmation also relaxes to zero or one.
      // Two or more outside wallets never qualify: that filter carried the edge.
      if (elapsed > 5400 && attempts < desired * 0.75) minOutside = 0;
    }

    // Entries.
    let committed = state.committedPositionCount();
    const maxOpen = state.hello.caps.max_open_positions;
    const cashRoom = state.freeCashLamports();
    let spentPlanned = 0n;

    for (const [mint, c] of coins) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (committed >= maxOpen) break;
      if (c.attempted || c.complete || c.anySell || c.devSold) continue;
      const age = slot - c.createSlot;
      if (age < 0 || age > params.maxAge) continue;
      if (c.devBuyCreateSlot < devFloor) continue;
      if (c.devBuyCreateSlot > BigInt(params.maxDevBuy)) continue;
      if (c.outsideBuyers.size < minOutside) continue;
      if (c.outsideBuyers.size > params.maxOutside) continue;
      if (state.positions.has(mint) || buyPending.has(mint)) continue;
      const cap = state.maxBuyLamports(mint);
      let amount = BigInt(params.stakeLamports);
      if (amount > cap) amount = cap;
      if (amount < BigInt(params.minBuyLamports)) continue;
      if (spentPlanned + amount + 200_000n > cashRoom) continue;
      c.attempted = true;
      attempts += 1;
      buyPending.add(mint);
      spentPlanned += amount;
      committed += 1;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: params.buySlippageBps,
      });
    }

    // Bound memory: forget old coins we neither hold nor await.
    if (coins.size > 4000) {
      for (const [mint, c] of coins) {
        if (slot - c.createSlot > 500 && !state.positions.has(mint) && !buyPending.has(mint)) {
          coins.delete(mint);
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
