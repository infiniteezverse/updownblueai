// Run: node --test keeper/brain.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { brain, regimeOf, PRIOR, CONST } = require("./brain");

// Synthetic context: no network. vol.sigmaH is hourly sigma; ret24 is trailing 24h log return.
const ctxFor = ({ dailyVolPct, ret24 }) => {
  const sigmaH = dailyVolPct / 100 / Math.sqrt(24);
  return { vol: { BTC: { mean: 0, sigmaH, ret24 }, ETH: { mean: 0, sigmaH, ret24 }, SPREAD: { mean: 0, sigmaH, ret24: 0 } } };
};
const upDown = { kind: "UP_DOWN", a: "BTC", startA: 100, nowA: 100, hoursLeft: 6 };

test("every prior row is a usable weight vector", () => {
  for (const [regime, w] of Object.entries(PRIOR)) {
    assert.ok(Object.values(w).every((x) => x > 0), regime);
  }
});

test("regime rules: volatile when vol is at least 1.25x long-run, trend when 24h move is at least 1 daily sigma", () => {
  const longRun = 3; // BTC naive daily vol %
  assert.equal(regimeOf(ctxFor({ dailyVolPct: longRun * 1.3, ret24: 0 }), "BTC").label, "volatile-chop");
  assert.equal(regimeOf(ctxFor({ dailyVolPct: longRun, ret24: 0.05 }), "BTC").label, "calm-trend");
  assert.equal(regimeOf(ctxFor({ dailyVolPct: longRun, ret24: 0.001 }), "BTC").label, "calm-chop");
});

test("weights are normalised to 1 and pooling is inside (0,1)", () => {
  const s = brain({ q: upDown, ctx: ctxFor({ dailyVolPct: 3, ret24: 0.02 }), price: 0.55 });
  const sum = Object.values(s.weights).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-3, `sum ${sum}`);
  assert.ok(s.pooled > 0 && s.pooled < 1);
  assert.ok(s.forecast >= CONST.pClip[0] && s.forecast <= CONST.pClip[1]);
});

test("high disagreement shrinks the forecast toward the base rate and cuts the trade budget", () => {
  // Crowd says 95% while the vol and momentum models sit near 50%: large dispersion.
  const ctx = ctxFor({ dailyVolPct: 3, ret24: 0 });
  const s = brain({ q: upDown, ctx, price: 0.95 });
  assert.ok(s.disagreement > 0.1, `disagreement ${s.disagreement}`);
  assert.ok(s.sizeScale < 1);
  const distPooled = Math.abs(s.pooled - s.base);
  const distPub = Math.abs(s.forecast - s.base);
  assert.ok(distPub <= distPooled + 1e-9, "published is between base and pool");
  assert.ok(s.sizeScale >= 1 - CONST.sizeShrink, "budget scale has a floor");
});

test("snapshot exposes everything the audit trail needs", () => {
  const s = brain({ q: upDown, ctx: ctxFor({ dailyVolPct: 3, ret24: 0.01 }), price: 0.5 });
  for (const key of ["version", "regime", "regimeTitle", "modules", "display", "weights", "base", "pooled", "disagreement", "agreement", "confidence", "forecast", "sizeScale", "reasons", "note"]) {
    assert.ok(key in s, key);
  }
  assert.match(s.note, /^Regime: /);
  assert.deepEqual(s.display.map((d) => d.name), ["Volatility Brain", "Momentum Brain", "Crowd Brain"]);
  assert.ok(s.reasons.length >= 2);
});

test("agreement and conviction are consistent with each other", () => {
  const ctx = ctxFor({ dailyVolPct: 3, ret24: 0 });
  const conflicted = brain({ q: upDown, ctx, price: 0.95 });
  assert.ok(conflicted.agreement < 70);
  assert.equal(conflicted.confidence, conflicted.agreement >= 40 ? "Medium conviction" : "Low conviction");
});

test("stances: a brain 10 points above 50% reads Bullish, inside the band reads Neutral", () => {
  const { brainsOf } = require("./brain");
  const ctx = ctxFor({ dailyVolPct: 3, ret24: 0 });
  const mods = brainsOf(upDown, ctx, 0.52);
  assert.equal(mods["CRD-1"], 0.52);
  const s = brain({ q: upDown, ctx, price: 0.52 });
  assert.equal(s.display.find((d) => d.id === "CRD-1").stance, "Neutral");
  const s2 = brain({ q: upDown, ctx, price: 0.62 });
  assert.equal(s2.display.find((d) => d.id === "CRD-1").stance, "Bullish");
});

test("reasons name the crowd gap and the regime", () => {
  const ctx = ctxFor({ dailyVolPct: 3, ret24: 0.05 });
  const s = brain({ q: upDown, ctx, price: 0.2 });
  assert.ok(s.reasons.some((r) => /Crowd pricing below forecast/.test(r)));
  assert.ok(s.reasons.some((r) => /Momentum positive/.test(r)));
});
