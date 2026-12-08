// Blue Brain, Phase 1 (blue-brain-v1.0-phase1). Pure functions: no network, no chain.
// See BLUE-BRAIN-V1.md for the design and what is deliberately not learned yet.
//
// Per market, per decision:
//   1. Regime  = fixed rule on two features, computed from data up to now (vol state x trend state).
//   2. Brains  = component models, each a probability of YES. Public names:
//        VOL-1  Volatility Brain  (volatility-clustered forecast)
//        MOM-1  Momentum Brain    (trailing 24h move continued through the horizon)
//        CRD-1  Crowd Brain       (the crowd's price)
//      Base     = naive long-run-volatility probability, the anchor for shrinkage (not pooled).
//   3. Weights = prior weight table per regime (hypotheses, not fitted), renormalised.
//        Reliability factors exist in the design but are fixed at 1 in Phase 1: nothing is learned yet.
//   4. Pooling = weighted logit pool of the brains.
//   5. Agreement = 1 - normalised weighted dispersion of the brains around the pool.
//        Low agreement shrinks the final forecast toward the base rate and shrinks the trade budget.
//
// Constants below are design hypotheses. They are published in each snapshot, so every decision can be audited.

const { probability, NAIVE_DAILY_VOL } = require("./forecast");

const BRAIN_VERSION = "blue-brain-v1.0-phase1";

const CONST = {
  volHigh: 1.25,        // realised/long-run vol ratio at or above this = volatile
  trendZ: 1.0,          // |24h return| / daily sigma at or above this = trending
  dispFull: 0.15,       // dispersion of 15 probability points = full disagreement
  shrink: 0.5,          // at full disagreement, the forecast keeps half its distance from the base rate
  sizeShrink: 0.5,      // at full disagreement, trade budget is cut by half
  leanBand: 0.05,       // within 5 points of 50% a brain reads "Neutral", not "Bullish" or "Bearish"
  reasonGap: 0.03,      // crowd vs forecast must differ by 3 points to be called out
  pClip: [0.03, 0.97],
};

// Public names and fixed display order.
const NAMES = { "VOL-1": "Volatility Brain", "MOM-1": "Momentum Brain", "CRD-1": "Crowd Brain" };
const ORDER = ["VOL-1", "MOM-1", "CRD-1"];

// Prior relevance per regime (hypothesis, stated in the design doc). Renormalised per regime.
const PRIOR = {
  "calm-chop":      { "VOL-1": 0.30, "MOM-1": 0.10, "CRD-1": 0.60 },
  "calm-trend":     { "VOL-1": 0.30, "MOM-1": 0.40, "CRD-1": 0.30 },
  "volatile-chop":  { "VOL-1": 0.50, "MOM-1": 0.10, "CRD-1": 0.40 },
  "volatile-trend": { "VOL-1": 0.40, "MOM-1": 0.40, "CRD-1": 0.20 },
};

const REGIME_TITLE = {
  "calm-chop": "Calm + Choppy",
  "calm-trend": "Calm + Trending",
  "volatile-chop": "Volatile + Choppy",
  "volatile-trend": "Volatile + Trending",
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
  const ret24 = v.ret24 || 0;
  const z = dailySigma > 0 ? Math.abs(ret24 / dailySigma) : 0;
  const trendState = z >= CONST.trendZ ? "trend" : "chop";
  return { label: `${volState}-${trendState}`, volRatio: +ratio.toFixed(3), trendZ: +z.toFixed(3), ret24 };
}

/** Brain probabilities for one question. price = current crowd price (0..1). */
function brainsOf(q, ctx, price) {
  const k = q.kind === "OUTPERFORM" ? "SPREAD" : q.a;
  const dailyDrift = (ctx.vol[k].ret24 || 0) / 24; // hourly continuation of the last 24h
  return {
    "VOL-1": probability(q, ctx, "ai"),
    "MOM-1": probability(q, ctx, "ai", dailyDrift),
    "CRD-1": clip(price),
  };
}

const stanceOf = (p) => (p >= 0.5 + CONST.leanBand ? "Bullish" : p <= 0.5 - CONST.leanBand ? "Bearish" : "Neutral");

/** Plain-language reasons, built only from the regime features and the brains. */
function reasonsOf({ regimeFeatures, published, price }) {
  const out = [];
  out.push(regimeFeatures.volRatio >= CONST.volHigh
    ? `Volatility expanding (${regimeFeatures.volRatio.toFixed(2)}× its long-run level)`
    : `Volatility calm (${regimeFeatures.volRatio.toFixed(2)}× its long-run level)`);
  if (regimeFeatures.trendZ >= CONST.trendZ) out.push(regimeFeatures.ret24 >= 0 ? "Momentum positive over 24h" : "Momentum negative over 24h");
  else out.push("No clear 24h trend");
  const gap = published - price;
  if (gap > CONST.reasonGap) out.push("Crowd pricing below forecast");
  else if (gap < -CONST.reasonGap) out.push("Crowd pricing above forecast");
  else out.push("Crowd and forecast broadly agree");
  return out;
}

/** Templated narration: states logged facts only. Non-LLM by design (see BLUE-BRAIN-V1.md). */
function note({ regimeTitle, display, base, agreement, published }) {
  const brains = display.map((d) => `${d.name} ${pc(d.p)}`).join(", ");
  return `Regime: ${regimeTitle}. ${brains}. Base rate ${pc(base)}. Brain agreement ${agreement}%; final ${pc(published)}.`;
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
  const mods = brainsOf(q, ctx, price);

  const prior = PRIOR[regime.label];
  const raw = Object.fromEntries(ORDER.map((id) => [id, prior[id]])); // reliability = 1 in Phase 1
  const total = Object.values(raw).reduce((a, b) => a + b, 0);
  const weights = Object.fromEntries(ORDER.map((id) => [id, raw[id] / total]));

  const z = ORDER.reduce((acc, id) => acc + weights[id] * logit(clip(mods[id])), 0);
  const pooled = clip(sigmoid(z));
  const disp = Math.sqrt(ORDER.reduce((acc, id) => acc + weights[id] * (mods[id] - pooled) ** 2, 0));
  const dispNorm = Math.min(1, disp / CONST.dispFull);
  const published = clip(base + (1 - CONST.shrink * dispNorm) * (pooled - base));
  const sizeScale = 1 - CONST.sizeShrink * dispNorm;

  const agreement = Math.round((1 - dispNorm) * 100);
  const confidence = agreement >= 70 ? "High conviction" : agreement >= 40 ? "Medium conviction" : "Low conviction";
  const regimeFeatures = { volRatio: regime.volRatio, trendZ: regime.trendZ, ret24: regime.ret24 };
  const display = ORDER.map((id) => ({ id, name: NAMES[id], p: +mods[id].toFixed(4), stance: stanceOf(mods[id]), weight: +weights[id].toFixed(4) }));

  return {
    version: BRAIN_VERSION,
    regime: regime.label,
    regimeTitle: REGIME_TITLE[regime.label],
    regimeFeatures: { volRatio: regime.volRatio, trendZ: regime.trendZ },
    modules: Object.fromEntries(ORDER.map((id) => [id, +mods[id].toFixed(4)])),
    display,
    weights: Object.fromEntries(ORDER.map((id) => [id, +weights[id].toFixed(4)])),
    base: +base.toFixed(4),
    pooled: +pooled.toFixed(4),
    disagreement: +disp.toFixed(4),
    agreement,
    confidence,
    forecast: +published.toFixed(4),     // what the trader uses as its forecast
    sizeScale: +sizeScale.toFixed(4),    // multiplier on this run's trade budget
    reasons: reasonsOf({ regimeFeatures, published, price }),
    note: note({ regimeTitle: REGIME_TITLE[regime.label], display, base, agreement, published }),
  };
}

module.exports = { brain, regimeOf, brainsOf, reasonsOf, BRAIN_VERSION, CONST, PRIOR, NAMES, ORDER };
