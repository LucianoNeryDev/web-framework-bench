import assert from "node:assert/strict";
import { test } from "node:test";
import { binomialHalfCdf, median, medianCI, pairedRatio, quantile, rng, schedule, shuffle, summarize } from "../stats.mjs";

test("rng is deterministic per seed and stays in [0, 1)", () => {
  const a = rng(42), b = rng(42), c = rng(43);
  const xs = Array.from({ length: 1000 }, a);
  assert.deepEqual(xs.slice(0, 5), Array.from({ length: 5 }, b));
  assert.notEqual(xs[0], c());
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  assert.ok(Math.abs(mean - 0.5) < 0.05, `mean ${mean}`);
});

test("shuffle is a permutation and does not mutate its input", () => {
  const input = [1, 2, 3, 4, 5, 6, 7, 8];
  const out = shuffle(input, rng(1));
  assert.deepEqual(input, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual([...out].sort((x, y) => x - y), input);
  assert.notDeepEqual(out, input);
});

test("quantile matches R's type 7 definition", () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.ok(Math.abs(quantile([1, 2, 3, 4], 0.95) - 3.85) < 1e-12);
  assert.equal(quantile([4, 1, 3, 2], 0), 1);
  assert.equal(quantile([4, 1, 3, 2], 1), 4);
  assert.equal(quantile([], 0.5), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, null, NaN, 3]), 2);
});

test("binomialHalfCdf is exact", () => {
  assert.equal(binomialHalfCdf(0, 5), 1 / 32);
  assert.equal(binomialHalfCdf(1, 10), 11 / 1024);
  assert.equal(binomialHalfCdf(10, 10), 1);
  assert.equal(binomialHalfCdf(-1, 10), 0);
});

test("medianCI picks the narrowest order-statistic interval that reaches the level", () => {
  const six = medianCI([6, 1, 5, 2, 4, 3]);
  assert.deepEqual([six.lo, six.hi], [1, 6]);
  assert.equal(six.level, 1 - 2 / 64);
  assert.equal(six.belowLevel, false);

  const ten = medianCI([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual([ten.lo, ten.hi], [2, 9]);
  assert.equal(ten.level, 1 - (2 * 11) / 1024);

  const five = medianCI([1, 2, 3, 4, 5]);
  assert.deepEqual([five.lo, five.hi], [1, 5]);
  assert.equal(five.level, 1 - 2 / 32);
  assert.equal(five.belowLevel, true, "five trials cannot give a 95% interval");

  assert.equal(medianCI([7]).belowLevel, true);
  assert.equal(medianCI([]).lo, null);
});

test("medianCI reaches its stated coverage on skewed data (simulation)", () => {
  // Log-normal trials with a known median of 1. Coverage must be at least the stated level, up to Monte Carlo error.
  const rand = rng(7);
  const normal = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
  for (const n of [6, 10, 20]) {
    let covered = 0, stated = 0;
    const reps = 4000;
    for (let i = 0; i < reps; i++) {
      const ci = medianCI(Array.from({ length: n }, () => Math.exp(normal())));
      stated = ci.level;
      if (ci.lo <= 1 && ci.hi >= 1) covered++;
    }
    const se = Math.sqrt((stated * (1 - stated)) / reps);
    assert.ok(covered / reps >= stated - 4 * se, `n=${n}: coverage ${covered / reps} vs stated ${stated}`);
  }
});

test("summarize reports n, median, interval and range", () => {
  const s = summarize([10, 12, 11, 13, 9, 14]);
  assert.equal(s.n, 6);
  assert.equal(s.median, 11.5);
  assert.deepEqual([s.lo, s.hi, s.min, s.max], [9, 14, 9, 14]);
});

test("pairedRatio pairs by round and ignores unmatched rounds", () => {
  const a = { 1: 200, 2: 220, 3: 180, 4: 210, 5: 190, 6: 205, 7: 999 };
  const b = { 1: 100, 2: 100, 3: 100, 4: 100, 5: 100, 6: 100 };
  const r = pairedRatio(a, b);
  assert.equal(r.n, 6);
  assert.equal(r.median, 2.025);
  assert.deepEqual([r.lo, r.hi], [1.8, 2.2]);
});

test("schedule is a seeded randomized complete block design", () => {
  const targets = ["a", "b", "c", "d"];
  const cells = ["x@1", "x@2", "y@1", "y@2"];
  const s1 = schedule({ targets, cells, rounds: 5, seed: 123 });
  const s2 = schedule({ targets, cells, rounds: 5, seed: 123 });
  const s3 = schedule({ targets, cells, rounds: 5, seed: 124 });
  assert.deepEqual(s1, s2);
  assert.notDeepEqual(s1, s3);
  assert.equal(s1.length, 20);
  for (let round = 1; round <= 5; round++) {
    assert.deepEqual(s1.filter((b) => b.round === round).map((b) => b.target).sort(), targets);
  }
  for (const b of s1) assert.deepEqual([...b.cells].sort(), [...cells].sort());
  // Over rounds, orders actually vary.
  assert.ok(new Set([1, 2, 3, 4, 5].map((r) => s1.filter((b) => b.round === r).map((b) => b.target).join())).size > 1);
});
