// What a run ran on: hardware, OS, tool versions, image digests and framework versions, recorded with the results.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLIENT_CPUS, OHA, PORT, REMOTE, ROOT, TARGET_CPUS, TARGET_MEM, dsh, sh } from "./lib.mjs";

// Shell snippet run on each machine (locally, or on the target VM over SSH). One "key=value" per line.
const PROBE = [
  `echo "cpuModel=$(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2- | sed 's/^ *//')"`,
  `echo "logicalCpus=$(nproc --all)"`,
  `echo "memTotalKB=$(awk '/^MemTotal/{print $2}' /proc/meminfo)"`,
  `echo "kernel=$(uname -r)"`,
  `echo "os=$(. /etc/os-release && echo "$PRETTY_NAME")"`,
  `echo "governor=$(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor 2>/dev/null || echo unknown)"`,
  `echo "boost=$(cat /sys/devices/system/cpu/cpufreq/boost 2>/dev/null || echo unknown)"`,
  `echo "virtualization=$(systemd-detect-virt 2>/dev/null || echo unknown)"`,
  `echo "docker=$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown)"`,
  `echo "cgroup=$(stat -fc %T /sys/fs/cgroup)"`,
].join("; ");

const parse = (text) => Object.fromEntries((text || "").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

function machine(run) {
  const m = parse(run(PROBE, { allowFail: true }));
  return { ...m, logicalCpus: Number(m.logicalCpus) || null, memTotalMB: m.memTotalKB ? Math.round(Number(m.memTotalKB) / 1024) : null, memTotalKB: undefined };
}

// The packages that make each stack what it is, read from the committed lockfiles (exact resolved versions).
const FRAMEWORK_PACKAGES = {
  nuxt: ["nuxt", "vue"],
  next: ["next", "react"],
  astro: ["astro", "@astrojs/node"],
  sveltekit: ["@sveltejs/kit", "svelte", "@sveltejs/adapter-node", "@sveltejs/adapter-static"],
  "react-router": ["react-router", "@react-router/node", "react"],
  angular: ["@angular/core", "@angular/ssr", "express"],
  qwik: ["@builder.io/qwik", "@builder.io/qwik-city", "express"],
  laravel: ["laravel/framework", "laravel/octane"],
};

function lockedVersions(app) {
  const out = {};
  const dir = join(ROOT, "apps", app);
  const npmLock = join(dir, "package-lock.json");
  if (existsSync(npmLock)) {
    const pkgs = JSON.parse(readFileSync(npmLock, "utf8")).packages || {};
    for (const name of FRAMEWORK_PACKAGES[app] || []) if (pkgs[`node_modules/${name}`]) out[name] = pkgs[`node_modules/${name}`].version;
  }
  for (const lock of ["composer.lock", "composer.octane.lock"]) {
    const file = join(dir, lock);
    if (!existsSync(file)) continue;
    const c = JSON.parse(readFileSync(file, "utf8"));
    for (const p of [...(c.packages || []), ...(c["packages-dev"] || [])]) {
      if ((FRAMEWORK_PACKAGES[app] || []).includes(p.name)) out[p.name] = p.version.replace(/^v/, "");
    }
  }
  return out;
}

/** Every FROM image of an app's Dockerfile, with ARG defaults resolved (the tag is the version for Go, Hugo, CMSs). */
export function baseImages(app) {
  const file = join(ROOT, "apps", app, "Dockerfile");
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  const args = Object.fromEntries([...text.matchAll(/^ARG (\w+)=(\S+)/gm)].map((m) => [m[1], m[2]]));
  const stages = new Set([...text.matchAll(/^FROM \S+ AS (\S+)/gim)].map((m) => m[1]));
  return [...new Set([...text.matchAll(/^FROM (\S+)/gm)].map((m) => m[1].replace(/\$\{(\w+)\}/g, (_, k) => args[k] ?? `\${${k}}`)))]
    .filter((img) => !stages.has(img));
}

function composeImages(t) {
  const env = { ...t.env, WFB_PORT: String(PORT) };
  return (dsh(`docker compose -f ${t.compose} config --images`, { env, allowFail: true }) || "").split("\n").filter(Boolean);
}

function imageInfo(image) {
  const out = dsh(`docker image inspect -f '{{.Id}} {{json .RepoDigests}} {{.Created}}' ${image}`, { allowFail: true });
  if (!out) return { image, present: false };
  const [id, digests, created] = out.split(" ");
  return { image, id, repoDigests: JSON.parse(digests), created };
}

/** The complete environment record for a set of targets. Images are inspected where the target's Docker runs. */
export function captureEnvironment(targets) {
  const gitCommit = sh("git rev-parse HEAD", { allowFail: true });
  const dirty = (sh("git status --porcelain --untracked-files=no", { allowFail: true }) || "").length > 0;
  const client = { ...machine((cmd, o) => sh(cmd, o)), node: process.version, oha: sh(`${OHA} --version`, { allowFail: true }) };
  const target = REMOTE ? machine(dsh) : "same machine as the client";
  const apps = [...new Set(targets.map((t) => t.app))];
  return {
    capturedAt: new Date().toISOString(),
    harness: { gitCommit, dirty },
    topology: REMOTE ? "two machines: target over SSH" : "single machine: target and clients pinned to separate CPUs",
    pinning: { targetCpus: TARGET_CPUS, clientCpus: CLIENT_CPUS, targetMemory: TARGET_MEM },
    client,
    target,
    targets: Object.fromEntries(targets.map((t) => {
      const images = t.kind === "image" ? [t.image] : composeImages(t);
      return [t.id, { app: t.app, mode: t.mode, images: images.map(imageInfo) }];
    })),
    apps: Object.fromEntries(apps.map((app) => [app, { frameworks: lockedVersions(app), baseImages: baseImages(app).map(imageInfo) }])),
  };
}
