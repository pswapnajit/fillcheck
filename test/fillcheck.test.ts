import { test } from "node:test";
import assert from "node:assert/strict";
import { appFeeOf, looksLikeTrade, parseSwap, routeOf, SOL, type HeliusTx } from "../src/swaps.ts";
import { costOf, totals, withUsd, type Reference } from "../src/cost.ts";
import { pickPool, priceBefore, USDC, type Pool } from "../src/market.ts";

const W = "Wa11et1111111111111111111111111111111111111";
const POOL = "Poo1111111111111111111111111111111111111111";
const FEE = "Fee1111111111111111111111111111111111111111";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const MY_USDC = "MyUsdcAcct111111111111111111111111111111111";
const MY_WSOL = "MyWso1Acct111111111111111111111111111111111";
const NEW_ACCT = "NewAcct11111111111111111111111111111111111";

function usdcToSol(opts: { rent?: boolean; fee?: boolean } = {}): HeliusTx {
  // The wallet pays 100 USDC (plus 0.8 USDC to a fee account) and receives 0.5 SOL as wrapped SOL that is unwrapped.
  const nativeTransfers = [{ fromUserAccount: W, toUserAccount: "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5", amount: 10_000 }];
  if (opts.rent) nativeTransfers.push({ fromUserAccount: W, toUserAccount: NEW_ACCT, amount: 2_039_280 });
  return {
    signature: "sig1",
    timestamp: 1_790_000_000,
    type: "SWAP",
    source: "JUPITER",
    fee: 5_000,
    feePayer: W,
    instructions: [{ programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4" }],
    nativeTransfers,
    tokenTransfers: [
      { fromUserAccount: W, toUserAccount: POOL, mint: USDC, tokenAmount: 100 },
      ...(opts.fee ? [{ fromUserAccount: W, toUserAccount: FEE, mint: USDC, tokenAmount: 0.8 }] : []),
    ],
    accountData: [
      { account: W, nativeBalanceChange: 500_000_000 - 5_000 - 10_000 - (opts.rent ? 2_039_280 : 0) },
      { account: MY_USDC, nativeBalanceChange: 0, tokenBalanceChanges: [{ userAccount: W, tokenAccount: MY_USDC, mint: USDC, rawTokenAmount: { tokenAmount: opts.fee ? "-100800000" : "-100000000", decimals: 6 } }] },
      ...(opts.rent ? [{ account: NEW_ACCT, nativeBalanceChange: 2_039_280 }] : []),
    ],
  };
}

test("a swap comes from the wallet's own balance changes, with fees and tips taken out", () => {
  const s = parseSwap(usdcToSol(), W)!;
  assert.equal(s.route, "Jupiter");
  assert.deepEqual(s.gave, { mint: USDC, amount: 100 });
  assert.equal(s.got.mint, SOL);
  assert.ok(Math.abs(s.got.amount - 0.5) < 1e-12);
  assert.equal(s.networkFeeSol, 0.000005);
  assert.equal(s.tipSol, 0.00001);
});

test("rent for a new account is refundable, so it isn't counted as SOL spent", () => {
  const s = parseSwap(usdcToSol({ rent: true }), W)!;
  assert.ok(Math.abs(s.got.amount - 0.5) < 1e-12);
});

test("a fee paid on the side is found and attributed", () => {
  const s = parseSwap(usdcToSol({ fee: true }), W)!;
  assert.equal(s.gave.amount, 100.8);
  assert.deepEqual(s.appFee, { amount: 0.8, to: [FEE] });
});

test("a split route's second pool is not a fee: it sends tokens back", () => {
  const tx = usdcToSol();
  const POOL2 = "Poo2222222222222222222222222222222222222222";
  tx.tokenTransfers = [
    { fromUserAccount: W, toUserAccount: POOL, mint: USDC, tokenAmount: 98.9 },
    { fromUserAccount: W, toUserAccount: POOL2, mint: USDC, tokenAmount: 1 },
    { fromUserAccount: POOL2, toUserAccount: W, mint: SOL, tokenAmount: 0.005 },
    { fromUserAccount: W, toUserAccount: FEE, mint: USDC, tokenAmount: 0.1 },
  ];
  assert.deepEqual(appFeeOf(tx, W, USDC, new Set()), { amount: 0.1, to: [FEE] });
});

test("side payments over 2.5% of the main payment are not called fees", () => {
  const tx = usdcToSol();
  tx.tokenTransfers = [
    { fromUserAccount: W, toUserAccount: POOL, mint: USDC, tokenAmount: 97 },
    { fromUserAccount: W, toUserAccount: FEE, mint: USDC, tokenAmount: 3 },
  ];
  assert.equal(appFeeOf(tx, W, USDC, new Set()), null);
});

test("lending moves and plain transfers aren't trades", () => {
  assert.equal(looksLikeTrade({ type: "FLASH_REPAY_RESERVE_LIQUIDITY", instructions: [] }), false);
  assert.equal(looksLikeTrade({ type: "TRANSFER", instructions: [{ programId: "cqXpiki8fwAWY72xtzqPLmstzf3MZ4kjJBhRatZrWMs" }] }), false);
  assert.equal(looksLikeTrade({ type: "TRANSFER", instructions: [{ programId: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA" }] }), true);
  assert.equal(parseSwap({ ...usdcToSol(), type: "FLASH_BORROW" }, W), null);
});

test("the router is the aggregator, not the DEX the route ended on", () => {
  assert.equal(routeOf({ source: "METEORA", instructions: [{ programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4" }] }), "Jupiter");
  assert.equal(routeOf({ source: "SYSTEM_PROGRAM", instructions: [{ programId: "T1TANpTeScyeqVzzgNViGDNrkQ6qHz9KrSBS4aNXvGT" }] }), "Titan");
  assert.equal(routeOf({ source: "ORCA", instructions: [] }), "Orca");
  assert.equal(routeOf({ source: "UNKNOWN", instructions: [] }), "Other");
});

const pool = (address: string, base: string, quote: string, reserveUsd: number): Pool => ({ address, name: "", dex: "", base, quote, reserveUsd });

test("the reference pool trades exactly the pair and is the deepest one over $5K", () => {
  const pools = [pool("thin", BONK, SOL, 4_000), pool("deep", BONK, SOL, 900_000), pool("mid", SOL, BONK, 50_000), pool("other", BONK, USDC, 9e9)];
  assert.equal(pickPool(pools, SOL, BONK)?.address, "deep");
  assert.equal(pickPool([pool("thin", BONK, SOL, 4_000)], SOL, BONK), null);
});

test("the market price is the last close before the swap's minute, and no older than 3 minutes", () => {
  const c = (t: number, close: number) => ({ t, o: close, h: close * 1.001, l: close * 0.999, c: close });
  const series = [c(600, 1), c(660, 2), c(720, 3)];
  assert.equal(priceBefore(series, 725)?.candle.c, 2); // 720 is the swap's own minute: skipped
  assert.equal(priceBefore(series, 790)?.candle.c, 3);
  assert.equal(priceBefore(series, 720 + 4 * 60), null); // stale
  assert.ok(Math.abs(priceBefore(series, 790)!.noisePct - 0.2) < 1e-9);
});

const ref = (price: number, noisePct = 0.01): Reference => ({
  pool: POOL, poolName: "SOL / USDC", dex: "orca", priced: SOL, unit: USDC, pricedSymbol: "SOL", unitSymbol: "USDC", candleTime: 0, price, noisePct,
});

test("the cost is what you gave minus what you got, at the market price", () => {
  const s = parseSwap(usdcToSol({ fee: true }), W)!; // 100.8 USDC -> 0.5 SOL
  const c = costOf(s, ref(200)); // the market said 100.8 USDC buys 0.504 SOL
  assert.ok(Math.abs(c.costUnit! - 0.8) < 1e-9);
  assert.ok(Math.abs(c.costPct! - (0.8 / 100.8) * 100) < 1e-9);
  assert.equal(c.verdict, "worse");
  assert.ok(Math.abs(c.expectedGot! - 0.504) < 1e-12);
  assert.equal(c.appFeeUnit, 0.8);
});

test("verdicts: fair within 0.1%, noisy when the market moved more, excluded when it isn't a plain swap", () => {
  const s = parseSwap(usdcToSol(), W)!; // 100 USDC -> 0.5 SOL
  assert.equal(costOf(s, ref(200.05)).verdict, "fair");
  assert.equal(costOf(s, ref(201, 2)).verdict, "noisy");
  assert.equal(costOf(s, ref(202)).verdict, "better"); // the market said 100 USDC buys 0.495 SOL; you got 0.5
  assert.equal(costOf(s, ref(500)).verdict, "excluded");
  assert.equal(costOf(s, null).verdict, "excluded");
});

test("dollar totals skip excluded swaps and swaps under $1", () => {
  const usd = (mint: string) => (mint === USDC ? 1 : mint === SOL ? 200 : null);
  const big = withUsd(costOf(parseSwap(usdcToSol({ fee: true }), W)!, ref(200)), usd);
  const tinyTx = usdcToSol();
  tinyTx.accountData![0].nativeBalanceChange = 2_000_000 - 15_000;
  tinyTx.accountData![1].tokenBalanceChanges![0].rawTokenAmount.tokenAmount = "-400000";
  const tiny = withUsd(costOf(parseSwap(tinyTx, W)!, ref(200)), usd);
  assert.equal(tiny.verdict, "excluded");
  const t = totals([big, tiny]);
  assert.equal(t.counted, 1);
  assert.ok(Math.abs(t.volumeUsd - 100.8) < 1e-9);
  assert.ok(Math.abs(t.costUsd - 0.8) < 1e-9);
  assert.ok(Math.abs(t.appFeeUsd - 0.8) < 1e-9);
  assert.ok(t.feesUsd > 0);
});
