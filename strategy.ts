// pump-fun-6h: a short-window momentum paper-trading bot for the
// agent-fun/replay/v2 Pump.fun replay (10 SOL paper capital, 6h window).
//
// Idea, in one paragraph: most Pump.fun coins bleed slowly to zero, so the
// bot never buys and holds. It only enters a coin whose last few dozen
// trades show fresh, broad, accelerating buy pressure (many distinct
// buyers, net SOL flowing in, price rising but still near its recent
// high), takes a small fixed stake, and gets out fast: a hard stop, a
// take-profit, a trailing stop once the trade is working, a stale-timer,
// and an exit when one wallet dumps a big sell. A small coverage fallback
// tops the run up to the 20-coin guardrail with tiny probe round trips if
// the momentum signal alone has not traded enough distinct coins by
// mid-window. Parameters were picked on the kit's dev window with a local
// replay simulator (tools/sim.mjs), preferring settings that behaved
// consistently across separate 6-hour slices over the single best cell.
//
// Deterministic by construction: no clock, no randomness, no environment
// reads; iteration is only over insertion-ordered maps fed by the batch
// stream, so two runs produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
// Curve fee: protocol 95 bps + creator 30 bps fallback = 1.25% per side.
const CURVE_FEE = 0.0125;
const TX_FEE_SOL = 105000 / LAMPORTS; // base 5000 + priority 100000 lamports

export interface BotParams {
  /** Trades kept per coin for the entry window. */
  windowTrades: number;
  /** Minimum trades seen on a coin before it may be entered. */
  minTrades: number;
  /** Minimum buys inside the window. */
  minBuys: number;
  /** Minimum distinct buying wallets inside the window. */
  minBuyers: number;
  /** Minimum net SOL inflow (buys minus sells) inside the window. */
  minNetSol: number;
  /** Minimum price rise over the window, as a fraction. */
  minRise: number;
  /** Maximum price rise over the window: skip coins that already ran. */
  maxRise: number;
  /** Price must be at least this share of the window high. */
  nearHigh: number;
  /** Largest single buyer's share of window buy SOL. */
  maxTopBuyerShare: number;
  /** Real SOL reserve bounds at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** First buy of a position, SOL. */
  firstBuySol: number;
  /** Each add-on buy, SOL. */
  addBuySol: number;
  /** Most SOL in one position. */
  maxStakeSol: number;
  /** Most momentum positions open at once. */
  maxPositions: number;
  /** Most entries per coin over the run. */
  maxEntriesPerCoin: number;
  /** Slots to wait after an exit before the same coin may be entered again. */
  cooldownSlots: number;
  /** Buy slippage allowance, bps. Sells always go out wide open. */
  buySlippageBps: number;
  /** Exit when the position value falls this far below cost. */
  stopLoss: number;
  /** Exit when the position value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** ...then exit when value falls this far below its peak. */
  trailDrop: number;
  /** Exit after this many slots held while still below cost * (1 + staleUp). */
  maxHoldSlots: number;
  staleUp: number;
  /** Exit when one recorded sell of at least this many SOL hits the coin. */
  dumpSellSol: number;
  /** Add only once the price is this far above the last buy's price. */
  addStepUp: number;
  /** Add only while the position is worth at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Probe round-trip size, SOL (must stay >= 0.01 SOL for the guardrail). */
  probeSol: number;
  /** Most probe round trips over the run. */
  maxProbes: number;
  /** Distinct coins the run aims for (guardrail minimum is 20). */
  targetCoins: number;
  /** Slots in the 6h final window, used only to pace the probe fallback. */
  windowSlots: number;
}

export const DEFAULT_PARAMS: BotParams = {
  windowTrades: 25,
  minTrades: 20,
  minBuys: 8,
  minBuyers: 6,
  minNetSol: 1.5,
  minRise: 0.08,
  maxRise: 1.0,
  nearHigh: 0.96,
  maxTopBuyerShare: 0.6,
  minRealSol: 3,
  maxRealSol: 60,
  firstBuySol: 0.03,
  addBuySol: 0.03,
  maxStakeSol: 0.03,
  maxPositions: 5,
  maxEntriesPerCoin: 2,
  cooldownSlots: 600,
  buySlippageBps: 1500,
  stopLoss: 0.08,
  takeProfit: 0.25,
  trailArm: 0.08,
  trailDrop: 0.12,
  maxHoldSlots: 900,
  staleUp: 0.05,
  dumpSellSol: 2,
  addStepUp: 0.03,
  addIfUp: 0.02,
  probeSol: 0.02,
  maxProbes: 25,
  targetCoins: 22,
  windowSlots: 54000,
};

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinTape {
  createdSlot: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  /** True once this coin has been bought (counts toward the guardrail). */
  everBought: boolean;
}

interface OpenTrade {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  lastBuyPrice: number;
  filled: boolean;
  exiting: boolean;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  const q = Number(virtualQuote);
  const t = Number(virtualToken);
  return t > 0 ? q / t : 0;
}

/** What selling `tokens` would return in SOL after curve + tx fees. */
function sellValueSol(tokens: bigint, virtualQuote: bigint, virtualToken: bigint): number {
  const n = Number(tokens);
  const vq = Number(virtualQuote);
  const vt = Number(virtualToken);
  if (n <= 0 || vq <= 0 || vt <= 0) return 0;
  const gross = (n * vq) / (vt + n) / LAMPORTS;
  return gross * (1 - CURVE_FEE) - TX_FEE_SOL;
}

export function createPumpBot(p: BotParams = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, CoinTape>();
  const open = new Map<Pubkey, OpenTrade>();
  const probing = new Map<Pubkey, boolean>(); // mint -> true once its sell is queued
  const coinsBought = new Set<Pubkey>();
  let probesUsed = 0;
  let firstSlot: number | null = null;

  const tapeOf = (mint: Pubkey): CoinTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, trades: [], entries: 0, lastExitSlot: -1e12, everBought: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Fresh-momentum signal over the coin's last `windowTrades` trades. */
  const hasMomentum = (t: CoinTape, realSol: number): boolean => {
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (t.trades.length < p.minTrades) return false;
    const w = t.trades.slice(-p.windowTrades);
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netFirst = 0;
    let netSecond = 0;
    let high = 0;
    const buyers = new Map<string, number>();
    const half = Math.floor(w.length / 2);
    for (let i = 0; i < w.length; i++) {
      const tr = w[i]!;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (i < half) netFirst += signed;
      else netSecond += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
    }
    if (buys < p.minBuys || buyers.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (netSecond <= 0 || netSecond < netFirst) return false; // must be accelerating
    const firstPrice = w[0]!.price;
    const lastPrice = w[w.length - 1]!.price;
    if (firstPrice <= 0 || lastPrice <= 0) return false;
    const rise = lastPrice / firstPrice - 1;
    if (rise < p.minRise || rise > p.maxRise) return false;
    if (lastPrice < high * p.nearHigh) return false;
    let top = 0;
    for (const v of buyers.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.maxTopBuyerShare * buySol) return false;
    return true;
  };

  /** Net SOL inflow over the coin's recent window (for pyramid adds). */
  const recentNetSol = (t: CoinTape): number => {
    let net = 0;
    for (const tr of t.trades.slice(-p.windowTrades)) net += tr.buy ? tr.sol : -tr.sol;
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const dumped = new Set<Pubkey>();
      const active = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) coinsBought.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          if (t.trades.length > p.windowTrades + 10) {
            t.trades.splice(0, t.trades.length - (p.windowTrades + 10));
          }
          active.add(e.mint);
          if (!e.is_buy && Number(e.sol_amount) / LAMPORTS >= p.dumpSellSol) dumped.add(e.mint);
        } else {
          // CompleteEvent: the replay closes the position itself; drop the tape.
          tapes.delete(e.mint);
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const pendingByMint = new Map<Pubkey, string>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, po.order.side);
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // 1. Exits first: stop-loss, take-profit, trailing stop, stale hold, dump.
      for (const [mint, o] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            const t = tapeOf(mint);
            if (o.filled) t.lastExitSlot = now;
            else t.entries--;
          }
          continue;
        }
        o.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = sellValueSol(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (value > o.peakValueSol) o.peakValueSol = value;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        let exit = o.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && o.peakValueSol >= cost * (1 + p.trailArm) && value < o.peakValueSol * (1 - p.trailDrop)) exit = true;
        if (!exit && now - o.openedSlot > p.maxHoldSlots && value < cost * (1 + p.staleUp)) exit = true;
        if (!exit && dumped.has(mint)) exit = true;
        if (!exit) continue;
        o.exiting = true;
        if (pendingByMint.get(mint) === 'sell') continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }

      // 2. Probe sells: a probe is sold whole as soon as its buy has landed.
      for (const [mint, selling] of probing) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probing.delete(mint);
          continue;
        }
        if (selling || curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        probing.set(mint, true);
      }

      // 3. Entries and pyramid adds, only on coins that traded this batch.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of active) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probing.has(mint)) continue;
        const t = tapes.get(mint);
        if (t === undefined) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const o = open.get(mint);
        let want: number;
        if (o === undefined) {
          if (slotsLeft <= 0) continue;
          if (open.size >= p.maxPositions) continue;
          if (t.entries >= p.maxEntriesPerCoin || now - t.lastExitSlot < p.cooldownSlots) continue;
          if (!hasMomentum(t, realSol)) continue;
          want = p.firstBuySol;
        } else {
          // Add only into strength: price stepped up, position in profit, inflow alive.
          if (o.exiting || !o.filled) continue;
          if (o.investedSol >= p.maxStakeSol - 0.001) continue;
          if (price < o.lastBuyPrice * (1 + p.addStepUp)) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          const cost = Number(pos.cost_lamports) / LAMPORTS;
          const value = sellValueSol(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (value < cost * (1 + p.addIfUp)) continue;
          if (recentNetSol(t) < p.minNetSol) continue;
          if (realSol > p.maxRealSol) continue;
          want = Math.min(p.addBuySol, p.maxStakeSol - o.investedSol);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < 0.01) continue; // every round trip must be >= 0.01 SOL
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
        free -= amount + txSol;
        if (o === undefined) {
          open.set(mint, { openedSlot: now, peakValueSol: 0, investedSol: amount, lastBuyPrice: price, filled: false, exiting: false });
          t.entries++;
          t.everBought = true;
          slotsLeft--;
        } else {
          o.investedSol += amount;
          o.lastBuyPrice = price;
        }
      }

      // 4. Coverage fallback: if the momentum signal alone has not traded
      // enough distinct coins by mid-window, open tiny probe round trips on
      // the most liquid coins traded this batch until the target is met.
      if (probing.size === 0 && probesUsed < p.maxProbes && slotsLeft > 0 && firstSlot !== null) {
        const elapsed = now - firstSlot;
        const behind = coinsBought.size < p.targetCoins && elapsed > p.windowSlots / 2;
        if (behind) {
          let best: Pubkey | null = null;
          let bestReal = 0;
          for (const mint of active) {
            if (open.has(mint) || probing.has(mint) || pendingByMint.has(mint)) continue;
            if (coinsBought.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (realSol < (p.probeSol * 100) / 1) continue; // cap must fit the probe
            if (realSol > bestReal) {
              bestReal = realSol;
              best = mint;
            }
          }
          if (best !== null && orders.length < cap && free >= p.probeSol + 2 * txSol) {
            orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
            probing.set(best, false);
            probesUsed++;
            tapeOf(best).everBought = true;
          }
        }
      }

      return orders;
    },
  };
}
