import type { Page } from "playwright";
import { remainingRequestMs, throwIfRequestExpired } from "./request-context.js";

export interface ShadowDomCaptureOptions {
    maxDepth?: number;
    maxNodes?: number;
    maxShadowChars?: number;
}

export interface ShadowDomCaptureResult {
    html: string;
    shadowFlattened: boolean;
    shadowRootCount: number;
    shadowTextChars: number;
}

export interface PrimaryIframeDescriptor {
    name?: string;
    id?: string;
}

export interface PrimaryIframeDetectionResult {
    names: string[];
    frames: PrimaryIframeDescriptor[];
    documentVersion: number;
    mainVisibleTextLength: number;
}

/**
 * 严格判定页面是否依赖主内容 iframe（例如网易云音乐外框）：
 * 仅当主文档自身可见正文极少（< 300 字符）且存在大面积可见同源/可访问主 iframe 时才返回，
 * 彻底规避 B 站 0x0 隐藏 iframe、广告/追踪 iframe 触发 8~16s 空转及误吞主文档的问题。
 */
export async function detectPrimaryContentIframes(page: Page): Promise<PrimaryIframeDetectionResult> {
    return page.evaluate(() => {
        const docVersion = performance.timeOrigin;
        const body = document.body;
        if (!body) {
            return { names: [], frames: [], documentVersion: docVersion, mainVisibleTextLength: 0 };
        }

        // 统计主文档主体可见文本长度（排除顶层站点导航/页脚，跳过嵌套 chrome 重复扣减与 article/main 内部 header/footer）
        const bodyText = (body.innerText || "").replace(/\s+/g, " ").trim();
        let nonMainTextLen = 0;
        const chromeSelectors = "header, nav, footer, [role='banner'], [role='navigation'], [role='contentinfo']";
        try {
            for (const el of Array.from(document.querySelectorAll(chromeSelectors))) {
                if (el.parentElement?.closest(chromeSelectors)) continue;
                const tag = el.tagName.toUpperCase();
                if ((tag === "HEADER" || tag === "FOOTER") && el.closest("main, article")) continue;
                nonMainTextLen += ((el as HTMLElement).innerText || "").replace(/\s+/g, " ").trim().length;
            }
        } catch { /* ignore */ }
        const mainVisibleTextLength = Math.max(0, bodyText.length - nonMainTextLen);

        // 主文档本身已有实质正文时，绝不让辅助/广告/隐藏 iframe 劫持主文档
        if (mainVisibleTextLength >= 300) {
            return { names: [], frames: [], documentVersion: docVersion, mainVisibleTextLength };
        }

        const adPattern = /(?:doubleclick|googlesyndication|googleads|adservice|amazon-adsystem|pos\.baidu\.com|cpro\.baidu\.com|cm\.bilibili\.com|about:blank)/i;
        const names: string[] = [];
        const frames: Array<{ name?: string; id?: string }> = [];
        const seen = new Set<string>();
        for (const el of Array.from(document.querySelectorAll("iframe"))) {
            const iframe = el as HTMLIFrameElement;
            const frameName = (iframe.name || "").trim();
            const frameId = (iframe.id || "").trim();
            const ident = frameName || frameId;
            if (!ident || seen.has(ident)) continue;
            const src = iframe.getAttribute("src") || "";
            if (src && adPattern.test(src)) continue;
            const style = window.getComputedStyle(iframe);
            if (style.display === "none" || style.visibility === "hidden" || Number.parseFloat(style.opacity || "1") <= 0.01) {
                continue;
            }
            const rect = iframe.getBoundingClientRect();
            if (rect.width < 300 || rect.height < 200) continue;
            seen.add(ident);
            names.push(ident);
            frames.push({
                ...(frameName ? { name: frameName } : {}),
                ...(frameId ? { id: frameId } : {}),
            });
        }

        return { names, frames, documentVersion: docVersion, mainVisibleTextLength };
    });
}

/**
 * 轻量触发 B 站视频页 `<bili-comments>` 懒加载（仅在非借用页面上执行）：
 * B 站新版评论区在首屏下方，滚动进入视口后才会请求评论接口并填充开放 Shadow DOM。
 * 若尚未渲染出评论线程，则轻量滚动至评论宿主处短暂等待后自动恢复原始滚动位置，严格受请求总期限约束。
 */
export async function primeBilibiliCommentsIfNeeded(
    page: Page,
    maxWaitMs = 2200,
): Promise<{ loaded: boolean; scrolled: boolean }> {
    const url = page.url();
    if (!/bilibili\.com\/video\//i.test(url)) return { loaded: false, scrolled: false };
    throwIfRequestExpired();

    const alreadyLoaded = await page.evaluate(() => {
        const host = document.querySelector("bili-comments");
        if (!host || !host.shadowRoot) return { hasHost: Boolean(host), threads: 0, scrollY: window.scrollY };
        const threads = host.shadowRoot.querySelectorAll("bili-comment-thread-renderer").length;
        return { hasHost: true, threads, scrollY: window.scrollY };
    }).catch(() => ({ hasHost: false, threads: 0, scrollY: 0 }));

    if (!alreadyLoaded || !alreadyLoaded.hasHost || alreadyLoaded.threads > 0) {
        return { loaded: Boolean(alreadyLoaded?.threads && alreadyLoaded.threads > 0), scrolled: false };
    }

    const budget = Math.min(maxWaitMs, remainingRequestMs(maxWaitMs));
    if (budget < 300) {
        return { loaded: false, scrolled: false };
    }

    const originalY = alreadyLoaded.scrollY;
    await page.evaluate(() => {
        const host = document.querySelector("bili-comments") || document.querySelector("#commentapp");
        if (host) {
            host.scrollIntoView({ behavior: "instant" as ScrollBehavior, block: "start" });
        } else {
            window.scrollBy(0, 900);
        }
    }).catch(() => undefined);

    const deadline = Date.now() + budget;
    let loaded = false;
    while (Date.now() < deadline) {
        throwIfRequestExpired();
        const count = await page.evaluate(() => {
            const host = document.querySelector("bili-comments");
            if (!host?.shadowRoot) return 0;
            return host.shadowRoot.querySelectorAll("bili-comment-thread-renderer").length;
        }).catch(() => 0);
        if (count > 0) {
            loaded = true;
            const settle = Math.min(250, Math.max(0, deadline - Date.now()), remainingRequestMs(250));
            if (settle > 0) await page.waitForTimeout(settle).catch(() => undefined);
            break;
        }
        const pause = Math.min(180, Math.max(0, deadline - Date.now()), remainingRequestMs(180));
        if (pause <= 0) break;
        await page.waitForTimeout(pause).catch(() => undefined);
    }

    await page.evaluate((y: number) => {
        window.scrollTo({ top: y, behavior: "instant" as ScrollBehavior });
    }, originalY).catch(() => undefined);

    return { loaded, scrolled: true };
}

/**
 * 通用只读开放 Shadow DOM 展平捕获：
 * - 若页面无包含实质文本的开放 ShadowRoot，直接走原生 `page.content()`（零额外开销）；
 * - 若存在包含实质文本的开放 ShadowRoot（如 B 站 `<bili-comments>`、Reddit `<shreddit-*>`、YouTube/Lit 等），
 *   在浏览器端严格只读地将开放 Shadow DOM 子树序列化为干净语义 HTML：
 *   1. 对存在 shadowRoot 的宿主仅遍历 shadowRoot.childNodes，由 `<slot>` 统一展开 assignedNodes，杜绝 Light DOM 与 slot 双重输出；
 *   2. 顶层宿主列表祖先去重 + WeakSet 防重入，单个巨文本严格按 maxShadowChars 剩余额度硬截断；
 *   3. 默认 maxDepth=28 且不对纯 TEXT_NODE 拦断，确保 B 站 14~16 层嵌套二级回复完整保留；
 *   4. 使用最后一次 `</body>` 索引拼接，彻底杜绝 String.replace 的 `$` 模板注入与 `<script>` 内字面 `</body>` 误命中。
 *
 * 注意：evaluate 内部禁止使用具名函数/具名箭头函数声明，防止 tsx/esbuild keepNames 注入 `__name` 引发浏览器 ReferenceError。
 */
export async function capturePageHtmlWithShadowDom(
    page: Page,
    options?: ShadowDomCaptureOptions,
): Promise<ShadowDomCaptureResult> {
    const maxDepth = options?.maxDepth ?? 28;
    const maxNodes = options?.maxNodes ?? 16000;
    const maxShadowChars = options?.maxShadowChars ?? 600_000;

    const shadowResult = await page.evaluate((limits: { maxDepth: number; maxNodes: number; maxShadowChars: number }) => {
        const skipTags = new Set([
            "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "PATH",
            "LINK", "META", "IFRAME", "CANVAS", "VIDEO", "AUDIO", "SOURCE",
            "INPUT", "TEXTAREA", "SELECT", "OPTION",
        ]);
        const blockTags = new Set([
            "ARTICLE", "SECTION", "DIV", "P", "H1", "H2", "H3", "H4", "H5", "H6",
            "UL", "OL", "LI", "BLOCKQUOTE", "PRE", "TABLE", "TR", "TD", "TH", "BR", "HR",
        ]);
        const state = {
            nodes: 0,
            chars: 0,
            textChars: 0,
            shadowRoots: 0,
        };
        const visited = new WeakSet<Node>();

        const ops = {
            escapeHtml(str: string): string {
                return str
                    .replace(/&/g, "&amp;")
                    .replace(/</g, "&lt;")
                    .replace(/>/g, "&gt;")
                    .replace(/"/g, "&quot;");
            },
            isSelfHidden(el: Element): boolean {
                if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") return true;
                try {
                    const st = window.getComputedStyle(el);
                    if (st.display === "none" || st.visibility === "hidden") return true;
                } catch { /* ignore */ }
                return false;
            },
            isHidden(el: Element): boolean {
                let cur: Element | null = el;
                let guard = 0;
                while (cur && guard < 64) {
                    guard++;
                    if (ops.isSelfHidden(cur)) return true;
                    if (cur.parentElement) {
                        cur = cur.parentElement;
                    } else {
                        const root: Node | null = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
                        const host: Element | null = root && "host" in root ? ((root as ShadowRoot).host ?? null) : null;
                        cur = host && host.nodeType === Node.ELEMENT_NODE ? host : null;
                    }
                }
                return false;
            },
            serializeNode(node: Node, depth: number): string {
                if (state.nodes >= limits.maxNodes || state.chars >= limits.maxShadowChars) {
                    return "";
                }
                if (visited.has(node)) return "";
                visited.add(node);

                // 纯文本节点不受 maxDepth 拦断，且严格按剩余字符预算硬截断，防止单巨文本突破上限
                if (node.nodeType === Node.TEXT_NODE) {
                    const raw = (node.textContent || "").replace(/\s+/g, " ");
                    const trimmed = raw.trim();
                    if (!trimmed) return "";
                    const remaining = limits.maxShadowChars - state.chars;
                    if (remaining <= 0) return "";
                    state.nodes++;
                    let escaped = ops.escapeHtml(raw);
                    if (escaped.length > remaining) {
                        escaped = escaped.slice(0, remaining);
                    }
                    state.chars += escaped.length;
                    state.textChars += Math.min(trimmed.length, escaped.length);
                    return escaped;
                }

                if (node.nodeType !== Node.ELEMENT_NODE || depth > limits.maxDepth) return "";
                const el = node as Element;
                const tag = el.tagName.toUpperCase();
                if (skipTags.has(tag)) return "";
                if (ops.isHidden(el)) return "";

                state.nodes++;
                let inner = "";

                if (tag === "SLOT") {
                    const assigned = typeof (el as HTMLSlotElement).assignedNodes === "function"
                        ? (el as HTMLSlotElement).assignedNodes({ flatten: true })
                        : [];
                    const isLightDomSlotted = assigned.length > 0;
                    const slotSources = isLightDomSlotted ? assigned : Array.from(el.childNodes);
                    for (const an of slotSources) {
                        const part = ops.serializeNode(an, depth + 1);
                        if (part) {
                            const fromDocLightDom = isLightDomSlotted
                                && typeof (an as Node).getRootNode === "function"
                                && (an as Node).getRootNode() === document;
                            if (fromDocLightDom) {
                                const isBlock = an.nodeType === Node.ELEMENT_NODE && blockTags.has((an as Element).tagName.toUpperCase());
                                inner += isBlock
                                    ? `<div data-wf-slotted="true">${part}</div>\n`
                                    : `<span data-wf-slotted="true">${part}</span>`;
                                state.chars += 34;
                            } else {
                                inner += part;
                            }
                        }
                        if (state.chars >= limits.maxShadowChars || state.nodes >= limits.maxNodes) break;
                    }
                } else if (el.shadowRoot) {
                    // 有 shadowRoot 时仅遍历 shadowRoot.childNodes；投射进来的 Light DOM 由 shadow 内的 <slot> 展开，绝不重复遍历 el.childNodes
                    state.shadowRoots++;
                    for (const child of Array.from(el.shadowRoot.childNodes)) {
                        inner += ops.serializeNode(child, depth + 1);
                        if (state.chars >= limits.maxShadowChars || state.nodes >= limits.maxNodes) break;
                    }
                } else {
                    for (const child of Array.from(el.childNodes)) {
                        inner += ops.serializeNode(child, depth + 1);
                        if (state.chars >= limits.maxShadowChars || state.nodes >= limits.maxNodes) break;
                    }
                }

                if (tag === "BR") return "<br>";
                if (tag === "IMG") {
                    const alt = (el.getAttribute("alt") || "").trim();
                    if (!alt) return "";
                    const remaining = limits.maxShadowChars - state.chars;
                    if (remaining <= 0) return "";
                    let txt = ops.escapeHtml(alt);
                    if (txt.length > remaining) txt = txt.slice(0, remaining);
                    state.chars += txt.length;
                    state.textChars += Math.min(alt.length, txt.length);
                    return `<span>${txt}</span>`;
                }
                if (!inner.trim()) return "";

                if (tag === "A") {
                    const href = (el.getAttribute("href") || "").trim();
                    if (href && !/^javascript:/i.test(href) && href.length <= 500) {
                        const out = `<a href="${ops.escapeHtml(href)}">${inner}</a>`;
                        state.chars += 16 + href.length;
                        return out;
                    }
                    return `<span>${inner}</span>`;
                }

                const lowerTag = tag.toLowerCase();
                if (lowerTag === "bili-comment-thread-renderer") {
                    return `<div data-shadow-component="bili-comment-thread">${inner}</div>\n`;
                }
                if (lowerTag === "bili-comment-renderer") {
                    return `<div data-shadow-component="bili-comment">${inner}</div>\n`;
                }
                if (lowerTag === "bili-comment-reply-renderer") {
                    return `<blockquote data-shadow-component="bili-reply">${inner}</blockquote>\n`;
                }
                if (lowerTag === "bili-rich-text") {
                    return `<p data-shadow-component="bili-rich-text">${inner}</p>\n`;
                }
                if (lowerTag === "bili-comment-user-info" || lowerTag === "bili-comment-action-buttons-renderer") {
                    return `<div data-shadow-component="${lowerTag}">${inner}</div>\n`;
                }

                if (blockTags.has(tag)) {
                    const outTag = lowerTag === "h1" ? "h3" : lowerTag;
                    return `<${outTag}>${inner}</${outTag}>\n`;
                }
                if (lowerTag.includes("-")) {
                    return `<div data-shadow-component="${lowerTag}">${inner}</div>\n`;
                }
                return `${inner} `;
            },
        };

        // 仅收集顶层开放 shadowRoot 宿主，严格跳过已被更外层已收集宿主包含的嵌套子宿主
        const hosts: Element[] = [];
        const all = document.body ? Array.from(document.body.querySelectorAll("*")) : [];
        for (const el of all) {
            if (!el.shadowRoot) continue;
            if (ops.isHidden(el)) continue;
            const tagLower = el.tagName.toLowerCase();
            if (tagLower.includes("player") || tagLower.includes("video-control")) continue;
            if (hosts.some((ancestor) => ancestor.contains(el))) continue;
            hosts.push(el);
        }

        if (hosts.length === 0) {
            return { sections: [] as Array<{ host: string; html: string }>, shadowRoots: 0, textChars: 0 };
        }

        const sections: Array<{ host: string; html: string }> = [];
        for (const host of hosts) {
            if (state.chars >= limits.maxShadowChars || state.nodes >= limits.maxNodes) break;
            const beforeText = state.textChars;
            const serialized = ops.serializeNode(host, 0).trim();
            const addedText = state.textChars - beforeText;
            if (serialized && addedText >= 10) {
                sections.push({
                    host: host.tagName.toLowerCase(),
                    html: serialized,
                });
            }
        }

        return {
            sections,
            shadowRoots: state.shadowRoots,
            textChars: state.textChars,
        };
    }, { maxDepth, maxNodes, maxShadowChars }).catch((err) => {
        console.error(`[web-fetcher] Shadow DOM 只读采样回退原生 HTML: ${err instanceof Error ? err.message : String(err)}`);
        return {
            sections: [] as Array<{ host: string; html: string }>,
            shadowRoots: 0,
            textChars: 0,
        };
    });

    const baseHtml = await page.content();
    if (!shadowResult || !Array.isArray(shadowResult.sections) || !shadowResult.sections.length || (shadowResult.textChars ?? 0) < 10) {
        return {
            html: baseHtml,
            shadowFlattened: false,
            shadowRootCount: shadowResult?.shadowRoots ?? 0,
            shadowTextChars: 0,
        };
    }

    const injectedBlocks = shadowResult.sections.map(sec =>
        `<section data-web-fetcher-shadow-flattened="true" data-shadow-host="${sec.host}">${sec.html}</section>`
    ).join("\n");
    const wrapper = `\n<div id="__web_fetcher_shadow_flattened__" data-shadow-flattened="true">\n${injectedBlocks}\n</div>\n`;

    // 使用最后一个 </body> 的索引直接拼接，彻底杜绝 String.replace 的 $ 替换语法注入与 <script> 内字面 </body> 误命中
    const bodyCloseIdx = baseHtml.toLowerCase().lastIndexOf("</body>");
    const html = bodyCloseIdx >= 0
        ? `${baseHtml.slice(0, bodyCloseIdx)}${wrapper}${baseHtml.slice(bodyCloseIdx)}`
        : `${baseHtml}${wrapper}`;

    return {
        html,
        shadowFlattened: true,
        shadowRootCount: shadowResult.shadowRoots,
        shadowTextChars: shadowResult.textChars,
    };
}
