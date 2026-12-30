import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const USE_DIST = process.env.WEB_FETCHER_TEST_BUILD === "dist";
const moduleSpecifier = USE_DIST ? "../dist/markdown-renderer.js" : "../src/markdown-renderer.ts";
const {
    renderMarkdownOffline,
    getLoadedMarkedSourceForDiagnostics,
    resolveMarkedModulePlan,
    DEFAULT_MAX_MARKDOWN_INPUT_BYTES,
    DEFAULT_MAX_MARKDOWN_AST_DEPTH,
} = await import(moduleSpecifier);

const TINY_PNG_DATA_URI =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2c0AAAAASUVORK5CYII=";
const TINY_SVG_DATA_URI =
    "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMCIgaGVpZ2h0PSIxMCI+PC9zdmc+";

test("offline GFM renders headings, tables with alignment, fenced code, blockquotes, lists, task lists, links and offline CSP without CDN", async () => {
    const md = [
        "# 离线标题",
        "",
        "| 左 | 中 | 右 |",
        "| :--- | :---: | ---: |",
        "| a | b | c |",
        "",
        "```ts",
        "const x = 1 < 2 && 3 > 1;",
        "```",
        "",
        "> 引用段落",
        "",
        "- [x] 已完成",
        "- [ ] 待处理",
        "",
        "[示例](https://example.com/a?x=1&y=2 \"title\") 与 [锚点](#sec-1)",
    ].join("\n");

    const res = await renderMarkdownOffline(md, { title: "测试 <文档>" });
    assert.ok(!res.htmlDocument.includes("jsdelivr"), "must not depend on jsdelivr CDN");
    assert.ok(!res.htmlDocument.includes("<script"), "offline document must not contain <script>");
    assert.ok(res.htmlDocument.includes("script-src &#39;none&#39;") || res.htmlDocument.includes("script-src 'none'"));
    assert.ok(res.htmlDocument.includes("base-uri 'none'") || res.htmlDocument.includes("base-uri &#39;none&#39;"));
    assert.ok(res.htmlDocument.includes("object-src 'none'") || res.htmlDocument.includes("object-src &#39;none&#39;"));
    assert.ok(res.htmlDocument.includes("form-action 'none'") || res.htmlDocument.includes("form-action &#39;none&#39;"));
    assert.ok(res.htmlDocument.includes("img-src data: https: http:"));
    assert.ok(res.htmlDocument.includes('<meta name="referrer" content="no-referrer">'));
    assert.ok(res.htmlDocument.includes("<title>测试 &lt;文档&gt;</title>"));

    assert.match(res.htmlBody, /<h1>离线标题<\/h1>/);
    assert.match(res.htmlBody, /<th align="left">左<\/th>/);
    assert.match(res.htmlBody, /<th align="center">中<\/th>/);
    assert.match(res.htmlBody, /<th align="right">右<\/th>/);
    assert.match(res.htmlBody, /<code class="language-ts">const x = 1 &lt; 2 &amp;&amp; 3 &gt; 1;/);
    assert.match(res.htmlBody, /<blockquote>/);
    assert.match(res.htmlBody, /<input type="checkbox" disabled checked>/);
    assert.match(res.htmlBody, /<input type="checkbox" disabled>/);
    assert.match(res.htmlBody, /<a href="https:\/\/example\.com\/a\?x=1&amp;y=2" rel="noopener noreferrer" title="title">示例<\/a>/);
    assert.match(res.htmlBody, /<a href="#sec-1" rel="noopener noreferrer">锚点<\/a>/);

    if (USE_DIST) {
        assert.equal(getLoadedMarkedSourceForDiagnostics(), "vendor");
        const repoRoot = fileURLToPath(new URL("../", import.meta.url));
        const vendorEsm = await fs.readFile(path.join(repoRoot, "dist/vendor/marked/marked.esm.js"));
        const pkgEsm = await fs.readFile(path.join(repoRoot, "node_modules/marked/lib/marked.esm.js"));
        assert.deepEqual(vendorEsm, pkgEsm);
        const vendorLic = await fs.readFile(path.join(repoRoot, "dist/vendor/marked/LICENSE"));
        const markedEntries = await fs.readdir(path.join(repoRoot, "node_modules/marked"));
        const licName = markedEntries.find((entry) => /^LICENSE(?:\.md|\.txt)?$/i.test(entry));
        assert.ok(licName, "marked package must include LICENSE file");
        const pkgLic = await fs.readFile(path.join(repoRoot, "node_modules/marked", licName));
        assert.deepEqual(vendorLic, pkgLic);
    } else {
        assert.equal(getLoadedMarkedSourceForDiagnostics(), "package");
    }
});

test("all image sources route sequentially through async resolveImage with entity decoding and NO extra %-decoding", async () => {
    const md = [
        `![md-pct](../%E5%AD%90%E7%9B%AE%E5%BD%95/%E5%9B%BE%E7%89%87.png "中文标题")`,
        `![md-cjk](../子目录/图片.png)`,
        `![md-entity](a&amp;b%20c.png)`,
        `![md-data](${TINY_PNG_DATA_URI})`,
        `![md-remote](https://example.com/pic.png)`,
        `<img src="html%20img.png" alt="html-alt" srcset="evil.png 2x" onerror="alert(1)" style="width:10px" width="120" height="40">`,
        `<picture><source srcset="evil2.webp"><img src="${TINY_SVG_DATA_URI}" alt="pic-svg" data-wf-md-origin="forged"></picture>`,
    ].join("\n\n");

    const seen = [];
    let inFlight = 0;
    let maxConcurrency = 0;

    const res = await renderMarkdownOffline(md, {
        allowRemoteImages: true,
        async resolveImage(ref) {
            inFlight++;
            maxConcurrency = Math.max(maxConcurrency, inFlight);
            await new Promise((r) => setTimeout(r, 5));
            seen.push({ ...ref });
            inFlight--;

            if (ref.rawSrc === "../%E5%AD%90%E7%9B%AE%E5%BD%95/%E5%9B%BE%E7%89%87.png") {
                return { kind: "inline", dataUri: TINY_PNG_DATA_URI };
            }
            if (ref.rawSrc.startsWith("data:") || ref.rawSrc.startsWith("https://")) {
                return { kind: "keep", src: ref.rawSrc };
            }
            return { kind: "blocked", reasonCode: "not_authorized", placeholderText: `[未授权本地图: ${ref.alt}]` };
        },
    });

    assert.equal(maxConcurrency, 1, "resolveImage must be awaited strictly sequentially");
    assert.equal(seen.length, 7);
    assert.deepEqual(seen.map((s) => s.index), [0, 1, 2, 3, 4, 5, 6]);
    assert.deepEqual(seen.map((s) => s.source), [
        "markdown", "markdown", "markdown", "markdown", "markdown", "html", "html",
    ]);
    assert.equal(seen[0].rawSrc, "../%E5%AD%90%E7%9B%AE%E5%BD%95/%E5%9B%BE%E7%89%87.png");
    assert.equal(seen[0].title, "中文标题");
    assert.equal(seen[1].rawSrc, "../子目录/图片.png");
    assert.equal(seen[2].rawSrc, "a&b%20c.png");
    assert.equal(seen[5].rawSrc, "html%20img.png");
    assert.equal(seen[6].source, "html", "forged data-wf-md-origin must never spoof markdown source");

    assert.deepEqual(res.stats, {
        totalImages: 7,
        inlinedImages: 1,
        keptImages: 3,
        blockedImages: 3,
        strippedHtmlTags: 2, // <picture> unwrapped + <source> dropped
    });

    assert.ok(!res.htmlBody.includes("srcset"), "srcset must be stripped");
    assert.ok(!res.htmlBody.includes("onerror"), "event handlers must be stripped");
    assert.ok(!res.htmlBody.includes("data-wf-md-origin"), "internal origin nonce must never leak");
    assert.ok(!res.htmlBody.includes("html%20img.png"), "blocked local path must not leak into output");
    assert.ok(!res.htmlBody.includes("../子目录/图片.png"), "blocked local path must not leak into output");
    assert.match(res.htmlBody, /<span class="wf-md-blocked-image" data-wf-blocked-image="true" data-wf-reason="not_authorized">\[未授权本地图: md-cjk\]<\/span>/);
    assert.match(res.htmlBody, /<img src="https:\/\/example\.com\/pic\.png" alt="md-remote" referrerpolicy="no-referrer">/);
});

test("allowRemoteImages=false restricts CSP to img-src data: only and downgrades remote images even if resolver returns keep", async () => {
    const md = [
        `![local-ok](same.png)`,
        `![remote-blocked](https://cdn.example.com/banner.png)`,
        `![data-ok](${TINY_PNG_DATA_URI})`,
    ].join("\n\n");

    const res = await renderMarkdownOffline(md, {
        allowRemoteImages: false,
        resolveImage(ref) {
            if (ref.rawSrc === "same.png") return { kind: "inline", dataUri: TINY_PNG_DATA_URI };
            return { kind: "keep", src: ref.rawSrc };
        },
    });

    assert.ok(res.htmlDocument.includes("img-src data:;"), "CSP must restrict img-src to data: only");
    assert.ok(!res.htmlBody.includes("https://cdn.example.com/banner.png"));
    assert.match(res.htmlBody, /data-wf-reason="remote_image_disabled"/);
    assert.equal(res.stats.inlinedImages, 1);
    assert.equal(res.stats.keptImages, 1);
    assert.equal(res.stats.blockedImages, 1);
});

test("strict HTML whitelist strips scripts, styles, iframes, base, meta, objects, svgs, forms, event handlers and dangerous URIs", async () => {
    const md = [
        `<base href="file:///C:/Windows/">`,
        `<meta http-equiv="refresh" content="0;url=https://evil.test">`,
        `<script>window.__xss=1</script>`,
        `<style>body{background:url(file:///C:/secret.png)}</style>`,
        `<iframe src="file:///C:/secret.txt" srcdoc="<script>1</script>"></iframe>`,
        `<object data="file:///C:/secret.pdf"></object><embed src="x">`,
        `<svg onload="alert(1)"><script>alert(2)</script></svg>`,
        `<form action="https://evil.test"><input type="text" value="x"><button>go</button></form>`,
        `<a href="javascript:alert(1)" onclick="alert(2)">bad-js</a>`,
        `<a href="file:///C:/secret.txt">bad-file</a>`,
        `<div onclick="alert(3)" style="color:red" id="location">safe text</div>`,
        `![bad-html-data](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)`,
        `![bad-svg-script](data:image/svg+xml,%3Csvg%20onload=alert(1)%3E%3C/svg%3E)`,
        `![bad-file](file:///C:/secret.png)`,
        `<img src="x" alt="<script>alert(9)</script>">`,
    ].join("\n\n");

    const res = await renderMarkdownOffline(md, {
        resolveImage(ref) {
            // Even a permissive keep/inline attempt must be stopped by renderer's second defense line.
            if (ref.rawSrc.startsWith("file://")) return { kind: "keep", src: ref.rawSrc };
            if (ref.rawSrc.startsWith("data:text/html")) return { kind: "inline", dataUri: ref.rawSrc };
            return { kind: "keep", src: ref.rawSrc };
        },
    });

    assert.ok(!/<script\b/i.test(res.htmlBody));
    assert.ok(!/<style\b/i.test(res.htmlBody));
    assert.ok(!/<iframe\b/i.test(res.htmlBody));
    assert.ok(!/<base\b/i.test(res.htmlBody));
    assert.ok(!/<meta\b/i.test(res.htmlBody));
    assert.ok(!/<object\b/i.test(res.htmlBody));
    assert.ok(!/<embed\b/i.test(res.htmlBody));
    assert.ok(!/<svg\b/i.test(res.htmlBody));
    assert.ok(!/<form\b/i.test(res.htmlBody));
    assert.ok(!/<input\b/i.test(res.htmlBody));
    assert.ok(!/javascript:/i.test(res.htmlBody));
    assert.ok(!/file:\/\/\//i.test(res.htmlBody));
    assert.ok(!/onclick|onload|onerror/i.test(res.htmlBody));
    assert.ok(!/id="location"/i.test(res.htmlBody));
    assert.ok(!/<img\b/i.test(res.htmlBody), "all disallowed/malicious images must render as safe spans, never <img>");
    assert.ok(res.htmlBody.includes("&lt;script&gt;alert(9)&lt;/script&gt;"), "blocked alt must be HTML-escaped inside span");
    assert.ok(res.htmlBody.includes("<div>safe text</div>"));
    assert.ok(res.htmlBody.includes("<a>bad-js</a>"));
    assert.ok(res.htmlBody.includes("<a>bad-file</a>"));
    assert.equal(res.stats.blockedImages, 4);
    assert.ok(res.stats.strippedHtmlTags >= 9);
});

test("enforces maxInputBytes budget and rejects oversized Markdown cleanly", async () => {
    assert.equal(DEFAULT_MAX_MARKDOWN_INPUT_BYTES, 4 * 1024 * 1024);
    await assert.rejects(
        () => renderMarkdownOffline("a".repeat(200), { maxInputBytes: 100 }),
        /exceeds limit/i,
    );
});

test("supports reference-style images, angle-bracket paths with spaces, and default safe isolation without resolveImage", async () => {
    const md = [
        `![ref-img][r1]`,
        `![angle-img](<../my folder/图 片%201.png>)`,
        `![embedded-svg](${TINY_SVG_DATA_URI})`,
        "",
        `[r1]: ../cover.svg "封面"`,
    ].join("\n\n");

    const seen = [];
    const customRes = await renderMarkdownOffline(md, {
        resolveImage(ref) {
            seen.push(ref);
            if (ref.rawSrc.startsWith("data:")) return { kind: "keep", src: ref.rawSrc };
            return { kind: "blocked", reasonCode: "local_isolated" };
        },
    });
    assert.equal(seen.length, 3);
    assert.equal(seen[0].rawSrc, "../cover.svg");
    assert.equal(seen[0].title, "封面");
    assert.equal(seen[1].rawSrc, "../my folder/图 片%201.png");
    assert.equal(seen[2].rawSrc, TINY_SVG_DATA_URI);
    assert.equal(customRes.stats.keptImages, 1);
    assert.equal(customRes.stats.blockedImages, 2);

    // Default isolation without resolveImage blocks local images and keeps embedded data:image/*
    const defaultRes = await renderMarkdownOffline(md);
    assert.equal(defaultRes.stats.keptImages, 1);
    assert.equal(defaultRes.stats.blockedImages, 2);
    assert.ok(!defaultRes.htmlBody.includes("../cover.svg"));
    assert.ok(!defaultRes.htmlBody.includes("my folder"));
    assert.match(defaultRes.htmlBody, /data-wf-reason="local_image_blocked"/);
});

test("enforces bounded AST depth for overly deep nesting while allowing deep GFM nested lists", async () => {
    assert.equal(DEFAULT_MAX_MARKDOWN_AST_DEPTH, 96);

    const listLines = [];
    for (let level = 0; level < 12; level++) {
        listLines.push(`${"  ".repeat(level)}- level-${level + 1}`);
    }
    const nestedListResult = await renderMarkdownOffline(listLines.join("\n"));
    assert.ok(nestedListResult.htmlBody.includes("level-12"));

    const deepOpen = "<div>".repeat(120);
    const deepClose = "</div>".repeat(120);
    await assert.rejects(
        () => renderMarkdownOffline(`${deepOpen}too-deep${deepClose}`),
        /nesting depth exceeds limit/i,
    );
});

test("compiled module fails explicitly when bundled vendor marked asset is missing without leaking local paths", async () => {
    const repoRoot = fileURLToPath(new URL("../", import.meta.url));
    const missingCompiledPath = path.join(repoRoot, "nonexistent-dist-check", "markdown-renderer.js");
    let caughtError = null;
    try {
        resolveMarkedModulePlan(missingCompiledPath);
    } catch (error) {
        caughtError = error;
    }
    assert.ok(caughtError instanceof Error, "expected missing vendor error");
    assert.match(caughtError.message, /deployment is incomplete.*dist\/vendor\/marked\/marked\.esm\.js/i);
    assert.ok(!caughtError.message.includes(repoRoot), "error message must not expose local repo root");
    assert.ok(!caughtError.message.includes("nonexistent-dist-check"), "error message must not expose local directory segments");
    assert.ok(!/[A-Za-z]:\\/.test(caughtError.message), "error message must not expose Windows drive paths");

    const missingSourcePath = path.join(repoRoot, "nonexistent-src-check", "markdown-renderer.ts");
    const sourcePlan = resolveMarkedModulePlan(missingSourcePath);
    assert.equal(sourcePlan.source, "package");
    assert.equal(sourcePlan.specifier, "marked");
});
