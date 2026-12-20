// Repeated, randomized server-load trials with cold and warm measurements kept apart.
//
//   node bench/trials.mjs [options] <target|app ...>
//
//   --trials N        rounds; every round starts each target once (default 6, the smallest n that gives a
//                     distribution-free 95% interval for a median, see bench/stats.mjs)
//   --seed N          seed for the execution order (default: random, always recorded)
//   --duration S      seconds per measured cell (default 20)
//   --warmup S        seconds of warm-up per route before measuring, discarded (default 5)
//   --cold N          sequential requests per route right after start, before any warm-up (default 20)
//   --routes a,b      subset of home,blog,post,filtered,notFound (default all)
//   --concurrency a,b connection counts (default 10,100)
//   --cooldown S      pause between cells and between blocks (default 2)
//   --out DIR         output directory (default results/runs/<UTC date-time>)
//
// Design: a randomized complete block design. Each round runs every target once, in an order shuffled per round;
// within a target's block the (route, concurrency) cells run in a shuffled order. A block starts the target fresh,
// measures it cold, warms it up, measures every cell warm and stops it, so every trial is an independent start.
//
// Output (all appended as the run goes, so an interrupted run keeps what it measured):
//   manifest.json   configuration, seed, the full schedule and the environment (hardware, versions, digests)
//   blocks.jsonl    one line per block: start time, cold start, memory, errors
//   cold.jsonl      one line per block and route: every cold request's latency
//   trials.jsonl    one line per block and cell: oha throughput, latency percentiles, errors, CPU and memory
// Then `node bench/analyze.mjs <DIR>` writes the report, CSV, charts and dashboard.
import { randomInt } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureEnvironment } from "./environment.mjs";
import {
  REMOTE, ROOT, ROUTES, containersOf, dsh, sh, loadResult, log, memoryNow, oha, pinToClientCpus, sleep, startSampler, startTarget, stopTarget, targetBase,
} from "./lib.mjs";
import { schedule } from "./stats.mjs";
import { select } from "./targets.mjs";

pinToClientCpus();

function parseArgs(argv) {
  const opts = { trials: 6, seed: null, duration: 20, warmup: 5, cold: 20, routes: Object.keys(ROUTES), concurrency: [10, 100], cooldown: 2, out: null, ids: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    if (a === "--trials") opts.trials = Number(val());
    else if (a === "--seed") opts.seed = Number(val());
    else if (a === "--duration") opts.duration = Number(val());
    else if (a === "--warmup") opts.warmup = Number(val());
    else if (a === "--cold") opts.cold = Number(val());
    else if (a === "--routes") opts.routes = val().split(",");
    else if (a === "--concurrency") opts.concurrency = val().split(",").map(Number);
    else if (a === "--cooldown") opts.cooldown = Number(val());
    else if (a === "--out") opts.out = val();
    else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    else opts.ids.push(a);
  }
  for (const r of opts.routes) if (!(r in ROUTES)) throw new Error(`unknown route ${r}; one of ${Object.keys(ROUTES).join(", ")}`);
  if (!opts.ids.length) throw new Error("name at least one target (or all)");
  opts.seed ??= randomInt(2 ** 31);
  opts.out ??= join("results", "runs", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const targets = select(opts.ids);
for (const t of targets) {
  if (loadResult(t.id, "conformance")?.ok !== true && !process.env.WFB_FORCE) {
    throw new Error(`${t.id}: no passing conformance result in the results directory; run \`node bench/run.mjs conformance ${t.id}\` first (or set WFB_FORCE=1)`);
  }
}
const dir = join(ROOT, opts.out);
mkdirSync(dir, { recursive: true });
const append = (file, row) => appendFileSync(join(dir, file), JSON.stringify(row) + "\n");
const cells = opts.routes.flatMap((route) => opts.concurrency.map((c) => `${route}@${c}`));
const plan = schedule({ targets: targets.map((t) => t.id), cells, rounds: opts.trials, seed: opts.seed });

writeFileSync(join(dir, "manifest.json"), JSON.stringify({
  kind: "wfb-trials",
  version: 1,
  startedAt: new Date().toISOString(),
  command: `node bench/trials.mjs ${process.argv.slice(2).join(" ")}`,
  config: { ...opts, ids: undefined, out: undefined, targets: targets.map((t) => t.id), routePaths: Object.fromEntries(opts.routes.map((r) => [r, ROUTES[r]])) },
  schedule: plan,
  environment: captureEnvironment(targets),
}, null, 2) + "\n");
log(`run ${opts.out}: ${plan.length} blocks (${targets.length} targets x ${opts.trials} rounds), seed ${opts.seed}`);

/** Sequential GETs straight after start-up: what the first visitors of a fresh process get. */
async function coldProbe(t, path) {
  const base = targetBase(t);
  const latencies = [];
  const statuses = [];
  for (let i = 0; i < opts.cold; i++) {
    const t0 = performance.now();
    try {
      const res = await fetch(base + path, { signal: AbortSignal.timeout(10_000) });
      await res.arrayBuffer();
      statuses.push(res.status);
    } catch (e) {
      statuses.push(`error:${e.name}`);
    }
    latencies.push(+(performance.now() - t0).toFixed(2));
  }
  return { latencies, statuses };
}

const expectedStatus = (route) => (route === "notFound" ? "404" : "2");

let index = 0;
for (const block of plan) {
  index++;
  const t = targets.find((x) => x.id === block.target);
  // Load average of the client machine (and of the target machine in two-machine mode) at the start of the block:
  // on a shared host it shows which blocks ran while something else was busy.
  const loadavg = (run) => run("cut -d' ' -f1-3 /proc/loadavg", { allowFail: true });
  const blockRow = { index, round: block.round, target: t.id, startedAt: new Date().toISOString(), clientLoadavg: loadavg(sh), ...(REMOTE && { targetLoadavg: loadavg(dsh) }) };
  log(`[${index}/${plan.length}] round ${block.round}: ${t.id}`);
  try {
    const start = await startTarget(t);
    const containers = containersOf(t);
    Object.assign(blockRow, start);

    // Cold: before any warm-up, routes in the block's order of first appearance.
    const coldRoutes = [...new Set(block.cells.map((c) => c.split("@")[0]))];
    for (const route of coldRoutes) {
      const r = await coldProbe(t, ROUTES[route]);
      append("cold.jsonl", { index, round: block.round, target: t.id, route, path: ROUTES[route], ...r });
    }
    blockRow.idleMemMB = +(memoryNow(containers) / 2 ** 20).toFixed(1);

    // Warm-up: every route at low concurrency; recorded for transparency, never analysed as a result.
    blockRow.warmup = {};
    for (const route of coldRoutes) {
      const w = await oha(t, ROUTES[route], { concurrency: 10, seconds: opts.warmup });
      blockRow.warmup[route] = { rps: w.rps, p50: w.p50, errors: w.errors };
    }

    for (const cell of block.cells) {
      const [route, c] = cell.split("@");
      await sleep(opts.cooldown * 1000);
      const sampler = await startSampler(containers);
      const startedAt = new Date().toISOString();
      const r = await oha(t, ROUTES[route], { concurrency: Number(c), seconds: opts.duration });
      const res = await sampler.stop();
      const unexpected = Object.entries(r.status).filter(([code]) => !code.startsWith(expectedStatus(route))).reduce((s, [, n]) => s + n, 0);
      const attempts = r.requests + r.errors;
      append("trials.jsonl", {
        index, round: block.round, target: t.id, route, path: ROUTES[route], concurrency: Number(c), startedAt, seconds: opts.duration,
        ...r, unexpectedStatus: unexpected, errorRate: attempts ? +((r.errors + unexpected) / attempts).toFixed(6) : null, ...res,
      });
      log(`  ${cell}: ${r.rps} rps, p50 ${r.p50}, p95 ${r.p95}, p99 ${r.p99} ms, errors ${r.errors}, unexpected ${unexpected}`);
    }
    blockRow.afterLoadMemMB = +(memoryNow(containers) / 2 ** 20).toFixed(1);
  } catch (e) {
    blockRow.error = e.message.split("\n").slice(0, 3).join(" | ");
    log(`  block failed: ${blockRow.error}`);
  } finally {
    stopTarget(t);
    blockRow.endedAt = new Date().toISOString();
    append("blocks.jsonl", blockRow);
    await sleep(opts.cooldown * 1000);
  }
}
log(`done: node bench/analyze.mjs ${opts.out}`);
