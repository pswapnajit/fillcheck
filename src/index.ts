// Fillcheck API (Cloudflare Worker). Holds the CoinGecko and Helius keys; the web page in public/ calls it.
//   GET  /v1/swaps/:wallet?days=30   the wallet's swaps, from its own balance changes
//   POST /v1/price {swaps}           each swap against CoinGecko's price the minute before it

import type { Fetcher } from "./market.ts";
import { priceSwaps } from "./report.ts";
import { parseSwap, type HeliusTx, type Swap } from "./swaps.ts";

interface Env {
  COINGECKO_API_KEY: string;
  HELIUS_API_KEY: string;
  COINGECKO_PLAN?: string; // demo | pro
  ASSETS: { fetch: (req: Request) => Promise<Response> };
}

class HttpError extends Error {
  constructor(public status: number, message: string, public retryAfter?: number) {
    super(message);
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });

const WALLET = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MAX_DAYS = 90;
const MAX_PAGES = 6; // 600 transactions
const MAX_SWAPS = 80;
const MAX_PRICE_BATCH = 30;
// The Workers free plan allows 50 subrequests per request, and cache reads and writes count too.
const MAX_SUBREQUESTS = 45;

// CoinGecko, with the edge cache in front: candles from the past never change, so they are kept for a week.
// Every cache read, fetch and cache write is a subrequest. When the budget runs out the request ends with a
// 503 and the page asks again at once: what was fetched is cached by then, so each try gets further.
function coingecko(env: Env, ctx: ExecutionContext, budget: { left: number }): Fetcher {
  const pro = env.COINGECKO_PLAN === "pro";
  const base = pro ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
  const header = pro ? "x-cg-pro-api-key" : "x-cg-demo-api-key";
  const spend = (n: number) => {
    if (budget.left < n) throw new HttpError(503, "Partly priced: carrying on", 1);
    budget.left -= n;
  };
  return async (path: string) => {
    const cacheKey = new Request(`https://cache.fillcheck/cg${path}`);
    const cache = (caches as unknown as { default: Cache }).default;
    spend(1);
    const hit = await cache.match(cacheKey);
    if (hit) return hit.json();
    for (let attempt = 0; attempt < 3; attempt++) {
      spend(2); // the fetch, and the cache write after it
      const res = await fetch(base + path, { headers: { [header]: env.COINGECKO_API_KEY, accept: "application/json" } });
      if (res.status === 429) {
        budget.left += 1; // nothing to write
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
        continue;
      }
      if (!res.ok) throw new HttpError(502, `CoinGecko ${res.status} for ${path.split("?")[0]}`);
      const body = await res.text();
      const ttl = /ohlcv/.test(path) ? 7 * 86400 : 3600;
      ctx.waitUntil(cache.put(cacheKey, new Response(body, { headers: { "cache-control": `max-age=${ttl}` } })));
      return JSON.parse(body);
    }
    throw new HttpError(503, "CoinGecko is rate limiting: try again in a minute", 20);
  };
}

async function walletSwaps(env: Env, wallet: string, days: number) {
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
  const swaps: Swap[] = [];
  let before = "";
  let scanned = 0;
  let complete = false;
  for (let page = 0; page < MAX_PAGES && swaps.length < MAX_SWAPS; page++) {
    const url = `https://api.helius.xyz/v0/addresses/${wallet}/transactions?api-key=${env.HELIUS_API_KEY}&limit=100${before ? `&before=${before}` : ""}`;
    const res = await fetch(url);
    if (!res.ok) throw new HttpError(502, `Helius ${res.status}`);
    const txs = (await res.json()) as HeliusTx[];
    if (!Array.isArray(txs) || txs.length === 0) {
      complete = true;
      break;
    }
    for (const tx of txs) {
      if (tx.timestamp < cutoff) {
        complete = true;
        break;
      }
      scanned++;
      const s = parseSwap(tx, wallet);
      if (s) swaps.push(s);
    }
    if (complete || txs.length < 100) {
      complete = true;
      break;
    }
    before = txs[txs.length - 1].signature;
  }
  return { wallet, days, scanned, complete, swaps: swaps.slice(0, MAX_SWAPS) };
}

function validSwap(s: any): s is Swap {
  const leg = (l: any) => l && typeof l.mint === "string" && WALLET.test(l.mint) && Number.isFinite(l.amount) && l.amount > 0;
  if (!(s && typeof s.signature === "string" && Number.isFinite(s.timestamp) && leg(s.gave) && leg(s.got))) return false;
  const fee = s.appFee;
  const feeOk = fee && Number.isFinite(fee.amount) && fee.amount > 0 && fee.amount < s.gave.amount && Array.isArray(fee.to);
  s.appFee = feeOk ? { amount: fee.amount, to: fee.to.filter((a: unknown) => typeof a === "string" && WALLET.test(a)).slice(0, 8) } : null;
  s.route = typeof s.route === "string" ? s.route.slice(0, 24) : "Other";
  s.networkFeeSol = Number.isFinite(s.networkFeeSol) ? s.networkFeeSol : 0;
  s.tipSol = Number.isFinite(s.tipSol) ? s.tipSol : 0;
  return true;
}

async function handle(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "OPTIONS") return new Response(null, { headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST", "access-control-allow-headers": "content-type" } });

  const m = url.pathname.match(/^\/v1\/swaps\/([^/]+)$/);
  if (m && req.method === "GET") {
    if (!WALLET.test(m[1])) throw new HttpError(400, "That doesn't look like a Solana address");
    const days = Math.min(MAX_DAYS, Math.max(1, Number(url.searchParams.get("days") ?? 30) || 30));
    return json(await walletSwaps(env, m[1], days));
  }

  if (url.pathname === "/v1/price" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as { swaps?: unknown[] } | null;
    const swaps = (body?.swaps ?? []).filter(validSwap).slice(0, MAX_PRICE_BATCH);
    if (!swaps.length) throw new HttpError(400, "No swaps to price");
    const costs = await priceSwaps(coingecko(env, ctx, { left: MAX_SUBREQUESTS }), swaps);
    return json({ costs });
  }

  if (url.pathname === "/v1/health") return json({ ok: true });
  return env.ASSETS.fetch(req);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handle(req, env, ctx);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      const retryAfter = e instanceof HttpError ? e.retryAfter : undefined;
      return json({ error: e instanceof Error ? e.message : "Something went wrong", retryAfter }, status);
    }
  },
};
