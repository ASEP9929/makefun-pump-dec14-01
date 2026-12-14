// Pump.fun 6H paper sprint bot.
// Protocol: agent-fun/replay/v2 NDJSON. The harness sends one hello line,
// then batch lines (each with a slot, events, marks, fills and account),
// then a done line. For every batch we reply with one orders line echoing
// the batch seq. Buys name quote_lamports, sells name token_amount.
//
// Idea v7: v6 reached +0.313 SOL but still only 27 coins; on a fresh
// six-hour final window that breadth could dip under twenty, so the
// entry gate loosens once more to buy guardrail margin.
// Idea v6: v5 nearly doubled PnL to +0.286 SOL at the same 27 coins,
// so impact is not binding yet; raise the size ceiling again.
// Idea v5: v4 met the guardrail (27 coins, +0.147 SOL, win rate 52%).
// The edge per trade looks large next to size, so sizes rise toward the
// 1%-of-reserve cap to test whether impact eats the extra PnL.
// Idea v4: the dev window spans far more slots than the 50000-slot
// end-of-day cutoff assumed, so trading stopped early and breadth
// suffered. End-of-window timing now uses event timestamps (seconds),
// which scale to the six-hour final window, not raw slot counts.
// Idea v3: v2 made +0.047 SOL over fourteen coins, still short of the
// twenty-coin guardrail, and one order was rejected for exceeding the
// 1%-of-real-reserve cap at the minimum size. Loosen further and clamp
// every size under that cap.
// Idea v2: v1 traded only nine coins and lost a little to fees, so the
// entry gate is loosened for breadth (the guardrail needs twenty coins)
// and sizes shrink to cut curve impact; exits also trigger sooner.
// Ride confirmed early momentum, never chase a vertical candle.
// A coin must show real SOL in the curve, many distinct buyers, buy flow
// dominating sell flow over the last few hundred slots, and a price that
// has risen steadily without already collapsing from its local peak.
// Positions are small (the harness caps an order at 1% of real reserves
// anyway), at most five open, each mint traded once so the twenty-coin
// round-trip guardrail is met by breadth. Exits: take profit, stop loss,
// a trailing stop once well in profit, a flow-flip exit, and a time stop.

import { createInterface } from "node:readline";

const SOL = 1_000_000_000;

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface Flow { slot: number; sol: number; buy: boolean; user: string }
interface Coin {
  firstSlot: number; lastSlot: number; price: number; realQuote: number;
  trades: number; buyers: Set<string>; flow: Flow[];
  hist: { slot: number; price: number }[]; complete: boolean;
}
interface Held { tokens: bigint; cost: number; entrySlot: number; peakRatio: number }

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuy = new Map<string, number>();
const pendingSell = new Set<string>();
const traded = new Set<string>();
let cash = 10 * SOL;
let startTs = -1;
let nowTs = -1;
let orderSeq = 0;

function priceOf(vQuote: string, vToken: string): number {
  const q = Number(vQuote), t = Number(vToken);
  return t > 0 ? q / t : 0;
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { firstSlot: slot, lastSlot: slot, price: 0, realQuote: 0, trades: 0,
          buyers: new Set(), flow: [], hist: [], complete: false };
    coins.set(mint, c);
  }
  return c;
}

function notePrice(c: Coin, slot: number, price: number, realQuote: number) {
  if (price > 0) {
    c.price = price;
    const last = c.hist[c.hist.length - 1];
    if (!last || slot - last.slot >= 5) c.hist.push({ slot, price });
    else last.price = price;
    while (c.hist.length > 2 && slot - c.hist[0].slot > 4000) c.hist.shift();
  }
  if (realQuote >= 0) c.realQuote = realQuote;
  c.lastSlot = slot;
}

function flowWindow(c: Coin, slot: number, span: number) {
  let buyVol = 0, sellVol = 0, buys = 0, sells = 0;
  const users = new Set<string>();
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const f = c.flow[i];
    if (slot - f.slot > span) break;
    if (f.buy) { buyVol += f.sol; buys++; users.add(f.user); }
    else { sellVol += f.sol; sells++; }
  }
  return { buyVol, sellVol, buys, sells, users: users.size };
}

function priceAgo(c: Coin, slot: number, span: number): number {
  let p = 0;
  for (const h of c.hist) {
    if (slot - h.slot >= span) p = h.price; else break;
  }
  return p;
}

function recentPeak(c: Coin, slot: number, span: number): number {
  let peak = 0;
  for (const h of c.hist) if (slot - h.slot <= span && h.price > peak) peak = h.price;
  return peak;
}

function entryScore(c: Coin, slot: number): number {
  if (c.complete || c.price <= 0) return -1;
  const age = slot - c.firstSlot;
  if (age < 10 || age > 20000) return -1;
  if (c.realQuote < 1.2 * SOL || c.realQuote > 70 * SOL) return -1;
  if (c.trades < 8 || c.buyers.size < 4) return -1;
  const f = flowWindow(c, slot, 200);
  if (f.buyVol < 0.15 * SOL || f.buyVol < 1.3 * f.sellVol) return -1;
  if (f.users < 3 || f.buys < 3) return -1;
  const old = priceAgo(c, slot, 200);
  if (old <= 0) return -1;
  const momentum = c.price / old;
  if (momentum < 1.03 || momentum > 3.5) return -1;
  const peak = recentPeak(c, slot, 600);
  if (peak > 0 && c.price < peak * 0.85) return -1;
  const flowRatio = f.buyVol / (f.sellVol + 0.05 * SOL);
  return Math.log(momentum) * 2 + Math.log(flowRatio) + Math.min(f.users, 30) / 30;
}

function decide(slot: number, touched: Set<string>): Order[] {
  const orders: Order[] = [];
  if (startTs < 0 && nowTs > 0) startTs = nowTs;
  const elapsedSec = startTs > 0 && nowTs > 0 ? nowTs - startTs : 0;
  const lateDay = elapsedSec > 5.8 * 3600;

  for (const [mint, h] of held) {
    if (pendingSell.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.price <= 0 || h.cost <= 0) continue;
    const value = c.price * Number(h.tokens);
    const ratio = value / h.cost;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const heldSlots = slot - h.entrySlot;
    const f = flowWindow(c, slot, 200);
    const flowFlip = heldSlots > 100 && f.sellVol > 3 * f.buyVol && f.sellVol > 0.3 * SOL && ratio < 1.05;
    const exit =
      lateDay ||
      ratio >= 1.35 ||
      ratio <= 0.85 ||
      (h.peakRatio >= 1.18 && ratio <= h.peakRatio * 0.88) ||
      heldSlots > 1200 ||
      flowFlip;
    if (exit && h.tokens > 0n) {
      orders.push({ side: "sell", client_id: `s${orderSeq++}`, mint,
                    token_amount: h.tokens.toString(), max_slippage_bps: 800 });
      pendingSell.add(mint);
    }
  }

  if (!lateDay && elapsedSec < 5.5 * 3600) {
    const room = 5 - held.size - pendingBuy.size;
    if (room > 0) {
      const candidates: { mint: string; score: number; c: Coin }[] = [];
      for (const mint of touched) {
        if (held.has(mint) || pendingBuy.has(mint) || traded.has(mint)) continue;
        const c = coins.get(mint);
        if (!c) continue;
        const score = entryScore(c, slot);
        if (score > 0) candidates.push({ mint, score, c });
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const cand of candidates.slice(0, room)) {
        const size = Math.min(0.4 * SOL, Math.max(0.02 * SOL, cand.c.realQuote * 0.0095), cand.c.realQuote * 0.0095);
        if (size < 0.015 * SOL || size > cash * 0.5) continue;
        orders.push({ side: "buy", client_id: `b${orderSeq++}`, mint: cand.mint,
                      quote_lamports: String(Math.floor(size)), max_slippage_bps: 500 });
        pendingBuy.set(cand.mint, slot);
        traded.add(cand.mint);
        cash -= size;
      }
    }
  }
  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "hello") {
    if (msg.capital?.lamports) cash = Number(msg.capital.lamports);
    return;
  }
  if (msg.type === "done") return;
  if (msg.type !== "batch") return;
  const slot: number = msg.slot ?? 0;
  const touched = new Set<string>();

  for (const ev of msg.events ?? []) {
    const ts = Number(ev.block_time ?? ev.timestamp ?? 0);
    if (ts > nowTs) nowTs = ts;
    if (!ev.mint) continue;
    const c = coinFor(ev.mint, slot);
    touched.add(ev.mint);
    if (ev.event === "TradeEvent") {
      c.trades++;
      const sol = Number(ev.quote_amount ?? ev.sol_amount ?? 0);
      c.flow.push({ slot, sol, buy: !!ev.is_buy, user: ev.user ?? "" });
      while (c.flow.length > 2 && slot - c.flow[0].slot > 4000) c.flow.shift();
      if (ev.is_buy && ev.user) c.buyers.add(ev.user);
      notePrice(c, slot,
        priceOf(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves,
                ev.virtual_token_reserves),
        Number(ev.real_quote_reserves ?? ev.real_sol_reserves ?? -1));
    } else if (ev.event === "CreateEvent") {
      c.firstSlot = slot;
      notePrice(c, slot,
        priceOf(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves,
                ev.virtual_token_reserves), 0);
    } else if (ev.event === "CompleteEvent") {
      c.complete = true;
    }
  }
  for (const mark of msg.marks ?? []) {
    const c = coinFor(mark.mint, slot);
    notePrice(c, slot, priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves),
              Number(mark.real_quote_reserves ?? -1));
  }
  for (const fill of msg.fills ?? []) {
    if (fill.side === "buy") pendingBuy.delete(fill.mint);
    if (fill.side === "sell") pendingSell.delete(fill.mint);
  }
  if (msg.account) {
    cash = Number(msg.account.cash_lamports ?? cash);
    const seen = new Set<string>();
    for (const pos of msg.account.positions ?? []) {
      seen.add(pos.mint);
      const prev = held.get(pos.mint);
      held.set(pos.mint, {
        tokens: BigInt(pos.token_amount),
        cost: Number(pos.cost_lamports),
        entrySlot: prev?.entrySlot ?? slot,
        peakRatio: prev?.peakRatio ?? 1,
      });
    }
    for (const mint of [...held.keys()]) if (!seen.has(mint)) held.delete(mint);
  }
  // Drop stale coins we neither hold nor may still enter.
  if (coins.size > 4000) {
    for (const [mint, c] of coins) {
      if (!held.has(mint) && slot - c.lastSlot > 8000) coins.delete(mint);
    }
  }
  const orders = decide(slot, touched);
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
});
