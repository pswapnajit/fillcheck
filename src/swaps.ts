// Turns a wallet's parsed Solana transactions (Helius enhanced format) into swaps:
// what the wallet gave, what it got, and the fees it paid, from its own balance changes.
// Balance changes work for every DEX and router, including ones a parser labels "UNKNOWN".

export const SOL = "So11111111111111111111111111111111111111112";
export const LAMPORTS = 1_000_000_000;

// Jito's official tip accounts (docs.jito.wtf). Tips to them are listed as tips, not as price cost.
export const JITO_TIP_ACCOUNTS = new Set([
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
]);

// Routers people choose (aggregators and trading apps), and the program each one calls.
const ROUTER_PROGRAMS: [string, string][] = [
  ["JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", "Jupiter"],
  ["T1TANpTeScyeqVzzgNViGDNrkQ6qHz9KrSBS4aNXvGT", "Titan"],
  ["proVF4pMXVaYqmy4NjniPh4pqKNfMmsihgd4wdkCX3u", "OKX"],
  ["DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH", "DFlow"],
  ["routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS", "Raydium"],
  ["6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", "Pump.fun"],
  ["pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", "PumpSwap"],
  ["675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", "Raydium"],
  ["CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", "Raydium"],
  ["CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", "Raydium"],
  ["whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", "Orca"],
  ["LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", "Meteora"],
];
const NAMED_SOURCES: Record<string, string> = {
  JUPITER: "Jupiter", TITAN: "Titan", OKX_DEX_ROUTER: "OKX", DFLOW: "DFlow", RAYDIUM: "Raydium",
  PUMP_FUN: "Pump.fun", PUMP_AMM: "PumpSwap", ORCA: "Orca", METEORA: "Meteora", BYREAL: "Byreal",
};
const AGGREGATORS = new Set(["Jupiter", "Titan", "OKX", "DFlow"]);

// The router the wallet chose. Helius names the DEX a route ended on, so an aggregator found in the
// transaction wins over a DEX name, and generic names (SYSTEM_PROGRAM, UNKNOWN) fall back to programs.
export function routeOf(tx: { source: string; instructions?: { programId: string }[] }): string {
  const named = NAMED_SOURCES[tx.source];
  if (named && AGGREGATORS.has(named)) return named;
  const programs = new Set((tx.instructions ?? []).map((i) => i.programId));
  const found = ROUTER_PROGRAMS.find(([id]) => programs.has(id))?.[1];
  if (found && (AGGREGATORS.has(found) || !named)) return found;
  return named ?? found ?? "Other";
}

export interface Leg {
  mint: string;
  amount: number; // whole tokens, always positive
}

export interface Swap {
  signature: string;
  timestamp: number; // unix seconds
  route: string; // the router or app the wallet used: Jupiter, Titan, OKX, Raydium, ...
  gave: Leg;
  got: Leg;
  networkFeeSol: number; // base + priority fee, if this wallet paid it
  tipSol: number; // tips to Jito tip accounts
  appFee: AppFee | null; // a fee paid on the side, in units of the token given
}

export interface AppFee {
  amount: number;
  to: string[]; // the accounts it went to
}

// The subset of the Helius enhanced-transaction shape we read.
export interface HeliusTx {
  signature: string;
  timestamp: number;
  type: string;
  source: string;
  fee: number;
  feePayer: string;
  instructions?: { programId: string }[];
  transactionError?: unknown;
  nativeTransfers?: { fromUserAccount: string; toUserAccount: string; amount: number }[];
  tokenTransfers?: { fromUserAccount: string; toUserAccount: string; toTokenAccount?: string; mint: string; tokenAmount: number }[];
  accountData?: {
    account: string;
    nativeBalanceChange: number;
    tokenBalanceChanges?: {
      userAccount: string;
      tokenAccount: string;
      mint: string;
      rawTokenAmount: { tokenAmount: string; decimals: number };
    }[];
  }[];
}

const DUST_SOL = 0.000_01;
const MAX_FEE_SHARE = 0.025; // an app fee is under 2.5% of the main payment

// Rent-exempt deposits for accounts a swap opens (token account, Token-2022 temp account, mint, empty account).
// The deposit comes back when the account is closed, so it is not a cost of the trade.
const RENT_DEPOSITS = new Set([2_039_280, 1_488_440, 1_461_600, 890_880]);


// Lending, staking and liquidity moves change two balances too, but they aren't trades.
const NOT_A_TRADE = /FLASH|LOAN|BORROW|REPAY|DEPOSIT|WITHDRAW|STAKE|LIQUIDITY|LOCK|CLAIM|BRIDGE/;

// A transaction counts as a trade when Helius calls it a swap, can't decode it (many DEX swaps), or it
// runs a known DEX or router program (Helius labels some PumpSwap trades as transfers).
export function looksLikeTrade(tx: Pick<HeliusTx, "type" | "instructions">): boolean {
  if (NOT_A_TRADE.test(tx.type)) return false;
  if (tx.type === "SWAP" || tx.type === "UNKNOWN") return true;
  const programs = new Set((tx.instructions ?? []).map((i) => i.programId));
  return ROUTER_PROGRAMS.some(([id]) => programs.has(id));
}

export function parseSwap(tx: HeliusTx, wallet: string): Swap | null {
  if (tx.transactionError || !looksLikeTrade(tx)) return null;
  const accounts = tx.accountData ?? [];

  // Token changes of the wallet, and the token accounts it owns in this transaction.
  const tokenDelta = new Map<string, number>();
  const ownTokenAccounts = new Set<string>();
  for (const a of accounts) {
    for (const tb of a.tokenBalanceChanges ?? []) {
      if (tb.userAccount !== wallet) continue;
      ownTokenAccounts.add(tb.tokenAccount);
      if (tb.mint === SOL) continue; // wrapped SOL is counted through lamports below
      const amt = Number(tb.rawTokenAmount.tokenAmount) / 10 ** tb.rawTokenAmount.decimals;
      tokenDelta.set(tb.mint, (tokenDelta.get(tb.mint) ?? 0) + amt);
    }
  }

  // SOL the wallet owns = its own lamports + lamports in its token accounts (wrapped SOL and refundable rent).
  // Counting rent as still owned means opening a token account is not mistaken for a cost.
  let solDeltaLamports = 0;
  for (const a of accounts) {
    if (a.account === wallet || ownTokenAccounts.has(a.account)) solDeltaLamports += a.nativeBalanceChange;
  }
  const feeLamports = tx.feePayer === wallet ? tx.fee : 0;
  const change = new Map(accounts.map((a) => [a.account, a.nativeBalanceChange]));
  const tokenAccounts = new Set(accounts.filter((a) => a.tokenBalanceChanges?.length).map((a) => a.account));
  let tipLamports = 0;
  let rentLamports = 0;
  for (const t of tx.nativeTransfers ?? []) {
    if (t.fromUserAccount !== wallet) continue;
    if (JITO_TIP_ACCOUNTS.has(t.toUserAccount)) tipLamports += t.amount;
    else if (RENT_DEPOSITS.has(t.amount) && !tokenAccounts.has(t.toUserAccount) && change.get(t.toUserAccount) === t.amount) rentLamports += t.amount;
  }
  // SOL that moved as part of the trade itself (fees, Jito tips and rent deposits added back).
  const tradeSol = (solDeltaLamports + feeLamports + tipLamports + rentLamports) / LAMPORTS;

  const tokens = [...tokenDelta].filter(([, v]) => v !== 0);
  const down = tokens.filter(([, v]) => v < 0);
  const up = tokens.filter(([, v]) => v > 0);

  let gave: Leg;
  let got: Leg;
  let extraTipSol = 0;
  if (down.length === 1 && up.length === 0 && tradeSol > DUST_SOL) {
    gave = { mint: down[0][0], amount: -down[0][1] };
    got = { mint: SOL, amount: tradeSol };
  } else if (up.length === 1 && down.length === 0 && tradeSol < -DUST_SOL) {
    gave = { mint: SOL, amount: -tradeSol };
    got = { mint: up[0][0], amount: up[0][1] };
  } else if (down.length === 1 && up.length === 1 && tradeSol <= DUST_SOL) {
    // Token for token. SOL that also left (a tip or fee paid in SOL) is listed with the tips.
    gave = { mint: down[0][0], amount: -down[0][1] };
    got = { mint: up[0][0], amount: up[0][1] };
    extraTipSol = Math.max(0, -tradeSol);
  } else {
    return null; // not a simple two-sided swap (liquidity, transfers, airdrops, multi-output)
  }

  return {
    signature: tx.signature,
    timestamp: tx.timestamp,
    route: routeOf(tx),
    gave,
    got,
    networkFeeSol: feeLamports / LAMPORTS,
    tipSol: tipLamports / LAMPORTS + extraTipSol,
    appFee: appFeeOf(tx, wallet, gave.mint, ownTokenAccounts),
  };
}

// An app fee the wallet paid on the side: besides the main payment into the route, smaller payments of the
// same token to other accounts. Wallet apps and trading bots charge this way. A route split across pools also
// pays several accounts, but a pool sends something back, so a fee is a payment under 2.5% of the main one to
// an account that sends nothing in the transaction.
// Fees an app takes out of the output never reach the wallet, so they show up in the price cost instead.
export function appFeeOf(tx: HeliusTx, wallet: string, mint: string, own: Set<string>): AppFee | null {
  const paid = new Map<string, number>();
  if (mint === SOL) {
    for (const t of tx.nativeTransfers ?? []) {
      if (t.fromUserAccount !== wallet || own.has(t.toUserAccount) || JITO_TIP_ACCOUNTS.has(t.toUserAccount) || RENT_DEPOSITS.has(t.amount)) continue;
      paid.set(t.toUserAccount, (paid.get(t.toUserAccount) ?? 0) + t.amount / LAMPORTS);
    }
  }
  for (const t of tx.tokenTransfers ?? []) {
    if (t.fromUserAccount !== wallet || t.mint !== mint || t.toUserAccount === wallet || own.has(t.toTokenAccount ?? "")) continue;
    paid.set(t.toUserAccount, (paid.get(t.toUserAccount) ?? 0) + t.tokenAmount);
  }
  const sorted = [...paid].sort((a, b) => b[1] - a[1]);
  if (sorted.length < 2) return null;
  const senders = new Set<string>();
  for (const t of tx.tokenTransfers ?? []) senders.add(t.fromUserAccount);
  for (const t of tx.nativeTransfers ?? []) senders.add(t.fromUserAccount);
  for (const a of tx.accountData ?? []) {
    for (const tb of a.tokenBalanceChanges ?? []) if (Number(tb.rawTokenAmount.tokenAmount) < 0) senders.add(tb.userAccount);
  }
  const main = sorted[0][1];
  const side = sorted.slice(1).filter(([to, v]) => v > 0 && v < main * MAX_FEE_SHARE && !senders.has(to));
  if (!side.length) return null;
  return { amount: side.reduce((n, [, v]) => n + v, 0), to: side.map(([a]) => a) };
}
