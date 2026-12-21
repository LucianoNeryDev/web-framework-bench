# Changelog

## Unreleased

- Repeated trials: `bench/trials.mjs` runs each configuration once per round in a seeded random order, with
  cold requests before warm-up and warm cells in shuffled order; `bench/analyze.mjs` reports medians with
  distribution-free confidence intervals, paired ratios, CSV, SVG charts and a static dashboard.
- Environment capture per run: hardware, kernel, OS, governor, tool versions, image IDs and digests, locked
  framework versions, host load average per block.
- Equivalence check: responses of every target fingerprinted and compared with the reference implementation.
- Every external image pinned by digest; oha verified by checksum; `bench/local-run.sh` for one machine.
- `results/load.csv`: the published load data as one flat file.
- Methodology rewritten: statistics, threats to validity, what the data supports, how to reproduce.

## 1.0.0 (2026-11-14)

First published run.

- 13 stacks, 15 targets, 24 configurations implementing the Field Notes contract, each passing the
  conformance check.
- Harness: build, load, Lighthouse, interaction, robustness and code phases; local or two-VM cloud mode.
- Results from two Google Cloud VMs (`n2-standard-2` target, `n2-standard-4` clients) in `results/`, with
  [findings](docs/findings.md) and sourced [research notes](docs/research/).
