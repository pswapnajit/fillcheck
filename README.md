# Fillcheck

**What did your Solana swaps really cost?** Paste a wallet. Fillcheck compares every swap with CoinGecko's market price the minute before it, and adds up what slippage, routes and app fees took: by router, by pair and swap by swap, with the evidence for each number.

**Live:** https://fillcheck.alibi-line.workers.dev
**Demo video (2 min):** https://youtu.be/Qa1AjXvo4c0
**Try a wallet:** [G5jy…RPqb, last 30 days](https://fillcheck.alibi-line.workers.dev/?wallet=G5jyut1oUF3YCrua81frYA2m3yAQjE9W2vkzDTZqRPqb&days=30)

![A Fillcheck report: the total cost, then cost by router and by pair, then every swap](docs/hero.png)

## Why

Wallets and aggregators show you a quote before a swap. Nobody shows you, afterwards, what you actually paid against the market: price impact, slippage, pool fees, and the fees apps and trading bots take on the side. Fillcheck does that from public data, for any wallet, without asking you to sign anything.

## How it's measured

1. **Your swaps.** Fillcheck reads the wallet's transactions (Helius) and works out each swap from the wallet's own balance changes: the token that went out, the token that came in. That works for every router and DEX, including ones a parser labels `UNKNOWN`. The network fee and Jito tips are taken out and shown on their own. Rent for a new token account isn't a cost: it comes back when the account closes. Lending, staking, liquidity and flash-loan transactions are skipped.
2. **The market price.** For each pair, the deepest pool on CoinGecko that trades exactly those two tokens, with at least $5K of liquidity. SOL, USDC and USDT pairs use fixed Orca pools, because CoinGecko's "top pools" for SOL include spoofed pools with fake reserves. The price is the close of the last minute candle **before** the swap's minute (the swap's own minute already contains the trade), and no more than 3 minutes old.
3. **The cost.** What you gave, valued at that price, minus what you got. It's measured in the pool's own terms (USDC per ZEC, SOL per BONK) with `currency=token` candles, so no dollar conversion adds error. Dollars come last: SOL's hourly USD price from CoinGecko, $1 for USDC and USDT.
4. **The verdict.** `worse` or `better` when the gap is over 0.1% *and* bigger than the high–low range of the candle it was measured against; `noisy` when the market moved more than the gap; `fair` within 0.1%. Swaps under $1, pairs with no deep pool, stale prices and fills more than 50% off the market are listed with the reason, and left out of totals.
5. **App fees paid on the side.** When the wallet pays the route and, in the same transaction, smaller amounts of the same token to other accounts, those are listed as app fees with the accounts they went to. A route split across pools pays several accounts too, so a fee must be under 2.5% of the main payment and go to an account that sends nothing back in the transaction (a pool always does). Fees taken out of what you receive never reach the wallet, so they stay inside the price cost.

Every swap in the report opens to show its evidence: the CoinGecko pool (linked to GeckoTerminal), the candle time and close, what you should have received at that price, what you did receive, the noise, any app fee and the transaction on Solscan.

### Checked against real data

- On 30 real swaps across Jupiter, Titan, OKX, DFlow, Raydium, Pump.fun and PumpSwap, the balance-change parser matched Helius's own decoded swap event on 28 without using it; the two misses were cent-sized, and in one of them Helius was wrong.
- The app-fee rule was checked on wallets that pay them: an OKX wallet app's 0.05%, a Jupiter referral's 0.1%, a trading bot's 0.55% and 0.81%, and Pump.fun trades at 0.65–2.8%. An early version counted the second leg of a split route as a fee; pools send tokens back and fees don't, and that rule is now tested too.
- The parser, app-fee rule, pool choice, price timing and cost maths are covered by unit tests (`npm test`).

## CoinGecko endpoints used

| Endpoint | What for |
| --- | --- |
| `GET /onchain/networks/solana/tokens/{token}/pools` | Finding the deepest pool that trades the exact pair |
| `GET /onchain/networks/solana/pools/{pool}` | Pool details for the fixed SOL/USDC, SOL/USDT and USDC/USDT pools |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?currency=token&token=base\|quote&before_timestamp=` | The minute candles each swap is measured against, in pool-native units |
| `GET /coins/solana/market_chart/range` | SOL's USD price, to put dollar amounts on SOL-denominated costs and fees |

The Demo plan is enough: 30 calls a minute, and minute candles for the past 180 days. Candles from the past never change, so the Worker keeps them in Cloudflare's cache for a week. Swaps of the same pair share one candle download. Setting `COINGECKO_PLAN = "pro"` switches to the Pro API base and header.

## Solana

Everything Fillcheck measures is onchain: the wallet's transactions, read through Helius's enhanced transactions API; balance changes per account, including wrapped SOL and token accounts the wallet owns; router programs found in the transaction (Jupiter, Titan, OKX, DFlow, Raydium, Pump.fun, PumpSwap, Orca, Meteora); Jito tip accounts; and Solana DEX pools, priced by CoinGecko's onchain data. "Use my wallet" reads the address from Phantom, Solflare or Backpack; Fillcheck never asks for a signature.

## Run it yourself

You need Node 22.7 or later, a [CoinGecko API key](https://www.coingecko.com/en/api) (the free Demo key works) and a [Helius API key](https://www.helius.dev) (free).

```bash
git clone https://github.com/pswapnajit/fillcheck && cd fillcheck
npm install
cp .dev.vars.example .dev.vars   # then put your two keys in .dev.vars
npm run dev                      # http://localhost:8787
npm test                         # unit tests, no keys or network needed
```

To deploy to your own Cloudflare account: `npx wrangler secret put COINGECKO_API_KEY`, `npx wrangler secret put HELIUS_API_KEY`, then `npm run deploy`.

The keys live only in the Worker. The page never sees them, and `.dev.vars` is git-ignored.

## API

The page is a thin client over two endpoints, which you can call directly:

- `GET /v1/swaps/{wallet}?days=30` returns the wallet's swaps (up to 80, from up to 600 transactions, 1–90 days): what went out, what came in, router, network fee, tips and any app fee.
- `POST /v1/price` with `{"swaps": [...]}` (up to 30 from the call above) returns each one priced: reference pool, candle, expected amount, cost in pool units and dollars, verdict and, when it can't be measured, why.

```bash
curl "https://fillcheck.alibi-line.workers.dev/v1/swaps/G5jyut1oUF3YCrua81frYA2m3yAQjE9W2vkzDTZqRPqb?days=30"
```

The Workers free plan allows 50 subrequests per request, cache reads included. When a batch needs more, the Worker answers `503` with `retryAfter: 1`, and the page asks again: what was fetched is cached by then, so each try gets further.

## Code

| File | What it does |
| --- | --- |
| `src/swaps.ts` | Helius transaction to swap: balance changes, fees, tips, rent, router, app fees |
| `src/market.ts` | Reference pool choice, minute candles, the price before a swap, SOL/USD |
| `src/cost.ts` | Cost, verdict, dollar values and totals |
| `src/report.ts` | Prices a batch of swaps, pair by pair |
| `src/index.ts` | The Cloudflare Worker: the two endpoints, CoinGecko with cache and rate-limit handling |
| `public/` | The page: plain HTML, CSS and JavaScript |
| `test/` | Unit tests for the parser, pool choice, price timing and cost maths |

## Limits

- Swaps older than 180 days can't be measured on the Demo plan (no minute candles).
- Tokens whose only pools are under $5K of liquidity, or that trade only against a third token, are listed but not measured.
- Multi-hop routes are measured end to end (what went in vs. what came out), which is what the user paid.
- A wallet with heavy activity shows its most recent 80 swaps in the chosen period.

## License

MIT
