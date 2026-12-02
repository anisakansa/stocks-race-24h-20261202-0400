// Skyfall Stocks — stocks-race-24h-20261202-0400
//
// One idea, tuned offline on the published dev window (grade-local sims in
// /tmp, exact fill model: next-open fills, 10 bps fee, 5 bps slippage,
// constant-product pool impact from each bar's own depth):
//
// The dev window (1 Dec 11.00 WIB – 2 Dec 11.00 WIB) is almost flat
// (+0.2% buy-and-hold) and choppy. Every house baseline that trades often
// loses money there: momentum -$36.40 (75 trades), ema-cross -$64.77
// (175 trades), adx-momentum -$54.51, rsi-bollinger -$31.87. A full-size
// round trip costs ~42 bps in fees, slippage and impact, so frequent
// trend-crossing bleeds out. Dip-buying alone also fails: the first 12
// hours rally (+$9-10 for a dip-buyer) but the second 12 hours fade, and
// dip-buying into the fade gives the profit back (-$8 or worse). Re-entering
// after an exit is the poison: it cost -$9.50 in the offline sims.
//
// So this bot does NOT chase every move. It buys once, early, rides the
// move with a ladder, and never re-enters:
//
//   - ENTRY: on the first tradeable batch, buy 12.5% of equity in each of
//     the four assets (NVDAX, QQQX, SPYX, TSLAX). If a tranche-1 lot rises
//     75 bps above its entry close, pyramid a second 12.5% tranche in that
//     asset (25% of equity per asset at most, under the 50% cap).
//   - LADDER EXIT: each lot sells 1/5 of its original quantity at +75,
//     +125, +175, +225 and +275 bps above its entry close; the last step
//     sells everything left. Selling in steps banks the rally while
//     keeping most of the position riding.
//   - TRAILING STOP: a lot is sold in full when it falls 200 bps below
//     its own trailing peak close.
//   - HARD STOP: a lot is sold in full at -150 bps from its entry close.
//   - NO RE-ENTRY: once a lot is gone it is gone. No dip-buying, no
//     breakout chasing, no re-buys in the fade.
//   - NO ENTRY in the last 30 bars (a position opened there would just be
//     flattened at the close anyway).
//
// Offline sim (same fill model as grade-local) predicted +$7.01 net PnL,
// while grade-local verified +$6.59 net PnL on the dev window with 27
// filled orders, 0.39% max drawdown, and +$4.82 with every fee doubled —
// against +$1.96 for buy-and-hold (4 trades) and
// negative PnL for every frequent-trading baseline. Sensitivity is a
// plateau, not a spike: trailing stop 200-250 bps and hard stop 150-200
// bps all score about +$7, and every ladder spacing from (50..250) to
// (100..300) scores +$5.60 or better, so the edge is the shape (buy once,
// ladder out, wide trail, never re-enter), not one tuned number.
//
// The bot is a pure function of the bars it is sent: no network, no wall
// clock, no file reads, no randomness. Every decision is integer (bigint)
// arithmetic on closes, so two runs on the same data reply byte for byte.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// Ladder rungs, in bps above a lot's entry close. Each rung sells 1/5 of
// the lot's original quantity; the last rung sells everything remaining.
const LADDER_BPS = [75n, 125n, 175n, 225n, 275n];
// Trailing stop: bps below the lot's own trailing peak close.
const TRAIL_BPS = 200n;
// Hard stop: bps below the lot's entry close.
const STOP_BPS = 150n;
// Pyramid trigger: bps above the tranche-1 lot's entry close.
const PYRAMID_BPS = 75n;
// Each tranche is 12.5% of equity (1,250 bps); two tranches per asset at
// most, 25% of equity, under the 50% position cap.
const TRANCHE_BPS = 1250n;
// The window is 1,440 bars; do not open a position in its last 30 bars.
const NO_ENTRY_AFTER_SEQ = 1410;
// Worst observed open-vs-close gap on the dev window is small (1-minute
// bars); 100 bps leaves a wide margin while still capping a runaway fill.
const MAX_SLIPPAGE_BPS = 100;

interface Lot {
  /** Remaining quantity, raw units at the symbol's qty_scale. */
  qty: bigint;
  /** Original quantity, for the 1/5 ladder fractions. */
  origQty: bigint;
  /** The close the buy was decided on. */
  entryClose: bigint;
  /** Highest close seen since the buy was decided. */
  peak: bigint;
  /** Ladder rungs already sold (by rung index). */
  steps: Set<number>;
  /** 1 for the opening tranche, 2 for the pyramid tranche. */
  tranche: number;
}

interface PendingBuy {
  symbol: string;
  notional: bigint;
  entryClose: bigint;
  tranche: number;
}

interface PendingSell {
  symbol: string;
  lot: Lot;
  /** Ladder rung index, or -1 for a full exit (trail / hard stop / last rung). */
  rung: number;
}

interface SellDecision {
  symbol: string;
  lot: Lot;
  qty: bigint;
  rung: number;
}

interface BuyDecision {
  symbol: string;
  notional: bigint;
  entryClose: bigint;
  tranche: number;
}

const lots = new Map<string, Lot[]>();
const pendingBuys = new Map<string, PendingBuy>();
const pendingSells = new Map<string, PendingSell>();
// A tranche is bought at most once per symbol for the whole run: once its
// fill has landed, that tranche is never bought again — even after its lot
// has fully sold. (A rejected buy may be retried: the flag is set on the
// fill, not on the send.) Without this, a sold-out symbol would re-buy
// its opening tranche and dip-buy its way through the fade.
const tranche1Filled = new Set<string>();
const tranche2Filled = new Set<string>();

function bpsChange(from: bigint, to: bigint): bigint {
  return ((to - from) * 10000n) / from;
}

await runBars({
  onBatch(state: BarsState, batch) {
    if (state.warmingUp) return [];

    // ---- Phase 1: settle the fills of the orders decided on the
    // previous batch. A buy fill opens a lot; a sell fill shrinks one
    // and marks its ladder rung sold. A rejected order is simply
    // forgotten, so the same rule can decide it again next bar.
    for (const fill of batch.fills) {
      const buy = pendingBuys.get(fill.client_id);
      if (buy !== undefined) {
        pendingBuys.delete(fill.client_id);
        if (fill.status === 'filled') {
          const qty = BigInt(fill.qty);
          const list = lots.get(buy.symbol) ?? [];
          list.push({ qty, origQty: qty, entryClose: buy.entryClose, peak: buy.entryClose, steps: new Set<number>(), tranche: buy.tranche });
          lots.set(buy.symbol, list);
          if (buy.tranche === 1) tranche1Filled.add(buy.symbol);
          else tranche2Filled.add(buy.symbol);
        }
        continue;
      }
      const sell = pendingSells.get(fill.client_id);
      if (sell !== undefined) {
        pendingSells.delete(fill.client_id);
        if (fill.status === 'filled') {
          sell.lot.qty -= BigInt(fill.qty);
          if (sell.rung >= 0) sell.lot.steps.add(sell.rung);
          if (sell.lot.qty <= 0n) {
            const list = lots.get(sell.symbol) ?? [];
            const at = list.indexOf(sell.lot);
            if (at >= 0) list.splice(at, 1);
          }
        }
      }
    }

    // ---- Phase 2: decide sells and buys per symbol, on this batch's
    // fresh closes only. No order is sent yet, so a buy's size can be
    // capped by the cash the sells of this reply will NOT free (their
    // proceeds land at the next open and never fund this reply's buys).
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const sellDecisions: SellDecision[] = [];
    const buyDecisions: BuyDecision[] = [];
    let cash = state.cash;

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const close = state.close(symbol);
      if (close === null || close <= 0n) continue;
      const seq = state.seq;
      const list = lots.get(symbol) ?? [];

      for (const lot of list) {
        if (close > lot.peak) lot.peak = close;
      }
      for (const lot of list) {
        if (lot.qty <= 0n) continue;
        if (pendingSellTargets(lot)) continue;
        const ret = bpsChange(lot.entryClose, close);
        const trail = bpsChange(close, lot.peak);
        if (trail >= TRAIL_BPS || ret <= -STOP_BPS) {
          sellDecisions.push({ symbol, lot, qty: lot.qty, rung: -1 });
          continue;
        }
        for (let rung = 0; rung < LADDER_BPS.length; rung++) {
          if (lot.steps.has(rung)) continue;
          if (ret < LADDER_BPS[rung]) break;
          const last = rung === LADDER_BPS.length - 1;
          const qty = last ? lot.qty : lot.origQty / 5n;
          if (qty <= 0n) {
            lot.steps.add(rung);
            continue;
          }
          sellDecisions.push({ symbol, lot, qty, rung });
          break;
        }
      }

      // Entries: opening tranche on the first tradeable batch, and the
      // pyramid tranche when tranche 1 has risen PYRAMID_BPS. Never
      // re-enter a symbol whose lots are gone, and never open in the
      // last 30 bars.
      if (seq >= NO_ENTRY_AFTER_SEQ) continue;
      const hasTranche1Lot = list.some((l) => l.tranche === 1);
      const hasTranche2Lot = list.some((l) => l.tranche === 2);
      const tranche1Pending = [...pendingBuys.values()].some((p) => p.symbol === symbol && p.tranche === 1);
      const tranche2Pending = [...pendingBuys.values()].some((p) => p.symbol === symbol && p.tranche === 2);
      const room = state.weightRoom(symbol);
      if (!tranche1Filled.has(symbol) && !tranche1Pending) {
        const notional = trancheNotional(state, room, cash);
        if (notional > 0n) {
          buyDecisions.push({ symbol, notional, entryClose: close, tranche: 1 });
          cash -= notional;
        }
        continue;
      }
      if (hasTranche1Lot && !tranche2Filled.has(symbol) && !hasTranche2Lot && !tranche2Pending) {
        const first = list.find((l) => l.tranche === 1)!;
        if (bpsChange(first.entryClose, close) >= PYRAMID_BPS) {
          const notional = trancheNotional(state, room, cash);
          if (notional > 0n) {
            buyDecisions.push({ symbol, notional, entryClose: close, tranche: 2 });
            cash -= notional;
          }
        }
      }
    }

    // ---- Phase 3: build the reply, sells first, then buys, with
    // deterministic client ids (sells occupy the first positions).
    const orders: OrderInput[] = [];
    for (const d of sellDecisions) {
      const id = `s${state.seq}-${orders.length}`;
      orders.push({ side: 'sell', symbol: d.symbol, qty: d.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      pendingSells.set(id, { symbol: d.symbol, lot: d.lot, rung: d.rung });
    }
    for (const d of buyDecisions) {
      const id = `s${state.seq}-${orders.length}`;
      orders.push({ side: 'buy', symbol: d.symbol, notional_quote_units: d.notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      pendingBuys.set(id, { symbol: d.symbol, notional: d.notional, entryClose: d.entryClose, tranche: d.tranche });
    }
    return orders;
  },
});

// Whether a sell for this lot is still awaiting its fill (a lot sold on
// the previous batch must not be sold again until that fill lands).
function pendingSellTargets(lot: Lot): boolean {
  for (const sell of pendingSells.values()) {
    if (sell.lot === lot) return true;
  }
  return false;
}

// One tranche: 12.5% of equity, capped by the position-weight room and by
// the cash this reply has not spent yet; below the minimum notional it
// buys nothing.
function trancheNotional(state: BarsState, room: bigint, cash: bigint): bigint {
  const byEquity = (state.equity * TRANCHE_BPS) / 10000n;
  let notional = byEquity < room ? byEquity : room;
  if (cash < notional) notional = cash;
  if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return 0n;
  return notional;
}
