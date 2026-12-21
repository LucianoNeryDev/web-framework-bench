// Cross-stack equivalence: does a target serve the same responses as the reference implementation?
//
//   node bench/equivalence.mjs fingerprint <base-url> [--server] > fingerprint.json
//   node bench/equivalence.mjs compare <reference.json> <other.json> [...]
//
// The conformance check (bench/conformance.mjs) tests each target against the contract and the dataset. This
// check is complementary: it fetches the same URL set from every target, reduces each response to what a reader
// or a crawler sees, and compares those fingerprints with the reference (static-html), so anything a target adds,
// drops or changes beyond what the contract spells out shows up as a difference.
//
// Per URL it records the status, the media type and charset, and per component a SHA-256 over a normalized form:
//   HTML   title, meta description, canonical path, nav links, and inside <main>: visible text, link targets and
//          image sources. Scripts, styles, templates, comments and [hidden] elements are dropped; entities are
//          decoded, typographic quotes folded, whitespace collapsed. Framework markup (wrappers, attributes,
//          hydration data) therefore does not count; content, links and structure-bearing text do.
//   RSS    title, link and publication date (as an ISO date) of every item, in order.
//   Sitemap the set of URLs, following a sitemap index. Extra URLs beyond the reference are reported, not failed.
//   Other  the raw bytes (images, favicon).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "node-html-parser";

const here = dirname(fileURLToPath(import.meta.url));
const sha = (v) => createHash("sha256").update(typeof v === "string" || Buffer.isBuffer(v) ? v : JSON.stringify(v)).digest("hex").slice(0, 16);

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
    e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENTITIES[e] ?? m));
export const normText = (s) => decode(String(s)).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();

/** Path of a same-site URL ("https://bench.example/blog/x" or "/blog/x" -> "/blog/x"); other URLs unchanged. */
export const sitePath = (href) => {
  if (href == null) return null;
  const m = href.match(/^(?:https?:\/\/[^/]+)?(\/[^#]*)?(#.*)?$/);
  if (!m) return href;
  const path = m[1] || "/";
  return path.length > 1 ? path.replace(/\/$/, "") : path;
};

/** The parts of an HTML page a reader or crawler sees, normalized. */
export function htmlComponents(html) {
  const doc = parse(html, { comment: false });
  for (const el of doc.querySelectorAll("script, style, noscript, template, [hidden]")) el.remove();
  const main = doc.querySelector("main");
  return {
    title: normText(doc.querySelector("title")?.text ?? ""),
    description: normText(doc.querySelector('meta[name="description"]')?.getAttribute("content") ?? ""),
    canonical: sitePath(doc.querySelector('link[rel="canonical"]')?.getAttribute("href")),
    nav: doc.querySelectorAll("nav.site-nav a").map((a) => sitePath(a.getAttribute("href"))),
    // Tags become spaces, so "<h1>A</h1><p>B" and "<h1>A</h1>\n<p>B" read the same.
    mainText: normText((main?.innerHTML ?? "").replace(/<[^>]+>/g, " ")),
    mainLinks: (main?.querySelectorAll("a") ?? []).map((a) => sitePath(a.getAttribute("href"))),
    mainImages: (main?.querySelectorAll("img") ?? []).map((i) => sitePath(i.getAttribute("src"))),
  };
}

export function rssComponents(xml) {
  const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g)].map(([, item]) => {
    const tag = (name) => normText((item.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`)) || [])[1]?.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1") ?? "");
    const date = new Date(tag("pubDate"));
    return { title: tag("title"), link: sitePath(tag("link")), date: Number.isNaN(date.getTime()) ? tag("pubDate") : date.toISOString().slice(0, 10) };
  });
  return { items };
}

export const sitemapLocs = (xml) => [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)].map((m) => decode(m[1]));

/** Media type and charset from a Content-Type header, lower-cased. */
export function contentType(header) {
  const [type, ...params] = (header || "").split(";").map((s) => s.trim().toLowerCase());
  const charset = params.find((p) => p.startsWith("charset="))?.slice(8).replace(/"/g, "") ?? null;
  return { type: type || null, charset };
}

const posts = JSON.parse(readFileSync(join(here, "../content/posts.json"), "utf8")).posts;

/** The URL set: every page, both 404 kinds, feeds, health, shared assets; server targets add filtered lists. */
export function urlSet(serverMode) {
  const pages = ["/", "/blog", "/about", ...posts.map((p) => `/blog/${p.slug}`)];
  const urls = [
    ...pages.map((path) => ({ path, kind: "html" })),
    { path: "/this-page-does-not-exist", kind: "html" },
    { path: "/blog/this-post-does-not-exist", kind: "html" },
    { path: "/rss.xml", kind: "rss" },
    { path: "/sitemap.xml", kind: "sitemap" },
    { path: "/healthz", kind: "status" },
    { path: "/images/hero.webp", kind: "bytes" },
    { path: posts[0].cover.thumb, kind: "bytes" },
    { path: "/favicon.svg", kind: "bytes" },
  ];
  if (serverMode) {
    for (const qs of ["q=cache", "tag=go", "q=the&tag=security", "q=zzzz-no-match"]) urls.push({ path: `/blog?${qs}`, kind: "html", server: true });
  }
  return urls;
}

export async function fingerprint(base, serverMode) {
  base = base.replace(/\/$/, "");
  const out = { base, serverMode, urls: {} };
  for (const u of urlSet(serverMode)) {
    const entry = { kind: u.kind, ...(u.server && { server: true }) };
    try {
      // One retry on a transport error: the readiness probe can leave a pooled keep-alive socket that the target
      // (or a proxy restarted with it) has since closed. Recorded, so a flaky target still shows.
      const get = () => fetch(base + u.path, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
      const res = await get().catch(async () => {
        entry.retried = true;
        await new Promise((r) => setTimeout(r, 200));
        return get();
      });
      const buf = Buffer.from(await res.arrayBuffer());
      Object.assign(entry, { status: res.status, ...contentType(res.headers.get("content-type")), location: res.headers.get("location") });
      if (u.kind === "html") entry.components = Object.fromEntries(Object.entries(htmlComponents(buf.toString("utf8"))).map(([k, v]) => [k, sha(v)]));
      else if (u.kind === "rss") entry.components = { items: sha(rssComponents(buf.toString("utf8")).items) };
      else if (u.kind === "sitemap") {
        let locs = sitemapLocs(buf.toString("utf8"));
        if (/<sitemapindex/.test(buf.toString("utf8"))) {
          const children = [];
          for (const child of locs) children.push(...sitemapLocs(await (await fetch(base + sitePath(child))).text()));
          locs = children;
        }
        entry.sitemap = [...new Set(locs.map(sitePath))].sort();
      } else if (u.kind === "bytes") entry.components = { bytes: sha(buf) };
    } catch (e) {
      entry.status = `error:${e.name}`;
    }
    out.urls[u.path] = entry;
  }
  return out;
}

/**
 * Differences between a target's fingerprint and the reference's. Returns { failures, notes }: failures break
 * equivalence (status, media type, a component hash, a missing sitemap URL); notes are reported only (charset
 * spelled differently or absent, extra sitemap URLs). URLs only one side fetched are skipped.
 */
export function compare(ref, other) {
  const failures = [], notes = [];
  for (const [path, r] of Object.entries(ref.urls)) {
    const o = other.urls[path];
    if (!o) continue;
    if (r.status !== o.status) { failures.push(`${path}: status ${o.status}, reference ${r.status}`); continue; }
    // text/xml, application/xml and application/rss+xml are all valid for feeds and sitemaps (the contract asks for
    // "an xml content type"), so a different XML type is a note; any other media type change is a failure.
    const xml = (t) => /[/+]xml$/.test(t ?? "");
    if (r.kind !== "status" && r.type !== o.type) (xml(r.type) && xml(o.type) ? notes : failures).push(`${path}: content type ${o.type}, reference ${r.type}`);
    if (r.kind !== "status" && r.charset !== o.charset) notes.push(`${path}: charset ${o.charset ?? "none"}, reference ${r.charset ?? "none"}`);
    for (const [k, h] of Object.entries(r.components ?? {})) if (o.components?.[k] !== h) failures.push(`${path}: ${k} differs`);
    if (r.sitemap) {
      const missing = r.sitemap.filter((u) => !o.sitemap?.includes(u));
      const extra = (o.sitemap ?? []).filter((u) => !r.sitemap.includes(u));
      if (missing.length) failures.push(`${path}: ${missing.length} URLs missing, e.g. ${missing.slice(0, 2).join(", ")}`);
      if (extra.length) notes.push(`${path}: ${extra.length} extra URLs, e.g. ${extra.slice(0, 2).join(", ")}`);
    }
  }
  const compared = Object.keys(ref.urls).filter((p) => other.urls[p]).length;
  return { compared, failures, notes, ok: failures.length === 0 };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "fingerprint" && rest[0]) {
    console.log(JSON.stringify(await fingerprint(rest[0], rest.includes("--server")), null, 2));
  } else if (cmd === "compare" && rest.length >= 2) {
    const ref = JSON.parse(readFileSync(rest[0], "utf8"));
    let bad = 0;
    for (const f of rest.slice(1)) {
      const r = compare(ref, JSON.parse(readFileSync(f, "utf8")));
      console.log(`${r.ok ? "PASS" : "FAIL"} ${f}: ${r.compared} URLs, ${r.failures.length} differences, ${r.notes.length} notes`);
      for (const x of r.failures) console.log(`  FAIL ${x}`);
      for (const x of r.notes) console.log(`  note ${x}`);
      if (!r.ok) bad++;
    }
    process.exit(bad ? 1 : 0);
  } else {
    console.error("usage: equivalence.mjs fingerprint <base-url> [--server] | compare <reference.json> <other.json> ...");
    process.exit(2);
  }
}
