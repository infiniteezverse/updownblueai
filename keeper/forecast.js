// AI brain v0.2: one honest probability framework for every question type.
//
// Price moves are modelled as a random walk whose size comes from a volatility estimate.
// The AI's edge is volatility clustering: it blends recent (EWMA) and 7-day volatility,
// while the market opens at a "naive" price that uses long-run average volatility.
// When the two disagree, the AI has a view worth trading, and that view is what it picks questions on.

const COINGECKO_IDS = { BTC: "bitcoin", ETH: "ethereum" };
const NAIVE_DAILY_VOL = { BTC: 0.03, ETH: 0.04, SPREAD: 0.015 }; // long-run averages
const MODEL = "vol-cluster-v0.2";

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}

function stats(rets) {
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sample = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1));
  let ewma = sample ** 2;
  for (const r of rets) ewma = 0.94 * ewma + 0.06 * r * r; // RiskMetrics-style, hourly
  const blended = Math.sqrt(0.6 * ewma + 0.4 * sample ** 2);
  return { mean, sampleH: sample, ewmaH: Math.sqrt(ewma), sigmaH: blended };
}

/** Hourly 7-day history from CoinGecko as a Map(hour -> price). Null if unavailable (the AI then uses naive vol). */
async function fetchHistory(symbol) {
  try {
    const url = `https://api.coingecko.com/api/v3/coins/${COINGECKO_IDS[symbol]}/market_chart?vs_currency=usd&days=7`;
    const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const byHour = new Map();
    for (const [t, p] of (await res.json()).prices || []) if (p > 0 && t % 3600000 === 0) byHour.set(t, p); // whole hours only
    return byHour.size >= 100 ? byHour : null;
  } catch { return null; }
}

// returns over consecutive whole hours only (gaps are skipped, never bridged)
function hourlyRets(byHour, other) {
  const hours = [...byHour.keys()].sort((a, b) => a - b);
  const out = [];
  for (let i = 1; i < hours.length; i++) {
    const h0 = hours[i - 1], h1 = hours[i];
    if (h1 - h0 !== 3600000) continue;
    if (other && !(other.has(h0) && other.has(h1))) continue;
    const r = Math.log(byHour.get(h1) / byHour.get(h0));
    out.push(other ? r - Math.log(other.get(h1) / other.get(h0)) : r);
  }
  return out;
}

/** Build the AI's market context once per run. */
async function loadContext(symbols) {
  const hist = {};
  for (const s of symbols) hist[s] = await fetchHistory(s);
  const vol = {};
  for (const s of symbols) {
    if (hist[s]) {
      const st = stats(hourlyRets(hist[s]));
      vol[s] = { ...st, source: "coingecko-hourly-7d" };
    } else {
      const h = NAIVE_DAILY_VOL[s] / Math.sqrt(24);
      vol[s] = { mean: 0, sampleH: h, ewmaH: h, sigmaH: h, source: "naive-fallback" };
    }
  }
  if (hist.BTC && hist.ETH) {
    vol.SPREAD = { ...stats(hourlyRets(hist.ETH, hist.BTC)), source: "coingecko-hourly-7d" };
  } else {
    const h = NAIVE_DAILY_VOL.SPREAD / Math.sqrt(24);
    vol.SPREAD = { mean: 0, sampleH: h, ewmaH: h, sigmaH: h, source: "naive-fallback" };
  }
  // trailing 24h log return per key, used by the Brain's momentum module
  const ret24 = (m) => {
    if (!m) return 0;
    const hours = [...m.keys()].sort((a, b) => a - b);
    const last = hours[hours.length - 1];
    const prior = m.get(last - 24 * 3600000);
    return prior ? Math.log(m.get(last) / prior) : 0;
  };
  for (const s of symbols) if (vol[s]) vol[s].ret24 = ret24(hist[s]);
  if (hist.BTC && hist.ETH) vol.SPREAD.ret24 = ret24(hist.ETH) - ret24(hist.BTC);
  else vol.SPREAD.ret24 = 0;
  return { vol };
}

/**
 * Probability of YES.
 * q: { kind, a, b, startA, startB, nowA, nowB, param, hoursLeft }   (prices as plain numbers)
 * mode: "ai" (clustered vol + small drift) | "naive" (long-run vol, no drift)
 */
function probability(q, ctx, mode = "ai", hourlyDrift) {
  const T = Math.max(q.hoursLeft, 0.05);
  const naive = mode === "naive";
  const volOf = (k) => (naive ? NAIVE_DAILY_VOL[k] / Math.sqrt(24) : ctx.vol[k].sigmaH);
  // hourlyDrift (optional) overrides the drift; the Brain's momentum module uses it.
  const driftOf = (k) => (hourlyDrift !== undefined ? hourlyDrift : naive ? 0 : 0.15 * ctx.vol[k].mean); // heavily shrunk momentum
  let p;
  if (q.kind === "OUTPERFORM") {
    const s0 = Math.log(q.nowA / q.startA) - Math.log(q.nowB / q.startB);
    const sig = volOf("SPREAD") * Math.sqrt(T);
    p = normCdf((s0 + driftOf("SPREAD") * T) / sig);
  } else {
    const sig = volOf(q.a) * Math.sqrt(T);
    const mu = driftOf(q.a) * T;
    const r0 = Math.log(q.nowA / q.startA);
    if (q.kind === "UP_DOWN") p = normCdf((r0 + mu) / sig);
    else if (q.kind === "ABOVE") p = normCdf((Math.log(q.nowA / q.param) + mu) / sig);
    else if (q.kind === "MOVE") {
      const m = q.param / 10000;
      const up = Math.log(1 + m), down = Math.log(1 - m);
      p = 1 - normCdf((up - r0 - mu) / sig) + normCdf((down - r0 - mu) / sig);
    }
  }
  return clamp(p, 0.03, 0.97);
}

function dailyVolPct(ctx, k) { return (ctx.vol[k].sigmaH * Math.sqrt(24) * 100).toFixed(1); }

module.exports = { loadContext, probability, normCdf, dailyVolPct, NAIVE_DAILY_VOL, MODEL };
