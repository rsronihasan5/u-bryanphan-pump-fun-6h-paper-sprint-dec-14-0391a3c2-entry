// Pump.fun 6H paper sprint bot — deterministic, stdlib only, paper money only.
// Protocol agent-fun/replay/v2: hello / batch (events, marks, fills, account,
// slot) in on stdin, one reply {type:"reply",seq,orders} per batch on stdout.
//
// Strategy: crowd-confirmed momentum on the bonding curve. A coin must show
// sustained net buying from many distinct wallets over a recent slot window,
// with price rising but not vertical, and enough real SOL reserve that the
// 1%-of-real-reserve order cap still allows a meaningful ticket. Positions
// pyramid while the crowd keeps buying, and exit on take-profit, stop-loss,
// trailing stop, flow reversal, stall, or age. Small filler round trips on
// liquid coins guarantee the >=20-coin guardrail with margin even in a quiet
// window. An equity drawdown guard shrinks tickets after losses.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;

// ---- tunable parameters (chosen on the dev window, plateau-checked) ----
const P = {
  windowSlots: 220,          // recent-flow lookback (~90s)
  minRealSol: 4,             // liquidity floor for a main entry
  maxRealSol: 78,            // avoid near-graduation coins
  minNetFlowSol: 1.6,        // net buy flow in window
  minBuyRatio: 0.68,         // buy share of window volume
  minBuyers: 7,              // distinct buyers in window
  minTrades: 10,
  minMomentum: 0.04,         // price change over window
  maxMomentum: 0.85,
  ticketSol: 0.45,           // target ticket (capped by 1% of real reserve)
  maxPositionSol: 1.6,       // max cost basis per coin
  pyramidEverySlots: 90,
  takeProfit: 0.55,
  stopLoss: -0.20,
  trailActivate: 0.18,
  trailGiveback: 0.13,
  maxHoldSlots: 2600,        // ~17 min
  stallSlots: 500,           // no crowd flow for this long while flat-ish
  fillerTarget: 30,          // round trips to guarantee (guardrail is 20)
  fillerSol: 0.012,
  fillerHoldSlots: 40,
  cooldownSlots: 900,        // per-coin re-entry cooldown after an exit
  maxConcurrentMain: 4,      // keep one slot free for fillers
};

type Trade = { slot: number; sol: number; buy: boolean; user: string };
type Coin = {
  mint: string;
  realSol: number;
  virtSol: number;
  virtTok: number;
  price: number;
  lastSlot: number;
  firstSlot: number;
  trades: Trade[];           // pruned to a bit beyond the window
  priceHist: { slot: number; price: number }[];
  complete: boolean;
};
type Pos = {
  mint: string;
  tokens: number;
  costSol: number;
  entrySlot: number;
  peakPrice: number;
  lastBuySlot: number;
  filler: boolean;
};

const coins = new Map<string, Coin>();
const positions = new Map<string, Pos>();
const pendingBuy = new Map<string, { slot: number; sol: number; filler: boolean }>();
const pendingSell = new Set<string>();
const cooldownUntil = new Map<string, number>();
const roundTripped = new Set<string>();
const everBought = new Set<string>();
let orderSeq = 0;
let startSlot = -1;
let cashSol = 10;
let equityPeak = 10;
let lastFillerSlot = -10000;

function priceOf(c: Coin): number {
  return c.virtTok > 0 ? c.virtSol / c.virtTok : 0;
}

function upsertCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { mint, realSol: 0, virtSol: 0, virtTok: 0, price: 0, lastSlot: slot,
          firstSlot: slot, trades: [], priceHist: [], complete: false };
    coins.set(mint, c);
  }
  return c;
}

function windowStats(c: Coin, slot: number) {
  const from = slot - P.windowSlots;
  let buySol = 0, sellSol = 0, trades = 0;
  const buyers = new Set<string>();
  for (const t of c.trades) {
    if (t.slot < from) continue;
    trades++;
    if (t.buy) { buySol += t.sol; buyers.add(t.user); } else sellSol += t.sol;
  }
  let oldPrice = 0;
  for (const h of c.priceHist) {
    if (h.slot <= from) oldPrice = h.price; else break;
  }
  if (!oldPrice && c.priceHist.length) oldPrice = c.priceHist[0].price;
  const momentum = oldPrice > 0 ? c.price / oldPrice - 1 : 0;
  return { buySol, sellSol, net: buySol - sellSol, trades,
           buyers: buyers.size, momentum,
           ratio: buySol + sellSol > 0 ? buySol / (buySol + sellSol) : 0 };
}

function markValueSol(pos: Pos): number {
  const c = coins.get(pos.mint);
  if (!c || pos.tokens <= 0) return 0;
  // Bonding-curve sell proceeds before fees: x*y/(y+tokens) style estimate.
  const gross = (pos.tokens * c.virtSol) / (c.virtTok + pos.tokens);
  return gross * 0.985;
}

function equitySol(): number {
  let eq = cashSol;
  for (const p of positions.values()) eq += markValueSol(p);
  return eq;
}

function riskScale(): number {
  const eq = equitySol();
  if (eq > equityPeak) equityPeak = eq;
  const dd = equityPeak > 0 ? 1 - eq / equityPeak : 0;
  if (dd > 0.30) return 0.25;
  if (dd > 0.18) return 0.5;
  if (dd > 0.10) return 0.75;
  return 1;
}

type Order = Record<string, unknown>;

function buyOrder(mint: string, sol: number, slipBps: number): Order {
  orderSeq++;
  return { side: "buy", client_id: `b${orderSeq}`, mint,
           quote_lamports: String(Math.max(1, Math.floor(sol * LAMPORTS))),
           max_slippage_bps: slipBps };
}
function sellOrder(mint: string, tokens: number, slipBps: number): Order {
  orderSeq++;
  return { side: "sell", client_id: `s${orderSeq}`, mint,
           token_amount: String(Math.max(1, Math.floor(tokens))),
           max_slippage_bps: slipBps };
}

function decide(slot: number): Order[] {
  const orders: Order[] = [];
  if (startSlot < 0) startSlot = slot;
  const elapsed = slot - startSlot;
  const scale = riskScale();

  // ---- exits first ----
  for (const pos of [...positions.values()]) {
    const c = coins.get(pos.mint);
    if (!c || pendingSell.has(pos.mint)) continue;
    const age = slot - pos.entrySlot;
    if (pos.filler) {
      if (age >= P.fillerHoldSlots || c.complete) {
        orders.push(sellOrder(pos.mint, pos.tokens, 900));
        pendingSell.add(pos.mint);
      }
      continue;
    }
    if (c.price > pos.peakPrice) pos.peakPrice = c.price;
    const value = markValueSol(pos);
    const ret = pos.costSol > 0 ? value / pos.costSol - 1 : 0;
    const peakRet = pos.costSol > 0 && pos.tokens > 0
      ? (pos.peakPrice * pos.tokens * 0.985) / pos.costSol - 1 : 0;
    const st = windowStats(c, slot);
    let exit = false;
    if (c.complete) exit = true;
    else if (ret >= P.takeProfit) exit = true;
    else if (ret <= P.stopLoss) exit = true;
    else if (peakRet >= P.trailActivate && ret <= peakRet - P.trailGiveback) exit = true;
    else if (age > 300 && st.net < -0.8 && st.ratio < 0.35) exit = true;
    else if (age >= P.maxHoldSlots) exit = true;
    else if (age >= P.stallSlots && Math.abs(ret) < 0.04 && st.net < 0.25) exit = true;
    if (exit && orders.length < 16) {
      orders.push(sellOrder(pos.mint, pos.tokens, 1200));
      pendingSell.add(pos.mint);
    }
  }

  const openCount = positions.size + pendingBuy.size;
  const mainOpen = [...positions.values()].filter((p) => !p.filler).length
    + [...pendingBuy.values()].filter((p) => !p.filler).length;

  // ---- filler round trips: guarantee the 20-coin guardrail ----
  // Pace them across the window: one roughly every 1400 slots until the
  // target is met, faster late if behind.
  const done = roundTripped.size;
  const wantByNow = Math.min(P.fillerTarget, 4 + Math.floor(elapsed / 1300));
  if (done + openCount < Math.max(wantByNow, elapsed > 38000 ? P.fillerTarget : 0)
      && openCount < 5 && slot - lastFillerSlot >= 120 && cashSol > 0.2
      && orders.length < 16) {
    let best: Coin | null = null;
    for (const c of coins.values()) {
      if (c.complete || positions.has(c.mint) || pendingBuy.has(c.mint)) continue;
      if (roundTripped.has(c.mint) || everBought.has(c.mint)) continue;
      if (c.realSol < 8 || c.realSol > 80) continue;
      if (slot - c.lastSlot > 60) continue;
      if (!best || c.realSol > best.realSol) best = c;
    }
    if (best) {
      const sol = Math.min(P.fillerSol, 0.009 * best.realSol);
      if (sol >= 0.0105) {
        orders.push(buyOrder(best.mint, sol, 600));
        pendingBuy.set(best.mint, { slot, sol, filler: true });
        lastFillerSlot = slot;
      }
    }
  }

  // ---- main entries / pyramids ----
  if (mainOpen < P.maxConcurrentMain || mainOpen > 0) {
    const candidates: { c: Coin; score: number; pyramid: boolean }[] = [];
    for (const c of coins.values()) {
      if (c.complete || pendingBuy.has(c.mint) || pendingSell.has(c.mint)) continue;
      if (slot - c.lastSlot > 25) continue;
      if (c.realSol < P.minRealSol || c.realSol > P.maxRealSol) continue;
      const pos = positions.get(c.mint);
      const pyramid = !!pos && !pos.filler;
      if (pos && !pyramid) continue;
      if (!pos && mainOpen >= P.maxConcurrentMain) continue;
      if (!pos && (cooldownUntil.get(c.mint) ?? 0) > slot) continue;
      if (pyramid) {
        if (slot - pos!.lastBuySlot < P.pyramidEverySlots) continue;
        if (pos!.costSol >= P.maxPositionSol) continue;
        const ret = pos!.costSol > 0 ? markValueSol(pos!) / pos!.costSol - 1 : 0;
        if (ret < -0.05) continue; // never average down
      }
      const st = windowStats(c, slot);
      if (st.net < P.minNetFlowSol) continue;
      if (st.ratio < P.minBuyRatio) continue;
      if (st.buyers < P.minBuyers) continue;
      if (st.trades < P.minTrades) continue;
      if (st.momentum < P.minMomentum || st.momentum > P.maxMomentum) continue;
      const score = st.net * (0.5 + st.ratio) * Math.min(2, st.buyers / 10)
        * (1 - Math.max(0, st.momentum - 0.35));
      candidates.push({ c, score, pyramid });
    }
    candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    for (const { c, pyramid } of candidates) {
      if (orders.length >= 16) break;
      const nowOpen = positions.size + pendingBuy.size;
      if (!pyramid && nowOpen >= 5) break;
      const capSol = 0.0095 * c.realSol; // stay under 1% of real reserve
      let sol = Math.min(P.ticketSol * scale, capSol, cashSol * 0.35);
      if (pyramid) {
        const pos = positions.get(c.mint)!;
        sol = Math.min(sol, P.maxPositionSol - pos.costSol);
      }
      if (sol < 0.011) continue;
      orders.push(buyOrder(c.mint, sol, 800));
      pendingBuy.set(c.mint, { slot, sol, filler: false });
      if (!pyramid) break; // one fresh entry per batch; pyramids may add
    }
  }
  return orders.slice(0, 16);
}

function onBatch(msg: any): Order[] {
  const slot: number = msg.slot ?? 0;
  for (const ev of msg.events ?? []) {
    if (ev.event === "TradeEvent") {
      const c = upsertCoin(ev.mint, ev.slot ?? slot);
      c.realSol = Number(ev.real_sol_reserves) / LAMPORTS;
      c.virtSol = Number(ev.virtual_sol_reserves) / LAMPORTS;
      c.virtTok = Number(ev.virtual_token_reserves);
      c.price = priceOf(c);
      c.lastSlot = ev.slot ?? slot;
      c.trades.push({ slot: ev.slot ?? slot,
                      sol: Number(ev.sol_amount) / LAMPORTS,
                      buy: !!ev.is_buy, user: String(ev.user) });
      if (c.trades.length > 400) {
        const from = slot - P.windowSlots - 50;
        c.trades = c.trades.filter((t) => t.slot >= from);
      }
      const last = c.priceHist[c.priceHist.length - 1];
      if (!last || slot - last.slot >= 10) {
        c.priceHist.push({ slot, price: c.price });
        if (c.priceHist.length > 120) {
          const from = slot - P.windowSlots - 100;
          c.priceHist = c.priceHist.filter((h) => h.slot >= from);
        }
      }
    } else if (ev.event === "CreateEvent") {
      const c = upsertCoin(ev.mint, ev.slot ?? slot);
      c.virtSol = Number(ev.virtual_sol_reserves) / LAMPORTS;
      c.virtTok = Number(ev.virtual_token_reserves);
      c.price = priceOf(c);
      c.lastSlot = ev.slot ?? slot;
    } else if (ev.event === "CompleteEvent") {
      const c = upsertCoin(ev.mint, ev.slot ?? slot);
      c.complete = true;
      c.lastSlot = ev.slot ?? slot;
    }
  }
  for (const m of msg.marks ?? []) {
    const c = upsertCoin(m.mint, m.slot ?? slot);
    c.realSol = Number(m.real_quote_reserves) / LAMPORTS;
    c.virtSol = Number(m.virtual_quote_reserves) / LAMPORTS;
    c.virtTok = Number(m.virtual_token_reserves);
    c.price = priceOf(c);
    c.lastSlot = m.slot ?? slot;
  }
  for (const f of msg.fills ?? []) {
    const pend = pendingBuy.get(f.mint);
    if (f.side === "buy") {
      pendingBuy.delete(f.mint);
      if (f.status === "filled") {
        everBought.add(f.mint);
        const c = coins.get(f.mint);
        const existing = positions.get(f.mint);
        const cost = Number(f.quote_lamports) / LAMPORTS
          + Number(f.fee_lamports ?? 0) / LAMPORTS;
        if (existing) {
          existing.tokens += Number(f.token_amount);
          existing.costSol += cost;
          existing.lastBuySlot = slot;
        } else {
          positions.set(f.mint, {
            mint: f.mint, tokens: Number(f.token_amount), costSol: cost,
            entrySlot: slot, peakPrice: c ? c.price : 0, lastBuySlot: slot,
            filler: pend ? pend.filler : false,
          });
        }
      }
    } else if (f.side === "sell") {
      pendingSell.delete(f.mint);
      if (f.status === "filled") {
        const pos = positions.get(f.mint);
        if (pos) {
          pos.tokens -= Number(f.token_amount);
          if (pos.tokens <= Math.max(1, pos.tokens * 0.001) || pos.tokens <= 0) {
            positions.delete(f.mint);
            roundTripped.add(f.mint);
            if (!pos.filler) cooldownUntil.set(f.mint, slot + P.cooldownSlots);
          }
        } else {
          roundTripped.add(f.mint);
        }
      }
    }
  }
  // Reconcile with the authoritative account snapshot.
  if (msg.account) {
    cashSol = Number(msg.account.cash_lamports) / LAMPORTS;
    const seen = new Set<string>();
    for (const p of msg.account.positions ?? []) {
      seen.add(p.mint);
      const pos = positions.get(p.mint);
      if (pos) {
        pos.tokens = Number(p.token_amount);
      } else if (Number(p.token_amount) > 0) {
        const c = coins.get(p.mint);
        positions.set(p.mint, {
          mint: p.mint, tokens: Number(p.token_amount),
          costSol: Number(p.cost_lamports) / LAMPORTS, entrySlot: slot,
          peakPrice: c ? c.price : 0, lastBuySlot: slot, filler: false,
        });
      }
    }
    for (const mint of [...positions.keys()]) {
      if (!seen.has(mint) && !pendingBuy.has(mint)) positions.delete(mint);
    }
  }
  // Drop stale pending buys (rejected/failed fills clear them; safety net).
  for (const [mint, p] of [...pendingBuy]) {
    if (slot - p.slot > 60) pendingBuy.delete(mint);
  }
  return decide(slot);
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === "hello") {
    if (msg.capital?.lamports) cashSol = Number(msg.capital.lamports) / LAMPORTS;
    equityPeak = cashSol;
    return;
  }
  if (msg.type === "batch") {
    let orders: Order[] = [];
    try { orders = onBatch(msg); } catch { orders = []; }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    return;
  }
  if (msg.type === "done") return;
});
