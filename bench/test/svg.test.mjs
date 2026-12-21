import assert from "node:assert/strict";
import { test } from "node:test";
import { escapeXml, formatNumber, intervalChart, ticks } from "../svg.mjs";

test("escapeXml escapes markup characters", () => {
  assert.equal(escapeXml(`a<b>&"c'`), "a&lt;b&gt;&amp;&quot;c&#39;");
});

test("formatNumber scales its precision", () => {
  assert.equal(formatNumber(18300), "18,300");
  assert.equal(formatNumber(90.44), "90.4");
  assert.equal(formatNumber(3.421), "3.42");
  assert.equal(formatNumber(null), "–");
});

test("ticks: 1-2-5 linear steps and per-decade log steps", () => {
  assert.deepEqual(ticks(0, 100, false), [0, 20, 40, 60, 80, 100]);
  assert.deepEqual(ticks(100, 10000, true), [100, 200, 500, 1000, 2000, 5000, 10000]);
});

test("intervalChart draws one row per configuration and escapes labels", () => {
  const svg = intervalChart(
    [
      { label: "Go <net/http>", median: 3400, lo: 3300, hi: 3500, points: [3300, 3400, 3500] },
      { label: "Nuxt (SSR)", median: 290, lo: 280, hi: 300, points: [280, 290, 300] },
    ],
    { title: "Post page", unit: "requests per second", log: true, note: "n=3" },
  );
  assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
  assert.ok(svg.includes("Go &lt;net/http&gt;"));
  assert.ok(!svg.includes("Go <net/http>"));
  assert.equal((svg.match(/r="4.5"/g) || []).length, 2, "one median dot per row");
  assert.equal((svg.match(/r="2.5"/g) || []).length, 6, "one circle per trial");
  assert.ok(svg.includes("(log scale)"));
  // Balanced tags: every <g> closes.
  assert.equal((svg.match(/<g>/g) || []).length, (svg.match(/<\/g>/g) || []).length);
});

test("intervalChart survives rows without data", () => {
  const svg = intervalChart([{ label: "failed", median: null, lo: null, hi: null, points: [] }], { title: "x" });
  assert.ok(svg.includes("failed"));
  assert.ok(svg.endsWith("</svg>\n"));
});
