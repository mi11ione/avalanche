export const KERNEL_PRELUDE = `struct Params { v: array<u32, 16> }
@group(0) @binding(0) var<storage, read> params: Params;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;

fn pu(i: u32) -> u32 { return params.v[i]; }
fn pf(i: u32) -> f32 { return bitcast<f32>(pu(i)); }

fn hash_u32(x: u32) -> u32 {
  let h = x * 747796405u + 2891336453u;
  let w = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  return (w >> 22u) ^ w;
}

fn seed_for(seed: u32, index: u32) -> u32 {
  return hash_u32(seed ^ hash_u32(index + 0x9e3779b9u));
}

fn next_u32(state: ptr<function, u32>) -> u32 {
  let s = *state;
  *state = s * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}

fn next_unit(state: ptr<function, u32>) -> f32 {
  return (f32(next_u32(state) >> 8u) + 0.5) * (1.0 / 16777216.0);
}

fn next_normal_pair(state: ptr<function, u32>) -> vec2<f32> {
  let u1 = next_unit(state);
  let u2 = next_unit(state);
  let r = sqrt(-2.0 * log(u1));
  let a = 6.28318530718 * u2;
  return vec2<f32>(r * cos(a), r * sin(a));
}
`;

const GBM_BODY = `
const GBM_BINS: u32 = 32u;
const GBM_WORDS: u32 = 38u;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= pu(0u)) { return; }
  let base = i * GBM_WORDS;
  for (var w = 0u; w < GBM_WORDS; w = w + 1u) { out[base + w] = 0u; }
  let s0 = max(pf(3u), 1e-6);
  let mu = pf(4u);
  let sigma = max(pf(5u), 0.0);
  let steps = max(pu(6u), 1u);
  let dt = max(pf(7u), 1e-6);
  let upper = pf(8u);
  let lower = pf(9u);
  let perInvocation = max(pu(10u), 1u);
  let halfRange = max(pf(11u), 0.01);
  let hasUpper = upper > 0.0;
  let hasLower = lower > 0.0;
  let lnUpper = select(0.0, log(max(upper, 1e-20) / s0), hasUpper);
  let lnLower = select(0.0, log(max(lower, 1e-20) / s0), hasLower);
  let drift = (mu - 0.5 * sigma * sigma) * dt;
  let vol = sigma * sqrt(dt);
  var state = seed_for(pu(2u), pu(1u) + i);
  var touchedUpper = 0u;
  var touchedLower = 0u;
  var endAboveUpper = 0u;
  var endBelowLower = 0u;
  var ratioFixed = 0u;
  for (var k = 0u; k < perInvocation; k = k + 1u) {
    var x = 0.0;
    var hitUp = false;
    var hitDown = false;
    var t = 0u;
    loop {
      if (t >= steps) { break; }
      let z = next_normal_pair(&state);
      x = x + drift + vol * z.x;
      hitUp = hitUp || (hasUpper && x >= lnUpper);
      hitDown = hitDown || (hasLower && x <= lnLower);
      t = t + 1u;
      if (t < steps) {
        x = x + drift + vol * z.y;
        hitUp = hitUp || (hasUpper && x >= lnUpper);
        hitDown = hitDown || (hasLower && x <= lnLower);
        t = t + 1u;
      }
    }
    touchedUpper = touchedUpper + select(0u, 1u, hitUp);
    touchedLower = touchedLower + select(0u, 1u, hitDown);
    endAboveUpper = endAboveUpper + select(0u, 1u, hasUpper && x >= lnUpper);
    endBelowLower = endBelowLower + select(0u, 1u, hasLower && x <= lnLower);
    ratioFixed = ratioFixed + u32(min(exp(x), 1000.0) * 1024.0 + 0.5);
    let bin = u32(clamp((x + halfRange) / (2.0 * halfRange) * f32(GBM_BINS), 0.0, f32(GBM_BINS - 1u)));
    out[base + 6u + bin] = out[base + 6u + bin] + 1u;
  }
  out[base + 0u] = perInvocation;
  out[base + 1u] = touchedUpper;
  out[base + 2u] = touchedLower;
  out[base + 3u] = endAboveUpper;
  out[base + 4u] = endBelowLower;
  out[base + 5u] = ratioFixed;
}
`;

const PNL_BODY = `
const PNL_BINS: u32 = 32u;
const PNL_WORDS: u32 = 35u;

fn mean_one_lognormal(z: f32, cv: f32) -> f32 {
  let s2 = log(1.0 + cv * cv);
  return exp(sqrt(s2) * z - 0.5 * s2);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= pu(0u)) { return; }
  let base = i * PNL_WORDS;
  for (var w = 0u; w < PNL_WORDS; w = w + 1u) { out[base + w] = 0u; }
  let unitsMean = max(pf(3u), 0.0);
  let unitsCv = max(pf(4u), 0.0);
  let price = pf(5u);
  let priceSd = max(pf(6u), 0.0);
  let unitCost = pf(7u);
  let unitCostSd = max(pf(8u), 0.0);
  let fixedCost = pf(9u);
  let fixedSd = max(pf(10u), 0.0);
  let capacity = pf(11u);
  let lo = pf(12u);
  let hi = max(pf(13u), lo + 1.0);
  let perInvocation = max(pu(14u), 1u);
  var state = seed_for(pu(2u), pu(1u) + i);
  var losses = 0u;
  var meanFixed = 0u;
  for (var k = 0u; k < perInvocation; k = k + 1u) {
    let za = next_normal_pair(&state);
    let zb = next_normal_pair(&state);
    var units = unitsMean * mean_one_lognormal(za.x, unitsCv);
    if (capacity > 0.0) { units = min(units, capacity); }
    let p = max(price + priceSd * za.y, 0.0);
    let c = max(unitCost + unitCostSd * zb.x, 0.0);
    let f = fixedCost + fixedSd * zb.y;
    let profit = units * (p - c) - f;
    losses = losses + select(0u, 1u, profit < 0.0);
    let frac = clamp((profit - lo) / (hi - lo), 0.0, 1.0);
    meanFixed = meanFixed + u32(frac * 65535.0 + 0.5);
    let bin = min(u32(frac * f32(PNL_BINS)), PNL_BINS - 1u);
    out[base + 3u + bin] = out[base + 3u + bin] + 1u;
  }
  out[base + 0u] = perInvocation;
  out[base + 1u] = losses;
  out[base + 2u] = meanFixed;
}
`;

const SWEEP_BODY = `
const SWEEP_WORDS: u32 = 2u;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= pu(0u)) { return; }
  let base = i * SWEEP_WORDS;
  let priceLo = pf(3u);
  let priceHi = pf(4u);
  let priceSteps = max(pu(5u), 1u);
  let capLo = pf(6u);
  let capHi = pf(7u);
  let capSteps = max(pu(8u), 1u);
  let demandAtRef = max(pf(9u), 0.0);
  let refPrice = max(pf(10u), 1e-6);
  let elasticity = pf(11u);
  let demandCv = max(pf(12u), 0.0);
  let scenarios = max(pu(13u), 1u);
  let unitCost = pf(14u);
  let costPerCap = pf(15u);
  let g = pu(1u) + i;
  if (g >= priceSteps * capSteps) {
    out[base] = 0x80000000u;
    out[base + 1u] = 10000u;
    return;
  }
  let a = g % priceSteps;
  let b = g / priceSteps;
  let price = mix(priceLo, priceHi, f32(a) / f32(max(priceSteps - 1u, 1u)));
  let cap = mix(capLo, capHi, f32(b) / f32(max(capSteps - 1u, 1u)));
  let demandMean = demandAtRef * pow(max(price, 1e-6) / refPrice, -elasticity);
  let s2 = log(1.0 + demandCv * demandCv);
  let s = sqrt(s2);
  var total = 0.0;
  var losses = 0u;
  for (var k = 0u; k < scenarios; k = k + 1u) {
    var state = seed_for(pu(2u), k);
    let z = next_normal_pair(&state).x;
    let demand = demandMean * exp(s * z - 0.5 * s2);
    let units = min(demand, cap);
    let contribution = units * (price - unitCost) - cap * costPerCap;
    total = total + contribution;
    losses = losses + select(0u, 1u, contribution < 0.0);
  }
  let mean = total / f32(scenarios);
  out[base] = bitcast<u32>(i32(round(clamp(mean, -2.0e9, 2.0e9))));
  out[base + 1u] = u32(round(f32(losses) * 10000.0 / f32(scenarios)));
}
`;

const AURORA_BODY = `
const AURORA_BINS: u32 = 32u;
const AURORA_WORDS: u32 = 44u;
const AURORA_BATCH: u32 = 64u;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= pu(0u)) { return; }
  let base = i * AURORA_WORDS;
  for (var w = 0u; w < AURORA_WORDS; w = w + 1u) { out[base + w] = 0u; }
  let darkMask = pu(11u);
  let kpNeeded = pf(12u);
  let kpSd = max(pf(13u), 0.0);
  let cloudSd = max(pf(14u), 0.0);
  let clearBelow = clamp(pf(15u), 0.05, 1.0);
  var state = seed_for(pu(2u), pu(1u) + i);
  var sightings = 0u;
  var strongNights = 0u;
  var clearNights = 0u;
  for (var k = 0u; k < AURORA_BATCH; k = k + 1u) {
    let nightShock = next_normal_pair(&state);
    var maxKp = 0.0;
    var seen = false;
    var anyStrong = false;
    var anyClear = false;
    for (var w = 0u; w < 8u; w = w + 1u) {
      if (((darkMask >> w) & 1u) == 0u) { continue; }
      let packed = pu(3u + w);
      let kpForecast = f32(packed & 0xffffu) * 0.01;
      let cloudForecast = f32(packed >> 16u) * 0.001;
      let own = next_normal_pair(&state);
      let kp = clamp(kpForecast + kpSd * (0.6 * nightShock.x + 0.8 * own.x), 0.0, 9.0);
      let cloud = clamp(cloudForecast + cloudSd * (0.7 * nightShock.y + 0.71414 * own.y), 0.0, 1.0);
      let clearSky = cloud < clearBelow * (0.5 + next_unit(&state));
      let strong = kp >= kpNeeded;
      maxKp = max(maxKp, kp);
      anyStrong = anyStrong || strong;
      anyClear = anyClear || clearSky;
      if (strong && clearSky) {
        seen = true;
        out[base + 4u + w] = out[base + 4u + w] + 1u;
      }
    }
    sightings = sightings + select(0u, 1u, seen);
    strongNights = strongNights + select(0u, 1u, anyStrong);
    clearNights = clearNights + select(0u, 1u, anyClear);
    let bin = min(u32(maxKp / 9.0 * f32(AURORA_BINS)), AURORA_BINS - 1u);
    out[base + 12u + bin] = out[base + 12u + bin] + 1u;
  }
  out[base + 0u] = AURORA_BATCH;
  out[base + 1u] = sightings;
  out[base + 2u] = strongNights;
  out[base + 3u] = clearNights;
}
`;

const RUNWAY_BODY = `
const RUNWAY_BINS: u32 = 32u;
const RUNWAY_WORDS: u32 = 38u;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= pu(0u)) { return; }
  let base = i * RUNWAY_WORDS;
  for (var w = 0u; w < RUNWAY_WORDS; w = w + 1u) { out[base + w] = 0u; }
  let cash0 = pf(3u);
  let mrr0 = max(pf(4u), 0.0);
  let growthMean = pf(5u);
  let growthSd = max(pf(6u), 0.0);
  let churn = max(pf(7u), 0.0);
  let costs0 = pf(8u);
  let costGrowth = pf(9u);
  let targetMrr = pf(10u) / 12.0;
  let months = clamp(pu(11u), 1u, 240u);
  let decayRaw = pf(12u);
  let decay = select(decayRaw, 1.0, decayRaw <= 0.0);
  let perInvocation = max(pu(13u), 1u);
  var state = seed_for(pu(2u), pu(1u) + i);
  var reached = 0u;
  var brokeFirst = 0u;
  var neither = 0u;
  var monthsToTarget = 0u;
  var monthsToBroke = 0u;
  for (var k = 0u; k < perInvocation; k = k + 1u) {
    var cash = cash0;
    var mrr = mrr0;
    var growth = growthMean;
    var costs = costs0;
    var outcome = 0u;
    var month = months;
    for (var m = 1u; m <= months; m = m + 1u) {
      let z = next_normal_pair(&state);
      mrr = max(mrr * (1.0 + growth + growthSd * z.x - churn), 0.0);
      cash = cash + mrr - costs;
      costs = costs * (1.0 + costGrowth);
      growth = growth * decay;
      if (mrr >= targetMrr) {
        outcome = 1u;
        month = m;
        break;
      }
      if (cash < 0.0) {
        outcome = 2u;
        month = m;
        break;
      }
    }
    if (outcome == 1u) {
      reached = reached + 1u;
      monthsToTarget = monthsToTarget + month;
      let bin = min(month - 1u, RUNWAY_BINS - 1u);
      out[base + 6u + bin] = out[base + 6u + bin] + 1u;
    } else if (outcome == 2u) {
      brokeFirst = brokeFirst + 1u;
      monthsToBroke = monthsToBroke + month;
    } else {
      neither = neither + 1u;
    }
  }
  out[base + 0u] = perInvocation;
  out[base + 1u] = reached;
  out[base + 2u] = brokeFirst;
  out[base + 3u] = neither;
  out[base + 4u] = monthsToTarget;
  out[base + 5u] = monthsToBroke;
}
`;

const FAN_BODY = `
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= pu(0u)) { return; }
  let width = max(pu(3u), 1u);
  let height = max(pu(4u), 1u);
  let tileWidth = max(pu(7u), 1u);
  let local = pu(1u) + i;
  let px = pu(5u) + local % tileWidth;
  let py = pu(6u) + local / tileWidth;
  let pixel = py * width + px;
  let s0 = max(pf(8u), 1e-6);
  let mu = pf(9u);
  let sigma = max(pf(10u), 1e-4);
  let years = max(pf(11u), 1e-4);
  let lnLo = log(max(pf(12u), 1e-6));
  let lnHi = max(log(max(pf(13u), 1e-6)), lnLo + 1e-3);
  let barrier = pf(14u);
  let exposure = max(pf(15u), 0.01);
  let t = years * (f32(px) + 0.5) / f32(width);
  let lnP = mix(lnHi, lnLo, (f32(py) + 0.5) / f32(height));
  let center = log(s0) + (mu - 0.5 * sigma * sigma) * t;
  let spread = sigma * sqrt(t);
  let z = (lnP - center) / spread;
  let density = exp(-0.5 * z * z);
  let pixelLn = (lnHi - lnLo) / f32(height);
  let zPerPixel = max(pixelLn / spread, 1e-4);
  var radiance = vec3<f32>(0.42, 0.78, 1.0) * (density * exposure);
  let band = abs(abs(z) - 1.6449);
  let contour = 1.0 - smoothstep(0.0, 1.2 * zPerPixel, band);
  radiance = radiance + vec3<f32>(0.30, 0.34, 0.38) * contour;
  if (barrier > 0.0) {
    let d = abs(lnP - log(barrier)) / pixelLn;
    let line = 1.0 - smoothstep(0.5, 1.5, d);
    let beyond = select(0.0, 0.35, lnP >= log(barrier));
    radiance = radiance + vec3<f32>(1.0, 0.62, 0.22) * (line + beyond * density * exposure * 0.5);
  }
  let mapped = vec3<f32>(1.0) - exp(-1.6 * radiance);
  let encoded = pow(max(mapped, vec3<f32>(1e-7)), vec3<f32>(1.0 / 2.2));
  let dither = (f32(hash_u32(pixel ^ 0x5bd1e995u) >> 8u) * (1.0 / 16777216.0) - 0.5) * (1.0 / 255.0);
  let c = clamp(encoded + vec3<f32>(dither), vec3<f32>(0.0), vec3<f32>(1.0));
  let r = u32(c.x * 255.0 + 0.5);
  let gr = u32(c.y * 255.0 + 0.5);
  let bl = u32(c.z * 255.0 + 0.5);
  out[i] = r | (gr << 8u) | (bl << 16u) | (255u << 24u);
}
`;

export type ArgType = "f32" | "u32";

export interface ArgSpec {
  name: string;
  slot: number;
  type: ArgType;
  fallback: number;
  doc: string;
}

export interface LibraryKernel {
  id: string;
  summary: string;
  workUnit: string;
  defaultWork: number;
  maxWork: number;
  wgsl: string;
  words: number;
  reduce: "sum" | "concat";
  tolerance: number;
  args: ArgSpec[];
}

export const LIBRARY: Record<string, LibraryKernel> = {
  gbm_paths: {
    id: "gbm_paths",
    summary:
      "Monte Carlo geometric Brownian motion price paths. Gives probability of touching an upper or lower barrier at any step, probability of ending above the upper barrier or below start, expected terminal price, terminal price percentiles and value-at-risk.",
    workUnit: "paths",
    defaultWork: 200_000_000,
    maxWork: 2_000_000_000,
    wgsl: KERNEL_PRELUDE + GBM_BODY,
    words: 38,
    reduce: "sum",
    tolerance: 0.002,
    args: [
      { name: "spot", slot: 3, type: "f32", fallback: 100, doc: "current price" },
      { name: "drift", slot: 4, type: "f32", fallback: 0, doc: "annual drift mu (0 for risk-neutral-ish)" },
      { name: "vol", slot: 5, type: "f32", fallback: 0.5, doc: "annualized volatility sigma, e.g. 0.45" },
      { name: "steps", slot: 6, type: "u32", fallback: 90, doc: "monitoring steps, e.g. 90 daily closes" },
      { name: "stepYears", slot: 7, type: "f32", fallback: 1 / 365, doc: "years per step: 1/365 crypto, 1/252 equities" },
      { name: "upper", slot: 8, type: "f32", fallback: 0, doc: "upper barrier price, 0 for none" },
      { name: "lower", slot: 9, type: "f32", fallback: 0, doc: "lower barrier price, 0 for none. Optional host arg notional: units held, so results also give value percentiles and the 95% worst-case loss in money. For a foreign-currency receivable simulate the foreign currency's price in home currency (EUR per USD = 1 / EURUSD) with lower = 0.95 x spot for a 5% drop" },
    ],
  },
  aurora_night: {
    id: "aurora_night",
    summary:
      "Monte Carlo of one night of aurora watching over up to 8 consecutive 3-hour UT windows: Kp = forecast + correlated error, cloud cover = forecast + correlated error; a sighting needs a dark window with Kp >= kpNeeded under a clear enough sky. Gives P(sighting), the best window, P(Kp strong enough), P(any clear dark window) and the distribution of the night's peak Kp. Also takes cloud0..cloud7 (forecast cloud fraction 0..1 per window; default cloud), cloud (default cloud fraction), firstWindowUtc (UT hour window 0 starts, e.g. 15) and utcOffset (local time offset, 2 for Finland in winter).",
    workUnit: "nights",
    defaultWork: 50_000_000,
    maxWork: 1_000_000_000,
    wgsl: KERNEL_PRELUDE + AURORA_BODY,
    words: 44,
    reduce: "sum",
    tolerance: 0.002,
    args: [
      { name: "kp0", slot: 3, type: "f32", fallback: 0, doc: "forecast Kp of 3-hour UT window 0 of the night (the first window, starting at firstWindowUtc)" },
      { name: "kp1", slot: 4, type: "f32", fallback: 0, doc: "window 1" },
      { name: "kp2", slot: 5, type: "f32", fallback: 0, doc: "window 2" },
      { name: "kp3", slot: 6, type: "f32", fallback: 0, doc: "window 3" },
      { name: "kp4", slot: 7, type: "f32", fallback: 0, doc: "window 4" },
      { name: "kp5", slot: 8, type: "f32", fallback: 0, doc: "window 5" },
      { name: "kp6", slot: 9, type: "f32", fallback: 0, doc: "window 6" },
      { name: "kp7", slot: 10, type: "f32", fallback: 0, doc: "window 7" },
      { name: "darkMask", slot: 11, type: "u32", fallback: 255, doc: "bit w set when window w is dark enough (255 = all 8)" },
      { name: "kpNeeded", slot: 12, type: "f32", fallback: 3, doc: "Kp for a clearly visible display at this place: 3 at 68-70N geographic in Finnish Lapland, 3.5 at 66N, 4 at 64N, 5 at 60N" },
      { name: "kpSd", slot: 13, type: "f32", fallback: 1, doc: "forecast error sd of Kp (about 0.7 day 1, 1.0 day 2-3, 1.5 from the 27-day outlook)" },
      { name: "cloudSd", slot: 14, type: "f32", fallback: 0.2, doc: "forecast error sd of cloud cover fraction" },
      { name: "clearBelow", slot: 15, type: "f32", fallback: 0.5, doc: "cloud fraction under which the sky counts as clear enough" },
    ],
  },
  runway_mc: {
    id: "runway_mc",
    summary:
      "Monte Carlo of startup survival: monthly MRR growth = decaying mean growth + noise - churn, cash += MRR - costs. Gives P(reach target ARR before cash runs out), P(cash out first), the months to target and the distribution of the month the target is reached.",
    workUnit: "paths",
    defaultWork: 100_000_000,
    maxWork: 2_000_000_000,
    wgsl: KERNEL_PRELUDE + RUNWAY_BODY,
    words: 38,
    reduce: "sum",
    tolerance: 0.002,
    args: [
      { name: "cash", slot: 3, type: "f32", fallback: 1_000_000, doc: "cash in the bank now" },
      { name: "mrr", slot: 4, type: "f32", fallback: 10_000, doc: "current monthly recurring revenue" },
      { name: "growth", slot: 5, type: "f32", fallback: 0.08, doc: "mean monthly gross MRR growth, e.g. 0.08" },
      { name: "growthSd", slot: 6, type: "f32", fallback: 0.06, doc: "sd of monthly growth (volatility)" },
      { name: "churn", slot: 7, type: "f32", fallback: 0.02, doc: "monthly revenue churn fraction" },
      { name: "costs", slot: 8, type: "f32", fallback: 100_000, doc: "gross monthly operating costs before revenue (net burn + current MRR)" },
      { name: "costGrowth", slot: 9, type: "f32", fallback: 0.01, doc: "monthly growth of costs" },
      { name: "targetArr", slot: 10, type: "f32", fallback: 1_000_000, doc: "target ARR (12 x MRR)" },
      { name: "months", slot: 11, type: "u32", fallback: 48, doc: "horizon in months" },
      { name: "growthDecay", slot: 12, type: "f32", fallback: 0.98, doc: "monthly multiplier on mean growth (1 = no decay)" },
    ],
  },
  pnl_mc: {
    id: "pnl_mc",
    summary:
      "Monte Carlo of a monthly business P&L: profit = min(units, capacity) * (price - unitCost) - fixedCosts, units lognormal, the rest normal. Gives mean, percentiles and probability of a loss.",
    workUnit: "scenarios",
    defaultWork: 100_000_000,
    maxWork: 2_000_000_000,
    wgsl: KERNEL_PRELUDE + PNL_BODY,
    words: 35,
    reduce: "sum",
    tolerance: 0.002,
    args: [
      { name: "unitsMean", slot: 3, type: "f32", fallback: 1000, doc: "mean units sold per month (e.g. covers or cups)" },
      { name: "unitsCv", slot: 4, type: "f32", fallback: 0.25, doc: "coefficient of variation of units" },
      { name: "price", slot: 5, type: "f32", fallback: 10, doc: "mean revenue per unit" },
      { name: "priceSd", slot: 6, type: "f32", fallback: 0.5, doc: "sd of revenue per unit" },
      { name: "unitCost", slot: 7, type: "f32", fallback: 3, doc: "mean variable cost per unit" },
      { name: "unitCostSd", slot: 8, type: "f32", fallback: 0.3, doc: "sd of variable cost per unit" },
      { name: "fixed", slot: 9, type: "f32", fallback: 10000, doc: "mean fixed monthly costs: rent, wages, other" },
      { name: "fixedSd", slot: 10, type: "f32", fallback: 500, doc: "sd of fixed monthly costs" },
      { name: "capacity", slot: 11, type: "f32", fallback: 0, doc: "max units per month, 0 for none" },
    ],
  },
  price_sweep: {
    id: "price_sweep",
    summary:
      "Brute-force grid search over price x capacity with constant-elasticity demand and lognormal demand noise (common random numbers). Scores every grid point by expected monthly contribution and loss probability and reports the best candidates.",
    workUnit: "grid points",
    defaultWork: 40_000,
    maxWork: 4_000_000,
    wgsl: KERNEL_PRELUDE + SWEEP_BODY,
    words: 2,
    reduce: "concat",
    tolerance: 0.02,
    args: [
      { name: "priceLo", slot: 3, type: "f32", fallback: 1, doc: "lowest price to try" },
      { name: "priceHi", slot: 4, type: "f32", fallback: 10, doc: "highest price to try" },
      { name: "priceSteps", slot: 5, type: "u32", fallback: 200, doc: "grid steps along price" },
      { name: "capLo", slot: 6, type: "f32", fallback: 100, doc: "lowest capacity (units per month)" },
      { name: "capHi", slot: 7, type: "f32", fallback: 10000, doc: "highest capacity" },
      { name: "capSteps", slot: 8, type: "u32", fallback: 200, doc: "grid steps along capacity" },
      { name: "demandAtRef", slot: 9, type: "f32", fallback: 1000, doc: "monthly demand at refPrice" },
      { name: "refPrice", slot: 10, type: "f32", fallback: 5, doc: "reference price" },
      { name: "elasticity", slot: 11, type: "f32", fallback: 1.2, doc: "price elasticity of demand (positive number)" },
      { name: "demandCv", slot: 12, type: "f32", fallback: 0.2, doc: "demand noise coefficient of variation" },
      { name: "scenarios", slot: 13, type: "u32", fallback: 4096, doc: "demand scenarios per grid point" },
      { name: "unitCost", slot: 14, type: "f32", fallback: 1, doc: "variable cost per unit" },
      { name: "costPerCap", slot: 15, type: "f32", fallback: 0.5, doc: "monthly cost per unit of capacity" },
    ],
  },
  fan_image: {
    id: "fan_image",
    summary:
      "Renders the probability density cone of a lognormal price over time as an image (x = time, y = log price), with the 90% band and a barrier line. Visual only, for the big screen; pair with gbm_paths for numbers.",
    workUnit: "pixels",
    defaultWork: 1024 * 512,
    maxWork: 1024 * 512,
    wgsl: KERNEL_PRELUDE + FAN_BODY,
    words: 1,
    reduce: "concat",
    tolerance: 0.02,
    args: [
      { name: "spot", slot: 8, type: "f32", fallback: 100, doc: "current price" },
      { name: "drift", slot: 9, type: "f32", fallback: 0, doc: "annual drift" },
      { name: "vol", slot: 10, type: "f32", fallback: 0.5, doc: "annualized volatility" },
      { name: "years", slot: 11, type: "f32", fallback: 0.25, doc: "horizon in years" },
      { name: "priceLo", slot: 12, type: "f32", fallback: 50, doc: "bottom of the price axis" },
      { name: "priceHi", slot: 13, type: "f32", fallback: 200, doc: "top of the price axis" },
      { name: "barrier", slot: 14, type: "f32", fallback: 0, doc: "barrier price to draw, 0 for none" },
    ],
  },
};

export const IMAGE_WIDTH = 1024;
export const IMAGE_HEIGHT = 512;

const floatBits = new Float32Array(1);
const floatWords = new Uint32Array(floatBits.buffer);

export function f32Bits(value: number): number {
  floatBits[0] = value;
  return floatWords[0]!;
}

export function encodeArg(type: ArgType, value: number): number {
  if (type === "f32") return f32Bits(value);
  return Math.max(0, Math.min(0xffffffff, Math.round(value))) >>> 0;
}

export function decodeWords(b64: string): Uint32Array {
  const bytes = Buffer.from(b64, "base64");
  const aligned = new Uint8Array(bytes.length - (bytes.length % 4));
  aligned.set(bytes.subarray(0, aligned.length));
  return new Uint32Array(aligned.buffer);
}

function histogramQuantile(bins: number[], q: number, lo: number, hi: number): number {
  const total = bins.reduce((a, b) => a + b, 0);
  if (total === 0) return NaN;
  const target = q * total;
  let seen = 0;
  const width = (hi - lo) / bins.length;
  for (let b = 0; b < bins.length; b++) {
    const count = bins[b]!;
    if (seen + count >= target) {
      const within = count === 0 ? 0.5 : (target - seen) / count;
      return lo + width * (b + within);
    }
    seen += count;
  }
  return hi;
}

export function fmt(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return "n/a";
  const abs = Math.abs(value);
  if (abs >= 1e9) return (value / 1e9).toFixed(2) + "B";
  if (abs >= 1e6) return (value / 1e6).toFixed(2) + "M";
  if (abs >= 1e4) return Math.round(value).toLocaleString("en-US");
  return value.toFixed(digits);
}

export function pct(part: number, whole: number): string {
  if (whole <= 0) return "n/a";
  return ((100 * part) / whole).toFixed(2) + "%";
}

export function gbmHalfRange(vol: number, steps: number, stepYears: number): number {
  return Math.max(0.05, 4.5 * vol * Math.sqrt(Math.max(steps * stepYears, 1e-6)));
}

const BLOCKS = ["\u2581", "\u2582", "\u2583", "\u2584", "\u2585", "\u2586", "\u2587", "\u2588"];

export function histogramBlock(bins: number[], lo: number, hi: number, label: string, marker?: { at: number; text: string }, display: (x: number) => string = (x) => fmt(x)): string {
  const peak = Math.max(...bins);
  if (!(peak > 0)) return "";
  const keep = (count: number) => count >= peak * 0.002;
  let first = bins.findIndex(keep);
  let last = bins.length - 1 - [...bins].reverse().findIndex(keep);
  if (first < 0) first = 0;
  if (last < first) last = bins.length - 1;
  const width = (hi - lo) / bins.length;
  const shown = bins.slice(first, last + 1);
  const row = shown.map((count) => (count === 0 ? " " : BLOCKS[Math.min(7, Math.max(0, Math.ceil((count / peak) * 8) - 1))])).join("");
  const left = display(lo + first * width);
  const right = display(lo + (last + 1) * width);
  const axis = left + " ".repeat(Math.max(1, row.length - left.length - right.length)) + right;
  const lines = [row, axis];
  if (marker && marker.at > lo + first * width && marker.at < lo + (last + 1) * width) {
    const column = Math.min(row.length - 1, Math.floor((marker.at - (lo + first * width)) / width));
    lines.push(" ".repeat(column) + "^ " + marker.text);
  }
  lines.push(label);
  return lines.join("\n");
}

export interface Interpretation {
  text: string;
  histogram: string;
}

export function interpretGbm(sum: number[], args: Record<string, number>): Interpretation {
  const paths = sum[0] ?? 0;
  const spot = args.spot!;
  const halfRange = args.halfRange!;
  const notional = args.notional ?? 0;
  const bins = sum.slice(6, 38);
  const q = (p: number) => spot * Math.exp(histogramQuantile(bins, p, -halfRange, halfRange));
  const meanRatio = paths > 0 ? sum[5]! / 1024 / paths : NaN;
  const belowStart = bins.slice(0, 16).reduce((a, b) => a + b, 0);
  const lines = [`paths simulated: ${fmt(paths, 0)}`];
  if (args.upper! > 0) {
    lines.push(`P(touch ${fmt(args.upper!)} at any of ${args.steps} steps) = ${pct(sum[1]!, paths)}`);
    lines.push(`P(end at or above ${fmt(args.upper!)}) = ${pct(sum[3]!, paths)}`);
  }
  if (args.lower! > 0) {
    lines.push(`P(touch ${fmt(args.lower!)} at any step) = ${pct(sum[2]!, paths)}`);
    lines.push(`P(end at or below ${fmt(args.lower!)}) = ${pct(sum[4]!, paths)}`);
  }
  lines.push(`P(end below start ${fmt(spot)}) = ${pct(belowStart, paths)}`);
  lines.push(`expected terminal value = ${fmt(spot * meanRatio, 4)}`);
  lines.push(
    `terminal percentiles: p1 ${fmt(q(0.01), 4)}, p5 ${fmt(q(0.05), 4)}, p50 ${fmt(q(0.5), 4)}, p95 ${fmt(q(0.95), 4)}, p99 ${fmt(q(0.99), 4)}`,
  );
  if (notional > 0) {
    lines.push(
      `notional ${fmt(notional, 0)} units: value now ${fmt(notional * spot)}, p5 ${fmt(notional * q(0.05))}, p1 ${fmt(notional * q(0.01))}, 95% worst-case loss ${fmt(notional * (spot - q(0.05)))}`,
    );
  }
  const priceBins = bins;
  const histogram = histogramBlock(
    priceBins,
    -halfRange,
    halfRange,
    `terminal value after ${args.steps} steps, ${fmt(paths, 0)} paths`,
    args.upper! > 0 ? { at: Math.log(args.upper! / spot), text: `barrier ${fmt(args.upper!, 4)}` } : args.lower! > 0 ? { at: Math.log(args.lower! / spot), text: `barrier ${fmt(args.lower!, 4)}` } : undefined,
    (x) => fmt(spot * Math.exp(x), 4),
  );
  return { text: lines.join("\n"), histogram };
}

export function packAuroraWindow(kp: number, cloud: number): number {
  const kpPart = Math.max(0, Math.min(900, Math.round(kp * 100)));
  const cloudPart = Math.max(0, Math.min(1000, Math.round(cloud * 1000)));
  return (kpPart | (cloudPart << 16)) >>> 0;
}

export function auroraWindowLabel(window: number, args: Record<string, number>): string {
  const start = (((args.firstWindowUtc! + 3 * window + args.utcOffset!) % 24) + 24) % 24;
  const end = (start + 3) % 24;
  const two = (h: number) => String(h).padStart(2, "0") + ":00";
  return `${two(start)}-${two(end)}`;
}

export interface AuroraOutcome {
  probability: number;
  bestWindow: number;
  bestLabel: string;
  bestHour: number;
  kp: number;
  cloud: number;
}

export function auroraCountsPlausible(sum: number[]): boolean {
  if (sum.length < 44 || !sum.every((value) => Number.isInteger(value) && value >= 0)) return false;
  const nights = sum[0]!;
  return nights > 0 && sum.slice(1, 12).every((count) => count <= nights);
}

export function auroraOutcome(sum: number[], args: Record<string, number>): AuroraOutcome {
  const nights = sum[0] ?? 0;
  const perWindow = sum.slice(4, 12);
  const mask = Number.isFinite(args.darkMask) && args.darkMask! > 0 ? args.darkMask! : 0xff;
  const allowed = (w: number) => ((mask >> w) & 1) === 1;
  let best = Math.max(0, perWindow.findIndex((_, w) => allowed(w)));
  perWindow.forEach((count, w) => {
    if (allowed(w) && count > perWindow[best]!) best = w;
  });
  const startHour = (((args.firstWindowUtc! + 3 * best + args.utcOffset!) % 24) + 24) % 24;
  const share = nights > 0 ? sum[1]! / nights : 0;
  return {
    probability: Number.isFinite(share) ? Math.min(1, Math.max(0, share)) : 0,
    bestWindow: best,
    bestLabel: auroraWindowLabel(best, args),
    bestHour: (startHour + 1.5) % 24,
    kp: args[`kp${best}`] ?? 0,
    cloud: args[`cloud${best}`] ?? args.cloud ?? 0.5,
  };
}

export function interpretAurora(sum: number[], args: Record<string, number>): Interpretation {
  const nights = sum[0] ?? 0;
  const bins = sum.slice(12, 44);
  const outcome = auroraOutcome(sum, args);
  const windows = sum
    .slice(4, 12)
    .map((count, w) => ((args.darkMask! >> w) & 1 ? `${auroraWindowLabel(w, args)} local ${pct(count, nights)}` : ""))
    .filter(Boolean)
    .join(", ");
  const text = [
    `nights simulated: ${fmt(nights, 0)}`,
    `P(aurora seen: a dark window with Kp >= ${args.kpNeeded} under a clear enough sky) = ${pct(sum[1]!, nights)}`,
    `P(Kp reaches ${args.kpNeeded} in a dark window, ignoring clouds) = ${pct(sum[2]!, nights)}`,
    `P(at least one clear dark window) = ${pct(sum[3]!, nights)}`,
    `P(seen) per window: ${windows}`,
    `best window: ${outcome.bestLabel} local (forecast Kp ${outcome.kp}, cloud ${(outcome.cloud * 100).toFixed(0)}%); sky render values: kp=${outcome.kp}, cloud=${outcome.cloud}, hour=${outcome.bestHour}`,
    `median peak Kp of the night = ${histogramQuantile(bins, 0.5, 0, 9).toFixed(2)}`,
  ].join("\n");
  const histogram = histogramBlock(bins, 0, 9, `peak Kp of the night, ${fmt(nights, 0)} simulated nights`, { at: args.kpNeeded!, text: `Kp needed ${args.kpNeeded}` });
  return { text, histogram };
}

export function interpretRunway(sum: number[], args: Record<string, number>): Interpretation {
  const paths = sum[0] ?? 0;
  const months = args.months!;
  const bins = sum.slice(6, 38);
  const reached = sum[1]!;
  const text = [
    `paths simulated: ${fmt(paths, 0)} over ${months} months`,
    `P(reach ${fmt(args.targetArr!, 0)} ARR before cash runs out) = ${pct(reached, paths)}`,
    `P(cash runs out first) = ${pct(sum[2]!, paths)}`,
    `P(neither within ${months} months) = ${pct(sum[3]!, paths)}`,
    `mean months to target when reached = ${reached > 0 ? (sum[4]! / reached).toFixed(1) : "n/a"}, median = ${reached > 0 ? histogramQuantile(bins, 0.5, 1, 33).toFixed(1) : "n/a"}`,
    `mean month cash runs out when it does = ${sum[2]! > 0 ? (sum[5]! / sum[2]!).toFixed(1) : "n/a"}`,
  ].join("\n");
  const histogram = histogramBlock(bins, 1, 33, `month the ${fmt(args.targetArr!, 0)} ARR target is reached, one bar per month (last bar = month 32 or later)`, undefined, (x) => `month ${Math.round(x)}`);
  return { text, histogram };
}

export function pnlRange(args: Record<string, number>): { lo: number; hi: number } {
  const units = args.unitsMean!;
  const margin = args.price! - args.unitCost!;
  const mean = units * margin - args.fixed!;
  const sd = Math.sqrt(
    (units * args.unitsCv! * margin) ** 2 + (units * args.priceSd!) ** 2 + (units * args.unitCostSd!) ** 2 + args.fixedSd! ** 2,
  );
  const spread = Math.max(5 * sd, Math.abs(mean) * 0.5, 1000);
  return { lo: mean - spread, hi: mean + spread };
}

export function interpretPnl(sum: number[], args: Record<string, number>): Interpretation {
  const count = sum[0] ?? 0;
  const lo = args.lo!;
  const hi = args.hi!;
  const bins = sum.slice(3, 35);
  const mean = count > 0 ? lo + ((hi - lo) * sum[2]!) / (count * 65535) : NaN;
  const q = (p: number) => histogramQuantile(bins, p, lo, hi);
  const text = [
    `scenarios simulated: ${fmt(count, 0)}`,
    `mean monthly profit = ${fmt(mean)}`,
    `profit percentiles: p5 ${fmt(q(0.05))}, p25 ${fmt(q(0.25))}, p50 ${fmt(q(0.5))}, p75 ${fmt(q(0.75))}, p95 ${fmt(q(0.95))}`,
    `P(loss month) = ${pct(sum[1]!, count)}`,
  ].join("\n");
  const histogram = histogramBlock(bins, lo, hi, `monthly profit, ${fmt(count, 0)} scenarios`, lo < 0 && hi > 0 ? { at: 0, text: "break-even" } : undefined);
  return { text, histogram };
}

export function interpretSweep(words: Uint32Array, offset: number, args: Record<string, number>, top: { score: number; index: number; loss: number }[]) {
  const asInt = new Int32Array(words.buffer, words.byteOffset, words.length);
  const total = args.priceSteps! * args.capSteps!;
  for (let i = 0; i * 2 + 1 < words.length; i++) {
    const index = offset + i;
    if (index >= total) break;
    top.push({ score: asInt[i * 2]!, index, loss: words[i * 2 + 1]! });
  }
  top.sort((a, b) => b.score - a.score);
  top.length = Math.min(top.length, 5);
}

export function describeSweep(top: { score: number; index: number; loss: number }[], args: Record<string, number>, evaluated: number): string {
  const priceSteps = args.priceSteps!;
  const capSteps = args.capSteps!;
  const at = (a: number, lo: number, hi: number, steps: number) => lo + ((hi - lo) * a) / Math.max(steps - 1, 1);
  const lines = [`grid points evaluated: ${fmt(evaluated, 0)} x ${args.scenarios} demand scenarios`];
  for (const entry of top) {
    const price = at(entry.index % priceSteps, args.priceLo!, args.priceHi!, priceSteps);
    const cap = at(Math.floor(entry.index / priceSteps), args.capLo!, args.capHi!, capSteps);
    lines.push(`price ${fmt(price)} capacity ${fmt(cap, 0)}: expected contribution ${fmt(entry.score, 0)}, P(loss) ${(entry.loss / 100).toFixed(2)}%`);
  }
  return lines.join("\n");
}
