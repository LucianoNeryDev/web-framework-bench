import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, contentType, htmlComponents, normText, rssComponents, sitePath, urlSet } from "../equivalence.mjs";

const page = (main, extra = "") => `<!doctype html><html lang="en"><head><title>A &amp; B</title>
<meta name="description" content="desc"><link rel="canonical" href="https://bench.example/blog/">${extra}</head>
<body><header class="site-header"><nav class="site-nav"><a href="/">Home</a><a href="/blog">Blog</a></nav></header>
<main id="main">${main}</main></body></html>`;

test("normText decodes entities, folds quotes and collapses whitespace", () => {
  assert.equal(normText("  It&#39;s   “quoted” &amp;\n ‘x’ "), `It's "quoted" & 'x'`);
});

test("sitePath reduces same-site URLs to paths", () => {
  assert.equal(sitePath("https://bench.example/blog/x/"), "/blog/x");
  assert.equal(sitePath("/blog"), "/blog");
  assert.equal(sitePath("https://bench.example"), "/");
  assert.equal(sitePath("/blog/x#top"), "/blog/x");
  assert.equal(sitePath("mailto:a@b"), "mailto:a@b");
  assert.equal(sitePath(null), null);
});

test("framework markup does not change the HTML fingerprint, content does", () => {
  const plain = htmlComponents(page(`<h1>Blog</h1><p>Hello <a href="/blog/a">post</a></p><img src="/images/a.webp">`));
  const framework = htmlComponents(page(
    `<!--[--><div data-v-123><h1 class="x">Blog</h1>\n  <p>Hello   <a href="https://bench.example/blog/a/">post</a></p><img src="/images/a.webp" loading="lazy"></div><!--]-->` +
      `<script>self.__next_f.push([1,"Blog"])</script><template><p>ignored</p></template><p class="empty" hidden>No posts</p>`,
    `<script type="module" src="/_nuxt/x.js"></script><style>.x{}</style>`,
  ));
  assert.deepEqual(framework, plain);
  const changed = htmlComponents(page(`<h1>Blog</h1><p>Hello <a href="/blog/b">post</a></p><img src="/images/a.webp">`));
  assert.notDeepEqual(changed.mainLinks, plain.mainLinks);
  assert.equal(plain.title, "A & B");
  assert.equal(plain.canonical, "/blog");
  assert.deepEqual(plain.nav, ["/", "/blog"]);
});

test("rssComponents normalizes dates and CDATA", () => {
  const a = rssComponents(`<rss><channel><item><title><![CDATA[One & two]]></title><link>https://bench.example/blog/a</link><pubDate>Fri, 30 Oct 2026 00:00:00 GMT</pubDate></item></channel></rss>`);
  const b = rssComponents(`<rss><channel><item><title>One &amp; two</title><link>https://bench.example/blog/a/</link><pubDate>Fri, 30 Oct 2026 00:00:00 +0000</pubDate></item></channel></rss>`);
  assert.deepEqual(a, b);
  assert.deepEqual(a.items[0], { title: "One & two", link: "/blog/a", date: "2026-10-30" });
});

test("contentType splits media type and charset", () => {
  assert.deepEqual(contentType("text/html; charset=UTF-8"), { type: "text/html", charset: "utf-8" });
  assert.deepEqual(contentType("application/rss+xml"), { type: "application/rss+xml", charset: null });
  assert.deepEqual(contentType(null), { type: null, charset: null });
});

test("urlSet adds server-side filter URLs only in server mode", () => {
  const s = urlSet(false), v = urlSet(true);
  assert.ok(s.every((u) => !u.path.includes("?")));
  assert.equal(v.length - s.length, 4);
  assert.ok(s.some((u) => u.path === "/this-page-does-not-exist"));
});

test("compare separates failures from notes", () => {
  const ref = { urls: {
    "/": { kind: "html", status: 200, type: "text/html", charset: "utf-8", components: { title: "a", mainText: "b" } },
    "/sitemap.xml": { kind: "sitemap", status: 200, type: "application/xml", charset: null, sitemap: ["/", "/blog"] },
    "/x": { kind: "html", status: 404, type: "text/html", charset: "utf-8", components: { title: "c" } },
    "/only-ref": { kind: "status", status: 200 },
  } };
  const same = compare(ref, structuredClone(ref));
  assert.equal(same.ok, true);
  const other = structuredClone(ref);
  delete other.urls["/only-ref"];
  other.urls["/"].components.mainText = "z";
  other.urls["/"].charset = null;
  other.urls["/sitemap.xml"].sitemap = ["/", "/blog", "/tag/go"];
  other.urls["/sitemap.xml"].type = "text/xml";
  other.urls["/x"].status = 200;
  const r = compare(ref, other);
  assert.equal(r.compared, 3);
  assert.deepEqual(r.failures, ["/: mainText differs", "/x: status 200, reference 404"]);
  assert.equal(r.notes.length, 3, "charset, XML media type, extra sitemap URL");
  other.urls["/"].type = "text/plain";
  assert.ok(compare(ref, other).failures.includes("/: content type text/plain, reference text/html"));
  other.urls["/"].type = "text/html";
  other.urls["/sitemap.xml"].sitemap = ["/"];
  assert.ok(compare(ref, other).failures.some((f) => f.includes("1 URLs missing")));
});
