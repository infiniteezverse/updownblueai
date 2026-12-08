// Blue Brain, Phase 1 (blue-brain-v1.0-phase1). Pure functions: no network, no chain.
// See BLUE-BRAIN-V1.md for the design and what is deliberately not learned yet.
//
// Per market, per decision:
//   1. Regime  = fixed rule on two features, computed from data up to now (vol state x trend state).
//   2. Modules = several models, each a probability of YES:
//        VOL-1  volatility-clustered forecast (the existing vol-cluster model)
//        MOM-1  trailing 24h momentum continued through the horizon
//        CRD-1  the crowd's price
//      Base   = naive long-run-volatility probability, used as the anchor for shrinkage.
//   3. Weights = prior weight table per regime (hypotheses, not fitted), renormalised.
//        Reliability factors exist in the design but are fixed at 1 in Phase 1: nothing is learned yet.
//   4. Pooling = weighted logit pool of the module probabilities.
//   5. Disagreement = weighted dispersion of modules around the pool. High disagreement shrinks
//        the published forecast toward the base rate and shrinks the trade budget.
//
// Constants below are design hypotheses. They are published in each snapshot, so every decision can be audited.

const { probability, normCdf, NAIVE_DAILY_VOL } = require("./forecast");

const BRAIN_VERSION = "blue-brain-v1.0-phase1";

const CONST = {
  volHigh: 1.25,        // realised/long-run vol ratio at or above this = volatile
  trendZ: 1.0,          // |24h return| / daily sigma at or above this = trending
  dispFull: 0.15,       // dispersion of 15 probability points = full disagreement
  shrink: 0.5,          // at full disagreement, the forecast keeps half its distance from the base rate
  sizeShrink: 0.5,      // at full disagreement, trade budget is cut by half
  pClip: [0.03, 0.97],
};

// Prior relevance per regime (hypothesis, stated in the design doc). Columns sum to anything; renormalised per regime.
const PRIOR = {
  "calm-chop":      { "VOL-1": 0.30, "MOM-1": 0.10, "CRD-1": 0.60 },
  "calm-trend":     { "VOL-1": 0.30, "MOM-1": 0.40, "CRD-1": 0.30 },
  "volatile-chop":  { "VOL-1": 0.50, "MOM-1": 0.10, "CRD-1": 0.40 },
  "volatile-trend": { "VOL-1": 0.40, "MOM-1": 0.40, "CRD-1": 0.20 },
};

const clip = (p, [lo, hi] = CONST.pClip) => Math.min(hi, Math.max(lo, p));
const logit = (p) => Math.log(p / (1 - p));
const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const pc = (p) => `${Math.round(p * 100)}%`;

/** Regime from fixed rules. volKey is the asset (or SPREAD) whose volatility the question depends on. */
function regimeOf(ctx, volKey) {
  const v = ctx.vol[volKey];
  const longRunH = NAIVE_DAILY_VOL[volKey] / Math.sqrt(24);
  const ratio = v.sigmaH / longRunH;
  const volState = ratio >= CONST.volHigh ? "volatile" : "calm";
  const dailySigma = v.sigmaH * Math.sqrt(24);
  const z = dailySigma > 0 ? Math.abs((v.ret24 || 0) / dailySigma) : 0;
  const trendState = z >= CONST.trendZ ? "trend" : "chop";
  return { label: `${volState}-${trendState}`, volRatio: +ratio.toFixed(3), trendZ: +z.toFixed(3) };
}

/** Module probabilities for one question. price = current crowd price (0..1). */
function modulesOf(q, ctx, price) {
  const k = q.kind === "OUTPERFORM" ? "SPREAD" : q.a;
  const dailyDrift = (ctx.vol[k].ret24 || 0) / 24;                 // hourly continuation of the last 24h
  return {
    "VOL-1": probability(q, ctx, "ai"),
    "MOM-1": probability(q, ctx, "ai", dailyDrift),
    "CRD-1": clip(price),
  };
}

/**
 * Full Brain pass for one market.
 * q: question as used by probability(); ctx: loadContext(); price: crowd YES price (0..1).
 * Returns a snapshot to store with the decision.
 */
function brain({ q, ctx, price }) {
  const k = q.kind === "OUTPERFORM" ? "SPREAD" : q.a;
  const regime = regimeOf(ctx, k);
  const base = probability(q, ctx, "naive");
  const mods = modulesOf(q, ctx, price);

  const prior = PRIOR[regime.label];
  const raw = Object.fromEntries(Object.keys(mods).map((id) => [id, prior[id]])); // reliability = 1 in Phase 1
  const total = Object.values(raw).reduce((a, b) => a + b, 0);
  const weights = Object.fromEntries(Object.entries(raw).map(([id, w]) => [id, w / total]));

  const z = Object.keys(mods).reduce((acc, id) => acc + weights[id] * logit(clip(mods[id])), 0);
  const pooled = clip(sigmoid(z));
  const disp = Math.sqrt(Object.keys(mods).reduce((acc, id) => acc + weights[id] * (mods[id] - pooled) ** 2, 0));
  const dispNorm = Math.min(1, disp / CONST.dispFull);
  const published = clip(base + (1 - CONST.shrink * dispNorm) * (pooled - base));
  const sizeScale = 1 - CONST.sizeShrink * dispNorm;

  return {
    version: BRAIN_VERSION,
    regime: regime.label,
    regimeFeatures: { volRatio: regime.volRatio, trendZ: regime.trendZ },
    modules: Object.fromEntries(Object.entries(mods).map(([id, p]) => [id, +p.toFixed(4)])),
    weights: Object.fromEntries(Object.entries(weights).map(([id, w]) => [id, +w.toFixed(4)])),
    base: +base.toFixed(4),
    pooled: +pooled.toFixed(4),
    disagreement: +disp.toFixed(4),
    disagreementLevel: dispNorm < 0.33 ? "low" : dispNorm < 0.66 ? "medium" : "high",
    forecast: +published.toFixed(4),     // what the trader uses as its forecast
    sizeScale: +sizeScale.toFixed(4),    // multiplier on this run's trade budget
    note: note({ regime: regime.label, mods, weights, base, disagreementLevel: dispNorm < 0.33 ? "low" : dispNorm < 0.66 ? "medium" : "high", published }),
  };
}

/** Templated narration: states logged facts only. Non-LLM by design (see BLUE-BRAIN-V1.md). */
function note({ regime, mods, weights, base, disagreementLevel, published }) {
  const [volWord, trendWord] = regime.split("-");
  const regimeWords = `${volWord}, ${trendWord === "trend" ? "trending" : "choppy"}`;
  const speaking = Object.keys(mods).sort((a, b) => weights[b] - weights[a]).slice(0, 2)
    .map((id) => `${id} ${pc(mods[id])}`).join(", ");
  return `Regime: ${regimeWords}. Leading models: ${speaking}. Base rate ${pc(base)}. Disagreement ${disagreementLevel}; published ${pc(published)}.`;
}

module.exports = { brain, regimeOf, modulesOf, BRAIN_VERSION, CONST, PRIOR };
