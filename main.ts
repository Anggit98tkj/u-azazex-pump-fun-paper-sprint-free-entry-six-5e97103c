// Entrypoint for the creator backed launch sniper.
//
// The wiring is deliberately thin and split into three named handlers that
// mirror the harness lifecycle:
//
//   hello  The harness opens the run with the protocol version, the seed,
//          the starting capital, and the caps every reply must respect.
//          We record that the run has started and sanity check the caps,
//          because every later decision is bounded by them.
//   batch  One batch per slot. The vendor shim has already folded the
//          batch into state (fills, account, marks, events) before this
//          handler runs, so the strategy sees a current picture and only
//          has to decide which orders, if any, to send for this slot.
//   done   The final account after flattening. No reply is sent for done,
//          so the handler only closes out the session bookkeeping.
//
// All trading judgement lives in strategy.ts. This file owns no filters,
// no sizing, and no exit rules; it only connects the strategy to the wire
// and guards the reply shape on the way out. Stdout carries replies only,
// so nothing here prints. The run stays deterministic: no clock, no
// randomness, no environment, no network, and no file access.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, Done, OrderInput } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

type Strategy = ReturnType<typeof createStrategy>;

// Bookkeeping for one run. Kept in a plain object so the handlers below
// share exactly one view of where the lifecycle stands.
interface Session {
  helloSeen: boolean;
  batchesAnswered: number;
  finished: boolean;
}

function createSession(): Session {
  return { helloSeen: false, batchesAnswered: 0, finished: false };
}

// The caps arrive once in hello and bound every reply. A cap that is not a
// non negative safe integer means the run description is broken, and it is
// better to fail loudly at hello than to emit orders against nonsense
// limits for the rest of the replay.
function checkCaps(state: BotState): void {
  const caps = state.hello.caps;
  const fields: Array<[string, number]> = [
    ['max_open_positions', caps.max_open_positions],
    ['max_order_bps_of_real_reserve', caps.max_order_bps_of_real_reserve],
    ['max_orders_per_batch', caps.max_orders_per_batch],
  ];
  for (const [name, value] of fields) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`hello caps.${name} must be a non negative integer, got ${value}`);
    }
  }
}

// Last line of defence for the reply shape. The strategy already respects
// the per batch order cap, so on a healthy run this returns its orders
// unchanged apart from a shallow copy of each order object. The copy keeps
// the wire reply immune to any later mutation of the strategy objects,
// and the slice guarantees a reply can never exceed the cap the harness
// announced, even if the strategy is changed later. A non array result
// is treated as no orders rather than crashing the whole run.
function boundedOrders(state: BotState, orders: OrderInput[]): OrderInput[] {
  if (!Array.isArray(orders)) return [];
  const cap = state.hello.caps.max_orders_per_batch;
  if (!Number.isSafeInteger(cap) || cap <= 0) return [];
  return orders.slice(0, cap).map((order) => ({ ...order }));
}

function makeHandlers(strategy: Strategy, session: Session) {
  return {
    // Once, before the first batch. Validate the run description and mark
    // the session open. The strategy needs no warm up: it builds its view
    // of each coin from the create and trade events in the batches.
    onHello(state: BotState): void {
      checkCaps(state);
      session.helloSeen = true;
    },

    // Once per batch, after state took the batch in. Delegate the decision
    // to the strategy exactly as before, then pass its orders through the
    // reply guard. The shim echoes the batch seq and writes one reply
    // line per batch, including when the order list is empty.
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (!session.helloSeen || session.finished) return [];
      const orders = strategy.onBatch(state, batch);
      session.batchesAnswered += 1;
      return boundedOrders(state, orders);
    },

    // Once, last. Positions are already flattened by the harness and no
    // reply is expected, so this only records that the run ended cleanly
    // and blocks any stray batch handler call afterwards.
    onDone(_state: BotState, _done: Done): void {
      session.finished = true;
    },
  };
}

const strategy = createStrategy();
const session = createSession();

await runBot(makeHandlers(strategy, session));
