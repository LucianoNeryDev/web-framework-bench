// Statistics for repeated trials. Pure functions, no I/O; tested in bench/test/stats.test.mjs.
//
// The unit of replication is a trial: one fresh start of a target and one measurement of each (route,
// concurrency) cell. Within a trial oha reports throughput and latency percentiles over tens of thousands of
// requests; those requests are not independent of each other, so the harness never treats them as samples.
// Every interval below is computed over trial-level values (one number per trial), see docs/methodology.md.

/** mulberry32: a small, fast, seedable PRNG. Returns a function yielding floats in [0, 1). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates shuffle into a new array, driven by `rand` (from rng()). */
export function shuffle(items, rand) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const finite = (values) => values.filter((v) => typeof v === "number" && Number.isFinite(v));
const sorted = (values) => finite(values).sort((a, b) => a - b);

/** Sample quantile with linear interpolation between order statistics (Hyndman and Fan type 7, R's default). */
export function quantile(values, q) {
  const v = sorted(values);
  if (!v.length) return null;
  const h = (v.length - 1) * q;
  const lo = Math.floor(h);
  return v[lo] + (h - lo) * ((v[Math.min(lo + 1, v.length - 1)] ?? v[lo]) - v[lo]);
}

export const median = (values) => quantile(values, 0.5);

/** P(X <= k) for X ~ Binomial(n, 1/2), exact. */
export function binomialHalfCdf(k, n) {
  if (k < 0) return 0;
  let term = 2 ** -n; // P(X = 0)
  let sum = term;
  for (let i = 1; i <= Math.min(k, n); i++) {
    term = (term * (n - i + 1)) / i;
    sum += term;
  }
  return Math.min(sum, 1);
}

/**
 * Distribution-free confidence interval for the population median from order statistics.
 *
 * For sorted values x(1) <= ... <= x(n), the interval [x(k), x(n+1-k)] covers the median with probability
 * 1 - 2 P(Bin(n, 1/2) <= k - 1), assuming only that the values are independent draws from one continuous
 * distribution. The function picks the narrowest such interval whose coverage is at least `level`. When even
 * [min, max] falls short (n <= 5 at 95%), it returns [min, max] with its true, lower coverage and
 * `belowLevel: true`, so a report can say so instead of printing a misleading 95%.
 */
export function medianCI(values, level = 0.95) {
  const v = sorted(values);
  const n = v.length;
  if (n === 0) return { n, lo: null, hi: null, level: 0, belowLevel: true };
  if (n === 1) return { n, lo: v[0], hi: v[0], level: 0, belowLevel: true };
  let best = { k: 1, coverage: 1 - 2 * binomialHalfCdf(0, n) };
  for (let k = 2; k <= Math.floor(n / 2); k++) {
    const coverage = 1 - 2 * binomialHalfCdf(k - 1, n);
    if (coverage < level) break;
    best = { k, coverage };
  }
  return { n, lo: v[best.k - 1], hi: v[n - best.k], level: best.coverage, belowLevel: best.coverage < level };
}

/** Median, its order-statistic CI, min and max of trial-level values. */
export function summarize(values, level = 0.95) {
  const v = sorted(values);
  const ci = medianCI(v, level);
  return { n: v.length, median: median(v), lo: ci.lo, hi: ci.hi, ciLevel: ci.level, belowLevel: ci.belowLevel, min: v[0] ?? null, max: v.at(-1) ?? null };
}

/**
 * Paired comparison of two configurations measured in the same rounds: the ratio a/b within each round, then
 * the median ratio and its order-statistic CI. Pairing by round removes slow drift of the machine (thermal state,
 * noisy neighbours) that affects both configurations of a round alike. `a` and `b` map round -> value.
 */
export function pairedRatio(a, b, level = 0.95) {
  const ratios = Object.keys(a).filter((r) => r in b && b[r] > 0 && Number.isFinite(a[r])).map((r) => a[r] / b[r]);
  return summarize(ratios, level);
}

/**
 * A randomized complete block design: every round runs each target once, in an order shuffled per round, and
 * every target's cells in an order shuffled per block. The same seed always yields the same schedule.
 */
export function schedule({ targets, cells, rounds, seed }) {
  const rand = rng(seed);
  const blocks = [];
  for (let round = 1; round <= rounds; round++) {
    for (const target of shuffle(targets, rand)) blocks.push({ round, target, cells: shuffle(cells, rand) });
  }
  return blocks;
}
