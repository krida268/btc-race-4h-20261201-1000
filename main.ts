// Capitulation Ladder — a bars-replay/v1 bot for the BTC 1-minute scalp race.
//
// Strategy (written from scratch for this bounty):
//   Core engine — capitulation accumulation. When the trailing 90-bar return
//   falls below -90 bps the bot buys a first tranche worth 45% of equity,
//   then ladders in further tranches each time price slips another 12 bps
//   below the previous buy (up to 5 tranches). Profits are taken in stages:
//   sell 40% at +55 bps over average cost, half of the rest at +95 bps, and
//   let the remainder ride a 36 bps trailing stop (armed once price is
//   +20 bps over cost). A hard stop at -60 bps and a 220-bar time stop cap
//   the downside of any single cycle.
//   Scalp overlay — $110 mean-reversion clips (buy when price is 15 bps
//   below its 20-bar mean in a quiet, rising tape; exit at the mean, +24
//   bps, -15 bps, or after 16 bars). The race requires at least 20 filled
//   trades, so a pacing controller loosens the scalp entry as the trade
//   count falls behind schedule, and as a last resort fires small
//   heartbeat round trips. Drawdown stays far below the 25% guardrail:
//   one core cycle risks about 0.6% of equity.
//
// The bot is deterministic: it reads only hello/batch data, keeps its own
// close history, and never touches the clock, the environment or
// Math.random. Orders decided on one bar fill at the next bar's open, so
// every decision below uses closes up to and including the current batch.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// --- core capitulation ladder parameters (bps unless noted) ---
const CORE_R = 90; // trailing-return lookback in bars
const CORE_ENTRY_BPS = 90; // enter when the R-bar return is below -90 bps
const CORE_MIN_BARS = 47; // history needed before the first core entry
const TRANCHE_FRAC = 0.45; // each tranche is 45% of equity
const MAX_TRANCHES = 5;
const ADD_GAP_BARS = 7; // minimum bars between tranches
const ADD_STEP_BPS = 12; // add when price is 12 bps below the last buy
const ADD_STEP_LOOSE_BPS = 8; // tighter step while behind on trade count
const ADD_LOOSE_USD = 115; // clip size for pacing adds
const TP1_BPS = 55;
const TP1_FRAC = 0.4;
const TP2_BPS = 95;
const TP2_FRAC = 0.5;
const TRAIL_BPS = 36;
const TRAIL_ARM_BPS = 20;
const STOP_BPS = 60;
const MAX_HOLD_BARS = 220;

// --- scalp overlay parameters ---
const SCALP_USD = 110;
const SCALP_ENTRY_STRICT_BPS = 15; // deviation below SMA20 to enter
const SCALP_ENTRY_LOOSE_BPS = 9;
const SCALP_ENTRY_HEART_BPS = 5;
const SCALP_VOL_MAX_BPS = 6; // mean |1-bar return| ceiling for strict entries
const SCALP_EXIT_DEV_BPS = -3; // exit once deviation recovers above -3 bps
const SCALP_TP_BPS = 24;
const SCALP_SL_BPS = 15;
const SCALP_MAX_HOLD = 16;
const SCALP_MIN_BARS = 22;

// --- pacing: target 22 orders, reached linearly over ~200 bars ---
const PACE_TARGET = 22;
const PACE_DIV = 10;
const HEARTBEAT_IDLE_BARS = 15;

const BUY_SLIP_BPS = 300;
const PARTIAL_SLIP_BPS = 400;
const EXIT_SLIP_BPS = 500;

let symbol = '';
let quoteScale = 5;
let priceScale = 5;
let qtyScale = 8;
const closes: number[] = [];

let coreActive = false;
let tranches = 0;
let lastBuyBar = -99;
let lastBuyPx = 0;
let peakSince = 0;
let entryBar = -1;
let didTp1 = false;
let didTp2 = false;
let scalpEntryBar = -1;
let ordersSent = 0;
let lastOrderBar = -99;

function sma(values: number[], end: number, n: number): number | null {
  if (end < n - 1) return null;
  let s = 0;
  for (let j = end - n + 1; j <= end; j++) s += values[j]!;
  return s / n;
}

function emaAt(values: number[], end: number, n: number): number {
  const k = 2 / (n + 1);
  let e = values[0]!;
  for (let j = 1; j <= end; j++) e = values[j]! * k + e * (1 - k);
  return e;
}

await runBars({
  onHello(state: BarsState) {
    const first = state.hello.symbols[0]!;
    symbol = first.symbol;
    priceScale = first.price_scale;
    qtyScale = first.qty_scale;
    quoteScale = state.hello.capital.quote_scale;
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (!bar) return [];
    const close = Number(BigInt(bar.c)) / 10 ** priceScale;
    closes.push(close);
    if (state.warmingUp) return [];

    const k = batch.seq - state.warmupBars; // scored bar index
    const i = closes.length - 1;
    if (i < SCALP_MIN_BARS) return [];

    const cashUsd = Number(state.cash) / 10 ** quoteScale;
    const equityUsd = Number(state.equity) / 10 ** quoteScale;
    const pos = state.positions.get(symbol);
    const qty = pos?.qty ?? 0n;
    const cost = pos?.cost ?? 0n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    if (qty > 0n && close > peakSince) peakSince = close;

    const lookback = Math.min(CORE_R, i);
    const trailRetBps = (close / closes[i - lookback]! - 1) * 10_000;
    const entryThrBps = CORE_ENTRY_BPS * Math.sqrt(lookback / CORE_R);
    const mean20 = sma(closes, i, 20);
    const dev20Bps = mean20 === null ? 0 : (close / mean20 - 1) * 10_000;
    let volBps = 0;
    for (let j = i - 9; j <= i; j++) volBps += Math.abs(Math.log(closes[j]! / closes[j - 1]!)) * 10_000;
    volBps /= 10;

    const target = Math.min(PACE_TARGET, 2 + Math.floor(k / PACE_DIV));
    const deficit = target - ordersSent;

    const send = (order: OrderInput): OrderInput[] => {
      ordersSent++;
      lastOrderBar = k;
      return [order];
    };
    const buyUsd = (usd: number): OrderInput[] => {
      const room = state.weightRoom(symbol);
      let units = BigInt(Math.floor(usd * 10 ** quoteScale));
      if (units > room) units = room;
      if (units < minNotional) return [];
      return send({ side: 'buy', symbol, notional_quote_units: units, max_slippage_bps: BUY_SLIP_BPS });
    };
    // Sizing only: the quote units a buy of `usd` would actually send, or
    // null when the weight cap / minimum notional would refuse it. State
    // transitions below happen only when an order really goes out.
    const buyUnits = (usd: number): bigint | null => {
      const room = state.weightRoom(symbol);
      let units = BigInt(Math.floor(usd * 10 ** quoteScale));
      if (units > room) units = room;
      return units >= minNotional ? units : null;
    };
    const sellQty = (q: bigint, slip: number): OrderInput[] => {
      if (q <= 0n) return [];
      return send({ side: 'sell', symbol, qty: q, max_slippage_bps: slip });
    };
    const unrealBps = (): number => {
      if (qty === 0n || cost === 0n) return 0;
      const value = state.value(symbol, qty);
      return (Number(value) / Number(cost) - 1) * 10_000;
    };

    // --- core cycle management ---
    if (coreActive && qty > 0n) {
      const unrl = unrealBps();
      const avgPx = (Number(cost) / 10 ** quoteScale) / (Number(qty) / 10 ** qtyScale);
      const trailHit = peakSince > avgPx * (1 + TRAIL_ARM_BPS / 10_000) && close <= peakSince * (1 - TRAIL_BPS / 10_000);
      if (unrl <= -STOP_BPS || k - entryBar >= MAX_HOLD_BARS || trailHit) {
        coreActive = false;
        tranches = 0;
        didTp1 = false;
        didTp2 = false;
        return sellQty(qty, EXIT_SLIP_BPS);
      }
      if (!didTp1 && unrl >= TP1_BPS) {
        didTp1 = true;
        const q = (qty * BigInt(Math.round(TP1_FRAC * 1000))) / 1000n;
        if (state.value(symbol, q) >= minNotional) return sellQty(q, PARTIAL_SLIP_BPS);
      }
      if (!didTp2 && unrl >= TP2_BPS) {
        didTp2 = true;
        const q = (qty * BigInt(Math.round(TP2_FRAC * 1000))) / 1000n;
        if (state.value(symbol, q) >= minNotional) return sellQty(q, PARTIAL_SLIP_BPS);
      }
      const addStep = deficit >= 2 ? ADD_STEP_LOOSE_BPS : ADD_STEP_BPS;
      const addUsd = deficit >= 2 ? ADD_LOOSE_USD : TRANCHE_FRAC * equityUsd;
      if (tranches < MAX_TRANCHES && k - lastBuyBar >= ADD_GAP_BARS && (close / lastBuyPx - 1) * 10_000 < -addStep && cashUsd >= 100) {
        const usd = Math.min(cashUsd, addUsd);
        if (usd >= 100 && buyUnits(usd) !== null) {
          tranches++;
          lastBuyBar = k;
          lastBuyPx = close;
          return buyUsd(usd);
        }
      }
      return [];
    }

    // --- core entry on capitulation ---
    if (i >= CORE_MIN_BARS && trailRetBps < -entryThrBps && cashUsd >= 100) {
      const usd = Math.min(cashUsd, TRANCHE_FRAC * equityUsd);
      if (usd >= 100 && buyUnits(usd) !== null) {
        coreActive = true;
        tranches = 1;
        lastBuyBar = k;
        lastBuyPx = close;
        peakSince = close;
        entryBar = k;
        didTp1 = false;
        didTp2 = false;
        return buyUsd(usd);
      }
    }

    // --- scalp position management ---
    if (qty > 0n) {
      const unrl = unrealBps();
      if (unrl >= SCALP_TP_BPS || unrl <= -SCALP_SL_BPS || dev20Bps > SCALP_EXIT_DEV_BPS || k - scalpEntryBar >= SCALP_MAX_HOLD) {
        return sellQty(qty, PARTIAL_SLIP_BPS);
      }
      return [];
    }

    // --- scalp entries, loosened by the pacing deficit ---
    let entryDev = SCALP_ENTRY_STRICT_BPS;
    let volMax = SCALP_VOL_MAX_BPS;
    let trendNeed = true;
    if (deficit >= 3) {
      entryDev = SCALP_ENTRY_HEART_BPS;
      volMax = Number.POSITIVE_INFINITY;
      trendNeed = false;
    } else if (deficit >= 1) {
      entryDev = SCALP_ENTRY_LOOSE_BPS;
      volMax = Number.POSITIVE_INFINITY;
      trendNeed = false;
    }
    const trendOk = !trendNeed || emaAt(closes, i, 15) > emaAt(closes, i, 45);
    if (dev20Bps < -entryDev && volBps <= volMax && trendOk && cashUsd >= SCALP_USD && buyUnits(SCALP_USD) !== null) {
      scalpEntryBar = k;
      return buyUsd(SCALP_USD);
    }
    if (deficit >= 3 && k - lastOrderBar >= HEARTBEAT_IDLE_BARS && cashUsd >= SCALP_USD && buyUnits(SCALP_USD) !== null) {
      scalpEntryBar = k;
      return buyUsd(SCALP_USD);
    }
    return [];
  },
});
