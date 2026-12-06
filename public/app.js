// Fillcheck page: fetch a wallet's swaps, price them in batches, show where the money went.

const SOL = "So11111111111111111111111111111111111111112";
const KNOWN = { [SOL]: "SOL", EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC", Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT" };
const BATCH = 24;
const PAIRS_PER_BATCH = 3; // each pair needs its own pool and candle lookups
const $ = (id) => document.getElementById(id);
const n = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function usd(n, digits = 2) {
  if (n == null || !Number.isFinite(n)) return "–";
  const sign = n < 0 ? "−" : "";
  return `${sign}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}
function pct(n, digits = 2) {
  if (n == null || !Number.isFinite(n)) return "–";
  return `${n < 0 ? "−" : ""}${Math.abs(n).toFixed(digits)}%`;
}
function amount(n) {
  if (n >= 1000) return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (n >= 1) return n.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return n.toPrecision(4);
}
function symbolOf(mint, c) {
  if (KNOWN[mint]) return KNOWN[mint];
  if (c.ref?.priced === mint && c.ref.pricedSymbol) return c.ref.pricedSymbol;
  if (c.ref?.unit === mint && c.ref.unitSymbol) return c.ref.unitSymbol;
  return short(mint);
}

async function api(path, init) {
  const res = await fetch(path, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { status: res.status, retryAfter: body.retryAfter });
  return body;
}

function status(text, progress) {
  $("status").hidden = false;
  $("statusText").textContent = text;
  if (progress != null) $("progress").style.width = `${Math.round(progress * 100)}%`;
}

// Keeps swaps of the same token pair in the same batch, so each pair's candles download once.
function batches(swaps) {
  const groups = new Map();
  for (const s of swaps) {
    const k = [s.gave.mint, s.got.mint].sort().join("|");
    groups.set(k, [...(groups.get(k) || []), s]);
  }
  const out = [];
  let cur = [];
  let pairs = 0;
  for (const g of [...groups.values()].sort((a, b) => b.length - a.length)) {
    for (let i = 0; i < g.length; i += BATCH) {
      const part = g.slice(i, i + BATCH);
      if (cur.length + part.length > BATCH || pairs >= PAIRS_PER_BATCH) {
        out.push(cur);
        cur = [];
        pairs = 0;
      }
      cur.push(...part);
      pairs++;
    }
  }
  if (cur.length) out.push(cur);
  return out;
}

async function run(wallet, days) {
  $("report").hidden = true;
  $("form").querySelector("button[type=submit]").disabled = true;
  try {
    status("Reading the wallet's transactions…", 0.05);
    const found = await api(`/v1/swaps/${wallet}?days=${days}`);
    if (!found.swaps.length) {
      status(`No swaps found in the last ${days} days (${found.scanned} transactions checked).`, 1);
      return;
    }
    const parts = batches(found.swaps);
    const costs = [];
    for (let i = 0; i < parts.length; i++) {
      status(`Found ${n(found.swaps.length, "swap")}. Pricing them against CoinGecko's minute candles (${i + 1} of ${parts.length})…`, 0.1 + (0.9 * i) / parts.length);
      for (let attempt = 0; ; attempt++) {
        try {
          costs.push(...(await api("/v1/price", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ swaps: parts[i] }) })).costs);
          break;
        } catch (e) {
          if (e.status !== 503 || attempt >= 12) throw e;
          const wait = e.retryAfter ?? 20;
          if (wait > 5) status("CoinGecko's free plan allows 30 requests a minute. Waiting a moment, then carrying on…");
          await new Promise((r) => setTimeout(r, wait * 1000));
        }
      }
    }
    status(`Done: ${n(found.swaps.length, "swap")} from ${n(found.scanned, "transaction")}${found.complete ? "" : " (the most recent ones; the period had more)"}.`, 1);
    render(wallet, days, costs.sort((a, b) => b.timestamp - a.timestamp));
  } catch (e) {
    status("");
    $("statusText").innerHTML = `<span class="error">${esc(e.message)}</span>`;
  } finally {
    $("form").querySelector("button[type=submit]").disabled = false;
  }
}

function summarize(costs) {
  const t = { counted: 0, volume: 0, cost: 0, appFees: 0, feeSwaps: 0, fees: 0, worse: 0, better: 0, fair: 0, noisy: 0, excluded: 0 };
  for (const c of costs) {
    t.fees += c.feesUsd || 0;
    t[c.verdict]++;
    if (c.verdict === "excluded" || c.gaveUsd == null || c.costUsd == null) continue;
    t.counted++;
    t.volume += c.gaveUsd;
    t.cost += c.costUsd;
    if (c.appFeeUsd) {
      t.appFees += c.appFeeUsd;
      t.feeSwaps++;
    }
  }
  t.pct = t.volume ? (t.cost / t.volume) * 100 : 0;
  return t;
}

function groupBy(costs, key) {
  const m = new Map();
  for (const c of costs) {
    if (c.verdict === "excluded" || c.gaveUsd == null) continue;
    const k = key(c);
    const g = m.get(k) || { name: k, n: 0, volume: 0, cost: 0, appFees: 0, worst: null };
    g.n++;
    g.volume += c.gaveUsd;
    g.cost += c.costUsd;
    g.appFees += c.appFeeUsd || 0;
    if (!g.worst || c.costPct > g.worst.costPct) g.worst = c;
    m.set(k, g);
  }
  return [...m.values()].map((g) => ({ ...g, pct: g.volume ? (g.cost / g.volume) * 100 : 0 })).sort((a, b) => b.volume - a.volume);
}

function table(el, rows, label) {
  const max = Math.max(0.01, ...rows.map((r) => Math.abs(r.pct)));
  el.innerHTML =
    `<tr><th>${label}</th><th class="num">Swaps</th><th class="num">Traded</th><th class="num">Cost</th><th class="num">of which app fees</th><th class="num">Cost %</th></tr>` +
    rows
      .map(
        (r) =>
          `<tr><td>${esc(r.name)}</td><td class="num">${r.n}</td><td class="num">${usd(r.volume, 0)}</td><td class="num ${r.cost > 0 ? "red" : "green"}">${usd(r.cost)}</td><td class="num">${r.appFees ? usd(r.appFees) : "–"}</td>` +
          `<td class="num">${pct(r.pct)}<span class="meter ${r.pct < 0 ? "neg" : ""}" style="width:${Math.round((Math.abs(r.pct) / max) * 60)}px"></span></td></tr>`,
      )
      .join("");
}

function swapRow(c) {
  const when = new Date(c.timestamp * 1000);
  const gaveSym = symbolOf(c.gave.mint, c);
  const gotSym = symbolOf(c.got.mint, c);
  const r = c.ref;
  const expected = c.expectedGot != null ? `${amount(c.expectedGot)} ${esc(gotSym)}` : "–";
  const evidence = r
    ? `<p>Market price: <b>1 ${esc(r.pricedSymbol)} = ${amount(r.price)} ${esc(r.unitSymbol)}</b>, the close of the ${new Date(r.candleTime * 1000).toISOString().slice(11, 16)} UTC candle of <a href="https://www.geckoterminal.com/solana/pools/${r.pool}" target="_blank" rel="noopener">${esc(r.poolName)}</a> (${esc(r.dex)}), the last minute before your swap.</p>
       <p>At that price, your ${amount(c.gave.amount)} ${esc(gaveSym)} was worth ${expected}. You got ${amount(c.got.amount)} ${esc(gotSym)}: ${c.costPct >= 0 ? "a cost of" : "a gain of"} ${pct(Math.abs(c.costPct), 3)}${c.costUsd != null ? ` (${usd(Math.abs(c.costUsd))})` : ""}.</p>
       <p>The price moved ${pct(r.noisePct, 3)} within that minute.</p>
       ${c.appFee ? `<p>Of that, <b>${amount(c.appFee.amount)} ${esc(gaveSym)}</b>${c.appFeeUsd != null ? ` (${usd(c.appFeeUsd)})` : ""} was paid on the side as an app fee: ${pct((c.appFee.amount / c.gave.amount) * 100, 3)} of what you gave, to ${c.appFee.to.map((a) => `<a href="https://solscan.io/account/${a}" target="_blank" rel="noopener">${short(a)}</a>`).join(", ")}.</p>` : ""}`
    : "";
  return `<details class="swap"><summary>
      <span class="when">${when.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${when.toTimeString().slice(0, 5)}</span>
      <span class="what">${amount(c.gave.amount)} ${esc(gaveSym)} → ${amount(c.got.amount)} ${esc(gotSym)}<small>${esc(c.route)}${c.gaveUsd != null ? ` · ${usd(c.gaveUsd)}` : ""}</small></span>
      <span class="chipcell"><span class="chip ${c.verdict}">${c.verdict}</span></span>
      <span class="pct ${c.verdict === "worse" ? "red" : c.verdict === "better" ? "green" : ""}">${c.costPct != null ? pct(c.costPct) : ""}</span>
      <span class="usd">${c.verdict !== "excluded" && c.costUsd != null ? usd(c.costUsd) : ""}</span>
    </summary><div class="body">
      ${c.note ? `<p>${esc(c.note)}.</p>` : ""}${evidence}
      <p>Network fee and tips: ${usd(c.feesUsd, 4)} · <a href="https://solscan.io/tx/${c.signature}" target="_blank" rel="noopener">Transaction on Solscan</a></p>
    </div></details>`;
}

function render(wallet, days, costs) {
  const t = summarize(costs);
  const big = $("costBig");
  big.textContent = usd(t.cost);
  big.className = `big ${t.cost > 0 ? "bad" : "good"}`;
  $("costLine").textContent = t.counted
    ? `Your ${t.counted === 1 ? "one measured swap" : `${t.counted} measured swaps`} (${usd(t.volume, 0)}) ${Math.abs(t.pct) < 0.01 ? "got within 0.01% of" : `got ${pct(Math.abs(t.pct))} ${t.cost >= 0 ? "less" : "more"} than`} CoinGecko's market price the minute before ${t.counted === 1 ? "it" : "each one"}.`
    : "None of these swaps could be measured.";
  $("feeLine").textContent = `${t.appFees ? `${usd(t.appFees)} of that was app fees paid on the side, on ${n(t.feeSwaps, "swap")}. ` : ""}Plus ${usd(t.fees)} in network fees and tips. ${short(wallet)}, last ${days} days.`;
  const worst = costs.filter((c) => c.verdict === "worse" && c.costUsd != null).sort((a, b) => b.costUsd - a.costUsd)[0];
  $("cards").innerHTML = [
    [t.worse, "worse than the market"],
    [t.fair + t.better, "fair or better"],
    [t.noisy, "within the market's noise"],
    [t.excluded, "not measured"],
    t.appFees ? [usd(t.appFees), "app fees paid on the side"] : null,
    worst ? [usd(worst.costUsd), `costliest swap (${pct(worst.costPct)})`] : null,
  ]
    .filter(Boolean)
    .map(([b, s]) => `<div class="card"><b>${b}</b><span>${s}</span></div>`)
    .join("");
  table($("routes"), groupBy(costs, (c) => c.route), "Router");
  table($("tokens"), groupBy(costs, (c) => (c.ref ? `${c.ref.pricedSymbol} / ${c.ref.unitSymbol}` : "?")), "Pair");
  $("swaps").innerHTML = costs.map(swapRow).join("");
  const link = `${location.origin}/?wallet=${wallet}&days=${days}`;
  $("shareLink").href = link;
  $("report").hidden = false;
}

$("form").addEventListener("submit", (e) => {
  e.preventDefault();
  const wallet = $("wallet").value.trim();
  const days = $("days").value;
  history.replaceState(null, "", `/?wallet=${wallet}&days=${days}`);
  run(wallet, days);
});

// Fills in the address of a browser wallet (Phantom, Solflare, Backpack). Connecting shares only the public key.
$("connect").addEventListener("click", async () => {
  const provider = window.phantom?.solana || window.solflare || window.backpack || window.solana;
  if (!provider) {
    status("No Solana wallet found in this browser. Paste an address instead.");
    return;
  }
  try {
    const res = await provider.connect();
    $("wallet").value = (res?.publicKey || provider.publicKey).toString();
    $("form").requestSubmit();
  } catch {
    status("The wallet didn't connect.");
  }
});

const q = new URLSearchParams(location.search);
if (q.get("wallet")) {
  $("wallet").value = q.get("wallet");
  if (q.get("days")) $("days").value = q.get("days");
  run(q.get("wallet"), $("days").value);
}
