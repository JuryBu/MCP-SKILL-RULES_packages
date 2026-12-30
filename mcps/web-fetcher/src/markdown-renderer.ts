import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type MarkdownImageSource = "markdown" | "html";

export interface MarkdownImageRef {
    rawSrc: string;
    alt: string;
    title?: string;
    source: MarkdownImageSource;
    index: number;
}

export type MarkdownImageResolution =
    | { kind: "inline"; dataUri: string; alt?: string; title?: string; width?: string; height?: string }
    | { kind: "keep"; src: string; alt?: string; title?: string; width?: string; height?: string }
    | { kind: "blocked"; reasonCode: string; placeholderText?: string; alt?: string };

export interface RenderMarkdownOptions {
    resolveImage?: (ref: MarkdownImageRef) => MarkdownImageResolution | Promise<MarkdownImageResolution>;
    allowRemoteImages?: boolean;
    maxInputBytes?: number;
    maxAstDepth?: number;
    title?: string;
}

export interface RenderedMarkdownStats {
    totalImages: number;
    inlinedImages: number;
    keptImages: number;
    blockedImages: number;
    strippedHtmlTags: number;
}

export interface RenderedMarkdownResult {
    htmlBody: string;
    htmlDocument: string;
    stats: RenderedMarkdownStats;
}

export const DEFAULT_MAX_MARKDOWN_INPUT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_MARKDOWN_AST_DEPTH = 96;

const SAFE_INLINE_DATA_URI_RE =
    /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[A-Za-z0-9+/=\r\n]+$/i;
const SAFE_DATA_IMAGE_PREFIX_RE =
    /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon|svg\+xml)(?:;charset=[^;,]+)?(?:;base64)?,/i;
const UNSAFE_SVG_PAYLOAD_RE = /<\s*script\b|on[a-z]+\s*=|javascript\s*:|vbscript\s*:|<\s*foreignobject\b/i;

const DROP_SUBTREE_TAGS = new Set([
    "script",
    "style",
    "iframe",
    "frame",
    "frameset",
    "object",
    "embed",
    "applet",
    "base",
    "meta",
    "link",
    "head",
    "title",
    "form",
    "button",
    "select",
    "textarea",
    "option",
    "optgroup",
    "svg",
    "math",
    "template",
    "noscript",
    "portal",
    "audio",
    "video",
    "source",
    "track",
    "canvas",
    "map",
    "area",
    "marquee",
    "bgsound",
    "isindex",
    "keygen",
    "menuitem",
    "param",
    "dialog",
]);

const ALLOWED_STATIC_TAGS = new Set([
    "h1", "h2", "h3", "h4", "h5", "h6",
    "p", "br", "hr", "wbr",
    "blockquote", "pre", "code",
    "ul", "ol", "li", "dl", "dt", "dd",
    "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "colgroup", "col",
    "strong", "b", "em", "i", "del", "s", "ins", "u",
    "sub", "sup", "mark", "kbd", "samp", "var", "abbr", "cite", "q", "small",
    "span", "div", "section", "article", "header", "footer",
    "details", "summary", "figure", "figcaption",
    "a",
]);

const VOID_TAGS = new Set(["br", "hr", "img", "input", "col", "wbr"]);

interface MarkedModuleLike {
    Marked: new (options?: Record<string, unknown>) => {
        use: (extension: Record<string, unknown>) => unknown;
        parse: (sourceText: string, options?: Record<string, unknown>) => string;
    };
}

interface Parse5Attr {
    name: string;
    value: string;
}

interface Parse5Node {
    nodeName: string;
    tagName?: string;
    attrs?: Parse5Attr[];
    value?: string;
    childNodes?: Parse5Node[];
}

interface Parse5ModuleLike {
    parseFragment: (html: string) => Parse5Node;
}

export interface MarkedResolutionPlan {
    source: "vendor" | "package";
    specifier: string;
}

let markedModulePromise: Promise<MarkedModuleLike> | null = null;
let parse5ModulePromise: Promise<Parse5ModuleLike> | null = null;
let lastMarkedLoadSource: "vendor" | "package" | null = null;

export function getLoadedMarkedSourceForDiagnostics(): "vendor" | "package" | null {
    return lastMarkedLoadSource;
}

export function resolveMarkedModulePlan(moduleFilePath: string): MarkedResolutionPlan {
    const currentDir = path.dirname(moduleFilePath);
    const vendorEsmPath = path.join(currentDir, "vendor", "marked", "marked.esm.js");
    if (fs.existsSync(vendorEsmPath)) {
        return { source: "vendor", specifier: pathToFileURL(vendorEsmPath).href };
    }
    if (path.extname(moduleFilePath).toLowerCase() === ".ts") {
        return { source: "package", specifier: "marked" };
    }
    throw new Error(
        "Offline Markdown renderer deployment is incomplete: missing bundled dist/vendor/marked/marked.esm.js",
    );
}

async function loadMarked(): Promise<MarkedModuleLike> {
    if (!markedModulePromise) {
        markedModulePromise = (async () => {
            const plan = resolveMarkedModulePlan(fileURLToPath(import.meta.url));
            const loaded = (await import(plan.specifier)) as unknown as MarkedModuleLike;
            lastMarkedLoadSource = plan.source;
            return loaded;
        })().catch((error) => {
            markedModulePromise = null;
            throw error;
        });
    }
    return markedModulePromise;
}

async function loadParse5(): Promise<Parse5ModuleLike> {
    if (!parse5ModulePromise) {
        parse5ModulePromise = (import("parse5") as unknown as Promise<Parse5ModuleLike>).catch((error) => {
            parse5ModulePromise = null;
            throw error;
        });
    }
    return parse5ModulePromise;
}

function escapeHtmlText(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

function escapeHtmlAttr(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

function escapeAttrPreservingEntities(value: string): string {
    return value
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

function sanitizeDimension(value: string | undefined): string | undefined {
    if (!value) return undefined;
    const trimmed = value.trim();
    if (/^\d{1,5}$/.test(trimmed)) {
        const pixels = Number(trimmed);
        if (pixels >= 1 && pixels <= 20000) return String(pixels);
    }
    return undefined;
}

function isSafeInlineDataUri(uri: string): boolean {
    return SAFE_INLINE_DATA_URI_RE.test(uri.trim());
}

function isSafeKeptDataImageUri(uri: string): boolean {
    const trimmed = uri.trim();
    if (SAFE_INLINE_DATA_URI_RE.test(trimmed)) return true;
    if (!SAFE_DATA_IMAGE_PREFIX_RE.test(trimmed)) return false;
    const commaIdx = trimmed.indexOf(",");
    if (commaIdx < 0) return false;
    const header = trimmed.slice(0, commaIdx).toLowerCase();
    const payload = trimmed.slice(commaIdx + 1);
    if (header.includes("svg+xml")) {
        let decoded = payload;
        try {
            decoded = decodeURIComponent(payload);
        } catch {
            decoded = payload;
        }
        if (UNSAFE_SVG_PAYLOAD_RE.test(payload) || UNSAFE_SVG_PAYLOAD_RE.test(decoded)) {
            return false;
        }
    }
    return true;
}

function isSafeHttpUrl(raw: string): boolean {
    const trimmed = raw.trim();
    if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
    try {
        const parsed = new URL(trimmed);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
        return false;
    }
}

function sanitizeAnchorHref(raw: string | undefined): string | undefined {
    if (!raw) return undefined;
    const trimmed = raw.trim();
    if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
    if (trimmed.startsWith("#")) return trimmed;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
            return trimmed;
        }
    } catch {
        return undefined;
    }
    return undefined;
}

function findAttrValue(attrs: Parse5Attr[], name: string): string | undefined {
    return attrs.find((attr) => attr.name.toLowerCase() === name)?.value;
}

function hasAttr(attrs: Parse5Attr[], name: string): boolean {
    return attrs.some((attr) => attr.name.toLowerCase() === name);
}

function extractSafeAlign(attrs: Parse5Attr[]): string | undefined {
    const alignAttr = findAttrValue(attrs, "align")?.trim().toLowerCase();
    if (alignAttr === "left" || alignAttr === "center" || alignAttr === "right") {
        return alignAttr;
    }
    const styleAttr = findAttrValue(attrs, "style");
    if (styleAttr) {
        const alignMatch = styleAttr.match(/(?:^|;)\s*text-align\s*:\s*(left|center|right)\s*(?:;|$)/i);
        if (alignMatch) return alignMatch[1].toLowerCase();
    }
    return undefined;
}

function defaultResolveImage(ref: MarkdownImageRef, allowRemoteImages: boolean): MarkdownImageResolution {
    const src = ref.rawSrc.trim();
    if (!src) {
        return { kind: "blocked", reasonCode: "empty_src", alt: ref.alt };
    }
    if (isSafeKeptDataImageUri(src)) {
        return { kind: "keep", src, alt: ref.alt, title: ref.title };
    }
    if (isSafeHttpUrl(src)) {
        if (allowRemoteImages) {
            return { kind: "keep", src, alt: ref.alt, title: ref.title };
        }
        return { kind: "blocked", reasonCode: "remote_image_disabled", alt: ref.alt };
    }
    return { kind: "blocked", reasonCode: "local_image_blocked", alt: ref.alt };
}

function buildBlockedImageSpan(reasonCode: string, placeholderText: string | undefined, alt: string | undefined): string {
    const safeReason = (reasonCode || "blocked").toLowerCase().replace(/[^a-z0-9_-]/g, "") || "blocked";
    const explicitText = placeholderText?.trim();
    const fallbackAlt = alt?.trim();
    const visibleText = explicitText
        ? explicitText
        : fallbackAlt
            ? `[图片未显示：${fallbackAlt}]`
            : "[图片未显示]";
    return `<span class="wf-md-blocked-image" data-wf-blocked-image="true" data-wf-reason="${escapeHtmlAttr(safeReason)}">${escapeHtmlText(visibleText)}</span>`;
}

function buildImgTag(options: {
    src: string;
    alt: string;
    title?: string;
    width?: string;
    height?: string;
}): string {
    let out = `<img src="${escapeHtmlAttr(options.src)}" alt="${escapeHtmlAttr(options.alt)}"`;
    if (options.title) out += ` title="${escapeHtmlAttr(options.title)}"`;
    const width = sanitizeDimension(options.width);
    const height = sanitizeDimension(options.height);
    if (width) out += ` width="${width}"`;
    if (height) out += ` height="${height}"`;
    out += ` referrerpolicy="no-referrer">`;
    return out;
}

const OFFLINE_MARKDOWN_CSS = [
    "body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; max-width: 900px; margin: 0 auto; padding: 40px 20px; color: #1f2328; line-height: 1.6; background: #fff; }",
    "h1 { font-size: 2em; border-bottom: 1px solid #d1d9e0; padding-bottom: .3em; }",
    "h2 { font-size: 1.5em; border-bottom: 1px solid #d1d9e0; padding-bottom: .3em; }",
    "h3 { font-size: 1.25em; }",
    "code { background: #eff1f3; padding: 0.2em 0.4em; border-radius: 6px; font-size: 85%; font-family: 'SFMono-Regular', Consolas, monospace; }",
    "pre { background: #f6f8fa; padding: 16px; border-radius: 6px; overflow-x: auto; }",
    "pre code { background: none; padding: 0; }",
    "blockquote { border-left: 4px solid #d1d9e0; padding: 0 16px; color: #656d76; margin: 0 0 16px 0; }",
    "table { border-collapse: collapse; width: 100%; margin: 16px 0; }",
    "th, td { border: 1px solid #d1d9e0; padding: 6px 13px; }",
    "th { background: #f6f8fa; font-weight: 600; }",
    "img { max-width: 100%; height: auto; }",
    "a { color: #0969da; text-decoration: none; }",
    "hr { border: none; border-top: 1px solid #d1d9e0; margin: 24px 0; }",
    "ul, ol { padding-left: 2em; }",
    "li { margin: 0.25em 0; }",
    ".wf-md-blocked-image { display: inline-block; padding: 4px 10px; margin: 2px 0; border: 1px dashed #8c959f; border-radius: 6px; background: #f6f8fa; color: #57606a; font-size: 0.9em; line-height: 1.4; }",
].join("\n");

function buildCsp(allowRemoteImages: boolean): string {
    const imgSrc = allowRemoteImages ? "data: https: http:" : "data:";
    return [
        "default-src 'none'",
        `img-src ${imgSrc}`,
        "style-src 'unsafe-inline'",
        "script-src 'none'",
        "base-uri 'none'",
        "object-src 'none'",
        "form-action 'none'",
        "connect-src 'none'",
        "frame-src 'none'",
        "font-src 'none'",
        "media-src 'none'",
    ].join("; ");
}

export async function renderMarkdownOffline(
    markdown: string,
    options: RenderMarkdownOptions = {},
): Promise<RenderedMarkdownResult> {
    const maxInputBytes = options.maxInputBytes ?? DEFAULT_MAX_MARKDOWN_INPUT_BYTES;
    const inputBytes = Buffer.byteLength(markdown, "utf8");
    if (inputBytes > maxInputBytes) {
        throw new Error(`Markdown input size (${inputBytes} bytes) exceeds limit (${maxInputBytes} bytes)`);
    }

    const maxAstDepth = options.maxAstDepth ?? DEFAULT_MAX_MARKDOWN_AST_DEPTH;
    const allowRemoteImages = options.allowRemoteImages !== false;
    const resolveImage = options.resolveImage ?? ((ref: MarkdownImageRef) => defaultResolveImage(ref, allowRemoteImages));

    const [{ Marked }, parse5] = await Promise.all([loadMarked(), loadParse5()]);

    const originNonce = crypto.randomBytes(12).toString("hex");
    const markedInstance = new Marked({ gfm: true, breaks: false, async: false });
    markedInstance.use({
        renderer: {
            image(this: { parser: { parseInline: (tokens: unknown[], renderer: unknown) => string; textRenderer: unknown } }, token: {
                href?: string;
                title?: string | null;
                text?: string;
                tokens?: unknown[];
            }) {
                const altRaw = token.tokens
                    ? this.parser.parseInline(token.tokens, this.parser.textRenderer)
                    : (token.text ?? "");
                const hrefRaw = token.href ?? "";
                let out = `<img data-wf-md-origin="${originNonce}" src="${escapeAttrPreservingEntities(hrefRaw)}" alt="${escapeAttrPreservingEntities(altRaw)}"`;
                if (token.title) {
                    out += ` title="${escapeAttrPreservingEntities(token.title)}"`;
                }
                out += ">";
                return out;
            },
        },
    });

    const rawHtml = markedInstance.parse(markdown);
    const fragment = parse5.parseFragment(rawHtml);

    const stats: RenderedMarkdownStats = {
        totalImages: 0,
        inlinedImages: 0,
        keptImages: 0,
        blockedImages: 0,
        strippedHtmlTags: 0,
    };

    let imageCounter = 0;

    async function serializeNode(node: Parse5Node, parentTag: string | undefined, depth: number): Promise<string> {
        if (depth > maxAstDepth) {
            throw new Error(`Markdown document nesting depth exceeds limit (${maxAstDepth})`);
        }
        if (node.nodeName === "#text") {
            return escapeHtmlText(node.value ?? "");
        }
        if (node.nodeName === "#comment" || node.nodeName === "#documentType") {
            return "";
        }
        const tag = (node.tagName ?? node.nodeName ?? "").toLowerCase();
        if (!tag || tag.startsWith("#")) {
            return serializeChildren(node.childNodes, parentTag, depth + 1);
        }

        const attrs = node.attrs ?? [];

        if (tag === "input") {
            const typeAttr = findAttrValue(attrs, "type")?.toLowerCase();
            if (typeAttr === "checkbox" && parentTag === "li") {
                const isChecked = hasAttr(attrs, "checked");
                return isChecked ? `<input type="checkbox" disabled checked>` : `<input type="checkbox" disabled>`;
            }
            stats.strippedHtmlTags++;
            return "";
        }

        if (DROP_SUBTREE_TAGS.has(tag)) {
            stats.strippedHtmlTags++;
            return "";
        }

        if (tag === "img") {
            const originAttr = findAttrValue(attrs, "data-wf-md-origin");
            const source: MarkdownImageSource = originAttr === originNonce ? "markdown" : "html";
            const rawSrc = (findAttrValue(attrs, "src") ?? "").trim();
            const alt = findAttrValue(attrs, "alt") ?? "";
            const titleAttr = findAttrValue(attrs, "title");
            const origWidth = findAttrValue(attrs, "width");
            const origHeight = findAttrValue(attrs, "height");

            const ref: MarkdownImageRef = {
                rawSrc,
                alt,
                ...(titleAttr ? { title: titleAttr } : {}),
                source,
                index: imageCounter++,
            };
            stats.totalImages++;

            const resolution = await resolveImage(ref);

            if (resolution.kind === "inline") {
                if (isSafeInlineDataUri(resolution.dataUri)) {
                    stats.inlinedImages++;
                    return buildImgTag({
                        src: resolution.dataUri.trim(),
                        alt: resolution.alt ?? alt,
                        title: resolution.title ?? titleAttr,
                        width: resolution.width ?? origWidth,
                        height: resolution.height ?? origHeight,
                    });
                }
                stats.blockedImages++;
                return buildBlockedImageSpan("invalid_inline_data_uri", undefined, resolution.alt ?? alt);
            }

            if (resolution.kind === "keep") {
                const candidate = (resolution.src ?? "").trim();
                const allowed = isSafeKeptDataImageUri(candidate) || (allowRemoteImages && isSafeHttpUrl(candidate));
                if (allowed) {
                    stats.keptImages++;
                    return buildImgTag({
                        src: candidate,
                        alt: resolution.alt ?? alt,
                        title: resolution.title ?? titleAttr,
                        width: resolution.width ?? origWidth,
                        height: resolution.height ?? origHeight,
                    });
                }
                const downgradeReason = isSafeHttpUrl(candidate) && !allowRemoteImages
                    ? "remote_image_disabled"
                    : "disallowed_image_src";
                stats.blockedImages++;
                return buildBlockedImageSpan(downgradeReason, undefined, resolution.alt ?? alt);
            }

            stats.blockedImages++;
            return buildBlockedImageSpan(resolution.reasonCode, resolution.placeholderText, resolution.alt ?? alt);
        }

        if (!ALLOWED_STATIC_TAGS.has(tag)) {
            stats.strippedHtmlTags++;
            return serializeChildren(node.childNodes, parentTag, depth + 1);
        }

        const outAttrs: string[] = [];
        if (tag === "a") {
            const href = sanitizeAnchorHref(findAttrValue(attrs, "href"));
            if (href) {
                outAttrs.push(`href="${escapeHtmlAttr(href)}"`);
                outAttrs.push(`rel="noopener noreferrer"`);
            }
            const title = findAttrValue(attrs, "title");
            if (title) outAttrs.push(`title="${escapeHtmlAttr(title)}"`);
        } else if (tag === "code" || tag === "pre") {
            const classAttr = findAttrValue(attrs, "class") ?? "";
            const langTokens = classAttr.split(/\s+/).filter((token) => /^language-[a-z0-9_+-]{1,40}$/i.test(token));
            if (langTokens.length > 0) {
                outAttrs.push(`class="${escapeHtmlAttr(langTokens.join(" "))}"`);
            }
        } else if (tag === "th" || tag === "td") {
            const align = extractSafeAlign(attrs);
            if (align) outAttrs.push(`align="${align}"`);
            const colspan = findAttrValue(attrs, "colspan")?.trim();
            if (colspan && /^\d{1,3}$/.test(colspan) && Number(colspan) >= 1 && Number(colspan) <= 100) {
                outAttrs.push(`colspan="${colspan}"`);
            }
            const rowspan = findAttrValue(attrs, "rowspan")?.trim();
            if (rowspan && /^\d{1,3}$/.test(rowspan) && Number(rowspan) >= 1 && Number(rowspan) <= 100) {
                outAttrs.push(`rowspan="${rowspan}"`);
            }
        } else if (tag === "ol") {
            const start = findAttrValue(attrs, "start")?.trim();
            if (start && /^-?\d{1,6}$/.test(start)) {
                outAttrs.push(`start="${start}"`);
            }
        } else if (tag === "details") {
            if (hasAttr(attrs, "open")) {
                outAttrs.push("open");
            }
        } else if (tag === "li") {
            const classAttr = findAttrValue(attrs, "class") ?? "";
            if (classAttr.split(/\s+/).includes("task-list-item")) {
                outAttrs.push(`class="task-list-item"`);
            }
        } else if (tag === "abbr" || tag === "span" || tag === "div") {
            const title = findAttrValue(attrs, "title");
            if (title) outAttrs.push(`title="${escapeHtmlAttr(title)}"`);
        }

        const openTag = outAttrs.length > 0 ? `<${tag} ${outAttrs.join(" ")}>` : `<${tag}>`;
        if (VOID_TAGS.has(tag)) {
            return openTag;
        }
        const inner = await serializeChildren(node.childNodes, tag, depth + 1);
        return `${openTag}${inner}</${tag}>`;
    }

    async function serializeChildren(
        children: Parse5Node[] | undefined,
        parentTag: string | undefined,
        depth: number,
    ): Promise<string> {
        if (!children || children.length === 0) return "";
        const parts: string[] = [];
        for (const child of children) {
            parts.push(await serializeNode(child, parentTag, depth));
        }
        return parts.join("");
    }

    const htmlBody = await serializeChildren(fragment.childNodes, undefined, 0);
    const csp = buildCsp(allowRemoteImages);
    const titleTag = options.title ? `<title>${escapeHtmlText(options.title)}</title>` : "";

    const htmlDocument = [
        "<!DOCTYPE html>",
        "<html>",
        "<head>",
        '<meta charset="utf-8">',
        `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}">`,
        '<meta name="referrer" content="no-referrer">',
        titleTag,
        "<style>",
        OFFLINE_MARKDOWN_CSS,
        "</style>",
        "</head>",
        "<body>",
        `<div id="content">${htmlBody}</div>`,
        "</body>",
        "</html>",
    ].filter(Boolean).join("\n");

    return {
        htmlBody,
        htmlDocument,
        stats,
    };
}
