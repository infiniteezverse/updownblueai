// AI trader policy. The forecast and the position are separate records:
//   forecast  = what the AI's model believes (logged every run)
//   belief    = forecast blended with the crowd price; the more humans trade, the more they can sway it
//   position  = only changes when belief differs from the market price by more than a dead-band,
//               sized by the gap, moving the price only part of the way, within hard limits.

const POLICY = {
  maxSway: 0.6,        // humans can pull the AI's belief at most 60% of the way to their price
  swayScale: 250,      // human volume (tUSD) at which sway reaches half of maxSway
  deadband: 0.03,      // ignore gaps under 3 points (fees + model noise)
  stepFraction: 0.6,   // move the price 60% of the way to belief in one run
  maxPerTrade: 200,    // tUSD per market per run
  maxPerRun: 500,      // tUSD across all markets per run
  maxExposure: 1000,   // tUSD net in, per market (contract cap is 2,000)
  minTimeToLock: 600,  // don't trade in the last 10 minutes before a lock
};

const logit = (p) => Math.log(p / (1 - p));

function belief(forecast, price, humanVolume) {
  const w = POLICY.maxSway * (humanVolume / (humanVolume + POLICY.swayScale));
  return { w, belief: (1 - w) * forecast + w * price };
}

/**
 * Decide what to do in one market. Returns a plan without touching the chain.
 * holdings: { yes, no } shares (numbers); b: liquidity (number); netIn: tUSD (number)
 */
function decide({ forecast, price, humanVolume, b, holdings, netIn, budgetLeft }) {
  const { w, belief: bel } = belief(forecast, price, humanVolume);
  const gap = bel - price;
  const base = { forecast, price, belief: bel, sway: w, gap };
  if (Math.abs(gap) < POLICY.deadband) return { ...base, action: "hold", reason: `gap ${(gap * 100).toFixed(1)}pt is inside the ${POLICY.deadband * 100}pt dead-band` };
  const target = price + POLICY.stepFraction * gap;
  let delta = b * (logit(target) - logit(price)); // shares needed (LMSR): + means toward YES
  const towardYes = delta > 0;
  delta = Math.abs(delta);
  const opposite = towardYes ? holdings.no : holdings.yes;
  const sellShares = Math.min(opposite, delta);
  const buyShares = delta - sellShares;
  const room = Math.min(POLICY.maxPerTrade, budgetLeft, POLICY.maxExposure - netIn);
  return {
    ...base, target, towardYes,
    sellShares, buyShares: room > 1 ? buyShares : 0, buyBudget: Math.max(0, room),
    action: sellShares > 0 && buyShares > 0 ? "flip" : sellShares > 0 ? "reduce" : "add",
  };
}

module.exports = { POLICY, belief, decide, logit };
