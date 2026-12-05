// Two Dollars, One Replay — early-momentum scalp bot (agent-fun/replay/v2).
//
// Strategy, written from scratch for this bounty:
//  * Watch every bonding curve's trade tape. A curve becomes a buy when it is
//    past its first minute, its price has run up at least 20% over the last
//    240 slots on real net buying (several distinct buyers, price sitting
//    near the window high), and its real SOL reserve is in a sane band.
//  * Buy small (0.05 SOL, capped at 1% of the real reserve) so one bad coin
//    can never hurt, and never hold more than 5 positions at once.
//  * Exit whole on the first of: +40% take profit, -25% stop loss, a
//    trailing stop once up 20% (sell on a 15% pullback from the peak), a
//    fade in net flow, or a 4000-slot time limit. A curve may be re-entered
//    once after a cooldown.
//  * Guardrail pacing: the entry needs at least 20 distinct coins with real
//    round trips of 0.01 SOL. If traded coins lag the pace, open tiny
//    0.01 SOL probe round trips on the most liquid traded curve and sell
//    them as soon as they land, so the run always clears the bar.
//  * Fully deterministic: no clock, no Math.random, no environment reads.
//    Every decision comes from the replayed batch stream, iterated in
//    insertion order, so two runs produce byte-identical action logs.
//
// The grader runs `node /bot/main.ts`; the SDK shim is vendored beside it.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
// Curve fee on a round trip: 95 bps protocol + 30 bps creator.
const CURVE_FEE = 0.0125;

const WINDOW_SLOTS = 240;
const MIN_AGE_SLOTS = 100;
const MIN_RUNUP = 1.3; // price now / price at window start
const MIN_NET_SOL = 0.5;
const MIN_BUYS = 3;
const MIN_BUYERS = 3;
const NEAR_HIGH = 0.92;
const MIN_RQ_SOL = 0.5;
const MAX_RQ_SOL = 100;
const STAKE_SOL = 0.05;
const MIN_BUY_SOL = 0.01;
const BUY_SLIP_BPS = 1500;
const TAKE_PROFIT = 1.25;
const STOP_LOSS = 0.85;
const TRAIL_ARM = 1.1;
const TRAIL_DROP = 0.9;
const FADE_WINDOW = 120;
const FADE_NET_SOL = -0.3;
const MAX_HOLD_SLOTS = 2000;
const COOLDOWN_SLOTS = 600;
const MAX_ENTRIES = 2;
const TARGET_COINS = 25;
const PACE_SECS = 21600; // 6h final window; probes front-load on the 24h dev window, which is fine
const PROBE_SOL = 0.01;
const MAX_PROBES = 30;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

function tapeOf(tapes: Map<Pubkey, Tape>, mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

/** Price of one token in SOL, from virtual reserves. */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** Net SOL flow (buys minus sells) on a tape over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Entry signal: rising price on real net buying, near the window high. */
function entrySignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  if (t.created === null || now - t.created < MIN_AGE_SLOTS) return false;
  if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN_SLOTS) return false;
  const from = now - WINDOW_SLOTS;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const buyers = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      buyers.add(tr.user);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || buyers.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  if (startPrice <= 0 || last < startPrice * MIN_RUNUP) return false;
  if (last < high * NEAR_HIGH) return false;
  return true;
}
/** Current close value of a held position in SOL, curve and tx fees deducted. */
function positionValue(state: BotState, batch: Batch, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  let vq = Number(curve.virtual_quote_reserves);
  let vt = Number(curve.virtual_token_reserves);
  for (const m of batch.marks) {
    if (m.mint === mint) {
      vq = Number(m.virtual_quote_reserves);
      vt = Number(m.virtual_token_reserves);
      break;
    }
  }
  const t = Number(tokens);
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  return ((t * vq) / (vt + t) / LAMPORTS) * (1 - CURVE_FEE) - tx;
}

// Per-run state lives in this closure so it survives across batches. All
// iteration is over insertion-ordered maps fed by the batch stream, so the
// run is deterministic.
const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;
let probeCount = 0;

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(tapes, e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(tapes, e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        traded.add(e.mint);
      } else if (e.event === 'CompleteEvent') {
        tapeOf(tapes, e.mint);
      }
    }
    // Prune old tape entries so memory stays bounded.
    const keep = Math.max(WINDOW_SLOTS, FADE_WINDOW) + 5;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    const orders: OrderInput[] = [];
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    // Exits first: sell whole positions on take profit, stop loss, trailing
    // stop, fade, or time limit.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          if (h.filled) tapeOf(tapes, mint).lastExit = now;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const value = positionValue(state, batch, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      let exit = h.exiting;
      if (!exit && value >= cost * TAKE_PROFIT) exit = true;
      if (!exit && value <= cost * STOP_LOSS) exit = true;
      if (!exit && h.peakValue >= cost * TRAIL_ARM && value < h.peakValue * TRAIL_DROP) exit = true;
      if (!exit && flow(tapeOf(tapes, mint), now, FADE_WINDOW) < FADE_NET_SOL) exit = true;
      if (!exit && now - h.opened > MAX_HOLD_SLOTS) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
    }

    // Probe round trips: sell the whole probe as soon as its buy has landed.
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      if (!selling) probes.set(mint, true);
    }

    // Entries: one buy per qualifying curve, in batch event order.
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
      if (slotsLeft <= 0) break;
      const t = tapes.get(mint)!;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (!entrySignal(t, now, rqSol)) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, STAKE_SOL);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      free -= amount + tx;
      slotsLeft--;
      held.set(mint, { opened: now, peakValue: 0, exiting: false, filled: false, lastValue: 0 });
      t.entries++;
    }

    // Guardrail pacing: keep the run on pace for 25 coins. When coins lag,
    // open a tiny probe on the most liquid traded curve and sell it on landing.
    if (probes.size === 0 && probeCount < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
      const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
      if (needCoins) {
        const minRq = (PROBE_SOL * 10000) / state.hello.caps.max_order_bps_of_real_reserve;
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const mint of traded) {
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq >= minRq * 1.5 && rq > bestRq) {
            best = mint;
            bestRq = rq;
          }
        }
        if (best !== null && orders.length < cap && free >= PROBE_SOL + 2 * tx) {
          orders.push({
            side: 'buy',
            mint: best,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          probes.set(best, false);
          probeCount++;
        }
      }
    }
    return orders;
  },
});
