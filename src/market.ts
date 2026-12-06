// Market prices from CoinGecko's onchain API: the pool that sets each swap's reference price,
// and the minute candles that say what that price was just before the swap.

import { SOL } from "./swaps.ts";

export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
export const MONEY = new Set([SOL, USDC, USDT]);

// Deep, long-lived pools for SOL and the dollar stablecoins. Pool lists ranked by reported liquidity
// can be topped by spoofed pools (a "MONERO / SOL" pool claims $2B), so these pairs are fixed.
export const FIXED_POOLS: Record<string, string> = {
  [`${SOL}|${USDC}`]: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", // Orca SOL/USDC
  [`${USDT}|${SOL}`]: "FwewVm8u6tFPGewAyHmWAqad9hmF7mvqxK4mJ7iNqqGC", // Orca USDT/SOL
  [`${USDC}|${USDT}`]: "4fuUiYxTQ6QCrdSq9ouBYcTM7bqSwYTSyLueGZLTy4T4", // Orca USDC/USDT
};

export interface Pool {
  address: string;
  name: string;
  dex: string;
  base: string; // mint
  quote: string; // mint
  reserveUsd: number;
}

export interface Candle {
  t: number; // minute start, unix seconds
  o: number;
  h: number;
  l: number;
  c: number;
}

export type Fetcher = (path: string) => Promise<any>;

const MIN_RESERVE_USD = 5_000;

function mintOf(id: string): string {
  return id.replace(/^solana_/, "");
}

export function poolFromApi(p: any): Pool {
  const a = p.attributes;
  const r = p.relationships;
  return {
    address: a.address,
    name: a.name,
    dex: r.dex?.data?.id ?? "",
    base: mintOf(r.base_token.data.id),
    quote: mintOf(r.quote_token.data.id),
    reserveUsd: Number(a.reserve_in_usd ?? 0),
  };
}

// The deepest pool that trades exactly these two tokens, or null if there is none worth trusting.
export function pickPool(pools: Pool[], a: string, b: string): Pool | null {
  const pair = pools.filter((p) => (p.base === a && p.quote === b) || (p.base === b && p.quote === a));
  const deep = pair.filter((p) => p.reserveUsd >= MIN_RESERVE_USD).sort((x, y) => y.reserveUsd - x.reserveUsd);
  return deep[0] ?? null;
}

export async function referencePool(fetch: Fetcher, a: string, b: string): Promise<Pool | null> {
  const fixed = FIXED_POOLS[`${a}|${b}`] ?? FIXED_POOLS[`${b}|${a}`];
  if (fixed) {
    const res = await fetch(`/onchain/networks/solana/pools/${fixed}`);
    return poolFromApi(res.data);
  }
  // Look the pair up from the side that isn't SOL or a stablecoin: its pool list is the short one.
  const token = MONEY.has(a) ? b : a;
  const res = await fetch(`/onchain/networks/solana/tokens/${token}/pools?page=1`);
  return pickPool((res.data ?? []).map(poolFromApi), a, b);
}

// Minute candles of `pool`, priced as `mint` in units of the pool's other token, ending before `before`.
export async function candles(fetch: Fetcher, pool: Pool, mint: string, before: number): Promise<Candle[]> {
  const side = pool.base === mint ? "base" : "quote";
  if (before < Date.now() / 1000 - HISTORY_DAYS * 86400) return [];
  const res = await fetch(
    `/onchain/networks/solana/pools/${pool.address}/ohlcv/minute?aggregate=1&limit=1000&currency=token&token=${side}&before_timestamp=${before}`,
  );
  const list: number[][] = res.data?.attributes?.ohlcv_list ?? [];
  return list.map(([t, o, h, l, c]) => ({ t, o, h, l, c })).sort((x, y) => x.t - y.t);
}

// An older close is stale: a fast market can move far in a few minutes (a memecoin once moved 33% in 9).
export const LOOKBACK_MIN = 3;
// CoinGecko's Demo plan serves minute candles for the last 180 days.
export const HISTORY_DAYS = 180;

// The market just before a swap: the last close strictly before the swap's minute (that minute's candle
// already contains the swap itself), plus how far the price ranged within that minute.
export function priceBefore(series: Candle[], ts: number): { candle: Candle; noisePct: number } | null {
  const minute = Math.floor(ts / 60) * 60;
  let i = -1;
  for (let k = series.length - 1; k >= 0; k--) {
    if (series[k].t < minute) {
      i = k;
      break;
    }
  }
  if (i < 0 || minute - series[i].t > LOOKBACK_MIN * 60) return null;
  const c = series[i];
  return { candle: c, noisePct: c.c > 0 ? ((c.h - c.l) / c.c) * 100 : 0 };
}

// SOL's dollar price, hourly, over a window of up to 90 days (CoinGecko returns hourly points for that span).
// Used only to put dollar signs on costs; every percentage is measured in the pool's own price.
export async function solUsdSeries(fetch: Fetcher, from: number, to: number): Promise<[number, number][]> {
  const res = await fetch(`/coins/solana/market_chart/range?vs_currency=usd&from=${from - 7200}&to=${to + 3600}`);
  return (res.prices ?? []).map(([ms, p]: [number, number]) => [Math.floor(ms / 1000), p] as [number, number]);
}

export function nearest(series: [number, number][], ts: number, maxGap = 3 * 3600): number | null {
  let best: [number, number] | null = null;
  for (const p of series) if (!best || Math.abs(p[0] - ts) < Math.abs(best[0] - ts)) best = p;
  return best && Math.abs(best[0] - ts) <= maxGap ? best[1] : null;
}
