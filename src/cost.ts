// What a swap cost: the market value of what the wallet gave, minus the market value of what it got,
// both measured in the reference pool's own price just before the swap.

import type { Swap } from "./swaps.ts";

export interface Reference {
  pool: string; // pool address
  poolName: string;
  dex: string;
  priced: string; // mint whose price the candle gives
  unit: string; // mint the price is quoted in
  pricedSymbol: string;
  unitSymbol: string;
  candleTime: number;
  price: number; // units of `unit` per one `priced`
  noisePct: number; // high-to-low range of the minute before the swap, as % of price
}

export type Verdict = "worse" | "fair" | "better" | "noisy" | "excluded";

export interface SwapCost {
  signature: string;
  timestamp: number;
  route: string;
  gave: Swap["gave"];
  got: Swap["got"];
  ref: Reference | null;
  expectedGot: number | null; // what the market price says you should have got
  costPct: number | null; // share of what you gave lost to price, route and app fees
  costUnit: number | null; // the same, in the `ref.unit` token
  appFee: Swap["appFee"];
  appFeeUnit: number | null; // the part of the cost paid on the side as an app fee, in `ref.unit`
  appFeeUsd: number | null;
  networkFeeSol: number;
  tipSol: number;
  gaveUsd: number | null; // market value of what you gave
  costUsd: number | null; // price, route and app costs in dollars
  feesUsd: number | null; // network fee and tips in dollars
  verdict: Verdict;
  note?: string;
}

// A cost within ±0.1% is a fair fill.
const FAIR_BAND_PCT = 0.1;
// Below $1 the refundable rent and rounding of a swap can outweigh its price cost, so it isn't judged.
export const MIN_SWAP_USD = 1;
// A fill this far from the market isn't an ordinary swap (a limit order filled by someone else,
// a transfer bundled in, a spoofed pool): it is shown but left out of totals.
const IMPLAUSIBLE_PCT = 50;

export function costOf(swap: Swap, ref: Reference | null): SwapCost {
  const base = {
    signature: swap.signature,
    timestamp: swap.timestamp,
    route: swap.route,
    gave: swap.gave,
    got: swap.got,
    ref,
    networkFeeSol: swap.networkFeeSol,
    tipSol: swap.tipSol,
    gaveUsd: null,
    costUsd: null,
    feesUsd: null,
    appFee: swap.appFee,
    appFeeUnit: null,
    appFeeUsd: null,
  };
  if (!ref) return { ...base, expectedGot: null, costPct: null, costUnit: null, verdict: "excluded", note: "No market price for this pair at that minute" };

  // Value both sides in `ref.unit`.
  let gaveValue: number;
  let gotValue: number;
  let expectedGot: number;
  if (swap.gave.mint === ref.priced && swap.got.mint === ref.unit) {
    gaveValue = swap.gave.amount * ref.price;
    gotValue = swap.got.amount;
    expectedGot = gaveValue;
  } else if (swap.got.mint === ref.priced && swap.gave.mint === ref.unit) {
    gaveValue = swap.gave.amount;
    gotValue = swap.got.amount * ref.price;
    expectedGot = swap.gave.amount / ref.price;
  } else {
    return { ...base, expectedGot: null, costPct: null, costUnit: null, verdict: "excluded", note: "The reference pool doesn't trade this pair" };
  }

  const costUnit = gaveValue - gotValue;
  const appFeeUnit = swap.appFee ? (swap.gave.mint === ref.unit ? swap.appFee.amount : swap.appFee.amount * ref.price) : null;
  const costPct = gaveValue > 0 ? (costUnit / gaveValue) * 100 : 0;
  let verdict: Verdict;
  let note: string | undefined;
  if (Math.abs(costPct) > IMPLAUSIBLE_PCT) {
    verdict = "excluded";
    note = "The two sides differ by more than half, so this is probably not a plain swap";
  } else if (Math.abs(costPct) < ref.noisePct) verdict = "noisy";
  else if (costPct > FAIR_BAND_PCT) verdict = "worse";
  else if (costPct < -FAIR_BAND_PCT) verdict = "better";
  else verdict = "fair";
  return { ...base, expectedGot, costPct, costUnit, appFeeUnit, verdict, note };
}

export type UsdPrice = (mint: string, ts: number) => number | null;

// Adds dollar values. `usd(mint, ts)` prices one unit of a mint at a time (SOL hourly, stablecoins at $1).
export function withUsd(c: SwapCost, usd: UsdPrice): SwapCost {
  const sol = usd("So11111111111111111111111111111111111111112", c.timestamp);
  const out = { ...c, feesUsd: sol == null ? null : (c.networkFeeSol + c.tipSol) * sol };
  if (!c.ref || c.costUnit == null) return out;
  const unitUsd = usd(c.ref.unit, c.timestamp);
  if (unitUsd == null) return out;
  const gaveUnit = c.gave.mint === c.ref.unit ? c.gave.amount : c.gave.amount * c.ref.price;
  out.gaveUsd = gaveUnit * unitUsd;
  out.costUsd = c.costUnit * unitUsd;
  out.appFeeUsd = c.appFeeUnit == null ? null : c.appFeeUnit * unitUsd;
  if (out.gaveUsd < MIN_SWAP_USD && out.verdict !== "excluded") {
    out.verdict = "excluded";
    out.note = "Under $1: too small to measure fairly";
  }
  return out;
}

export interface Totals {
  swaps: number;
  counted: number;
  volumeUsd: number;
  costUsd: number;
  costPct: number;
  appFeeUsd: number; // the part of costUsd paid on the side as app fees
  feesUsd: number;
}

export function totals(costs: SwapCost[]): Totals {
  const t: Totals = { swaps: costs.length, counted: 0, volumeUsd: 0, costUsd: 0, costPct: 0, appFeeUsd: 0, feesUsd: 0 };
  for (const c of costs) {
    t.feesUsd += c.feesUsd ?? 0;
    if (c.verdict === "excluded" || c.gaveUsd == null || c.costUsd == null) continue;
    t.counted++;
    t.volumeUsd += c.gaveUsd;
    t.costUsd += c.costUsd;
    t.appFeeUsd += c.appFeeUsd ?? 0;
  }
  t.costPct = t.volumeUsd > 0 ? (t.costUsd / t.volumeUsd) * 100 : 0;
  return t;
}
