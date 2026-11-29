// AI question generator: proposes "Beat Blue AI" questions where its view differs most
// from the naive opening price, only from question types Chainlink can settle on its own.
const { probability, dailyVolPct, NAIVE_DAILY_VOL } = require("./forecast");

const fmtUsd = (x) => "$" + Math.round(x).toLocaleString("en-US");
const pc = (p) => `${Math.round(p * 100)}%`;

function roundLevel(x, step) { return Math.round(x / step) * step; }

/** Candidate questions given spot prices {BTC, ETH}. */
function candidates(spot, h = 24) {
  const out = [];
  for (const a of ["BTC", "ETH"]) {
    for (const bps of [200, 300, 500]) {
      out.push({ kind: "MOVE", a, param: bps,
        question: `Will ${a} move ${bps / 100}% or more (up or down) in ${h}h?`,
        rules: `YES if ${a}'s Chainlink price at close is at least ${bps / 100}% above or below its price at open. Otherwise NO.` });
    }
    const step = a === "BTC" ? 500 : 25;
    for (const pct of [-0.03, -0.015, 0.015, 0.03]) {
      const level = roundLevel(spot[a] * (1 + pct), step);
      out.push({ kind: "ABOVE", a, param: level,
        question: `Will ${a} be above ${fmtUsd(level)} in ${h}h?`,
        rules: `YES if ${a}'s Chainlink price at close is above ${fmtUsd(level)}. Otherwise NO.` });
    }
  }
  out.push({ kind: "OUTPERFORM", a: "ETH", bAsset: "BTC", param: 0,
    question: `Will ETH beat BTC over the next ${h}h?`,
    rules: "YES if ETH's % change (Chainlink, open to close) is greater than BTC's. Otherwise NO." });
  return out;
}

/** Track record per question type: Brier skill of the AI's opening forecast vs the naive price. */
function trackRecord(log) {
  const by = {};
  for (const m of Object.values(log.markets || {})) {
    if (m.category !== 1 || !m.result || m.result.outcome === "CANCELLED") continue;
    const y = m.result.outcome === "YES" ? 1 : 0;
    const r = (by[m.kind] ||= { n: 0, ai: 0, naive: 0 });
    r.n++; r.ai += (m.forecasts[0].p - y) ** 2; r.naive += (m.openProb - y) ** 2;
  }
  for (const r of Object.values(by)) r.skill = r.naive ? 1 - r.ai / r.naive : 0;
  return by;
}

/** Pick up to `n` questions with the biggest, most credible edge; one per (type, asset). */
function pick(spot, ctx, log, n, h = 24) {
  const record = trackRecord(log);
  const scored = candidates(spot, h).map((c) => {
    const q = { ...c, startA: spot[c.a], nowA: spot[c.a], startB: spot[c.bAsset], nowB: spot[c.bAsset], hoursLeft: h };
    const ai = probability(q, ctx, "ai");
    const naive = probability(q, ctx, "naive");
    const r = record[c.kind];
    const trust = r && r.n >= 8 && r.skill < -0.05 ? 0.5 : 1; // demote types where the AI has been worse than naive
    return { ...c, ai, naive, edge: Math.abs(ai - naive) * trust, record: r };
  }).filter((c) => c.ai > 0.12 && c.ai < 0.88 && c.naive > 0.08 && c.naive < 0.92);
  scored.sort((x, y) => y.edge - x.edge);
  const chosen = [], seen = new Set();
  for (const c of scored) {
    const key = `${c.kind}:${c.a}`;
    if (seen.has(key)) continue;
    seen.add(key);
    chosen.push({ ...c, why: explain(c, ctx) });
    if (chosen.length >= n) break;
  }
  return chosen;
}

function explain(c, ctx) {
  const k = c.kind === "OUTPERFORM" ? "SPREAD" : c.a;
  const naiveVol = (NAIVE_DAILY_VOL[k] * 100).toFixed(1);
  const what = c.kind === "OUTPERFORM" ? "the ETH-vs-BTC gap" : c.a;
  const rec = c.record && c.record.n ? ` Track record on this question type: ${c.record.n} settled, Brier skill vs naive ${c.record.skill >= 0 ? "+" : ""}${c.record.skill.toFixed(2)}.` : "";
  return `Opens at ${pc(c.naive)}, the naive price using a long-run vol of ${naiveVol}%/day for ${what}. ` +
    `Blue AI's clustered-vol model reads ${dailyVolPct(ctx, k)}%/day right now and says ${pc(c.ai)}. ` +
    `That ${Math.round(Math.abs(c.ai - c.naive) * 100)}-point gap is why it picked this question.${rec}`;
}

module.exports = { pick, candidates, trackRecord };
