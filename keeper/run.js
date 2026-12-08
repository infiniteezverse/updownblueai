// AI keeper v0.2: one idempotent pass, run hourly by GitHub Actions. Safe to re-run any time.
//   1. housekeeping: vault topped up, AI wallet registered, gas and one-time AI bankroll
//   2. settle markets past close (exact Chainlink round), cancel stuck ones, AI collects winnings
//   3. open markets: always-on BTC/ETH up/down + AI-picked "Beat Blue AI" questions
//   4. AI trader: re-forecast every open market, blend with the crowd, trade only on a real gap
//   5. publish docs/ai-log.json (forecasts, trades, reasons, history, results) + docs/status.json
// Env: OPERATOR_KEY (required). The AI trader's wallet is derived from it, so there's one secret.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { loadContext, probability, dailyVolPct, MODEL } = require("./forecast");
const { pick } = require("./questions");
const { POLICY, decide } = require("./trader");
const { brain, BRAIN_VERSION } = require("./brain");

const DOCS = process.env.DOCS_DIR || path.join(__dirname, "..", "docs");
const CONFIG = JSON.parse(fs.readFileSync(path.join(DOCS, "config.json"), "utf8"));
const ABI = JSON.parse(fs.readFileSync(path.join(DOCS, "abi.json"), "utf8"));
const LOG_PATH = path.join(DOCS, "ai-log.json");
const STATUS_PATH = path.join(DOCS, "status.json");

const env = (k, d) => Number(process.env[k] || d);
const DURATION = env("DURATION", 24 * 3600);
const LOCK_AFTER = env("LOCK_AFTER", 16 * 3600);      // trading locks 8h before the price check
const REFRESH_BEFORE_LOCK = env("REFRESH_BEFORE_LOCK", 2 * 3600);
const BRAIN_DURATION = env("BRAIN_DURATION", 6 * 3600);     // "Beat Blue AI": faster rounds
const BRAIN_LOCK_AFTER = env("BRAIN_LOCK_AFTER", 4 * 3600);  // trading locks 2h before the price check
const BRAIN_REFRESH = env("BRAIN_REFRESH_BEFORE_LOCK", 3600);
const B_GENERAL = env("B_GENERAL", 300);
const B_BRAIN = env("B_BRAIN", 200);
const BRAIN_SLOTS = env("BRAIN_SLOTS", 2);
const VAULT_MIN = env("VAULT_MIN", 3000);
const AI_BANKROLL = env("AI_BANKROLL", 10000);
// read from the deployed contract (v0.2: 3 days, no settle window; v0.3: 1 day, 2-hour window)
let CANCEL_DELAY = 3 * 86400, MAX_SETTLE_DELAY = Infinity;

const KIND = ["UP_DOWN", "MOVE", "ABOVE", "OUTPERFORM"];
const STATE = ["None", "Open", "Resolved", "Cancelled"];
const n18 = (x) => Number(ethers.formatEther(x));
const p8 = (x) => Number(x) / 1e8;
const pc = (p) => `${(p * 100).toFixed(0)}%`;
const iso = (t) => new Date(t * 1000).toISOString();
const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return d; } };

async function firstRoundAtOrAfter(feed, ts) {
  const [latestId, , , latestAt] = await feed.latestRoundData();
  if (Number(latestAt) < ts) return null;
  const base = (latestId >> 64n) << 64n;
  let lo = 1n, hi = latestId - base;
  const at = async (n) => { try { return Number((await feed.getRoundData(base + n))[3]); } catch { return 0; } };
  if ((await at(lo)) >= ts) return null;
  while (lo + 1n < hi) { const mid = (lo + hi) / 2n; if ((await at(mid)) >= ts) hi = mid; else lo = mid; }
  return base + hi;
}

// Never let a secret reach a log, status file or error message.
const KEY = (process.env.OPERATOR_KEY || "").trim();
const redact = (msg) => String(msg).split(KEY || "\u0000").join("[redacted]").replace(/0x[0-9a-fA-F]{64}/g, (h) => (h.length === 66 ? "0x…[64-hex redacted]" : h));

async function main() {
  if (!KEY) throw new Error("OPERATOR_KEY is not set");
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(KEY)) throw new Error("OPERATOR_KEY is not a 64-character hex private key (check for extra spaces or quotes)");
  const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || CONFIG.rpc, CONFIG.chainId, { staticNetwork: true });
  const opSigner = new ethers.Wallet(KEY, provider);
  const aiSigner = new ethers.Wallet(ethers.keccak256(ethers.concat([KEY.startsWith("0x") ? KEY : "0x" + KEY, ethers.toUtf8Bytes("updownblueai-trader")])), provider);
  const op = new ethers.NonceManager(opSigner);
  const ai = new ethers.NonceManager(aiSigner);
  const hub = new ethers.Contract(CONFIG.hub, ABI.hub, op);
  const hubAi = hub.connect(ai);
  const token = new ethers.Contract(CONFIG.token, ABI.token, op);
  const tokenAi = token.connect(ai);
  const feeds = Object.fromEntries(CONFIG.assets.map((a) => [a.symbol, new ethers.Contract(a.feed, ABI.feed, provider)]));
  const symOf = Object.fromEntries(CONFIG.assets.map((a) => [a.feed.toLowerCase(), a.symbol]));

  const log = readJson(LOG_PATH, {});
  log.markets ||= {}; log.activity ||= []; log.ai ||= {};
  const status = { lastRun: new Date().toISOString(), model: MODEL, brain: BRAIN_VERSION, created: [], resolved: [], trades: 0, warnings: [], errors: [] };
  const err = (where, e) => {
    let name = e?.revert?.name;
    if (!name) { try { name = hub.interface.parseError(e?.data || e?.info?.error?.data || "0x")?.name; } catch {} }
    status.errors.push(redact(`${where}: ${name || e.shortMessage || e.message}`));
  };
  const activity = (a) => log.activity.unshift({ t: new Date().toISOString(), ...a });
  const now = Number((await provider.getBlock("latest")).timestamp);
  try { CANCEL_DELAY = Number(await hub.CANCEL_DELAY()); } catch {}
  try { MAX_SETTLE_DELAY = Number(await hub.MAX_SETTLE_DELAY()); } catch {}

  // ---------------------------------------------------------------- 1. housekeeping
  try {
    if (n18(await token.balanceOf(opSigner.address)) < VAULT_MIN * 2) await (await token.faucet(opSigner.address, ethers.parseEther("10000"))).wait();
    if ((await token.allowance(opSigner.address, CONFIG.hub)) < ethers.parseEther("1000000")) await (await token.approve(CONFIG.hub, ethers.MaxUint256)).wait();
    const [vault, , , aiAddr] = await hub.getVault();
    if (n18(vault) < VAULT_MIN) await (await hub.depositToVault(ethers.parseEther(String(VAULT_MIN)))).wait();
    if (aiAddr.toLowerCase() !== aiSigner.address.toLowerCase()) await (await hub.setAiTrader(aiSigner.address)).wait();
    // Base Sepolia gas is ~0.006 gwei: a trade costs ~0.000001 ETH. Keep Blue AI's wallet topped up in small amounts.
    if (n18(await provider.getBalance(aiSigner.address)) < 0.0003) {
      const opBal = n18(await provider.getBalance(opSigner.address));
      const send = Math.min(0.001, opBal * 0.3);
      if (send >= 0.00002) await (await op.sendTransaction({ to: aiSigner.address, value: ethers.parseEther(send.toFixed(8)) })).wait();
    }
    if (log.ai.address && log.ai.address.toLowerCase() !== aiSigner.address.toLowerCase()) {
      activity({ type: "season", text: `Blue AI moved to a new wallet; its previous season ended.` });
      log.ai = {};
    }
    if (!log.ai.seasonStart) {
      // the AI's whole bankroll for the season; it is never topped up, so its balance is its real score
      for (let left = AI_BANKROLL; left > 0; left -= 10000) await (await tokenAi.faucet(aiSigner.address, ethers.parseEther(String(Math.min(left, 10000))))).wait();
      log.ai = { address: aiSigner.address, bankroll: AI_BANKROLL, seasonStart: new Date().toISOString() };
      activity({ type: "season", text: `Blue AI season started with a fixed bankroll of ${AI_BANKROLL.toLocaleString()} tUSD.` });
    }
    if ((await tokenAi.allowance(aiSigner.address, CONFIG.hub)) < ethers.parseEther("1000000")) await (await tokenAi.approve(CONFIG.hub, ethers.MaxUint256)).wait();
  } catch (e) { err("housekeeping", e); }

  // spot prices (Chainlink is the source of truth) + volatility context
  const spot = {};
  for (const [s, f] of Object.entries(feeds)) spot[s] = p8((await f.latestRoundData())[1]);
  const ctx = await loadContext(Object.keys(feeds));
  status.dataSource = ctx.vol.BTC.source;

  let markets = (await hub.getLatestMarkets(120)).map((v) => ({ v, id: Number(v.id) }));

  // ---------------------------------------------------------------- 2. settle
  for (const { v, id } of markets) {
    const m = v.m;
    if (STATE[Number(m.state)] !== "Open" || Number(m.closeTime) > now) continue;
    try {
      const fa = new ethers.Contract(m.feedA, ABI.feed, provider);
      const ra = await firstRoundAtOrAfter(fa, Number(m.closeTime));
      let rb = 0n;
      if (KIND[Number(m.kind)] === "OUTPERFORM") rb = await firstRoundAtOrAfter(new ethers.Contract(m.feedB, ABI.feed, provider), Number(m.closeTime));
      const roundAt = async (feed, r) => Number((await feed.getRoundData(r))[3]);
      const tooLate = (ra && (await roundAt(fa, ra)) > Number(m.closeTime) + MAX_SETTLE_DELAY) ||
        (rb && (await roundAt(new ethers.Contract(m.feedB, ABI.feed, provider), rb)) > Number(m.closeTime) + MAX_SETTLE_DELAY);
      if (ra && !tooLate && (KIND[Number(m.kind)] !== "OUTPERFORM" || rb)) { await (await hub.resolve(id, ra, rb || 0n)).wait(); status.resolved.push(id); }
      else if (now >= Number(m.closeTime) + CANCEL_DELAY) { await (await hub.cancel(id)).wait(); status.resolved.push(id); }
      else { status.warnings.push(`market ${id}: ${tooLate ? "feed stalled past the settle window; cancel opens after the delay" : "waiting for a feed round after close"}`); continue; }

      const after = (await hub.getMarket(id)).m;
      const rec = log.markets[id];
      const y = n18(after.settleProbYes);
      const [ids, net, , , claims] = await hub.getBook(aiSigner.address);
      const k = ids.map(Number).indexOf(id);
      const aiPnL = k >= 0 ? n18(claims[k]) - n18(net[k]) : 0;
      if (rec) {
        // score the AI and the crowd at the same moment: when trading locked (fair: same information)
        const lockMs = new Date(rec.lockTime).getTime();
        const beforeLock = rec.forecasts.filter((f) => new Date(f.t).getTime() <= lockMs);
        const lastAi = beforeLock.length ? beforeLock[beforeLock.length - 1].p : rec.openProb;
        const crowd = n18((await hub.getMarket(id)).priceYes);
        const cancelled = STATE[Number(after.state)] === "Cancelled";
        rec.result = {
          outcome: cancelled ? "CANCELLED" : y === 1 ? "YES" : "NO",
          endA: p8(after.endA), endB: p8(after.endB), settledAt: new Date().toISOString(),
          brier: cancelled ? null : {
            aiOpen: +(((rec.forecasts[0]?.p ?? rec.openProb) - y) ** 2).toFixed(4), aiLock: +((lastAi - y) ** 2).toFixed(4),
            crowd: +((crowd - y) ** 2).toFixed(4), naive: +((rec.openProb - y) ** 2).toFixed(4),
            // survival test: Volatility Brain alone, scored at the same lock moment as the published forecast
            vol1: rec.lockBrain?.modules?.["VOL-1"] != null ? +((rec.lockBrain.modules["VOL-1"] - y) ** 2).toFixed(4) : null,
          },
          // plain hit rate: did the side it leaned towards (>50%) actually happen?
          hit: cancelled ? null : { ai: (lastAi > 0.5) === (y === 1), crowd: (crowd > 0.5) === (y === 1) },
          aiAtLock: +lastAi.toFixed(4), crowdAtLock: +crowd.toFixed(4),
          aiPnL: +aiPnL.toFixed(2), vaultPnL: +n18(after.vaultPnL).toFixed(2),
        };
        rec.state = STATE[Number(after.state)];
        activity({ type: "result", marketId: id, text: `Settled ${rec.result.outcome}: "${rec.question}". AI ${aiPnL >= 0 ? "+" : ""}${aiPnL.toFixed(2)} tUSD.` });
      }
    } catch (e) { err(`settle ${id}`, e); }
  }
  // AI collects anything it's owed
  try {
    const [ids, , , , claims] = await hub.getBook(aiSigner.address);
    const due = ids.filter((_, i) => claims[i] > 0n);
    if (due.length) await (await hubAi.redeemMany([...new Set(due.map(Number))])).wait();
  } catch (e) { err("ai redeem", e); }

  // ---------------------------------------------------------------- 3. open markets
  const fresh = (cat, pred) => markets.some(({ v }) => v.tradable && Number(v.m.category) === cat && pred(v) && Number(v.m.lockTime) - now > REFRESH_BEFORE_LOCK);
  const toCreate = [];
  for (const a of Object.keys(feeds)) {
    if (!fresh(0, (v) => symOf[v.m.feedA.toLowerCase()] === a)) {
      toCreate.push({ kind: "UP_DOWN", category: 0, a, param: 0, liq: B_GENERAL, openProb: 0.5,
        question: `Will ${a} close higher in ${DURATION / 3600}h?`,
        rules: `YES (Long) if ${a}'s Chainlink price at close is above its price at open (~$${Math.round(spot[a]).toLocaleString("en-US")}). Equal or lower is NO (Short).`,
        why: "Always-on market. Opens at 50/50; Blue AI trades its own view like everyone else." });
    }
  }
  const brainOpen = markets.filter(({ v }) => v.tradable && Number(v.m.category) === 1 && Number(v.m.lockTime) - now > BRAIN_REFRESH).length;
  if (brainOpen < BRAIN_SLOTS) {
    for (const c of pick(spot, ctx, log, BRAIN_SLOTS - brainOpen, BRAIN_DURATION / 3600)) {
      toCreate.push({ ...c, category: 1, liq: B_BRAIN, openProb: Math.min(0.95, Math.max(0.05, +c.naive.toFixed(4))) });
    }
  }
  for (const c of toCreate) {
    try {
      const param = c.kind === "ABOVE" ? BigInt(Math.round(c.param * 1e8)) : BigInt(c.param);
      const tx = await hub.createMarket({
        kind: KIND.indexOf(c.kind), category: c.category, question: c.question,
        feedA: CONFIG.assets.find((x) => x.symbol === c.a).feed,
        feedB: c.bAsset ? CONFIG.assets.find((x) => x.symbol === c.bAsset).feed : ethers.ZeroAddress,
        param, lockAfter: c.category ? BRAIN_LOCK_AFTER : LOCK_AFTER, duration: c.category ? BRAIN_DURATION : DURATION, b: ethers.parseEther(String(c.liq)),
        openProb: ethers.parseEther(String(c.openProb)),
      });
      const rc = await tx.wait();
      const ev = rc.logs.map((l) => { try { return hub.interface.parseLog(l); } catch { return null; } }).find((x) => x?.name === "MarketCreated");
      const id = Number(ev.args.id);
      const mv = (await hub.getMarket(id)).m;
      log.markets[id] = {
        id, kind: c.kind, category: c.category, a: c.a, bAsset: c.bAsset || null, liquidity: c.liq,
        question: c.question, rules: c.rules, why: c.why, param: c.param, openProb: c.openProb,
        createdAt: iso(now), lockTime: iso(Number(mv.lockTime)), closeTime: iso(Number(mv.closeTime)),
        startA: p8(mv.startA), startB: p8(mv.startB), tx: tx.hash, state: "Open",
        forecasts: [], trades: [], history: [], aiVolume: 0, result: null,
      };
      status.created.push(id);
      activity({ type: "market", marketId: id, text: `${c.category ? "Blue AI chose" : "Opened"}: "${c.question}" (opens at ${pc(c.openProb)}).` });
    } catch (e) { err(`create ${c.question}`, e); }
  }
  if (toCreate.length) markets = (await hub.getLatestMarkets(120)).map((v) => ({ v, id: Number(v.id) }));

  // ---------------------------------------------------------------- 4. AI trader
  // The schedule fires every 15 minutes as insurance against skipped GitHub runs; Blue AI's
  // forecasting and trading pass still happens at most once an hour.
  const lastPass = log.ai.lastTradePass ? Date.parse(log.ai.lastTradePass) : 0;
  const tradePass = Date.now() - lastPass >= 50 * 60 * 1000;
  status.tradePass = tradePass;
  if (tradePass) log.ai.lastTradePass = new Date().toISOString();
  let budget = tradePass ? POLICY.maxPerRun : 0;
  for (const { v, id } of markets) {
    const m = v.m, rec = log.markets[id];
    if (!rec || STATE[Number(m.state)] !== "Open" || !tradePass) continue;
    const hoursLeft = (Number(m.closeTime) - now) / 3600;
    const q = { kind: rec.kind, a: rec.a, param: rec.param, startA: rec.startA, startB: rec.startB, nowA: spot[rec.a], nowB: rec.bAsset ? spot[rec.bAsset] : 0, hoursLeft };
    const price = n18(v.priceYes);
    // Blue Brain (phase 1): several models, regime-weighted, pooled; the published forecast drives the trader.
    const snap = brain({ q, ctx, price });
    const forecast = snap.forecast;
    rec.brain = snap;
    if (Number(m.lockTime) > now) rec.lockBrain = snap; // last snapshot before lock: what the survival test scores
    rec.brainLog = [...(rec.brainLog || []), { t: new Date().toISOString(), ...snap }].slice(-48);
    const last = rec.forecasts[rec.forecasts.length - 1];
    const prev = last ? { p: last.p, spot: last.spot, t: last.t } : null;
    if (!last || Math.abs(last.p - forecast) >= 0.01) rec.forecasts.push({ t: new Date().toISOString(), p: +forecast.toFixed(4), spot: spot[rec.a] });
    rec.history.push({ t: new Date().toISOString(), price: +price.toFixed(4), ai: +forecast.toFixed(4) });
    rec.history = rec.history.slice(-96);
    if (!v.tradable || Number(m.lockTime) - now < POLICY.minTimeToLock) continue;

    try {
      const humanVolume = Math.max(0, n18(m.volume) - rec.aiVolume);
      const [yes, no, net] = await Promise.all([hub.yesShares(id, aiSigner.address), hub.noShares(id, aiSigner.address), hub.netIn(id, aiSigner.address)]);
      const plan = decide({ forecast, price, humanVolume, b: n18(m.b), holdings: { yes: n18(yes), no: n18(no) }, netIn: n18(net), budgetLeft: budget * snap.sizeScale });
      rec.lastDecision = { t: new Date().toISOString(), ...Object.fromEntries(Object.entries(plan).map(([k, x]) => [k, typeof x === "number" ? +x.toFixed(4) : x])) };
      if (plan.action === "hold") continue;
      const why = `Forecast ${pc(forecast)}, crowd ${pc(price)}, human sway ${pc(plan.sway)} → belief ${pc(plan.belief)}. ${snap.note}`;
      // what changed in the data since its previous look at this market
      const volKey = rec.kind === "OUTPERFORM" ? "SPREAD" : rec.a;
      const move = prev?.spot ? (spot[rec.a] / prev.spot - 1) * 100 : null;
      const changed = prev
        ? `${rec.a} ${move >= 0 ? "+" : ""}${move.toFixed(2)}% since its last look; forecast ${pc(prev.p)} → ${pc(forecast)}; volatility ${dailyVolPct(ctx, volKey)}%/day.`
        : `First look: ${rec.a} at $${Math.round(spot[rec.a]).toLocaleString("en-US")}, volatility ${dailyVolPct(ctx, volKey)}%/day.`;
      const pos = (y, n) => ({ yes: +n18(y).toFixed(2), no: +n18(n).toFixed(2) });
      const posBefore = pos(yes, no);
      const record = async (action, side, value, shares, tx) => {
        const after = n18(await hub.priceYes(id));
        const [y2, n2] = await Promise.all([hub.yesShares(id, aiSigner.address), hub.noShares(id, aiSigner.address)]);
        const posAfter = pos(y2, n2);
        rec.aiVolume += value;
        const t = { t: new Date().toISOString(), action, side, value: +value.toFixed(2), shares: +shares.toFixed(2),
          priceBefore: +price.toFixed(4), priceAfter: +after.toFixed(4),
          prevForecast: prev ? prev.p : null, forecast: +forecast.toFixed(4), belief: +plan.belief.toFixed(4), sway: +plan.sway.toFixed(4),
          brain: { regimeTitle: snap.regimeTitle, display: snap.display, reasons: snap.reasons, agreement: snap.agreement, confidence: snap.confidence },
          posBefore, posAfter, changed, reason: why, tx };
        rec.trades.push(t);
        status.trades++;
        const word = rec.kind === "UP_DOWN" ? (side === "YES" ? "Up" : "Down") : (side === "YES" ? "Yes" : "No");
        const w = rec.kind === "UP_DOWN" ? ["Up", "Down"] : ["Yes", "No"];
        const posTxt = (p) => [p.yes >= 0.01 ? `${p.yes.toFixed(0)} ${w[0]}` : "", p.no >= 0.01 ? `${p.no.toFixed(0)} ${w[1]}` : ""].filter(Boolean).join(" + ") || "flat";
        activity({ type: "trade", marketId: id, text: `${action === "sell" ? "Sold" : "Bought"} ${word} · ${value.toFixed(0)} tUSD. ${changed} ${why} Price ${pc(price)} → ${pc(after)}. Position ${posTxt(posBefore)} → ${posTxt(posAfter)}.` });
      };
      if (plan.sellShares > 0.01) {
        const sideIdx = plan.towardYes ? 0 : 1; // sell the side that's against the new view
        const held = plan.towardYes ? no : yes;
        const sh = ethers.parseEther(plan.sellShares.toFixed(6)) > held ? held : ethers.parseEther(plan.sellShares.toFixed(6));
        const [out] = await hub.quoteSell(id, sideIdx, sh);
        const tx = await hubAi.sell(id, sideIdx, sh, (out * 97n) / 100n);
        await tx.wait();
        await record("sell", sideIdx ? "YES" : "NO", n18(out), n18(sh), tx.hash);
        Object.assign(posBefore, pos(await hub.yesShares(id, aiSigner.address), await hub.noShares(id, aiSigner.address)));
      }
      if (plan.buyShares > 0.01 && plan.buyBudget > 1) {
        const sideIdx = plan.towardYes ? 1 : 0;
        const cost = n18(await hub.costOf(id, sideIdx, ethers.parseEther(plan.buyShares.toFixed(6))));
        const amount = Math.min(plan.buyBudget, cost / 0.99 + 0.01, n18(await token.balanceOf(aiSigner.address)) - 1);
        if (amount > 1) {
          const amt = ethers.parseEther(amount.toFixed(6));
          const [sh] = await hub.quoteBuy(id, sideIdx, amt);
          const tx = await hubAi.buy(id, sideIdx, amt, (sh * 97n) / 100n);
          await tx.wait();
          budget -= amount;
          await record("buy", sideIdx ? "YES" : "NO", amount, n18(sh), tx.hash);
        } else status.warnings.push("AI bankroll too low to trade");
      }
    } catch (e) { err(`ai trade ${id}`, e); }
  }

  // ---------------------------------------------------------------- 5. publish
  const [vault, fees, vpnl] = await hub.getVault();
  status.vault = { balance: +n18(vault).toFixed(2), fees: +n18(fees).toFixed(2), pnl: +n18(vpnl).toFixed(2) };
  status.ai = { address: aiSigner.address, tusd: +n18(await token.balanceOf(aiSigner.address)).toFixed(2), gasEth: +Number(ethers.formatEther(await provider.getBalance(aiSigner.address))).toFixed(5) };
  status.operator = { address: opSigner.address, gasEth: +Number(ethers.formatEther(await provider.getBalance(opSigner.address))).toFixed(5) };
  const topUp = `top up ${opSigner.address} from a Base Sepolia faucet`;
  if (status.operator.gasEth < 0.0002) status.errors.push(`operator gas critically low (${status.operator.gasEth} ETH): ${topUp}`); // fails the run -> GitHub emails you
  else if (status.operator.gasEth < 0.001) status.warnings.push(`operator gas getting low (${status.operator.gasEth} ETH): ${topUp}`);
  log.model = MODEL;
  log.policy = POLICY;
  log.updatedAt = status.lastRun;
  log.activity = log.activity.slice(0, 300);
  const ids = Object.keys(log.markets).map(Number).sort((a, b) => b - a);
  for (const id of ids.slice(300)) delete log.markets[id];
  fs.writeFileSync(LOG_PATH, JSON.stringify(log) + "\n");
  fs.writeFileSync(STATUS_PATH, JSON.stringify(status, null, 2) + "\n");
  console.log(JSON.stringify(status, null, 2));
  if (status.errors.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(redact(e?.stack || e));
  try { fs.writeFileSync(STATUS_PATH, JSON.stringify({ lastRun: new Date().toISOString(), errors: [redact(e?.shortMessage || e?.message || e)] }, null, 2) + "\n"); } catch {}
  process.exit(1);
});
