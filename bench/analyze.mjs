// Report for a trials run (bench/trials.mjs): CSV, summary, Markdown report, SVG charts and a static dashboard.
//
//   node bench/analyze.mjs <run-dir> [--reference <target>]
//
// Every statistic is computed over trial-level values: one number per trial and cell (see docs/methodology.md).
// The output is deterministic: the same run directory always produces the same files.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { median, pairedRatio, summarize } from "./stats.mjs";
import { formatNumber, intervalChart } from "./svg.mjs";
import { byId } from "./targets.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith("--"));
const refIdx = args.indexOf("--reference");
if (!dir || !existsSync(join(dir, "manifest.json"))) {
  console.error("usage: node bench/analyze.mjs <run-dir> [--reference <target>]");
  process.exit(2);
}
const readJsonl = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
const trials = readJsonl("trials.jsonl");
const cold = readJsonl("cold.jsonl");
const blocks = readJsonl("blocks.jsonl");
const targetIds = manifest.config.targets;
const reference = refIdx >= 0 ? args[refIdx + 1] : targetIds.includes("static-html") ? "static-html" : null;
const label = (id) => byId[id]?.label ?? id;
const cells = [...new Set(manifest.schedule.flatMap((b) => b.cells))];

// --- CSV ---------------------------------------------------------------------------------------

const csv = (rows, cols) => [cols.join(","), ...rows.map((r) => cols.map((c) => {
  const v = r[c];
  if (v == null) return "";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}).join(","))].join("\n") + "\n";

const TRIAL_COLS = ["index", "round", "target", "route", "path", "concurrency", "startedAt", "seconds", "rps", "requests", "errors", "unexpectedStatus", "errorRate",
  "p50", "p90", "p95", "p99", "p999", "max", "mean", "bytesPerReq", "cpuCores", "memPeakMB", "memAvgMB", "memEndMB", "status"];
writeFileSync(join(dir, "trials.csv"), csv(trials, TRIAL_COLS));
const coldRows = cold.flatMap((c) => c.latencies.map((ms, i) => ({ index: c.index, round: c.round, target: c.target, route: c.route, request: i + 1, latencyMs: ms, status: c.statuses[i] })));
writeFileSync(join(dir, "cold.csv"), csv(coldRows, ["index", "round", "target", "route", "request", "latencyMs", "status"]));

// --- summary -----------------------------------------------------------------------------------

const METRICS = ["rps", "p50", "p95", "p99", "errorRate", "cpuCores", "memPeakMB"];
const summary = { run: dir, reference, design: { ...manifest.config }, blocks: { planned: manifest.schedule.length, completed: blocks.filter((b) => !b.error).length, failed: blocks.filter((b) => b.error).map((b) => ({ index: b.index, target: b.target, error: b.error })) }, targets: {} };
for (const id of targetIds) {
  const t = { label: label(id), cells: {}, cold: {}, start: {} };
  const bs = blocks.filter((b) => b.target === id && !b.error);
  t.start = { coldStartMs: summarize(bs.map((b) => b.coldStartMs)), idleMemMB: summarize(bs.map((b) => b.idleMemMB)), afterLoadMemMB: summarize(bs.map((b) => b.afterLoadMemMB)) };
  for (const cell of cells) {
    const [route, c] = cell.split("@");
    const rows = trials.filter((r) => r.target === id && r.route === route && r.concurrency === Number(c));
    const entry = { n: rows.length, trials: Object.fromEntries(METRICS.map((m) => [m, rows.map((r) => r[m])])), rounds: rows.map((r) => r.round) };
    for (const m of METRICS) entry[m] = summarize(rows.map((r) => r[m]));
    if (reference && id !== reference) {
      const ref = trials.filter((r) => r.target === reference && r.route === route && r.concurrency === Number(c));
      const byRound = (rs, m) => Object.fromEntries(rs.map((r) => [r.round, r[m]]));
      entry.vsReference = { rps: pairedRatio(byRound(rows, "rps"), byRound(ref, "rps")), p99: pairedRatio(byRound(rows, "p99"), byRound(ref, "p99")) };
    }
    t.cells[cell] = entry;
  }
  for (const route of [...new Set(cold.filter((c) => c.target === id).map((c) => c.route))]) {
    const cs = cold.filter((c) => c.target === id && c.route === route);
    t.cold[route] = {
      firstRequestMs: summarize(cs.map((c) => c.latencies[0])),
      laterRequestsMedianMs: summarize(cs.map((c) => median(c.latencies.slice(1)))),
      requestsPerTrial: cs[0]?.latencies.length ?? 0,
    };
  }
  summary.targets[id] = t;
}
writeFileSync(join(dir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");

// --- charts ------------------------------------------------------------------------------------

mkdirSync(join(dir, "charts"), { recursive: true });
const n = manifest.config.trials;
const ciText = (s) => (s.belowLevel ? `${Math.round(s.ciLevel * 1000) / 10}% (min-max)` : `${Math.round(s.ciLevel * 1000) / 10}%`);
const charts = [];
for (const cell of cells) {
  const [route, c] = cell.split("@");
  for (const [metric, unit, log, desc] of [["rps", "requests per second", true, true], ["p99", "p99 latency, ms", true, false]]) {
    const rows = targetIds.map((id) => {
      const e = summary.targets[id].cells[cell];
      return { label: label(id), median: e[metric].median, lo: e[metric].lo, hi: e[metric].hi, points: e.trials[metric].filter(Number.isFinite), level: e[metric] };
    }).sort((a, b) => ((desc ? b.median - a.median : a.median - b.median) || 0));
    const levels = rows.map((r) => r.level).filter((s) => s.n > 1);
    const levelNote = levels.length ? `bar: ${ciText(levels[0])} distribution-free interval for the median` : "too few trials for an interval";
    const file = `charts/${route}-c${c}-${metric}.svg`;
    writeFileSync(join(dir, file), intervalChart(rows, {
      title: `${route} (${manifest.config.routePaths[route]}), ${c} connections: ${metric === "rps" ? "throughput" : "p99 latency"}`,
      subtitle: `dot: median of ${n} trials; circles: each trial; ${levelNote}`,
      unit, log,
      note: `${manifest.environment.topology}. ${manifest.environment.client.cpuModel ?? ""}`.trim(),
    }));
    charts.push({ cell, metric, file });
  }
}

// --- report ------------------------------------------------------------------------------------

const env = manifest.environment;
const fmtS = (s, unit = "") => (s?.n ? `${formatNumber(s.median)}${unit} [${formatNumber(s.lo)}, ${formatNumber(s.hi)}]` : "–");
const pct = (s) => (s?.n ? `${(s.median * 100).toFixed(2)}% (max ${(s.max * 100).toFixed(2)}%)` : "–");
const md = [];
md.push(`# Trials report: ${dir.split("/").at(-1)}`, "");
md.push(`Generated by \`node bench/analyze.mjs\` from the raw files in this directory. Method: [docs/methodology.md](../../../docs/methodology.md).`, "");
md.push("## Design", "");
md.push(`- Command: \`${manifest.command}\``);
md.push(`- ${manifest.config.targets.length} targets x ${manifest.config.trials} rounds = ${manifest.schedule.length} blocks (${summary.blocks.completed} completed${summary.blocks.failed.length ? `, ${summary.blocks.failed.length} failed` : ""}); randomized order, seed \`${manifest.config.seed}\`.`);
md.push(`- Per block: fresh start, ${manifest.config.cold} cold sequential requests per route, ${manifest.config.warmup} s warm-up per route (discarded), then ${cells.length} cells of ${manifest.config.duration} s in shuffled order, ${manifest.config.cooldown} s apart.`);
md.push(`- Topology: ${env.topology}. Target CPUs \`${env.pinning.targetCpus}\`, client CPUs \`${env.pinning.clientCpus}\`, ${env.pinning.targetMemory} memory limit per container.`);
md.push(`- Client machine: ${env.client.cpuModel}, ${env.client.logicalCpus} logical CPUs, ${formatNumber(env.client.memTotalMB)} MB RAM, ${env.client.os}, kernel ${env.client.kernel}, governor ${env.client.governor}, Docker ${env.client.docker}, Node ${env.client.node}, ${env.client.oha}.`);
if (typeof env.target === "object") md.push(`- Target machine: ${env.target.cpuModel}, ${env.target.logicalCpus} logical CPUs, ${formatNumber(env.target.memTotalMB)} MB RAM, ${env.target.os}, kernel ${env.target.kernel}, Docker ${env.target.docker}.`);
const loads = blocks.map((b) => Number(b.clientLoadavg?.split(" ")[0])).filter(Number.isFinite);
if (loads.length) md.push(`- Client 1-minute load average at block start: median ${formatNumber(median(loads))}, range ${formatNumber(Math.min(...loads))}-${formatNumber(Math.max(...loads))} on ${env.client.logicalCpus} logical CPUs (\`blocks.jsonl\`).`);
md.push(`- Harness commit \`${env.harness.gitCommit?.slice(0, 12)}\`${env.harness.dirty ? " (with uncommitted changes)" : ""}. Image digests and framework versions: \`manifest.json\` → \`environment\`.`, "");
md.push("Each value is the median over trials with its distribution-free confidence interval in brackets (" +
  (n >= 6 ? "at least 95%" : `${n} trials reach only ${Math.round(summarize(Array.from({ length: n }, (_, i) => i)).ciLevel * 1000) / 10}%, shown as min-max`) +
  "). Latency percentiles are oha's per-trial percentiles; the interval is over trials, not over requests.", "");
md.push("Read this as a measurement of these configurations on this hardware with this workload, not as a general ranking of frameworks.", "");
if (summary.blocks.failed.length) {
  md.push("## Failed blocks", "", ...summary.blocks.failed.map((f) => `- block ${f.index}, ${f.target}: ${f.error}`), "");
}
md.push("## Warm measurements", "");
for (const cell of cells) {
  const [route, c] = cell.split("@");
  md.push(`### ${route} (\`${manifest.config.routePaths[route]}\`), ${c} connections`, "");
  const cols = ["Target", "n", "req/s", "p50 ms", "p95 ms", "p99 ms", "Error rate", "CPU cores", "Peak MB"];
  if (reference) cols.push(`req/s vs ${label(reference)} (paired)`);
  md.push(`| ${cols.join(" | ")} |`, `|---|${cols.slice(1).map(() => "---:").join("|")}|`);
  for (const id of targetIds) {
    const e = summary.targets[id].cells[cell];
    const row = [label(id), e.n, fmtS(e.rps), fmtS(e.p50), fmtS(e.p95), fmtS(e.p99), pct(e.errorRate), fmtS(e.cpuCores), fmtS(e.memPeakMB)];
    if (reference) row.push(id === reference ? "reference" : e.vsReference?.rps?.n ? `${formatNumber(e.vsReference.rps.median)}x [${formatNumber(e.vsReference.rps.lo)}, ${formatNumber(e.vsReference.rps.hi)}]` : "–");
    md.push(`| ${row.join(" | ")} |`);
  }
  md.push("", ...charts.filter((ch) => ch.cell === cell).map((ch) => `![${ch.metric} ${cell}](${ch.file})`), "");
}
md.push("## Cold measurements", "", `Sequential requests straight after a fresh start, before any warm-up: the first request, and the median of the remaining ${Object.values(summary.targets)[0] ? Object.values(Object.values(summary.targets)[0].cold)[0]?.requestsPerTrial - 1 : "?"}. Medians over trials, interval in brackets.`, "");
md.push("| Target | Container start to first 200, ms | Route | First request ms | Later requests ms | Idle MB |", "|---|---:|---|---:|---:|---:|");
for (const id of targetIds) {
  const t = summary.targets[id];
  for (const [route, c] of Object.entries(t.cold)) md.push(`| ${label(id)} | ${fmtS(t.start.coldStartMs)} | ${route} | ${fmtS(c.firstRequestMs)} | ${fmtS(c.laterRequestsMedianMs)} | ${fmtS(t.start.idleMemMB)} |`);
}
md.push("", "## Files", "", "- `manifest.json`: configuration, seed, schedule, environment", "- `trials.jsonl`, `trials.csv`: one row per trial and cell", "- `cold.jsonl`, `cold.csv`: every cold request", "- `blocks.jsonl`: one row per block", "- `summary.json`: the statistics above", "- `charts/*.svg`, `dashboard.html`: figures", "");
writeFileSync(join(dir, "report.md"), md.join("\n"));

// --- dashboard ---------------------------------------------------------------------------------
// A single static file: the trial rows plus the same statistics and chart code as this script, inlined.

const moduleSource = (f) => readFileSync(join(here, f), "utf8").replace(/^export /gm, "").replace(/^import .*$/gm, "");
const data = { title: dir.split("/").at(-1), labels: Object.fromEntries(targetIds.map((id) => [id, label(id)])), targets: targetIds, cells, routePaths: manifest.config.routePaths, trials: trials.map((r) => Object.fromEntries(["round", "target", "route", "concurrency", ...METRICS].map((k) => [k, r[k]]))), environment: `${env.topology}; ${env.client.cpuModel}; seed ${manifest.config.seed}` };
const dashboard = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trials: ${data.title}</title>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; color: #191919; background: #fff; margin: 24px; max-width: 820px; }
  label { margin-right: 16px; font-size: 14px; }
  select { font: inherit; }
  table { border-collapse: collapse; font-size: 13px; margin-top: 12px; }
  th, td { padding: 4px 10px; text-align: right; border-bottom: 1px solid #e6e6e6; }
  th:first-child, td:first-child { text-align: left; }
  p { color: #666; font-size: 13px; }
</style>
</head>
<body>
<h1 style="font-size:20px">Trials ${data.title}</h1>
<p>Each trial is a fresh start of the target. Dot: median over trials; bar: distribution-free confidence interval for the median; circles: each trial. A measurement of these configurations on this machine, not a ranking of frameworks.</p>
<div><label>Cell <select id="cell"></select></label><label>Metric <select id="metric"></select></label></div>
<div id="chart"></div>
<table id="table"></table>
<p id="env"></p>
<script type="application/json" id="data">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>
<script type="module">
${moduleSource("stats.mjs")}
${moduleSource("svg.mjs")}
const data = JSON.parse(document.getElementById("data").textContent);
const metrics = { rps: ["requests per second", true, true], p50: ["p50 latency, ms", true, false], p95: ["p95 latency, ms", true, false], p99: ["p99 latency, ms", true, false], errorRate: ["error rate", false, false], cpuCores: ["CPU cores used", false, true], memPeakMB: ["peak memory, MB", false, false] };
const cellSel = document.getElementById("cell"), metricSel = document.getElementById("metric");
for (const c of data.cells) cellSel.add(new Option(c.replace("@", " @ ") + " connections", c));
for (const m of Object.keys(metrics)) metricSel.add(new Option(metrics[m][0], m));
function render() {
  const [route, c] = cellSel.value.split("@");
  const m = metricSel.value;
  const [unit, log, desc] = metrics[m];
  const rows = data.targets.map((id) => {
    const values = data.trials.filter((r) => r.target === id && r.route === route && r.concurrency === Number(c)).map((r) => r[m]).filter(Number.isFinite);
    const s = summarize(values);
    return { label: data.labels[id], median: s.median, lo: s.lo, hi: s.hi, points: values, s };
  }).sort((a, b) => (desc ? b.median - a.median : a.median - b.median) || 0);
  const useLog = log && rows.every((r) => !r.points.length || r.points.every((p) => p > 0));
  document.getElementById("chart").innerHTML = intervalChart(rows, { title: route + " (" + data.routePaths[route] + "), " + c + " connections", unit, log: useLog });
  document.getElementById("table").innerHTML = "<tr><th>Target</th><th>n</th><th>median</th><th>interval</th><th>level</th><th>min</th><th>max</th></tr>" +
    rows.map((r) => "<tr><td>" + escapeXml(r.label) + "</td><td>" + r.s.n + "</td><td>" + formatNumber(r.s.median) + "</td><td>" + formatNumber(r.s.lo) + " – " + formatNumber(r.s.hi) + "</td><td>" + (r.s.ciLevel * 100).toFixed(1) + "%</td><td>" + formatNumber(r.s.min) + "</td><td>" + formatNumber(r.s.max) + "</td></tr>").join("");
}
cellSel.onchange = metricSel.onchange = render;
document.getElementById("env").textContent = data.environment;
render();
</script>
</body>
</html>
`;
writeFileSync(join(dir, "dashboard.html"), dashboard);
console.log(`${trials.length} trial rows, ${cold.length} cold probes -> ${dir}/{report.md,summary.json,trials.csv,cold.csv,dashboard.html,charts/}`);
