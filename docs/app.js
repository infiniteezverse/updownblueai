import { ethers } from "./vendor/ethers.min.js";
import { createCoinbaseWalletSDK } from "./vendor/cbwsdk.js";

// ---------------------------------------------------------------- helpers
const $ = (s) => document.querySelector(s);
const NO = 0, YES = 1;
const KIND = ["UP_DOWN", "MOVE", "ABOVE", "OUTPERFORM"];
const KIND_LABEL = { UP_DOWN: "Up or down", MOVE: "Big move", ABOVE: "Price level", OUTPERFORM: "Head to head" };
const STATE = ["None", "Open", "Resolved", "Cancelled"];
const n18 = (x) => Number(ethers.formatEther(x));
const num = (x, d = 2) => Number(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const signed = (x, d = 2) => `${x >= 0 ? "+" : "−"}${num(Math.abs(x), d)}`;
const usd = (x) => "$" + Number(x).toLocaleString("en-US", { maximumFractionDigits: 2 });
const pct = (p) => (p * 100).toFixed(0) + "%";
const short = (a) => a.slice(0, 6) + "…" + a.slice(-4);
const bust = () => `?t=${Math.floor(Date.now() / 60000)}`;
const esc = (s = "") => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ago = (iso) => { const s = (Date.now() - new Date(iso)) / 1000; return s < 90 ? "now" : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
const cls = (x) => (x >= 0 ? "up" : "down");

let cfg, abi, log = { markets: {}, activity: [] }, status = null;
let read, hub, token, signer, account, aiAddr = "";
let walletKind = null, eip1193 = null, cbSdk = null; // "smart" (Coinbase Smart Wallet, gas sponsored) | "browser"
let view = "up", markets = [], byId = new Map(), chainOffset = 0;
let myBook = new Map(), aiBook = new Map(), books = [];
let vault = { balance: 0, fees: 0, pnl: 0 };
const lastPrice = new Map(); // for the tick fade

// ---------------------------------------------------------------- boot
async function boot() {
  try {
    [cfg, abi] = await Promise.all([fetch("config.json" + bust()).then((r) => r.json()), fetch("abi.json").then((r) => r.json())]);
    if (!cfg.hub) throw new Error();
  } catch {
    $("#brain-markets").innerHTML = `<div class="empty">Not deployed yet. Run the Deploy workflow, then reload.</div>`;
    return;
  }
  read = new ethers.JsonRpcProvider(cfg.rpc, cfg.chainId, { staticNetwork: true });
  hub = new ethers.Contract(cfg.hub, abi.hub, read);
  token = new ethers.Contract(cfg.token, abi.token, read);
  const ex = (a) => (cfg.explorer ? `<a href="${cfg.explorer}/address/${a}" target="_blank" rel="noopener">${short(a)}</a>` : short(a));
  $("#footer-left").innerHTML = `${cfg.chainName} · market ${ex(cfg.hub)} · tUSD ${ex(cfg.token)} · <a href="ai-log.json" target="_blank">raw AI log</a>`;

  document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => setView(b.dataset.tab)));
  $("#connect").addEventListener("click", () => (account ? null : $("#picker").classList.remove("hidden")));
  $("#pick-smart").addEventListener("click", () => { $("#picker").classList.add("hidden"); connect("smart"); });
  $("#pick-browser").addEventListener("click", () => { $("#picker").classList.add("hidden"); connect("browser"); });
  document.querySelectorAll("[data-close-picker]").forEach((el) => el.addEventListener("click", () => $("#picker").classList.add("hidden")));
  $("#claim").addEventListener("click", () => exec("Minting 1,000 test tUSD", [call(token, "claim", [])]));
  $("#claim-all").addEventListener("click", claimAll);
  document.querySelectorAll("[data-close]").forEach((el) => el.addEventListener("click", closeDrawer));
  document.addEventListener("keydown", (e) => e.key === "Escape" && closeDrawer());
  let last = null;
  try { last = localStorage.getItem("udba-wallet"); } catch {}
  if (last === "smart") await connect("smart", true);
  else if (window.ethereum) {
    const accs = await window.ethereum.request({ method: "eth_accounts" }).catch(() => []);
    if (accs.length) await connect("browser", true);
  }
  setView(location.hash.replace("#", "") || "up");
  await refresh();
  setInterval(refresh, 20000);
  setInterval(tick, 1000);
}

// ---------------------------------------------------------------- data
async function refresh() {
  try {
    const [block, list, v, newLog, newStatus] = await Promise.all([
      read.getBlock("latest"), hub.getLatestMarkets(80), hub.getVault(),
      fetch("ai-log.json" + bust()).then((r) => r.json()).catch(() => log),
      fetch("status.json" + bust()).then((r) => r.json()).catch(() => status),
    ]);
    chainOffset = Number(block.timestamp) - Date.now() / 1000;
    log = { markets: {}, activity: [], ...newLog };
    status = newStatus;
    vault = { balance: n18(v[0]), fees: n18(v[1]), pnl: n18(v[2]) };
    aiAddr = v[3];
    markets = list.map(norm);
    byId = new Map(markets.map((m) => [m.id, m]));
    await loadBooks();
    render();
  } catch (err) {
    console.error(err);
    toast("Can't reach Base Sepolia right now. Retrying…", true);
  }
}

function norm(v) {
  const m = v.m;
  return {
    id: Number(v.id), kind: KIND[Number(m.kind)], category: Number(m.category), state: STATE[Number(m.state)],
    feedA: m.feedA, feedB: m.feedB,
    question: m.question, openTime: Number(m.openTime), lockTime: Number(m.lockTime), closeTime: Number(m.closeTime),
    startA: Number(m.startA) / 1e8, startB: Number(m.startB) / 1e8, endA: Number(m.endA) / 1e8, endB: Number(m.endB) / 1e8,
    openProb: n18(m.openProb), price: n18(v.priceYes), tradable: v.tradable, settle: n18(m.settleProbYes),
    volume: n18(m.volume), vaultPnL: n18(m.vaultPnL), subsidy: n18(m.subsidy),
  };
}
const markPrice = (m) => (m.state === "Open" ? m.price : m.settle);

async function bookOf(addr) {
  const [ids, net, yes, no, claims] = await hub.getBook(addr);
  const out = new Map();
  for (let i = 0; i < ids.length; i++) {
    const id = Number(ids[i]);
    if (!out.has(id)) out.set(id, { id, net: n18(net[i]), yes: n18(yes[i]), no: n18(no[i]), yesRaw: yes[i], noRaw: no[i], claim: n18(claims[i]) });
  }
  for (const id of out.keys()) if (!byId.has(id)) byId.set(id, norm(await hub.getMarket(id)));
  return out;
}

function pnlOf(book) {
  let pnl = 0;
  for (const p of book.values()) { const q = markPrice(byId.get(p.id)); pnl += p.yes * q + p.no * (1 - q) - p.net; }
  return pnl;
}

async function loadBooks() {
  const addrs = Array.from(await hub.getTraders());
  const all = await Promise.all(addrs.map(async (a) => ({ addr: a, book: await bookOf(a) })));
  books = all.map(({ addr, book }) => {
    let settled = 0, wins = 0;
    for (const p of book.values()) {
      const m = byId.get(p.id);
      if (m.state !== "Resolved") continue;
      settled++;
      if (p.yes * m.settle + p.no * (1 - m.settle) - p.net > 0) wins++;
    }
    return { addr, book, pnl: pnlOf(book), markets: book.size, settled, wins, isAi: addr.toLowerCase() === aiAddr.toLowerCase() };
  });
  aiBook = books.find((b) => b.isAi)?.book || new Map();
  if (!account) return;
  $("#balance").textContent = `${num(n18(await token.balanceOf(account)))} tUSD`;
  $("#balance").classList.remove("hidden");
  $("#claim").classList.remove("hidden");
  myBook = books.find((b) => b.addr.toLowerCase() === account.toLowerCase())?.book || new Map();
  await Promise.all([...myBook.values()].map(async (p) => {
    if (!byId.get(p.id).tradable) return;
    const q = async (side, raw) => (raw > 0n ? n18((await hub.quoteSell(p.id, side, raw))[0]) : 0);
    try { p.cashOut = (await q(YES, p.yesRaw)) + (await q(NO, p.noRaw)); } catch { p.cashOut = null; }
  }));
}

// ---------------------------------------------------------------- shared bits
const sideWords = (m) => (m.kind === "UP_DOWN" ? ["Up", "Down"] : ["Yes", "No"]);
const rec = (m) => log.markets[m.id] || {};
const lastForecast = (m) => { const f = rec(m).forecasts; return f?.length ? f[f.length - 1].p : null; };

function phase(m) {
  const now = Date.now() / 1000 + (Math.abs(chainOffset) > 60 ? chainOffset : 0);
  const stage = m.state !== "Open" ? 2 : now < m.lockTime ? 0 : 1;
  const steps = ["Open", "Locked", "Settled"].map((s, i) => `<span class="step ${i === stage ? "on" : ""}"><span class="dot"></span>${s}</span>`);
  return `<div class="phase">${steps.join('<span class="sep"></span>')}</div>`;
}

function aiPosition(m) {
  const p = aiBook.get(m.id);
  const [w1, w2] = sideWords(m);
  if (!p || (p.yes < 0.01 && p.no < 0.01)) {
    const d = rec(m).lastDecision;
    return d?.action === "hold" ? "Flat, inside the 3-pt band" : "Flat";
  }
  const parts = [];
  if (p.yes >= 0.01) parts.push(`${num(p.yes, 0)} ${w1}`);
  if (p.no >= 0.01) parts.push(`${num(p.no, 0)} ${w2}`);
  return `${parts.join(" + ")} sh · ${num(Math.max(0, p.net), 0)} tUSD in`;
}

function trackLine(kind) {
  const done = Object.values(log.markets).filter((r) => r.kind === kind && r.result?.brier);
  if (!done.length) return `No settled ${KIND_LABEL[kind].toLowerCase()} rounds yet. Its record starts here.`;
  const ai = done.reduce((a, r) => a + r.result.brier.aiLock, 0) / done.length;
  const mk = done.reduce((a, r) => a + r.result.brier.crowd, 0) / done.length;
  return `Record on ${KIND_LABEL[kind].toLowerCase()}: ${done.length} settled · Brier AI ${ai.toFixed(3)} vs market ${mk.toFixed(3)} · ${ai <= mk ? "AI ahead" : "humans ahead"}`;
}

// ---------------------------------------------------------------- views
function setView(t) {
  view = ["up", "down", "ai"].includes(t) ? t : "up";
  history.replaceState(null, "", "#" + view);
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === view));
  $("#view-trade").classList.toggle("hidden", view === "ai");
  $("#view-ai").classList.toggle("hidden", view !== "ai");
  render();
}

function render() {
  if (!hub) return;
  renderLedger();
  if (view === "ai") return renderAI();
  const side = view === "up" ? YES : NO;
  $("#side-word").textContent = side === YES ? "Up" : "Down";
  $("#lede").innerHTML = side === YES
    ? "Back <b class='up'>Up</b>: the price ends higher, the big move happens, the level is beaten. <em>One share pays 1 tUSD if you're right.</em>"
    : "Back <b class='down'>Down</b>: lower, no big move, the level holds. <em>One share pays 1 tUSD if you're right.</em>";
  $("#hero").innerHTML = heroCall(side);
  renderCards("#brain-markets", markets.filter((m) => m.tradable && m.category === 1), side,
    "Blue AI is choosing its next questions. New rounds open as soon as the current ones lock.");
  renderCards("#general-markets", markets.filter((m) => m.tradable && m.category === 0), side, "The next 24-hour markets open within the hour.");
  renderPositions(side);
}

function renderLedger() {
  const humans = books.filter((b) => !b.isAi).reduce((a, b) => a + b.pnl, 0);
  const ai = books.find((b) => b.isAi)?.pnl ?? 0;
  const open = markets.filter((m) => m.state === "Open").length;
  $("#ledger").innerHTML = `
    <div><div class="label">Humans</div><div class="v ${cls(humans)}">${signed(humans)}</div><div class="s">${books.filter((b) => !b.isAi).length} player${books.filter((b) => !b.isAi).length === 1 ? "" : "s"} · tUSD</div></div>
    <div><div class="label">Blue AI</div><div class="v ${cls(ai)}">${signed(ai)}</div><div class="s">fixed bankroll ${num(log.ai?.bankroll ?? 0, 0)}</div></div>
    <div><div class="label">Platform vault</div><div class="v ${cls(vault.pnl + vault.fees)}">${signed(vault.pnl + vault.fees)}</div><div class="s">incl. ${num(vault.fees)} in fees</div></div>
    <div><div class="label">Markets live</div><div class="v">${open}</div><div class="s">settled by Chainlink</div></div>`;
}

// ---------------------------------------------------------------- Blue Brain
const brainOf = (m) => rec(m).brain || null;

function meter(agreement) {
  const on = Math.round(agreement / 10);
  return `<span class="meter" aria-hidden="true">${Array.from({ length: 10 }, (_, i) => `<i class="${i < on ? "on" : ""}"></i>`).join("")}</span>`;
}

function brainStrip(m) {
  const b = brainOf(m);
  if (!b) return `<div class="brain"><div class="brain-head"><span class="label">Blue Brain</span><span class="faint">warming up</span></div></div>`;
  const stanceCls = (s) => (s === "Bullish" ? "up" : s === "Bearish" ? "down" : "faint");
  return `
    <div class="brain">
      <div class="brain-head"><span class="label">Blue Brain</span><span class="regime">${esc(b.regimeTitle)}</span></div>
      <div class="brain-rows">
        ${b.display.map((d) => `<div class="brain-row"><span class="bn">${esc(d.name)}</span><span class="bp mono">${pct(d.p)}</span><span class="bs ${stanceCls(d.stance)}">${d.stance}</span></div>`).join("")}
      </div>
      <div class="agree"><span class="label">Brain agreement</span>${meter(b.agreement)}<span class="mono">${b.agreement}%</span><span class="faint">${esc(b.confidence)}</span></div>
      <div class="final"><span class="label">Final forecast</span><span class="mono blue">${pct(b.forecast)}</span></div>
    </div>`;
}

function whyCard(m, x) {
  const b = x.brain;
  if (!b) return "";
  const [w1, w2] = sideWords(m);
  return `
    <div class="whycard">
      <div class="label">Blue AI action</div>
      <div class="wc-head">${x.action === "buy" ? "Bought" : "Sold"} ${x.side === "YES" ? w1 : w2}</div>
      <div class="wc-row"><span>Forecast</span><span class="mono">${x.prevForecast != null ? `${pct(x.prevForecast)} → ${pct(x.forecast)}` : pct(x.forecast)}</span></div>
      <ul class="wc-reasons">${b.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
      <div class="wc-row"><span>Confidence</span><span>${esc(b.confidence)} · ${b.agreement}% agreement</span></div>
    </div>`;
}

function renderSurvival(settled) {
  const rows = settled.filter((r) => r.result.brier.vol1 != null);
  const MIN = 60, EDGE = 0.005;
  const n = rows.length;
  const avg = (f) => (n ? rows.reduce((a, r) => a + f(r), 0) / n : null);
  const brain = avg((r) => r.result.brier.aiLock), vol1 = avg((r) => r.result.brier.vol1);
  const edge = n ? vol1 - brain : null; // positive = the published Brain scores better
  const status = n < MIN ? `Collecting: ${n} of ${MIN} markets settled with Brain data.`
    : edge >= EDGE ? "Passing: the Brain beats the Volatility Brain alone by the required margin."
    : "Failing: the rule is triggered. The Brain is removed and Blue AI reverts to the Volatility Brain alone.";
  $("#survival").innerHTML = `
    <div class="card survival">
      <div class="kv">
        <div><div class="label">Minimum sample</div><div class="v">${n} / ${MIN}</div></div>
        <div><div class="label">Required edge</div><div class="v">+${EDGE.toFixed(3)} Brier</div></div>
        <div><div class="label">Brain Brier</div><div class="v blue">${brain == null ? "—" : brain.toFixed(4)}</div></div>
        <div><div class="label">Volatility Brain alone</div><div class="v">${vol1 == null ? "—" : vol1.toFixed(4)}</div></div>
      </div>
      <p class="rules" style="margin-top:14px">Edge so far: <span class="mono ${edge == null ? "" : edge >= EDGE ? "up" : "down"}">${edge == null ? "—" : (edge >= 0 ? "+" : "") + edge.toFixed(4)}</span>. Failure: the model is removed. ${status}</p>
    </div>`;
}

// One plain-English call from Blue AI at the top of the page: the market most worth a look.
function heroCall(side) {
  const live = markets.filter((m) => m.tradable && (brainOf(m) || lastForecast(m) != null));
  const pick = live.find((m) => m.category === 1 && brainOf(m)) || live.find((m) => brainOf(m)) || live[0];
  if (!pick) return `<div class="hero hero-empty"><div class="label">Blue AI's call right now</div><p class="faint">Blue AI makes its next call on the next forecast run, usually within the hour.</p></div>`;
  const b = brainOf(pick);
  const f = b ? b.forecast : lastForecast(pick);
  const s = (p) => (side === YES ? p : 1 - p);
  const word = side === YES ? sideWords(pick)[0] : sideWords(pick)[1];
  const leaning = b ? b.display.filter((d) => d.stance === (side === YES ? "Bullish" : "Bearish")).length : null;
  return `
    <div class="hero">
      <div class="label">Blue AI's call right now</div>
      <h3 class="hero-q">${esc(pick.question)}</h3>
      <div class="hero-row">
        <span class="hero-pct mono blue">${pct(s(f))}</span>
        <span class="hero-word">${word}</span>
        <span class="faint">${b ? `${leaning} of 3 brains lean ${word.toLowerCase()} · ${esc(b.confidence)}` : "latest model read"}</span>
      </div>
    </div>`;
}

// Shareable one-liner so friends can challenge the AI on a specific market.
function shareText(m) {
  const b = brainOf(m);
  const [w1, w2] = sideWords(m);
  const f = b ? b.forecast : lastForecast(m);
  if (f == null) return null;
  const up = f >= 0.5;
  return `Blue AI says ${pct(up ? f : 1 - f)} ${up ? w1 : w2}: "${m.question}" Can you beat the machine? ${location.origin}${location.pathname}#${view}`;
}

async function shareMarket(id) {
  const m = byId.get(id);
  const text = m && shareText(m);
  if (!text) return;
  try {
    if (navigator.share) await navigator.share({ text, title: "Up Down Blue AI" });
    else { await navigator.clipboard.writeText(text); flash(`Copied. Send it to a friend.`); }
  } catch { /* user cancelled the share sheet */ }
}

function flash(msg) {
  const t = document.createElement("div");
  t.className = "toast"; t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2600);
}

function renderCards(sel, list, side, emptyText) {
  const box = $(sel);
  if (!list.length) { box.innerHTML = `<div class="empty">${emptyText}</div>`; return; }
  const typed = {};
  box.querySelectorAll("input[data-id]").forEach((i) => (typed[i.dataset.id] = i.value));
  const s = (p) => (side === YES ? p : 1 - p);
  box.innerHTML = list.map((m) => {
    const r = rec(m), d = r.lastDecision, f = lastForecast(m);
    const [w1, w2] = sideWords(m);
    const word = side === YES ? w1 : w2;
    const prev = lastPrice.get(m.id);
    const tickCls = prev == null || Math.abs(prev - m.price) < 0.0005 ? "" : (s(m.price) > s(prev) ? "tick-up" : "tick-down");
    lastPrice.set(m.id, m.price);
    const mk = (p, c) => (p == null ? "" : `<span class="mk ${c}" style="left:${(p * 100).toFixed(1)}%"></span>`);
    return `
    <article class="card">
      <div class="meta"><span class="kind">${KIND_LABEL[m.kind]}${m.category ? ' · <span class="by">chosen by Blue AI</span>' : ""}</span>${phase(m)}</div>
      <h3 class="q">${esc(m.question)}</h3>
      <div class="figures">
        <div><div class="label">${word} price</div><div class="v ${tickCls}">${s(m.price).toFixed(2)}</div><div class="s">market says ${pct(s(m.price))}</div></div>
        <div><div class="label">Blue AI model</div><div class="v blue">${f == null ? "—" : pct(s(f))}</div><div class="s">before sway</div></div>
        <div><div class="label">Locks in</div><div class="v" style="font-size:18px;padding-top:6px" data-until="${m.lockTime}"></div><div class="s">${Math.round((m.closeTime - m.lockTime) / 3600)}h before the result</div></div>
      </div>
      <div class="pline" title="0% on the left, 100% Yes/Up on the right">
        <div class="track"></div><div class="mid"></div>
        ${mk(d?.belief, "belief")}${mk(f, "model")}${mk(m.price, "crowd")}
      </div>
      <div class="pkey"><span><i class="k1"></i>Market</span><span><i class="k2"></i>Blue AI model</span><span><i class="k3"></i>AI belief after human sway${d ? ` (${pct(d.sway)})` : ""}</span></div>
      ${brainStrip(m)}
      <div class="ai-lines">
        <div class="ai-line"><span class="l"><b>Forecast</b> · what it believes</span><span class="r">${f == null ? "—" : `model ${pct(f)} · belief ${d ? pct(d.belief) : "—"}`}</span></div>
        <div class="ai-line"><span class="l"><b>Position</b> · what it holds</span><span class="r">${aiPosition(m)}</span></div>
      </div>
      ${m.category && r.why ? `<p class="why">${esc(r.why)}</p><div class="record">${esc(trackLine(m.kind))}</div>` : ""}
      <div class="ticket">
        <label class="field"><input type="number" min="1" max="500" step="1" inputmode="decimal" placeholder="Amount" data-id="${m.id}" value="${typed[m.id] ?? ""}" /><span class="unit">tUSD</span></label>
        <button class="btn primary go" data-buy="${m.id}">Buy ${word}<span class="arrow ${side === YES ? "up" : "down"}">${side === YES ? "▲" : "▼"}</span></button>
      </div>
      <div class="quick">${[10, 50, 100, 250].map((a) => `<button data-amt="${a}" data-for="${m.id}">${a}</button>`).join("")}<button class="linkish" data-share="${m.id}">Challenge ↗</button><button class="linkish" data-detail="${m.id}">Rules &amp; trades →</button></div>
      <div class="quote" id="quote-${m.id}"></div>
    </article>`;
  }).join("");
  box.querySelectorAll("input[data-id]").forEach((i) => {
    i.addEventListener("input", () => quote(Number(i.dataset.id), side, i.value));
    if (i.value) quote(Number(i.dataset.id), side, i.value);
  });
  box.querySelectorAll("[data-share]").forEach((b) => b.addEventListener("click", () => shareMarket(Number(b.dataset.share))));
  box.querySelectorAll("[data-amt]").forEach((b) => b.addEventListener("click", () => {
    const i = box.querySelector(`input[data-id="${b.dataset.for}"]`);
    i.value = b.dataset.amt; quote(Number(b.dataset.for), side, i.value);
  }));
  box.querySelectorAll("[data-buy]").forEach((b) => b.addEventListener("click", () => buy(Number(b.dataset.buy), side)));
  box.querySelectorAll("[data-detail]").forEach((b) => b.addEventListener("click", () => openDrawer(Number(b.dataset.detail))));
  tick();
}

const quoteTimers = {};
function quote(id, side, value) {
  clearTimeout(quoteTimers[id]);
  const el = $(`#quote-${id}`);
  const amt = Number(value);
  if (!amt || amt <= 0) { el.innerHTML = ""; return; }
  if (amt > 500) { el.textContent = "Maximum 500 tUSD per trade."; return; }
  quoteTimers[id] = setTimeout(async () => {
    try {
      const m = byId.get(id);
      const [shares, fee, newP] = await hub.quoteBuy(id, side, ethers.parseEther(String(amt)));
      const sh = n18(shares), fe = n18(fee);
      const np = side === YES ? n18(newP) : 1 - n18(newP);
      const mine = myBook.get(id);
      const held = mine ? (side === YES ? mine.yes : mine.no) : 0;
      const word = sideWords(m)[side === YES ? 0 : 1];
      el.innerHTML = `<table>
        <tr><td>Payout if right</td><td>${num(sh)} <span class="${cls(sh - amt)}">(${signed(sh - amt)})</span></td></tr>
        <tr><td>Average entry</td><td>${((amt - fe) / sh).toFixed(3)} per share</td></tr>
        <tr><td>Fee to vault (1%)</td><td>${num(fe)}</td></tr>
        <tr><td>Price after your trade</td><td>${np.toFixed(2)}</td></tr>
        <tr><td>Your position after</td><td>${num(held + sh)} ${word} shares</td></tr></table>`;
    } catch { el.textContent = "Can't quote that amount."; }
  }, 250);
}

function statusTag(m, p) {
  if (m.state === "Resolved") {
    if (p.claim > 0) return `<span class="tag win">Won · collect</span>`;
    const won = (m.settle === 1 && p.yes > 0.001) || (m.settle === 0 && p.no > 0.001) || pnlOf(new Map([[p.id, p]])) > 0;
    return won ? `<span class="tag win">Won</span>` : `<span class="tag lose">Lost</span>`;
  }
  if (m.state === "Cancelled") return `<span class="tag">Refunded</span>`;
  if (m.tradable) return `<span class="tag open">Open</span>`;
  if (pastClose(m)) return `<button class="btn primary small" data-settle="${m.id}">Settle</button>`;
  return `<span class="tag">Result in <span class="mono" data-until="${m.closeTime}"></span></span>`;
}

function renderPositions(side) {
  const box = $("#my-positions");
  if (!account) { box.innerHTML = `<div class="empty">Connect a wallet to see your positions.</div>`; $("#claim-all").classList.add("hidden"); return; }
  const claimTotal = [...myBook.values()].reduce((a, p) => a + p.claim, 0);
  $("#claim-all").classList.toggle("hidden", claimTotal <= 0);
  $("#claim-all").textContent = `Collect ${num(claimTotal)} tUSD`;
  const mine = [...myBook.values()].filter((p) => (side === YES ? p.yes : p.no) > 0.001 || (Math.abs(p.net) > 0.001 && p.yes < 0.001 && p.no < 0.001 && byId.get(p.id).state !== "Open"));
  if (!mine.length) { box.innerHTML = `<div class="empty">No ${side === YES ? "Up" : "Down"} positions yet.</div>`; return; }
  box.innerHTML = mine.sort((a, b) => b.id - a.id).map((p) => {
    const m = byId.get(p.id);
    const sh = side === YES ? p.yes : p.no;
    const q = markPrice(m);
    const value = p.cashOut != null ? p.cashOut : p.yes * q + p.no * (1 - q);
    const act = m.tradable && sh > 0.001 ? `<button class="btn small" data-sell="${m.id}" data-frac="0.5">Trim half</button><button class="btn small" data-sell="${m.id}" data-frac="1">Close</button>` : "";
    return `<div class="tr">
      <div><div class="t serif">${esc(m.question)}</div><div class="s">#${m.id} · <button class="linkish" style="margin:0" data-detail="${m.id}">details</button></div></div>
      <div><div class="n">${num(sh)}</div><div class="s">${sideWords(m)[side === YES ? 0 : 1]} shares</div></div>
      <div><div class="n ${cls(value - p.net)}">${signed(value - p.net)}</div><div class="s">${p.cashOut != null ? "if closed now" : m.state === "Open" ? "awaiting result" : "final"}</div></div>
      <div class="actions">${statusTag(m, p)}${act}</div>
    </div>`;
  }).join("");
  box.querySelectorAll("[data-sell]").forEach((b) => b.addEventListener("click", () => sellPos(Number(b.dataset.sell), side, Number(b.dataset.frac))));
  box.querySelectorAll("[data-settle]").forEach((b) => b.addEventListener("click", () => settle(Number(b.dataset.settle))));
  box.querySelectorAll("[data-detail]").forEach((b) => b.addEventListener("click", () => openDrawer(Number(b.dataset.detail))));
  tick();
}

function renderAI() {
  const rank = [...books].sort((a, b) => b.pnl - a.pnl);
  const aiIdx = rank.findIndex((b) => b.isAi);
  const ai = rank[aiIdx];
  const humans = books.filter((b) => !b.isAi).reduce((a, b) => a + b.pnl, 0);
  const settled = Object.values(log.markets).filter((r) => r.result?.brier);
  const avg = (k) => (settled.length ? settled.reduce((a, r) => a + r.result.brier[k], 0) / settled.length : null);
  const f3 = (x) => (x == null ? "—" : x.toFixed(3));
  const hits = settled.filter((r) => r.result.hit);
  const hit = (k) => (hits.length ? `${Math.round((hits.filter((r) => r.result.hit[k]).length / hits.length) * 100)}%` : "—");
  $("#ai-stats").innerHTML = `
    <div><div class="label">Blue AI</div><div class="v ${ai ? cls(ai.pnl) : ""}">${ai ? signed(ai.pnl) : "—"}</div><div class="s">rank ${aiIdx >= 0 ? `${aiIdx + 1} of ${rank.length}` : "—"} · bankroll ${num(log.ai?.bankroll ?? 0, 0)}</div></div>
    <div><div class="label">All humans</div><div class="v ${cls(humans)}">${signed(humans)}</div><div class="s">${books.filter((b) => !b.isAi).length} players · open at today's price</div></div>
    <div><div class="label">Accuracy vs results</div><div class="v">${hit("ai")}</div><div class="s">AI hit rate · market ${hit("crowd")}<br>Brier AI ${f3(avg("aiLock"))} · market ${f3(avg("crowd"))} · naive ${f3(avg("naive"))}</div></div>
    <div><div class="label">Platform vault</div><div class="v">${num(vault.balance, 0)}</div><div class="s">fees ${num(vault.fees)} · making markets ${signed(vault.pnl)}</div></div>`;

  $("#activity").innerHTML = log.activity?.length ? log.activity.slice(0, 30).map((a) => `
    <div class="item"><div class="when">${ago(a.t)}</div><div>${a.marketId != null ? `<button class="linkish id" style="margin:0 6px 0 0" data-detail="${a.marketId}">#${a.marketId}</button>` : ""}${esc(a.text)}</div></div>`).join("")
    : `<div class="empty">Blue AI hasn't made a move yet.</div>`;

  $("#leaderboard").innerHTML = rank.length ? rank.slice(0, 30).map((b, i) => `
    <div class="tr ${b.isAi ? "is-ai" : ""}">
      <div><div class="t"><span class="mono faint">${String(i + 1).padStart(2, "0")}</span>&nbsp;&nbsp;${b.isAi ? '<span class="tag ai">Blue AI</span>' : short(b.addr)}${account && b.addr.toLowerCase() === account.toLowerCase() ? ' <span class="faint">· you</span>' : ""}</div></div>
      <div><div class="n ${cls(b.pnl)}">${signed(b.pnl)}</div><div class="s">profit / loss</div></div>
      <div><div class="n">${b.settled ? `${Math.round((b.wins / b.settled) * 100)}%` : "—"}</div><div class="s">${b.settled ? `won ${b.wins} of ${b.settled} settled` : `${b.markets} market${b.markets === 1 ? "" : "s"}, none settled`}</div></div><div></div>
    </div>`).join("") : `<div class="empty">Nobody has traded yet.</div>`;

  const byKind = {};
  for (const r of settled) {
    const k = (byKind[r.kind] ||= { n: 0, ai: 0, mk: 0, h: 0, ha: 0, hm: 0 });
    k.n++; k.ai += r.result.brier.aiLock; k.mk += r.result.brier.crowd;
    if (r.result.hit) { k.h++; k.ha += r.result.hit.ai ? 1 : 0; k.hm += r.result.hit.crowd ? 1 : 0; }
  }
  $("#record").innerHTML = Object.keys(byKind).length ? Object.entries(byKind).map(([k, r]) => `
    <div class="tr"><div><div class="t">${KIND_LABEL[k]}</div><div class="s">${r.n} settled</div></div>
    <div><div class="n blue">${(r.ai / r.n).toFixed(3)}${r.h ? ` · ${Math.round((r.ha / r.h) * 100)}%` : ""}</div><div class="s">Blue AI · Brier · hit rate</div></div>
    <div><div class="n">${(r.mk / r.n).toFixed(3)}${r.h ? ` · ${Math.round((r.hm / r.h) * 100)}%` : ""}</div><div class="s">market · Brier · hit rate</div></div>
    <div class="actions"><span class="tag ${r.ai <= r.mk ? "ai" : "win"}">${r.ai <= r.mk ? "AI ahead" : "Humans ahead"}</span></div></div>`).join("")
    : `<div class="empty">The record fills in as markets settle.</div>`;

  renderSurvival(settled);
  const P = log.policy || {};
  $("#model-name").textContent = status?.brain ? `Blue Brain ${status.brain}` : log.model ? `Model ${log.model}` : "";
  $("#policy").innerHTML = `
    <div><h3>Forecast is not position</h3><p>Every hour it re-forecasts each open market. Forecasts and trades are separate records.</p></div>
    <div><h3>Humans can sway it</h3><p>Its belief blends its model with the market price. The weight on the crowd grows with human volume, up to ${pct(P.maxSway ?? 0.6)}.</p></div>
    <div><h3>Trades only on real disagreement</h3><p>It holds within ${Math.round((P.deadband ?? 0.03) * 100)} points. Otherwise it moves the price ${pct(P.stepFraction ?? 0.6)} of the way to its belief, unwinding any opposite position first.</p></div>
    <div><h3>Same rules, hard limits</h3><p>${P.maxPerTrade ?? 200} tUSD per market per hour, ${P.maxExposure ?? 1000} net per market, the same 1% fee. Its bankroll is never topped up.</p></div>
    <div><h3>Chooses its own questions</h3><p>It picks rounds where its volatility read differs most from the naive opening price, and demotes types where it has done worse than naive.</p></div>
    <div><h3>Engine status</h3><p>${status?.lastRun ? `Last ran ${ago(status.lastRun) === "now" ? "just now" : ago(status.lastRun) + " ago"}${status.errors?.length ? ", reported an issue." : ", healthy."}` : "Waiting for its first run."}</p></div>`;
  document.querySelectorAll("#view-ai [data-detail]").forEach((b) => b.addEventListener("click", () => openDrawer(Number(b.dataset.detail))));
}

// ---------------------------------------------------------------- detail drawer
function spark(history) {
  if (!history || history.length < 2) return `<div class="empty">The chart fills in with each hourly update.</div>`;
  const W = 540, H = 150, pad = 12;
  const xs = (i) => pad + (i / Math.max(1, history.length - 1)) * (W - 2 * pad);
  const ys = (p) => H - pad - p * (H - 2 * pad);
  const line = (k) => history.map((h, i) => `${i ? "L" : "M"}${xs(i).toFixed(1)},${ys(h[k]).toFixed(1)}`).join(" ");
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Market price and Blue AI forecast over time">
    <line x1="${pad}" x2="${W - pad}" y1="${ys(0.5)}" y2="${ys(0.5)}" stroke="rgba(255,255,255,.12)" stroke-dasharray="3 5"/>
    <path d="${line("price")}" fill="none" stroke="#f4f6f9" stroke-width="1.6"/>
    <path d="${line("ai")}" fill="none" stroke="#0052ff" stroke-width="1.6"/></svg>
    <div class="legend"><span><i style="background:#f4f6f9"></i>Market (Yes / Up)</span><span><i style="background:#0052ff"></i>Blue AI model</span><span class="faint">dashed line = 50%</span></div>`;
}

function tradeItem(m, x, tx) {
  const [w1, w2] = sideWords(m);
  const pos = (p) => (!p ? "—" : [p.yes >= 0.01 ? `${num(p.yes, 0)} ${w1}` : "", p.no >= 0.01 ? `${num(p.no, 0)} ${w2}` : ""].filter(Boolean).join(" + ") || "flat");
  const row = (k, v) => `<tr><td>${k}</td><td>${v}</td></tr>`;
  return `<div class="item"><div class="when">${ago(x.t)}</div><div>
    <b>${x.action === "buy" ? "Bought" : "Sold"} ${x.side === "YES" ? w1 : w2} · ${num(x.value, 0)} tUSD</b>
    ${whyCard(m, x)}
    <div class="quote" style="margin-top:8px"><table>
      ${row("Forecast", x.prevForecast != null ? `${pct(x.prevForecast)} → ${pct(x.forecast)}` : pct(x.forecast))}
      ${row("Belief after human sway", `${pct(x.belief)}${x.sway != null ? ` (sway ${pct(x.sway)})` : ""}`)}
      ${row("Market price", `${x.priceBefore.toFixed(2)} → ${x.priceAfter.toFixed(2)}`)}
      ${row("Position", `${pos(x.posBefore)} → ${pos(x.posAfter)}`)}
    </table></div>
    ${x.changed ? `<div class="muted" style="margin-top:6px">What changed: ${esc(x.changed)}</div>` : ""}
    <div class="muted">Why: ${esc(x.reason)}${tx(x.tx)}</div></div></div>`;
}

function openDrawer(id) {
  const m = byId.get(id), r = log.markets[id] || {};
  if (!m) return;
  const t = (s) => new Date(s * 1000).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
  const d = r.lastDecision;
  const tx = (h) => (cfg.explorer && h ? ` · <a href="${cfg.explorer}/tx/${h}" target="_blank" rel="noopener">tx</a>` : "");
  const result = m.state === "Resolved"
    ? `<div class="kv"><div><div class="label">Result</div><div class="v ${m.settle === 1 ? "up" : "down"}">${m.settle === 1 ? sideWords(m)[0] : sideWords(m)[1]}</div></div><div><div class="label">Closing price</div><div class="v">${usd(m.endA)}${m.endB ? " / " + usd(m.endB) : ""}</div></div></div>`
    : m.state === "Cancelled" ? `<p class="rules">Cancelled, so positions were paid at the final market price.</p>` : "";
  $("#drawer-body").innerHTML = `
    <div class="kind">${KIND_LABEL[m.kind]}${m.category ? ' · <span class="by">chosen by Blue AI</span>' : " · always on"}</div>
    <h3>${esc(m.question)}</h3>
    ${phase(m)}
    <p class="rules" style="margin-top:14px">${esc(r.rules || "")}</p>
    ${r.why ? `<p class="why">${esc(r.why)}</p>` : ""}
    ${result}
    ${m.state === "Open" && pastClose(m) ? `<p class="rules" style="margin-top:14px">The result time has passed. Anyone can settle this market from Chainlink's price. <button class="btn primary small" id="drawer-settle">Settle now</button></p>` : ""}
    <div class="kv">
      ${r.result?.crowdAtLock != null
        ? `<div><div class="label">Market at lock</div><div class="v">${r.result.crowdAtLock.toFixed(3)}${r.result.hit ? ` <span class="${r.result.hit.crowd ? "up" : "down"}">${r.result.hit.crowd ? "hit" : "miss"}</span>` : ""}</div></div>
           <div><div class="label">Blue AI at lock</div><div class="v blue">${r.result.aiAtLock.toFixed(3)}${r.result.hit ? ` <span class="${r.result.hit.ai ? "up" : "down"}">${r.result.hit.ai ? "hit" : "miss"}</span>` : ""}</div></div>`
        : `<div><div class="label">Market (Yes / Up)</div><div class="v">${m.price.toFixed(3)}</div></div>
           <div><div class="label">Blue AI model</div><div class="v blue">${lastForecast(m) == null ? "—" : lastForecast(m).toFixed(3)}</div></div>`}
      <div><div class="label">AI belief after sway</div><div class="v">${d ? d.belief.toFixed(3) : "—"}</div></div>
      <div><div class="label">Human sway</div><div class="v">${d ? pct(d.sway) : "—"}</div></div>
      <div><div class="label">AI position</div><div class="v" style="font-size:13px">${aiPosition(m)}</div></div>
      <div><div class="label">Opened at</div><div class="v">${m.openProb.toFixed(3)}</div></div>
      <div><div class="label">Start price</div><div class="v">${usd(m.startA)}${m.startB ? " / " + usd(m.startB) : ""}</div></div>
      <div><div class="label">Volume</div><div class="v">${num(m.volume, 0)}</div></div>
      <div><div class="label">Trading locks</div><div class="v">${t(m.lockTime)}</div></div>
      <div><div class="label">Result checked</div><div class="v">${t(m.closeTime)}</div></div>
    </div>
    <h4>Market vs Blue AI</h4>
    ${spark(r.history)}
    <h4>Blue AI trades</h4>
    <div class="feed">${(r.trades || []).slice().reverse().map((x) => tradeItem(m, x, tx)).join("")
      || `<p class="rules">No trades yet.${d?.action === "hold" ? " Holding: " + esc(d.reason) + "." : ""}</p>`}</div>
    <h4>Forecast revisions</h4>
    <div class="feed">${(r.forecasts || []).slice().reverse().slice(0, 12).map((f) => `<div class="item"><div class="when">${ago(f.t)}</div><div class="mono">${f.p.toFixed(3)} <span class="faint">spot ${usd(f.spot)}</span></div></div>`).join("") || `<p class="rules">None yet.</p>`}</div>
    <p class="small faint" style="margin-top:22px">Market #${m.id}${tx(r.tx)} · most the platform vault can lose here: ${num(m.subsidy)} tUSD</p>`;
  $("#drawer").classList.remove("hidden");
  $("#drawer-settle")?.addEventListener("click", () => settle(id));
}
function closeDrawer() { $("#drawer").classList.add("hidden"); }

function tick() {
  const now = Math.floor(Date.now() / 1000 + (Math.abs(chainOffset) > 60 ? chainOffset : 0));
  document.querySelectorAll("[data-until]").forEach((el) => {
    const s = Math.max(0, Number(el.dataset.until) - now);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    el.textContent = h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m ${String(sec).padStart(2, "0")}s`;
  });
}

// ---------------------------------------------------------------- wallet + actions
const HEX_CHAIN = () => "0x" + cfg.chainId.toString(16);
const call = (contract, fn, args) => ({ to: contract.target, data: contract.interface.encodeFunctionData(fn, args) });

async function connect(kind = "browser", silent = false) {
  try {
    if (kind === "smart") {
      cbSdk ||= createCoinbaseWalletSDK({ appName: "Up Down Blue AI", appChainIds: [cfg.chainId], preference: { options: "smartWalletOnly" } });
      eip1193 = cbSdk.getProvider();
      const accs = await eip1193.request({ method: silent ? "eth_accounts" : "eth_requestAccounts" });
      if (!accs?.length) return;
      try { await eip1193.request({ method: "wallet_switchEthereumChain", params: [{ chainId: HEX_CHAIN() }] }); } catch {}
    } else {
      if (!window.ethereum) { toast("No browser wallet found. Use the Coinbase Smart Wallet option (no install needed).", true); return; }
      eip1193 = window.ethereum;
      await eip1193.request({ method: silent ? "eth_accounts" : "eth_requestAccounts" });
      if ((await eip1193.request({ method: "eth_chainId" })) !== HEX_CHAIN()) {
        try { await eip1193.request({ method: "wallet_switchEthereumChain", params: [{ chainId: HEX_CHAIN() }] }); }
        catch (e) {
          if (e.code !== 4902) throw e;
          await eip1193.request({ method: "wallet_addEthereumChain", params: [{ chainId: HEX_CHAIN(), chainName: cfg.chainName, rpcUrls: [cfg.rpc], blockExplorerUrls: cfg.explorer ? [cfg.explorer] : [], nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 } }] });
        }
      }
    }
    eip1193.on?.("accountsChanged", () => location.reload());
    eip1193.on?.("chainChanged", () => location.reload());
    signer = await new ethers.BrowserProvider(eip1193).getSigner();
    account = await signer.getAddress();
    walletKind = kind;
    try { localStorage.setItem("udba-wallet", kind); } catch {}
    $("#connect").textContent = short(account) + (kind === "smart" ? " · gas free" : "");
    $("#connect").classList.remove("primary");
    await refresh();
  } catch (e) { if (!silent) toast(explain(e), true); }
}

// Wait for a smart-wallet batch (EIP-5792) to land on-chain.
async function waitForCalls(id) {
  for (let i = 0; i < 90; i++) {
    const st = await eip1193.request({ method: "wallet_getCallsStatus", params: [id] }).catch(() => null);
    const done = st && (st.status === "CONFIRMED" || st.status === 200 || st.status === "success");
    const failed = st && (st.status === 400 || st.status === 500 || st.status === "failure");
    if (failed || (done && st.receipts?.some((r) => r.status === "0x0" || r.status === "reverted"))) throw new Error("The transaction reverted on-chain.");
    if (done) return;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error("Still waiting for Base. Check again in a minute.");
}

// One path for every action. Smart wallet: batched + gas sponsored by the paymaster. Browser wallet: one tx at a time.
async function exec(label, calls) {
  if (!account) { $("#picker").classList.remove("hidden"); return false; }
  try {
    toast(`${label} · confirm in your wallet`);
    if (walletKind === "smart") {
      const res = await eip1193.request({ method: "wallet_sendCalls", params: [{
        version: "1.0", chainId: HEX_CHAIN(), from: account, atomicRequired: true,
        calls: calls.map((c) => ({ ...c, value: "0x0" })),
        capabilities: cfg.paymasterUrl ? { paymasterService: { url: cfg.paymasterUrl } } : {},
      }] });
      toast(`${label} · waiting for Base`);
      await waitForCalls(typeof res === "string" ? res : res.id);
    } else {
      for (const c of calls) {
        const tx = await signer.sendTransaction(c);
        toast(`${label} · waiting for Base`);
        await tx.wait();
      }
    }
    toast(`${label} · done`);
    await refresh();
    return true;
  } catch (e) { toast(explain(e), true); return false; }
}

async function buy(id, side) {
  const amt = Number(document.querySelector(`input[data-id="${id}"]`)?.value);
  if (!amt || amt <= 0) return toast("Enter an amount first.", true);
  if (amt > 500) return toast("Maximum 500 tUSD per trade.", true);
  if (!account) { $("#picker").classList.remove("hidden"); return; }
  const amount = ethers.parseEther(String(amt));
  if ((await token.balanceOf(account)) < amount) return toast("Not enough tUSD. Use + 1,000 tUSD at the top for free test tokens.", true);
  const [shares] = await hub.quoteBuy(id, side, amount);
  const calls = [];
  if ((await token.allowance(account, cfg.hub)) < amount) calls.push(call(token, "approve", [cfg.hub, ethers.MaxUint256]));
  calls.push(call(hub, "buy", [id, side, amount, (shares * 98n) / 100n]));
  const word = sideWords(byId.get(id))[side === YES ? 0 : 1];
  // browser wallets do approve then buy as two transactions; the smart wallet does both in one confirmation
  const ok = await exec(`Buying ${word}`, calls);
  if (ok) {
    const i = document.querySelector(`input[data-id="${id}"]`); if (i) i.value = "";
    const q = document.getElementById(`quote-${id}`); if (q) q.innerHTML = "";
  }
}

async function sellPos(id, side, frac) {
  const held = side === YES ? await hub.yesShares(id, account) : await hub.noShares(id, account);
  const shares = frac >= 1 ? held : held / 2n;
  if (shares === 0n) return;
  const [out] = await hub.quoteSell(id, side, shares);
  await exec(frac >= 1 ? "Closing position" : "Trimming half", [call(hub, "sell", [id, side, shares, (out * 98n) / 100n])]);
}

function pastClose(m) {
  return m.state === "Open" && Date.now() / 1000 + (Math.abs(chainOffset) > 60 ? chainOffset : 0) >= m.closeTime;
}

// first Chainlink round at or after `ts` (binary search over the current phase)
async function firstRoundAfter(feedAddr, ts) {
  const feed = new ethers.Contract(feedAddr, abi.feed, read);
  const [latestId, , , latestAt] = await feed.latestRoundData();
  if (Number(latestAt) < ts) return null;
  const base = (latestId >> 64n) << 64n;
  let lo = 1n, hi = latestId - base;
  const at = async (n) => { try { return Number((await feed.getRoundData(base + n))[3]); } catch { return 0; } };
  if ((await at(lo)) >= ts) return null;
  while (lo + 1n < hi) { const mid = (lo + hi) / 2n; if ((await at(mid)) >= ts) hi = mid; else lo = mid; }
  return base + hi;
}

// Anyone can settle: the contract checks the Chainlink round itself, so nobody can pick a convenient price.
async function settle(id) {
  const m = byId.get(id);
  if (!account) { $("#picker").classList.remove("hidden"); return; }
  const now = Date.now() / 1000 + (Math.abs(chainOffset) > 60 ? chainOffset : 0);
  let cancelAfter = 3 * 86400;
  try { cancelAfter = Number(await hub.CANCEL_DELAY()); } catch {}
  if (now >= m.closeTime + cancelAfter) return exec("Cancelling (paid at the final market price)", [call(hub, "cancel", [id])]);
  toast("Finding Chainlink's closing price…");
  try {
    const ra = await firstRoundAfter(m.feedA, m.closeTime);
    const rb = m.kind === "OUTPERFORM" ? await firstRoundAfter(m.feedB, m.closeTime) : 0n;
    if (!ra || (m.kind === "OUTPERFORM" && !rb)) return toast("Chainlink hasn't published the closing price yet. Try again in a few minutes.", true);
    if (await exec("Settling from Chainlink", [call(hub, "resolve", [id, ra, rb])])) closeDrawer();
  } catch (e) { toast(explain(e), true); }
}

async function claimAll() {
  const ids = [...myBook.values()].filter((p) => p.claim > 0).map((p) => p.id);
  if (ids.length) await exec("Collecting winnings", [call(hub, "redeemMany", [ids])]);
}

const FRIENDLY = {
  NotTradable: "This market has locked. Trading closes well before the result.",
  Slippage: "The price moved while you were confirming. Try again.",
  TradeTooLarge: "Maximum 500 tUSD per trade.",
  PositionLimit: "You've reached the 2,000 tUSD limit for this market.",
  NothingToRedeem: "Nothing to collect here.",
  InsufficientShares: "You don't hold that many shares.",
  BadRound: "Chainlink hasn't published the closing price yet. Try again in a few minutes.",
  TooEarly: "It's not time for the result yet.",
  WrongState: "This market has already been settled.",
};
function explain(e) {
  let name = e?.revert?.name;
  if (!name) { try { name = hub.interface.parseError(e?.data || e?.info?.error?.data || "0x")?.name; } catch {} }
  if (name && FRIENDLY[name]) return FRIENDLY[name];
  const msg = String(e?.shortMessage || e?.message || e);
  if (/user rejected|denied|ACTION_REJECTED/i.test(msg)) return "Cancelled in your wallet.";
  if (/paymaster|sponsor/i.test(msg)) return "Gas sponsorship isn't available right now. Try again, or use a browser wallet with a little test ETH.";
  if (/insufficient funds/i.test(msg)) return "You need a little Base Sepolia ETH for gas. Tap \"Get test ETH\" at the top for free faucets.";
  return msg.length > 160 ? msg.slice(0, 160) + "…" : msg;
}

let toastTimer;
function toast(msg, isErr = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.toggle("err", isErr);
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), isErr ? 7000 : 4000);
}

boot();
