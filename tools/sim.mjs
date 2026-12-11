// Local replay simulator for pump-fun-6h (NOT the makefun CLI, NOT the
// grader): feeds the kit's dev dataset through main.ts over the
// agent-fun/replay/v2 stdin/stdout protocol and simulates fills with the
// bonding-curve constant-product math, the competition's fees, 2-slot
// latency, the 1%-of-real-reserve buy cap and the 5-position cap.
//
// Usage: node tools/sim.mjs [part-glob...]
// Defaults to the kit dev dataset under ~/workspace/makefun/pump-kit-tmp.
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const LAMPORTS = 1e9;
const CAPITAL = 10_000_000_000n;
const TX_FEE = 105000n; // base 5000 + priority 100000
const FEE_BPS = 125; // protocol 95 + creator 30 fallback
const MAX_POSITIONS = 5;
const MAX_ORDER_BPS = 100; // 1% of real reserve
const LATENCY = 2;

const kitDir = path.join(process.env.HOME, 'workspace/makefun/pump-kit-tmp/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81-kit');
const repoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const parts = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['part-00000.ndjson.gz', 'part-00001.ndjson.gz', 'part-00002.ndjson.gz'].map((f) => path.join(kitDir, 'dataset/events', f));

// ---- load events, grouped by slot ----
const bySlot = new Map();
async function load(part) {
  const rl = createInterface({ input: createReadStream(part).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (!bySlot.has(e.slot)) bySlot.set(e.slot, []);
    bySlot.get(e.slot).push(e);
  }
}
for (const p of parts) await load(p);
const slots = [...bySlot.keys()].sort((a, b) => a - b);
console.error(`loaded ${slots.length} event slots`);

// ---- market state ----
const curves = new Map(); // mint -> {vq, vt, rq, rt, complete}
const curveOf = (m) => {
  let c = curves.get(m);
  if (!c) { c = { vq: 0n, vt: 0n, rq: 0n, rt: 0n, complete: false }; curves.set(m, c); }
  return c;
};
let cash = CAPITAL;
const positions = new Map(); // mint -> {tokens: bigint, cost: bigint}
let pending = []; // {order, decidedSlot, snap:{vq, vt, rq}}
let fillNo = 0;
const stats = { buys: 0, sells: 0, rejected: 0, failed: 0, closes: 0 };
const coinPnl = new Map(); // mint -> {buySol, sellSol, buys}
const roundTrips = new Set();
const fillsPerCoin = new Map();

function sellQuote(tokens, c) {
  if (tokens <= 0n || c.vq <= 0n || c.vt <= 0n) return 0n;
  const gross = (tokens * c.vq) / (c.vt + tokens);
  const net = (gross * BigInt(10000 - FEE_BPS)) / 10000n;
  return net > TX_FEE ? net - TX_FEE : 0n;
}
function recordCoin(mint, buySol, sellSol) {
  let r = coinPnl.get(mint);
  if (!r) { r = { buy: 0, sell: 0 }; coinPnl.set(mint, r); }
  r.buy += buySol; r.sell += sellSol;
}

function resolvePending(slot, fills) {
  const still = [];
  for (const po of pending) {
    if (po.decidedSlot + LATENCY > slot) { still.push(po); continue; }
    const o = po.order;
    const c = curves.get(o.mint);
    fillNo++;
    const failedTx = fillNo % 50 === 0; // deterministic 2% failure stand-in
    const base = { client_id: o.client_id, mint: o.mint, side: o.side, decided_slot: po.decidedSlot, slot, fee_lamports: '0', tx_fee_lamports: TX_FEE.toString(), fee_fallback: true };
    if (failedTx) {
      cash -= TX_FEE;
      fills.push({ ...base, status: 'failed', reason: null, quote_lamports: '0', token_amount: '0' });
      stats.failed++;
      continue;
    }
    if (!c || c.complete) {
      fills.push({ ...base, status: 'rejected', reason: 'token_complete', quote_lamports: '0', token_amount: '0' });
      stats.rejected++;
      continue;
    }
    if (o.side === 'buy') {
      const q = BigInt(o.quote_lamports);
      const cap = (po.snap.rq * BigInt(MAX_ORDER_BPS)) / 10000n;
      const held = new Set(positions.keys());
      for (const p2 of pending) if (p2.order.side === 'buy') held.add(p2.order.mint);
      let reason = null;
      if (q > cap) reason = 'max_order_size';
      else if (held.size >= MAX_POSITIONS && !positions.has(o.mint)) reason = 'max_open_positions';
      else if (cash < q + TX_FEE) reason = 'insufficient_cash';
      if (reason) {
        fills.push({ ...base, status: 'rejected', reason, quote_lamports: '0', token_amount: '0' });
        stats.rejected++;
        continue;
      }
      const eff = (q * BigInt(10000 - FEE_BPS)) / 10000n;
      const tokens = (eff * po.snap.vt) / (po.snap.vq + eff);
      // slippage vs decision-time reserves
      const expected = (eff * po.snap.vt) / (po.snap.vq + eff);
      const actual = (eff * c.vt) / (c.vq + eff);
      if (expected > 0n && actual < (expected * BigInt(10000 - o.max_slippage_bps)) / 10000n) {
        fills.push({ ...base, status: 'rejected', reason: 'max_slippage', quote_lamports: '0', token_amount: '0' });
        stats.rejected++;
        continue;
      }
      // execute at current reserves
      const tok = (eff * c.vt) / (c.vq + eff);
      c.vq += eff; c.vt -= tok; c.rq += q; c.rt -= tok;
      cash -= q + TX_FEE;
      const pos = positions.get(o.mint) ?? { tokens: 0n, cost: 0n };
      pos.tokens += tok; pos.cost += q + TX_FEE;
      positions.set(o.mint, pos);
      recordCoin(o.mint, Number(q) / LAMPORTS, 0);
      if (q >= 10_000_000n) roundTrips.add(o.mint);
      fillsPerCoin.set(o.mint, (fillsPerCoin.get(o.mint) ?? 0) + 1);
      fills.push({ ...base, status: 'filled', reason: null, quote_lamports: q.toString(), token_amount: tok.toString(), fee_lamports: (q - eff).toString() });
      stats.buys++;
    } else {
      const pos = positions.get(o.mint);
      const tok = BigInt(o.token_amount);
      if (!pos || pos.tokens < tok) {
        fills.push({ ...base, status: 'rejected', reason: 'insufficient_tokens', quote_lamports: '0', token_amount: '0' });
        stats.rejected++;
        continue;
      }
      const quote = sellQuote(tok, c);
      c.vq -= (tok * c.vq) / (c.vt + tok); c.vt += tok; c.rq -= quote + TX_FEE > 0n ? quote : 0n; c.rt += tok;
      cash += quote;
      pos.tokens -= tok;
      if (pos.tokens === 0n) positions.delete(o.mint);
      recordCoin(o.mint, 0, Number(quote) / LAMPORTS);
      fillsPerCoin.set(o.mint, (fillsPerCoin.get(o.mint) ?? 0) + 1);
      fills.push({ ...base, status: 'filled', reason: null, quote_lamports: quote.toString(), token_amount: tok.toString(), fee_lamports: '0' });
      stats.sells++;
    }
  }
  pending = still;
}

function applyEvents(events) {
  const completed = [];
  for (const e of events) {
    const c = curveOf(e.mint);
    if (e.event === 'CreateEvent') {
      c.vq = BigInt(e.virtual_quote_reserves); c.vt = BigInt(e.virtual_token_reserves);
      c.rq = 0n; c.rt = BigInt(e.real_token_reserves);
    } else if (e.event === 'TradeEvent') {
      c.vq = BigInt(e.virtual_quote_reserves); c.vt = BigInt(e.virtual_token_reserves);
      c.rq = BigInt(e.real_quote_reserves); c.rt = BigInt(e.real_token_reserves);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
      completed.push(e.mint);
    }
  }
  return completed;
}

function closePosition(mint, clientId, fills, slot) {
  const pos = positions.get(mint);
  if (!pos) return;
  const c = curves.get(mint);
  const quote = sellQuote(pos.tokens, c);
  cash += quote;
  recordCoin(mint, 0, Number(quote) / LAMPORTS);
  fillsPerCoin.set(mint, (fillsPerCoin.get(mint) ?? 0) + 1);
  fills.push({ client_id: clientId, mint, side: 'sell', status: 'filled', reason: null, decided_slot: slot, slot, quote_lamports: quote.toString(), token_amount: pos.tokens.toString(), fee_lamports: '0', tx_fee_lamports: TX_FEE.toString(), fee_fallback: true });
  positions.delete(mint);
  stats.closes++;
}

function equity() {
  let e = Number(cash) / LAMPORTS;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    e += Number(sellQuote(pos.tokens, c)) / LAMPORTS;
  }
  return e;
}

// ---- bot process ----
const bot = spawn('node', ['main.ts'], { cwd: repoDir, stdio: ['pipe', 'pipe', 'inherit'] });
const botLines = createInterface({ input: bot.stdout, crlfDelay: Infinity });
const replyQueue = [];
let replyWaiter = null;
botLines.on('line', (line) => {
  if (replyWaiter) { const w = replyWaiter; replyWaiter = null; w(line); }
  else replyQueue.push(line);
});
function nextReply() {
  if (replyQueue.length) return Promise.resolve(replyQueue.shift());
  return new Promise((res) => { replyWaiter = res; });
}
bot.on('exit', (code) => { if (code !== 0 && code !== null) console.error(`bot exited ${code}`); });

const hello = {
  type: 'hello', protocol: 'agent-fun/replay/v2', seed: '12345',
  universe: { program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', quote: 'SOL', mayhem: 'excluded', exclude_cashback: true, sample: { hash: 'sha256', modulus: 16, residue: 15 } },
  capital: { lamports: CAPITAL.toString() },
  caps: { max_open_positions: MAX_POSITIONS, max_order_bps_of_real_reserve: MAX_ORDER_BPS, max_orders_per_batch: 16, shorts: false, leverage: false },
  latency_slots: LATENCY,
  fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
};
bot.stdin.write(JSON.stringify(hello) + '\n');

let peak = 10, maxDd = 0, seq = 0;
const t0 = Date.now();
const simHours = Number(process.env.SIM_HOURS ?? 0);
const skipHours = Number(process.env.SIM_SKIP_HOURS ?? 0);
let tMin = null;
for (const slot of slots) {
  const events = bySlot.get(slot);
  const batchTime = Number(events[0].timestamp ?? 0);
  if (tMin === null && batchTime > 0) tMin = batchTime;
  if (tMin !== null && batchTime > 0 && batchTime < tMin + skipHours * 3600) continue;
  if (simHours > 0 && tMin !== null && batchTime > 0 && batchTime > tMin + (skipHours + simHours) * 3600) break;
  const fills = [];
  resolvePending(slot, fills);
  const completed = applyEvents(events);
  // harness closes completed curves (reported in the NEXT batch's fills in
  // the real harness; here we fold them into this batch for simplicity)
  for (const m of completed) closePosition(m, `_complete_${seq}`, fills, slot);
  const account = {
    cash_lamports: cash.toString(),
    positions: [...positions.entries()].map(([mint, p]) => ({ mint, token_amount: p.tokens.toString(), cost_lamports: p.cost.toString() })),
  };
  const marks = events.filter((e) => curves.has(e.mint)).map((e) => {
    const c = curves.get(e.mint);
    return { mint: e.mint, slot, virtual_token_reserves: c.vt.toString(), virtual_quote_reserves: c.vq.toString(), real_token_reserves: c.rt.toString(), real_quote_reserves: c.rq.toString() };
  });
  const batch = {
    type: 'batch', seq: seq++, slot,
    events: events.map((e, i) => ({ ...e, slot, signature: 'sim', block_time: e.timestamp ? Number(e.timestamp) : null, chain_seq: i })),
    marks, fills, account,
  };
  bot.stdin.write(JSON.stringify(batch) + '\n');
  const line = await nextReply();
  const reply = JSON.parse(line);
  if (reply.seq !== batch.seq) throw new Error(`seq mismatch ${reply.seq} != ${batch.seq}`);
  for (const o of reply.orders ?? []) {
    const c = curves.get(o.mint);
    pending.push({ order: o, decidedSlot: slot, snap: c ? { vq: c.vq, vt: c.vt, rq: c.rq } : { vq: 0n, vt: 0n, rq: 0n } });
  }
  const eq = equity();
  if (eq > peak) peak = eq;
  maxDd = Math.max(maxDd, (peak - eq) / peak);
}
// flatten at the end
for (const mint of [...positions.keys()]) closePosition(mint, '_flatten_0', [], slots[slots.length - 1]);
bot.stdin.write(JSON.stringify({ type: 'done', seq, reason: 'end_of_data', account: { cash_lamports: cash.toString(), positions: [] } }) + '\n');
bot.stdin.end();
await new Promise((res) => bot.on('exit', res));

const pnl = Number(cash - CAPITAL) / LAMPORTS;
const perCoin = [...coinPnl.entries()].map(([m, r]) => ({ m, pnl: r.sell - r.buy, buy: r.buy })).sort((a, b) => b.pnl - a.pnl);
const winners = perCoin.filter((c) => c.pnl > 0).length;
const winSum = perCoin.filter((c) => c.pnl > 0).reduce((s, c) => s + c.pnl, 0);
const lossSum = perCoin.filter((c) => c.pnl <= 0).reduce((s, c) => s + c.pnl, 0);
console.log(JSON.stringify({
  net_pnl_sol: +pnl.toFixed(4),
  return_pct: +(pnl / 10 * 100).toFixed(2),
  max_drawdown_pct: +(maxDd * 100).toFixed(2),
  fills: stats,
  distinct_mints_bought: coinPnl.size,
  round_trips_ge_0_01_sol: roundTrips.size,
  winning_coins: winners,
  losing_coins: perCoin.length - winners,
  win_sum_sol: +winSum.toFixed(4),
  loss_sum_sol: +lossSum.toFixed(4),
  avg_win_sol: winners ? +(winSum / winners).toFixed(4) : 0,
  avg_loss_sol: perCoin.length - winners ? +(lossSum / (perCoin.length - winners)).toFixed(4) : 0,
  top_coins: perCoin.slice(0, 5).map((c) => ({ mint: c.m.slice(0, 8), pnl: +c.pnl.toFixed(4) })),
  worst_coins: perCoin.slice(-3).map((c) => ({ mint: c.m.slice(0, 8), pnl: +c.pnl.toFixed(4) })),
  pnl_without_top3: +(pnl - perCoin.slice(0, 3).reduce((s, c) => s + Math.max(0, c.pnl), 0)).toFixed(4),
  batches: seq,
  seconds: +((Date.now() - t0) / 1000).toFixed(1),
}, null, 2));
