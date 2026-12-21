# Methodology

This page describes how every number in this repository is produced, how much it can be trusted, and what it
does and does not let you conclude. It covers two kinds of runs:

- **The published run** (release 1.0.0, 14 November 2026): every phase once per configuration on two Google
  Cloud VMs. Its raw files are in `results/raw/`, summarized in [results](results.md) and `results/load.csv`.
- **Repeated trials** (unreleased, on `dev`): the same load workload repeated in a randomized order with
  confidence intervals, produced by `bench/trials.mjs` and `bench/analyze.mjs`. So far only a small
  single-machine [validation run](#validation-run-of-the-trials-harness) exists. It checks the harness and
  ranks nothing. A full repeated cloud run has not been done; [what it needs](#what-a-full-rerun-needs) is
  listed below and awaits approval.

## Scope: what is being measured

One workload: a small content site, the [Field Notes contract](site-spec.md): 40 posts, a home page, a blog
index with a search box and tag filter, an about page, RSS, a sitemap and a 404 page. All 15 targets serve the
same pages from the same dataset (`content/posts.json`), and every target is checked against the contract
before it is measured (see [Correctness gates](#correctness-gates)).

A configuration is one target in one mode. 24 configurations in total:

| Mode | What it measures |
|---|---|
| `static` | Prerendered HTML on the shared nginx config. Server numbers are nginx numbers; the interesting differences are build cost, output size and what the browser has to download and run. |
| `server` | Every page rendered on each request, with no HTML or data cache. This is the cost of the rendering engine. |
| `cached` | CMS targets with the page cache their production setups normally use (nginx fastcgi/proxy cache). |

Server mode is deliberately the worst case for frameworks that would normally prerender or cache. The static
mode of the same framework shows the other end.

## Correctness gates

Two independent checks run before anything is measured. A configuration that fails the first is not measured.

**Conformance** ([`bench/conformance.mjs`](../bench/conformance.mjs)) tests a running target against the
contract and the dataset: status codes, titles, headings, navigation, every post's body text, card order, prev
and next links, related posts, feeds, sitemap, health check, the server-side filter in server mode, and in
Chromium the client-side filter, theme toggle and navigation without console errors. 1,214 checks in static
mode, 1,257 in server mode.

**Equivalence** ([`bench/equivalence.mjs`](../bench/equivalence.mjs), unreleased) compares targets with each
other rather than with the contract. It fetches the same 51 URLs from every target (55 in server mode: every
page, both kinds of 404, feed, sitemap, health check, shared images, and the filter URLs) and reduces each
response to:

- status code, media type and charset;
- for HTML, SHA-256 hashes of the title, meta description, canonical path, navigation links, and the visible
  text, link targets and image sources inside `<main>`, after dropping scripts, styles, templates, comments and
  `[hidden]` elements, decoding entities, folding typographic quotes and collapsing whitespace;
- for RSS, the title, link and publication date of every item; for the sitemap, the set of URLs (following an
  index); for images, the bytes.

Each fingerprint is compared with the reference implementation, `static-html`, and the filter URLs with `go`.
Framework markup (wrappers, attributes, hydration data) does not count; any change in what a reader or a crawler
gets does. A different status, media type or hash is a failure. A different or missing charset, an alternative
XML media type for the feed or sitemap, and extra sitemap URLs are recorded as notes. A transport error is
retried once after 200 ms and recorded as a note, because the readiness probe can leave a pooled keep-alive
socket that the target has since closed. The normalization rules are unit-tested in
`bench/test/equivalence.test.mjs`.

## Hardware and isolation

### Published run: two cloud VMs

Two dedicated Google Cloud VMs in the same zone (`europe-west8-a`, Milan), on the same VPC:

| VM | Type | Role |
|---|---|---|
| `wfb-target` | `n2-standard-2`: 2 vCPU (one physical core, two threads), 8 GB, Debian 13, Docker 29 | Runs only the target under test: a small VPS |
| `wfb-loadgen` | `n2-standard-4`: 4 vCPU, 16 GB, Debian 13, Docker 29, Node 24 | Runs the harness, oha, the edge proxy and Chromium |

- **The target owns its VM.** Nothing else runs there apart from Docker, sshd and a cgroup sampler that reads
  counters twice a second. Each container is limited to 1 GiB. Multi-container targets (a CMS with its
  database, PHP-FPM behind nginx) share the VM's two vCPUs, as they would on a small VPS.
- **Clients never share hardware with the target.** The load generator reaches the target's published port
  over the VPC, from a separate VM.
- The load generator is [oha](https://github.com/hatoo/oha) 1.16. It does not request compression, so the
  numbers measure the framework rather than gzip.
- **Docker logging is off** (`--log-driver none`) for every container. Apps still write their access logs to
  stdout, which is a real cost, but dockerd does not parse tens of thousands of lines per second.
- Browser measurements go through an **edge proxy**: one nginx on the load-generator VM with identical gzip
  settings in front of every target, standing in for a CDN.
- Images are built on the target VM itself, so build times are what a 2-vCPU VPS takes.
- The VMs are created by [`bench/cloud/`](../bench/cloud/) scripts and deleted after the run.

The published run did not record kernel versions, image digests or the exact base images behind floating tags.
Its versions are those in each `apps/*/NOTES.md` and the lockfiles at the 1.0.0 commit.

### Single machine

The same harness runs on one machine without `WFB_TARGET_SSH`. The target's containers are pinned to one set
of CPUs (`WFB_TARGET_CPUS`) and the harness, oha and Chromium to another (`WFB_CLIENT_CPUS`), so they do not
compete for cores. They still share memory bandwidth, caches, the kernel's network stack and, on a laptop,
power and thermal limits. Single-machine numbers are therefore not comparable with the cloud numbers, and are
only good for checking the harness and for comparisons within one run.

## Workload and phases

### Build
Cold `docker build --no-cache` with base images already pulled: total time, plus the dependency-install and
build steps split out from BuildKit's step timings. Final image size (all images of a multi-container target)
and, for static targets, the output size and JavaScript in the output, excluding the shared assets.

### Server load
Routes: `/`, `/blog`, one post, `/blog?q=the&tag=go` and a 404. Each at 10 and 100 concurrent connections.

- **Load generator.** oha with a fixed number of keep-alive connections, each sending the next request as soon
  as the previous one completes (a closed loop), for 20 s per cell. Requests time out after 10 s.
- **Warm-up.** Before a route is measured it receives 5 s of load at 10 connections, which is discarded. This
  fills JIT, opcache, template and OS file caches.
- **Cold.** Measured separately: container start to the first `200` on `/` (*cold start*), `docker restart` to
  the first `200` (*restart*), and memory 5 s after start (*idle memory*). The trials harness adds sequential
  requests per route straight after start, before any warm-up (below).
- **Resources.** CPU (cores used, from cgroup v2 `cpu.stat`) and memory (`memory.current` minus inactive file
  cache, like `docker stats`) summed over all of the target's containers, sampled every 500 ms during each cell.

### Lighthouse
Lighthouse (mobile form factor, default simulated throttling) on `/`, `/blog` and a post, one discarded warm-up
run and then three runs each, median reported: performance score, FCP, LCP, TBT, CLS, Speed Index, transferred
bytes by type, script boot-up time, main-thread work, DOM size, and the accessibility, best-practices and SEO
scores.

### Interaction
Playwright Chromium on a phone profile (412 x 823, 4x CPU slowdown, 150 ms RTT, 1.6 Mbps down), five runs,
median:
- **Filter ready**: time from navigation start until clicking the "Go" chip actually filters the list. It
  captures how long hydration (or resumption, or plain script loading) leaves the page unresponsive.
- **INP proxy**: the slowest interaction of a scripted session (typing a search, clicking chips, toggling
  the theme), from the Event Timing API.
- Script bytes and count as the browser saw them.

### Robustness
- **Hostile and malformed requests**: path traversal, null bytes, invalid UTF-8, a reflected-XSS query,
  array parameters, 6 KB queries, 9 KB paths, a 16 KB cookie, unusual methods, and requests for `.env`,
  `.git/config`, `package.json`, `composer.json` and `server.js`. Any 5xx, reflected script or exposed file
  is a finding.
- **Overload**: 1,000 concurrent connections for 15 s on a post page: success rate, tail latency, and whether
  the target still answers afterwards.
- **Soak**: 50 connections over every page for 3 minutes: errors and memory growth.
- **Crash recovery**: `SIGKILL` the application container, start it again, time to the first 200.
- **Database outage** (CMS targets): what visitors get while the database is down, and whether the site
  recovers on its own when it comes back.

### Code and dependencies
Non-blank hand-written source lines (git-tracked files, excluding lockfiles, vendored minified files and
notes), direct and transitive dependency counts from the lockfiles, `npm audit` of production dependencies,
and a [Trivy](https://trivy.dev) scan of every image (HIGH and CRITICAL, OS packages and language packages
separately).

## Metrics

| Metric | Definition | Source |
|---|---|---|
| Throughput | Completed responses per second over the cell's duration | oha `requestsPerSec` |
| Latency p50, p95, p99 | Percentiles of the response time of every request in the cell, as the client measured it | oha `latencyPercentiles` (p95 recorded by the trials harness only; the published run has p50, p90, p99, p99.9) |
| Error rate | (transport errors + responses with an unexpected status) / attempts. Expected is 2xx, or 404 on the 404 route | oha status and error distributions |
| CPU | Average cores used by all target containers during the cell | cgroup `cpu.stat` `usage_usec` |
| Memory | Peak, average and final working set of all target containers | cgroup `memory.current` - `inactive_file` |
| Cold start | Container start to the first `200` on `/` | harness |
| Cold requests | Latency of each of N sequential requests per route right after start | trials harness, Node `fetch` |

## Repetition, randomization and statistics

### The published run
One trial per configuration for every server, build, robustness and code measurement; three Lighthouse runs
and five interaction runs, taken within one start of the target. The phases ran one after another and the
targets in a fixed order, so slow drift of the cloud host over the five hours of the run is confounded with
the order of the targets. There are no confidence intervals: with one trial there is nothing to compute them
from. The only noise estimate the run offers is indirect: the nine static builds serve the same nginx
configuration, and their post-page throughput at 100 connections spans 16,612 to 18,299 requests per second, a
10% spread. That spread mixes noise with small real differences (page sizes differ), so it is an indication,
not a measured confidence interval.

### Repeated trials (unreleased)
`bench/trials.mjs` repeats the server-load workload as a **randomized complete block design**:

- A **round** runs every selected configuration once. The order of the configurations is shuffled anew for
  every round, from a seeded pseudo-random generator; the seed and the full schedule are written to
  `manifest.json` before the first measurement, so a run's order can be reproduced exactly.
- A **block** is one configuration within one round: start the target fresh, send N sequential cold requests
  to each route (default 20), warm up each route for 5 s (discarded), then measure every (route, concurrency)
  cell in an order shuffled per block, with a pause between cells, and stop the target. Each block is an
  independent start of the target, which is what makes trials independent replicates.
- The **unit of replication is the trial**, never the request. Within one cell oha sees tens of thousands of
  requests, but they share one process, one warm-up and one machine state, so they are not independent
  samples. Every interval below is over one value per trial (the trial's throughput, its p99, and so on).
- Raw rows are appended as the run goes (`trials.jsonl`, `cold.jsonl`, `blocks.jsonl`); `bench/analyze.mjs`
  turns them into CSV files, `summary.json`, `report.md`, one SVG chart per cell and metric, and a
  self-contained `dashboard.html` that recomputes the same statistics in the browser from the embedded rows.

**Summary statistic.** The median over trials, which is robust to an occasional disturbed trial (a noisy
neighbour, a background job) in a way the mean is not.

**Confidence interval.** A distribution-free interval for the median from order statistics: for sorted trial
values x(1) ≤ … ≤ x(n), the interval [x(k), x(n+1-k)] covers the population median with probability
1 - 2·P(Bin(n, ½) ≤ k-1), assuming only that trials are independent draws from one continuous distribution.
`bench/stats.mjs` picks the narrowest such interval that reaches 95% and reports the coverage it actually
achieves. With 6 trials that is [min, max] at 96.9%; with 10, the second-smallest to the second-largest at
97.9%. With 5 trials or fewer no such interval reaches 95%; the report then shows [min, max] with its true,
lower coverage (93.8% for 5) and says so.

*Why not a bootstrap.* A percentile bootstrap of the median is the usual alternative, and was the first
candidate. With the 5-10 trials a cloud budget allows, it is known to be too narrow: resampling cannot produce
values outside the observed range, and the bootstrap distribution of a median from few points is lumpy and
under-covers. The order-statistic interval is exact at any n, needs no resampling or seed, and is easy to
check by hand from the published trial values. `bench/test/stats.test.mjs` verifies its coverage by
simulation on skewed data.

**Comparisons.** For two configurations measured in the same rounds, the report gives the paired ratio: within
each round the ratio of the two values, then the median ratio and its order-statistic interval. Pairing by
round cancels drift that affects both configurations of a round alike. Ratios are reported against a
reference configuration (`static-html` by default), never as a ranking.

**Latency percentiles across trials.** A trial's p99 is oha's p99 of that trial's requests. The report gives
the median of the per-trial p99 values and its interval. It does not pool requests across trials, because a
pooled p99 would be dominated by whichever trial was slowest and would hide how much trials disagree.

**Sample size.** Six trials per configuration is the smallest number that gives a distribution-free 95%
interval for the median, and the default. The interval's width then shows directly how stable a configuration
is; if it is wider than the difference you care about, more trials are needed.

## Recording the environment

Every trials run writes `manifest.json` with the exact command, the configuration, the seed and schedule, and an
`environment` record ([`bench/environment.mjs`](../bench/environment.mjs)): CPU model, logical CPUs, memory,
kernel, OS, CPU frequency governor and boost state, virtualization, Docker version and cgroup type, for the
client and (in two-machine mode) the target; Node and oha versions; the harness commit and whether the tree had
uncommitted changes; the CPU sets and memory limit; for every configuration its images' IDs, registry digests
and creation times; for every app its base images (with digests) and the locked versions of its framework
packages.

Every external image (bases, CMS databases, the edge nginx, Trivy) is pinned by registry digest in the
Dockerfiles, compose files and harness, and `bench/setup.sh` verifies the oha binary against the SHA-256 GitHub
publishes for it. npm, Composer and Go dependencies are pinned by their lockfiles. Two things are not pinned:
Alpine packages installed at build time (`apk add` in the Laravel image) and the Chromium build Playwright
downloads, which is fixed by the Playwright version in `bench/package-lock.json`. The digests were taken on
20 December 2026; four tags the published run used were floating (`node:24-alpine`, `node:26-slim`,
`php:8.4-fpm-alpine`, `nginx:1.30-alpine`), so a rebuild today may differ from the November images.

## Reproducing

### On one machine

```bash
bench/setup.sh                                  # npm packages, Chromium, oha (checksum verified)
bench/local-run.sh                              # static-html, go, go-htmx, hugo
bench/local-run.sh astro-static astro-server    # or any targets; the references are added
```

`bench/local-run.sh` builds the targets, runs conformance and equivalence, runs six randomized trials of
`/`, `/blog` and a post at 10 and 50 connections, and writes the report to `results/local/<time>/report.md`.
By default the target gets both hardware threads of physical core 1 and the clients every CPU of cores 2 and
up; on a shared machine set `WFB_TARGET_CPUS` and `WFB_CLIENT_CPUS` yourself. Raw results go to
`results/local/raw`, never over the published `results/raw`. Each target needs up to 1 GiB per container while
measured; the Node framework builds need about 1-2 GB while building.

The individual steps, for any set of targets:

```bash
export WFB_RESULTS=results/local/raw            # keep the published results untouched
node bench/run.mjs build go                     # cold image build
node bench/run.mjs conformance go               # contract check
node bench/run.mjs equivalence static-html go   # fingerprints; the reference first
node bench/trials.mjs --trials 6 --seed 1 go static-html
node bench/analyze.mjs results/runs/<time>
```

### On two cloud VMs

[`bench/cloud/create-vms.sh`](../bench/cloud/create-vms.sh) provisions the two VMs described above, and
[`bench/cloud/env.sh`](../bench/cloud/env.sh) points the harness at the target VM over SSH; then run
`bench/run-all.sh` and `bench/trials.mjs` on the load-generator VM. Delete the VMs with
[`bench/cloud/delete-vms.sh`](../bench/cloud/delete-vms.sh).

### What a full rerun needs

Not run: it costs money and awaits approval.

| Item | Estimate |
|---|---|
| VMs | `n2-standard-2` target and `n2-standard-4` load generator, `europe-west8-a`, as in the published run |
| Trials | 24 configurations x 6 rounds = 144 blocks of 4.5-5.5 minutes each (10 cells of 20 s with 2 s pauses, 25 s of warm-up, cold requests, start and stop; the CMS stacks start slowest): 11-13 hours |
| Other phases, once | build, conformance, equivalence, Lighthouse, interaction, robustness and code: about 5 hours, as in the published run |
| Total | about 16-18 hours of both VMs, plus about an hour of setup |

## Threats to validity

**Construct.** One small, content-heavy site with 40 posts that fit in memory. Applications with heavy
client state, large datasets, databases on the request path (apart from the CMSs) or authenticated pages would
favour different stacks. Server mode disables caches that real deployments would enable; it measures engine
cost, not a tuned production site.

**Load model.** oha runs a closed loop: a slow response delays the next request on that connection, so the
load backs off exactly when the server struggles. Latency percentiles at saturation are therefore those of a
closed system with 100 outstanding requests, comparable between targets but not what users arriving at a fixed
rate would see (the coordinated-omission problem). An open-loop run at fixed request rates (oha `-q` with
`--latency-correction`) is not implemented. Connections are kept alive, so connection setup is not measured.

**Measurement ceiling.** In the published run every static configuration used about 1.47 of the target's 2
vCPUs on average during the post-page cell at 100 connections, whatever the build, while Go and PHP-FPM used
1.9. The static rows may therefore be
limited by the network path or the load generator rather than by nginx; this was not tested. Treat the static
throughput figures as lower bounds.

**Runtime defaults.** Two vCPUs and one Node process: Node servers use one main thread by design, while Go,
nginx and PHP-FPM use both vCPUs. That is each runtime's documented default and what a small VPS gets; a
clustered Node deployment would close part of the gap and was not measured.

**Repetition and order** (published run). One trial per configuration in a fixed order: differences between
configurations measured an hour apart include whatever changed on the cloud host in that hour. The repeated
trials design addresses this; it has not yet been run in the cloud.

**Environment.** Cloud VMs share hosts with other tenants; their CPU model and frequency can vary between runs.
On a single machine, target and clients share caches, memory bandwidth and thermal limits even when pinned to
separate cores.

**Implementations.** Each target was written once, by AI coding agents working from the same brief, and
checked against the contract. A different implementation of the same framework could be faster or slower; the
results describe these implementations. Development effort is recorded, but it measures how hard each
framework was to get right against a strict contract, not how long a person would take.

## What the data supports, and what it does not

Supported, for this workload on this hardware:

- Large differences in server throughput and latency between configurations in server mode, where they are far
  beyond the 10% spread among identical-behaviour static builds: for example Go at 3,427 against Next.js SSR at
  168 requests per second on the post page at 100 connections, a factor of 20.
- That prerendering moves every framework into the same narrow band of server cost on this site, and that the
  framework then mostly determines the JavaScript the browser downloads and runs (measured byte counts, not
  timings, which are less noise-sensitive).
- The specific robustness findings (5xx on malformed input, restarts that wait for the full grace period,
  behaviour while the database is down), which are deterministic behaviours rather than timings.

Not supported:

- Any ordering of configurations whose results differ by less than about 10%, in the published run. With one
  trial there is no way to tell such a difference from noise.
- General statements about framework performance. These are one implementation per framework, one workload and
  two machine types; a different site, a tuned deployment, a cache, more cores or a clustered Node server could
  change the order.
- Absolute capacity planning numbers for production: closed-loop load, no TLS, no compression on the load
  path, and a single small VM.
- Any claim about how long a person would take to build the site in each framework.

## Validation run of the trials harness

This run checks that the trials harness works and shows how much a single shared machine can resolve. It is
not a ranking, and its numbers are not comparable with the cloud results. Everything below comes from
[`results/validation/2026-12-20-single-machine/`](../results/validation/2026-12-20-single-machine/report.md)
(raw rows, environment, report, charts and dashboard) and `results/validation/raw/` (conformance and
equivalence per configuration).

**Machine.** A laptop: AMD Ryzen 7 5825U (8 cores, 16 threads), 11 GB RAM, Debian 12, kernel 6.12.95, CPU
governor `powersave`, Docker 29.8.0, Node 26.8.1, oha 1.16.0. The machine was shared with other work: the
1-minute load average at the start of a block ranged from 5.0 to 18.7 (median 11.3) on 16 logical CPUs. The
target ran on both threads of one physical core (CPUs 2 and 3), the clients on CPUs 4-7 and 12-15.

**Design.** Harness commit `125e7d7`, seed `2022050190`. Six configurations (`static-html`, `hugo`, `go`,
`go-htmx`, `astro-server`, `sveltekit-server`) x 6 rounds = 36 blocks, in 58 minutes. Per block: 20 cold
requests per route, 5 s warm-up per route, then `/`, `/blog` and a post at 10 and 50 connections for 10 s each.
216 warm trial rows and 108 cold probes; no failed block, no request errors, no unexpected status codes.

**What it showed.**

- The pipeline works end to end: randomized schedule, environment record, raw rows written as the run went,
  report, 12 SVG charts and the dashboard, all regenerated from the raw files by `bench/analyze.mjs`.
- **Noise on a shared machine is large.** The 95% intervals for throughput span 19% to 83% of the median,
  depending on configuration and cell. On this machine six trials resolve roughly two-fold differences, not
  10% ones.
- **No difference manufactured between equivalent configurations.** `hugo` and `static-html` are both static
  files on the same nginx configuration. Their paired throughput ratio has an interval that includes 1 in all six
  cells (for example post at 50 connections: 1.27, interval 0.74-1.68).
- **One interval excluded 1 without a known cause.** `go-htmx` against `go` (one binary, two modes): the
  interval excludes 1 in one of six cells (post at 50 connections: 1.20, interval 1.04-1.44). Even if the six
  intervals were independent, at 96.9% each at least one would exclude 1 in about 17% of runs with no real
  difference; cells share blocks and the host was busy, so they are not. This is not evidence of a difference. It is the
  reason the reports give intervals per cell and do not summarize "wins".
- `astro-server` against `sveltekit-server`: ratios of 1.39 to 1.95 across cells, with three of six intervals
  excluding 1. That is the same direction as the cloud run (1,631 against 979 requests per second on the post
  page at 100 connections), but this run is not designed to confirm it.

**Correctness gates on every configuration.** All 24 configurations were built locally and checked (unreleased
harness, commits `29791d1` to `2bd7f48`; images from the digest-pinned Dockerfiles except Astro static, Nuxt,
Qwik, React Router and SvelteKit static, which were built from the same tags on the same day just before the
pins were added):

| Result | Configurations |
|---|---|
| Conformance pass, equivalence pass | `static-html`, `hugo`, `astro-static`, `astro-server`, `sveltekit-static`, `sveltekit-server`, `react-router-static`, `react-router-server`, `nuxt-static`, `nuxt-server`, `next-static`, `next-server`, `angular-static`, `angular-server`, `qwik-static`, `go`, `go-htmx`, `laravel`, `laravel-octane`, `wordpress`, `wordpress-cached`, `ghost`, `ghost-cached` |
| Conformance pass, equivalence fail | `qwik-server`: both 404 pages declare their own URL as canonical (`https://bench.example/this-page-does-not-exist`) where the reference and every other target use `/404`. The contract only requires a canonical link, so conformance passes. |

Conformance: 1,214 checks in static mode and for Ghost, 1,257 in server mode, 1,259 for WordPress (its
sitemap index adds two). The notes the equivalence check recorded are a missing charset on the reference's
nginx responses (every server target sends `charset=utf-8`; nginx serving files sends none) and different XML
media types for the feed and sitemap. Uncached Ghost needed one retry of the first request in two of three
runs, which led to the retry described under [Correctness gates](#correctness-gates).
