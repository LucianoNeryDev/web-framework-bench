#!/usr/bin/env bash
# Single-machine run of a few targets: build, conformance, equivalence, repeated randomized trials, report.
#
#   bench/local-run.sh [target ...]          default: static-html go go-htmx hugo
#
# static-html and go are always included: they are the equivalence references. Results go to results/local/
# (ignored by git), never over the published results/raw/. Run bench/setup.sh once first.
#
# Environment (defaults in brackets):
#   WFB_OUT [results/local/<UTC time>]  WFB_TRIALS [6]  WFB_DURATION [10]  WFB_WARMUP [5]  WFB_ROUTES [home,blog,post]  WFB_CONCURRENCY [10,50]
#   WFB_TARGET_CPUS, WFB_CLIENT_CPUS: by default the target gets both hardware threads of physical core 1 (like the
#   2-vCPU cloud target, which is one core with two threads) and the clients every CPU of cores 2 and up. Core 0 is
#   left to the OS. Set both explicitly on a shared machine.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -z "${WFB_TARGET_CPUS:-}" || -z "${WFB_CLIENT_CPUS:-}" ]]; then
  cores=$(lscpu -p=CPU,CORE | grep -v '^#')
  WFB_TARGET_CPUS=$(awk -F, '$2 == 1 {print $1}' <<<"$cores" | paste -sd,)
  WFB_CLIENT_CPUS=$(awk -F, '$2 >= 2 {print $1}' <<<"$cores" | paste -sd,)
  if [[ -z "$WFB_TARGET_CPUS" || -z "$WFB_CLIENT_CPUS" ]]; then
    echo "need at least three physical cores; set WFB_TARGET_CPUS and WFB_CLIENT_CPUS" >&2
    exit 1
  fi
fi
export WFB_TARGET_CPUS WFB_CLIENT_CPUS
export WFB_RESULTS=${WFB_RESULTS:-results/local/raw}
export WFB_KEEP_BUILD_CACHE=1

requested=("$@")
[[ ${#requested[@]} -gt 0 ]] || requested=(static-html go go-htmx hugo)
targets=(static-html go)
for t in "${requested[@]}"; do [[ " ${targets[*]} " == *" $t "* ]] || targets+=("$t"); done
out=${WFB_OUT:-results/local/$(date -u +%Y%m%dT%H%M%SZ)}
echo "targets: ${targets[*]}; target CPUs $WFB_TARGET_CPUS; client CPUs $WFB_CLIENT_CPUS; output $out"

node bench/run.mjs build "${targets[@]}"
node bench/run.mjs conformance "${targets[@]}"
node bench/run.mjs equivalence "${targets[@]}"
node bench/trials.mjs --trials "${WFB_TRIALS:-6}" --duration "${WFB_DURATION:-10}" --warmup "${WFB_WARMUP:-5}" \
  --routes "${WFB_ROUTES:-home,blog,post}" --concurrency "${WFB_CONCURRENCY:-10,50}" --out "$out" "${targets[@]}"
node bench/analyze.mjs "$out"
echo "report: $out/report.md"
