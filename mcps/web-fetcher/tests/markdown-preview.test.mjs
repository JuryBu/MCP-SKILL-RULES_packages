import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import sharp from "sharp";

const compiled = process.env.WEB_FETCHER_TEST_BUILD === "dist";
const project = name => import(compiled ? "../dist/" + name + ".js" : "../src/" + name + ".ts");
const { markdownDocumentPath, resolveImagePath, selectedImagePaths, checkMarkdownImagesInput } = await project("markdown-preview-input");
const { prepareMarkdownPreview } = await project("markdown-preview");
const vector = (size = 40) => '<svg xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size + '"><circle cx="20" cy="20" r="10"/></svg>';
const tags = html => [...html.matchAll(/<img\b/g)].length;
const sample = path.resolve(os.tmpdir(), "doc", "test.markdown");

async function fixture(context) {
    const parent = path.resolve(os.tmpdir());
    const root = await fs.mkdtemp(path.join(parent, "wf-md-unit-"));
    const doc = path.join(root, "目录 #1");
    await fs.mkdir(doc);
    const file = path.join(doc, "doc.markdown");
    context.after(async () => {
        assert.equal(path.dirname(root), parent);
        assert.ok(path.basename(root).startsWith("wf-md-unit-"));
        await fs.rm(root, { recursive: true, maxRetries: 3 });
    });
    const preview = async (markdown, allowed) => {
        await fs.writeFile(file, markdown);
        return prepareMarkdownPreview(file, allowed);
    };
    return { root, doc, file, preview };
}

test("local selections are literal filenames; image URL encoding is consumed once", () => {
    const parent = path.dirname(sample);
    const wanted = path.join(parent, "作 图#1%.png");
    const raw = pathToFileURL(wanted).href;
    assert.equal(markdownDocumentPath(pathToFileURL(sample).href + "?show#top"), sample);
    assert.equal(markdownDocumentPath("https://example.invalid/doc.md"), undefined);
    assert.equal(markdownDocumentPath("file://server/share/doc.md"), undefined);
    assert.deepEqual(selectedImagePaths(sample, ["作 图#1%.png", wanted, raw]), [wanted, wanted, wanted]);
    assert.equal(resolveImagePath(sample, "作%20图%231%25.png?rev=1#icon", true), wanted);
    assert.equal(resolveImagePath(sample, "a%2520b.png", true), path.join(parent, "a%20b.png"));
    assert.equal(resolveImagePath(sample, "a%20b.png"), path.join(parent, "a%20b.png"));
    assert.equal(resolveImagePath(sample, raw, true), wanted);
    assert.equal(resolveImagePath(sample, "../images/cover.png", true), path.resolve(parent, "../images/cover.png"));
});

test("selection rejects folders, patterns, malformed URLs, network paths and incompatible routes", () => {
    const url = pathToFileURL(sample).href;
    for (const name of ["pics/", "*.png", "photo?.png", "", "a.txt", "file://server/a.png", "https://example.invalid/a.svg",
        "//host/a.png", "\\\\server\\file.png", "file:///broken%xx.png", "file:///invalid%2Fname.png", "C:relative.png", "file:relative.png"]) {
        assert.equal(selectedImagePaths(sample, [name]), undefined, name);
        const response = checkMarkdownImagesInput({ url, allowedLocalImages: [name] });
        assert.equal(response.structuredContent.error.code, "MARKDOWN_IMAGES_INVALID");
        assert.equal(response.structuredContent.executionStarted, false);
    }
    if (process.platform === "win32") {
        for (const name of ["CON.png", "file.png:part.png", "a. /pic.jpg", "C:\\NUL.svg", "\\\\?\\C:\\pic.png"])
            assert.equal(selectedImagePaths(sample, [name]), undefined, name);
    }
    const picks = Array.from({ length: 32 }, (_, index) => index + ".png");
    assert.equal(checkMarkdownImagesInput({ url, allowedLocalImages: picks }), undefined);
    assert.equal(selectedImagePaths(sample, [...picks, "extra.png"]), undefined);
    for (const other of [{ diff: url }, { page: 1 }, { pages: "all" }, { sessionId: "borrowed" }, { url: "file:///test.html" }]) {
        assert.equal(checkMarkdownImagesInput({ url, ...other, allowedLocalImages: picks }).structuredContent.ok, false);
    }
});

test("default and partial previews do not look up unselected images, including unused grants", async context => {
    const { doc, file, preview } = await fixture(context);
    const art = path.join(doc, "chosen.svg");
    await fs.writeFile(art, vector());
    await fs.writeFile(path.join(doc, "neighbor.svg"), vector());
    const source = "![ok](chosen.svg)\n\n![other](neighbor.svg)\n\n![unknown](../private.png)\n\n![again](./chosen.svg)";
    const checks = [];
    const original = { open: fs.open, lstat: fs.lstat };
    try {
        for (const method of Object.keys(original)) {
            fs[method] = async (name, ...args) => {
                if (typeof name === "string" && /\.(png|svg)$/i.test(name)) checks.push([method, name]);
                return original[method](name, ...args);
            };
        }
        syncBuiltinESMExports();
        const isolated = await preview(source);
        assert.equal(tags(isolated.html), 0);
        assert.match(isolated.warning, /未授权 4 张/);
        assert.deepEqual(checks, []);
        const partial = await prepareMarkdownPreview(file, ["chosen.svg", "absent.svg"]);
        assert.equal(tags(partial.html), 2);
        assert.match(partial.warning, /未授权 2 张/);
        assert.doesNotMatch(partial.html + partial.warning, /neighbor\.svg|private\.png|absent\.svg/);
        assert.deepEqual(checks, [["lstat", art], ["open", art]]);
    } finally {
        Object.assign(fs, original);
        syncBuiltinESMExports();
    }
});

test("reference, encoded paths, HTML image and embedded SVG render without directory grants", async context => {
    const { doc, preview } = await fixture(context);
    await fs.writeFile(path.join(doc, "插图 #1.svg"), vector());
    const inline = "data:image/svg+xml;base64," + Buffer.from(vector()).toString("base64");
    const source = ['![one][picture]', '[picture]: <插图%20%231.svg>', '<img alt="two" src="插图%20%231.svg" width="42">',
        '![three](' + inline + ')', '![four](https://example.invalid/pic.jpg)'].join("\n\n");
    const scoped = await preview(source, ["插图 #1.svg"]);
    assert.equal(tags(scoped.html), 3);
    assert.match(scoped.warning, /远程/);
    assert.doesNotMatch(scoped.html, /example\.invalid|%231\.svg/);
    const plain = await preview(source, []);
    assert.equal(tags(plain.html), 2);
    assert.match(plain.html, /https:\/\/example\.invalid\/pic\.jpg/);
    assert.match(plain.warning, /未授权 2 张/);
});

test("distinguish missing, unreadable, wrong type and oversized images without exposing paths", async context => {
    const { doc, preview } = await fixture(context);
    await fs.writeFile(path.join(doc, "wrong.png"), vector());
    await fs.writeFile(path.join(doc, "bad.jpg"), "not a jpeg");
    await fs.writeFile(path.join(doc, "big.png"), Buffer.alloc(4 * 1024 * 1024 + 1));
    await fs.mkdir(path.join(doc, "folder.png"));
    const files = ["absent.png", "folder.png", "wrong.png", "bad.jpg", "big.png"];
    const result = await preview(files.map(name => "![sample](" + name + ")").join("\n\n"), files);
    assert.equal(tags(result.html), 0);
    assert.match(result.warning, /不存在 1 张/);
    assert.match(result.warning, /访问受限.*1 张/);
    assert.match(result.warning, /损坏或格式不符 2 张/);
    assert.match(result.warning, /限制 1 张/);
    for (const name of files) assert.ok(!result.warning.includes(name) && !result.html.includes(name));
    await assert.rejects(preview("x".repeat(4 * 1024 * 1024 + 1)), /4 MiB/);
});

test("reject a junction or symlink ancestor and a linked image even if listed", async context => {
    const { root, doc, preview } = await fixture(context);
    const nested = path.join(root, "outside");
    await fs.mkdir(nested);
    const target = path.join(nested, "photo.svg");
    await fs.writeFile(target, vector());
    const alias = path.join(doc, "alias");
    await fs.symlink(nested, alias, process.platform === "win32" ? "junction" : "dir");
    try {
        const result = await preview("![a](alias/photo.svg)", ["alias/photo.svg"]);
        assert.equal(tags(result.html), 0);
        assert.match(result.warning, /访问受限/);
    } finally {
        await fs.unlink(alias);
    }
    const hard = path.join(doc, "hard.svg");
    await fs.link(target, hard);
    try {
        const result = await preview("![b](hard.svg)", ["hard.svg"]);
        assert.equal(tags(result.html), 0);
        assert.match(result.warning, /访问受限/);
    } finally {
        await fs.unlink(hard);
    }
    assert.equal(await fs.readFile(target, "utf8"), vector());
});

test("pixel and byte budgets count repeated references; a later small image can still display", async context => {
    const { doc, preview } = await fixture(context);
    await fs.writeFile(path.join(doc, "large.svg"), vector(4000));
    await fs.writeFile(path.join(doc, "huge.svg"), vector(4001));
    const large = await preview("![huge](huge.svg)\n\n" + "![a](large.svg)\n\n".repeat(3), ["huge.svg", "large.svg"]);
    assert.equal(tags(large.html), 2);
    assert.match(large.warning, /限制 2 张/);
    await fs.writeFile(path.join(doc, "chunk.svg"), vector().padEnd(3 * 1024 * 1024 + 1));
    await fs.writeFile(path.join(doc, "small.svg"), vector());
    const result = await preview("![a](chunk.svg)\n\n".repeat(4) + "![b](small.svg)", ["chunk.svg", "small.svg"]);
    assert.equal(tags(result.html), 4);
    assert.match(result.warning, /限制 1 张/);
});

test("an extremely tall narrow image must not stretch a full-page capture", async context => {
    const { doc, preview } = await fixture(context);
    await fs.writeFile(path.join(doc, "thin.svg"), vector().replace('width="40" height="40"', 'width="1" height="20000"'));
    const result = await preview("![thin](thin.svg)", ["thin.svg"]);
    assert.equal(tags(result.html), 0);
    assert.match(result.warning, /限制 1 张/);
});

test("a header alone is not a decodable preview, and missing documents have a safe diagnostic", async context => {
    const { doc, file, preview } = await fixture(context);
    const png = await sharp({ create: { width: 180, height: 54, channels: 3, background: "#8433cd" } }).png().toBuffer();
    const truncated = png.subarray(0, 120);
    assert.equal((await sharp(truncated).metadata()).width, 180);
    await fs.writeFile(path.join(doc, "header.png"), truncated);
    const partial = await preview("![broken](header.png)", ["header.png"]);
    assert.match(partial.warning, /损坏/);
    assert.equal(tags(partial.html), 0);
    await assert.rejects(prepareMarkdownPreview(file + ".missing"), error => error.code === "MARKDOWN_UNREADABLE" && !error.message.includes(doc));
});

test("PNG, JPEG, GIF and WebP previews keep image contents and choose their own MIME", async context => {
    const { doc, preview } = await fixture(context);
    for (const ext of ["png", "jpeg", "gif", "webp"]) {
        const name = "art." + ext;
        await sharp({ create: { width: 30, height: 10, channels: 3, background: "#9133ae" } }).toFormat(ext).toFile(path.join(doc, name));
        const result = await preview("![art](" + name + ")", [name]);
        assert.equal(tags(result.html), 1);
        assert.equal(result.warning, "");
        assert.ok(result.html.includes("data:image/" + ext + ";base64,"));
    }
});
