// Prices a batch of swaps: one reference pool per token pair, as few candle downloads as possible.

import { costOf, withUsd, type Reference, type SwapCost } from "./cost.ts";
import { candles, MONEY, nearest, priceBefore, referencePool, solUsdSeries, USDC, USDT, type Candle, type Fetcher, type Pool } from "./market.ts";
import { SOL } from "./swaps.ts";
import type { Swap } from "./swaps.ts";

const MAX_CANDLE_FETCHES_PER_PAIR = 6;

function pairKey(s: Swap): string {
  return [s.gave.mint, s.got.mint].sort().join("|");
}

// Which side of the pool is priced: the token that isn't SOL or a stablecoin, else the pool's base.
export function pricedMint(pool: Pool): { priced: string; unit: string } {
  if (!MONEY.has(pool.base)) return { priced: pool.base, unit: pool.quote };
  if (!MONEY.has(pool.quote)) return { priced: pool.quote, unit: pool.base };
  return { priced: pool.base, unit: pool.quote };
}

export async function priceSwaps(fetch: Fetcher, swaps: Swap[]): Promise<SwapCost[]> {
  const groups = new Map<string, Swap[]>();
  for (const s of swaps) groups.set(pairKey(s), [...(groups.get(pairKey(s)) ?? []), s]);
  const out: SwapCost[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    const pool = await referencePool(fetch, first.gave.mint, first.got.mint);
    if (!pool) {
      for (const s of group) out.push({ ...costOf(s, null), note: "No pool with at least $5K of liquidity trades this pair directly" });
      continue;
    }
    const { priced, unit } = pricedMint(pool);
    // Pool names read "BASE / QUOTE", sometimes with a fee tier after them.
    const [baseSym, quoteSym] = pool.name.split(" / ").map((x) => x.trim().split(" ")[0]);
    const sym = (mint: string) => (mint === pool.base ? baseSym : quoteSym) ?? "";
    let series: Candle[] = [];
    let fetches = 0;
    for (const s of [...group].sort((a, b) => b.timestamp - a.timestamp)) {
      let at = priceBefore(series, s.timestamp);
      const minute = Math.floor(s.timestamp / 60) * 60;
      const covered = series.length > 0 && series[0].t <= minute - 60;
      if (!at && !covered && fetches < MAX_CANDLE_FETCHES_PER_PAIR) {
        fetches++;
        const more = await candles(fetch, pool, priced, minute);
        const seen = new Set(series.map((c) => c.t));
        series = [...more.filter((c) => !seen.has(c.t)), ...series].sort((a, b) => a.t - b.t);
        at = priceBefore(series, s.timestamp);
      }
      const ref: Reference | null = at
        ? { pool: pool.address, poolName: pool.name, dex: pool.dex, priced, unit, pricedSymbol: sym(priced), unitSymbol: sym(unit), candleTime: at.candle.t, price: at.candle.c, noisePct: at.noisePct }
        : null;
      const c = costOf(s, ref);
      if (!at) c.note = "The reference pool had no trades in the 3 minutes before this swap, so there is no fresh market price";
      out.push(c);
    }
  }
  // Dollar values: SOL at CoinGecko's hourly price, USDC and USDT at $1.
  const times = swaps.map((s) => s.timestamp);
  const sol = swaps.length ? await solUsdSeries(fetch, Math.min(...times), Math.max(...times)) : [];
  const usd = (mint: string, ts: number) => (mint === SOL ? nearest(sol, ts) : mint === USDC || mint === USDT ? 1 : null);
  return out.map((c) => withUsd(c, usd)).sort((a, b) => b.timestamp - a.timestamp);
}
