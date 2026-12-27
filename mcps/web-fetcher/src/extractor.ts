import { createRequire } from "node:module";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import {
    CHARACTER_LIMIT,
    OUTPUT_MODE_LIMITS,
    OUTPUT_MODE_LINES,
    FOOTER_GARBAGE_PATTERNS,
    SPA_LAZY_LOAD_DOMAINS,
    SPA_SKELETON_KEYWORDS,
    SPA_SKELETON_THRESHOLD,
    HUMAN_VERIFICATION_KEYWORDS,
    HUMAN_VERIFICATION_THRESHOLD,
} from "./constants.js";
import { extractXMarkdown, hasEmptyStatusTweetShell, isXUrl } from "./x-extractor.js";

export type OutputMode = "full" | "compact" | "minimal" | "headings";

const requireForExtractor = createRequire(import.meta.url);
let jsdomModule: typeof import("jsdom") | undefined;
let jsdomLoading: Promise<void> | undefined;

export function prepareContentExtraction(): Promise<void> {
    if (jsdomModule) return Promise.resolve();
    jsdomLoading ??= import("jsdom").then(module => {
        jsdomModule = module;
    }, error => {
        jsdomLoading = undefined;
        throw error;
    });
    return jsdomLoading;
}

// ===== SPA 空壳检测 =====

/**
 * 检测提取的内容是否为 SPA 空壳（页面未完成加载的空白/框架内容）
 * 返回提示语（如果检测到问题），或 null（内容正常）
 */
export function detectSPAIssue(content: string, url: string): string | null {
    // 计算有效文本长度（去除 markdown 标记和空白）
    const plainText = content.replace(/[#*\-_\[\]()>|`\n\r]/g, '').trim();
    if (plainText.length >= SPA_SKELETON_THRESHOLD) return null;

    // 检查是否包含 SPA 空壳关键词
    const hasSkeletonKeyword = SPA_SKELETON_KEYWORDS.some(kw =>
        content.includes(kw)
    );

    // 检查是否是已知 SPA 站点
    const isSPASite = SPA_LAZY_LOAD_DOMAINS.some(domain =>
        url.includes(domain)
    );

    if (hasSkeletonKeyword || (isSPASite && plainText.length < SPA_SKELETON_THRESHOLD)) {
        const domainHint = isSPASite ? '（已知 SPA 站点）' : '';
        return `\n\n⚠️ 检测到页面内容极少${domainHint}，可能是 SPA 懒加载未完成。建议：\n` +
            `  1. 添加 scrollCount=2~3 参数触发懒加载\n` +
            `  2. 或添加 waitFor="<内容区CSS选择器>" 等待特定元素出现`;
    }

    return null;
}

/**
 * 检测内容是否存在编码乱码（锟斤拷特征）
 * 返回 true 表示检测到严重乱码
 */
export function detectEncodingIssue(content: string): boolean {
    // "锟斤拷" 是 GBK→UTF-8 错误转换的典型产物
    const mojibakeCount = (content.match(/锟斤拷/g) || []).length;
    return mojibakeCount >= 3; // 3 次以上基本确定是编码问题
}

// ===== 人机验证/拦截检测 (v6.0 UAV) =====

/**
 * 检测页面是否被人机验证或拦截机制阻挡
 * 覆盖：验证码、Cloudflare 盾、reCAPTCHA、hCaptcha、年龄验证、
 *       访问拒绝、地区限制、DDoS 防护、登录墙等
 * 
 * 判断条件：内容极少（< 500字） + 包含人机验证关键词
 * 
 * @returns 如果检测到拦截，返回匹配到的关键词；否则返回 null
 */
export function detectHumanVerification(content: string, url: string): string | null {
    const plainText = content.replace(/[#*\-_\[\]()\>|`\n\r]/g, '').trim();

    if (plainText.length < HUMAN_VERIFICATION_THRESHOLD) {
        const lowerText = plainText.toLowerCase();
        for (const kw of HUMAN_VERIFICATION_KEYWORDS) {
            if (lowerText.includes(kw.toLowerCase())) {
                return kw;
            }
        }
    }
    return null;
}

// 初始化 Turndown（HTML → Markdown）
const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
});

// 移除不需要的元素
turndown.remove(["script", "style", "nav", "footer", "iframe", "noscript"]);

// ======== 广告/追踪域名黑名单 ========
const AD_TRACKING_DOMAINS = [
    "cm.bilibili.com",
    "ad.bilibili.com",
    "t.bilibili.com/ajax",
    "cm.zhihu.com",
    "sugar.zhihu.com",
    "googleads.g.doubleclick.net",
    "pagead2.googlesyndication.com",
    "ad.doubleclick.net",
    "analytics.google.com",
    "www.googletagmanager.com",
    "ads.twitter.com",
    "syndication.twitter.com",
];

// ======== 平台专用 CSS 选择器配置 ========
interface PlatformSectionConfig {
    heading?: string;
    selectors: string[];
    maxItems?: number;
    mode?: "markdown" | "bilibili-recommend";
}

interface PlatformConfig {
    /** URL 匹配规则 */
    match: (url: string) => boolean;
    /** 优先提取的内容区域选择器（按优先级排序） */
    contentSelectors: string[];
    /** 可选分段提取配置（按段落标题有序输出，适合视频页/社交页） */
    sections?: PlatformSectionConfig[];
    /** 额外需要移除的噪音元素选择器 */
    removeSelectors: string[];
    /** 平台允许的最小有效字符数（短推文/短笔记可低于默认 100） */
    minContentLength?: number;
    /** 图文卡片/视频流平台允许较多封面/头像图片 URL（剥离图片 URL 后仍须满足有效文本下限） */
    allowHighMediaUrlDensity?: boolean;
}

const PLATFORM_CONFIGS: PlatformConfig[] = [
    // B站 视频页（支持新版开放 Shadow DOM 评论区、分P/合集、简介与推荐视频）
    {
        match: (url) => /bilibili\.com\/video\//.test(url),
        allowHighMediaUrlDensity: true,
        contentSelectors: [
            "#viewbox_report",
            ".up-info-container",
            "#v_desc",
            ".video-desc-container",
            ".video-desc",
            ".tag-panel",
            ".video-tag-container",
            "#multi_page",
            ".multi-page-v1",
            ".video-pod",
            ".base-video-sections-v1",
            'section[data-shadow-host="bili-comments"]',
            "#comment",
            ".bb-comment",
        ],
        sections: [
            {
                selectors: [
                    "#viewbox_report",
                    ".up-info-container",
                    "#v_desc",
                    ".video-desc-container",
                    ".video-desc",
                    ".video-info-detail",
                    ".tag-panel",
                    ".video-tag-container",
                ],
            },
            {
                heading: "分P / 合集列表",
                selectors: [
                    "#multi_page",
                    ".multi-page-v1",
                    ".video-pod",
                    ".base-video-sections-v1",
                ],
            },
            {
                heading: "相关推荐视频",
                selectors: [
                    ".next-play",
                    ".recommend-list-v1",
                    ".rec-list",
                ],
                maxItems: 25,
                mode: "bilibili-recommend",
            },
            {
                heading: "评论区",
                selectors: [
                    'section[data-shadow-host="bili-comments"]',
                    "#comment",
                    ".bb-comment",
                ],
            },
        ],
        removeSelectors: [
            ".ad-report",
            ".bili-ad-card",
            ".video-card-ad-small",
            '[class^="ad-"]',
            '[class*=" ad-"]',
            ".bili-header",
            ".bili-footer",
            "#biliMainFooter",
            ".pop-live-small-mode",
            ".bili-mini-mask",
            ".bpx-player-container",
            ".slide-ad-exp",
            ".activity-banner",
            ".eva-banner",
            ".banner-card",
            ".floor-single-card",
            ".bili-header__banner",
            ".right-bottom-banner",
            ".vcd",
            ".login-tip",
        ],
    },
    // B站 首页/分区
    {
        match: (url) => /bilibili\.com\/?($|\?|#)/.test(url) || /bilibili\.com\/v\//.test(url),
        allowHighMediaUrlDensity: true,
        contentSelectors: [
            ".recommended-container",
            ".feed-card",
            ".bili-video-card",
            ".video-list",
        ],
        removeSelectors: [
            ".ad-report",
            ".bili-ad-card",
            ".video-card-ad-small",
            '[class^="ad-"]',
            '[class*=" ad-"]',
            ".bili-header",
            ".bili-footer",
            "#biliMainFooter",
            ".slide-ad-exp",
            ".activity-banner",
            ".eva-banner",
            ".banner-card",
            ".floor-single-card",
            ".bili-header__banner",
        ],
    },
    // 知乎 专栏文章
    {
        match: (url) => /zhuanlan\.zhihu\.com\/p\//i.test(url),
        contentSelectors: [
            ".Post-Header",
            ".Post-RichTextContainer",
            ".Comments-container",
        ],
        removeSelectors: [
            ".ColumnPageHeader",
            ".Recommendations-Main",
            ".AdblockBanner",
            ".Post-SideActions",
        ],
    },
    // 知乎 问题/回答页
    {
        match: (url) => /zhihu\.com\/question\//.test(url),
        contentSelectors: [
            ".QuestionHeader",
            ".QuestionAnswer-content",
            ".ContentItem",
            ".RichContent",
            ".List-item",
        ],
        removeSelectors: [
            ".AppHeader",
            ".Pc-word",
            ".Sticky",
            ".AdblockBanner",
            '[class*="Ad"]',
            ".Recommendations-Main",
        ],
    },
    // 知乎 热榜
    {
        match: (url) => /zhihu\.com\/hot/.test(url),
        contentSelectors: [
            ".HotList-list",
            ".HotItem",
            ".HotItem-content",
        ],
        removeSelectors: [
            ".AppHeader",
            ".Pc-word",
            ".AdblockBanner",
            '[class*="Ad"]',
        ],
    },
    // 知乎 搜索/信息流
    {
        match: (url) => /zhihu\.com\/(search|follow|explore)/.test(url),
        contentSelectors: [
            ".SearchResult-Card",
            ".ContentItem",
            ".Feed",
            ".List-item",
        ],
        removeSelectors: [
            ".AppHeader",
            ".Pc-word",
            ".AdblockBanner",
        ],
    },
    // X / Twitter 推文与时间线
    {
        match: (url) => /(?:^|\/\/)(?:www\.)?(?:x|twitter)\.com\//i.test(url),
        minContentLength: 30,
        allowHighMediaUrlDensity: true,
        contentSelectors: [
            'article[data-testid="tweet"]',
            '[data-testid="primaryColumn"]',
            "main",
        ],
        removeSelectors: [
            '[data-testid="sidebarColumn"]',
            '[data-testid="BottomBar"]',
            '[data-testid="sheetDialog"]',
            '[data-testid="placementTracking"]',
            'nav[role="navigation"]',
            '[data-testid="DMDrawer"]',
        ],
    },
    // 小红书 笔记详情与发现流
    {
        match: (url) => /xiaohongshu\.com\//i.test(url),
        minContentLength: 30,
        allowHighMediaUrlDensity: true,
        contentSelectors: [
            "#detail-title",
            "#detail-desc",
            ".note-content",
            ".comments-container",
            "section.note-item",
            ".feeds-container",
        ],
        removeSelectors: [
            ".side-bar",
            ".header-container",
            ".login-container",
            ".mask-paper",
            ".interaction-container .buttons",
        ],
    },
    // 抖音 视频详情与信息流
    {
        match: (url) => /douyin\.com\//i.test(url),
        minContentLength: 30,
        allowHighMediaUrlDensity: true,
        contentSelectors: [
            '[data-e2e="detail-video-info"]',
            '[data-e2e="video-desc"]',
            '[data-e2e="comment-list"]',
            '[data-e2e="video-detail"]',
            '[data-e2e="feed-active-video"]',
            '[data-e2e="scroll-list"]',
            "main",
        ],
        removeSelectors: [
            '[data-e2e="douyin-navigation"]',
            ".login-guide-container",
            "xg-controls",
            ".xgplayer-controls",
            "video",
        ],
    },
    // YouTube 视频播放页
    {
        match: (url) => /youtube\.com\/watch/i.test(url),
        minContentLength: 40,
        contentSelectors: [
            "#above-the-fold",
            "ytd-watch-metadata",
            "#description-inner",
            "#comments",
            'section[data-shadow-host*="ytd"]',
        ],
        removeSelectors: [
            "#masthead-container",
            "ytd-player",
            "#movie_player",
            "ytd-merch-shelf-renderer",
            "ytd-ad-slot-renderer",
            ".ytp-chrome-bottom",
        ],
    },
];

// ======== 通用噪音移除选择器 ========
const UNIVERSAL_REMOVE_SELECTORS = [
    "script", "style", "noscript",
    "nav", ".nav", ".navbar", ".sidebar",
    ".ad", ".ads", ".advertisement",
    '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]',
    '[style*="display:none"]', '[style*="display: none"]',
    '[aria-hidden="true"]',
];

// 仅移除全站顶层页眉/页脚，保护文章或信息流卡片内部承载标题/作者的 .footer/.header（如小红书 .note-item > .footer > a.title）
const SITE_CHROME_EDGE_SELECTORS = ["header", "footer", ".header", ".footer"];
const CARD_OR_ARTICLE_ANCESTOR_SELECTOR = [
    "article",
    "section.note-item",
    ".note-item",
    ".feeds-container",
    ".feed-card",
    '[data-testid="tweet"]',
    ".bili-video-card",
    ".HotItem",
    ".ContentItem",
].join(", ");

// ======== 页脚垃圾特征 ========
const FOOTER_PATTERNS = [
    "营业执照", "ICP备案", "经营许可证", "不良信息举报",
    "公安备案", "增值电信", "京公网安备", "互联网药品信息",
    "网络文化经营许可证", "广播电视节目制作经营许可证",
];

/**
 * 预清洗 DOM — 在任何提取逻辑之前移除广告/追踪噪音
 */
function preCleanDOM(document: Document): void {
    // 1) 移除已知广告域名的 <a> 标签（含其父 wrapper）
    const allLinks = document.querySelectorAll("a[href]");
    for (const link of Array.from(allLinks)) {
        const href = (link as HTMLAnchorElement).href || "";
        // 检查是否命中广告域名
        const isAdLink = AD_TRACKING_DOMAINS.some((domain) => href.includes(domain));
        // 检查超长 href（>500字符通常是追踪 URL）
        const isSuperLongHref = href.length > 500;

        if (isAdLink || isSuperLongHref) {
            // 如果这个 <a> 的父元素只包含这一个子元素，整个父元素都移除
            const parent = link.parentElement;
            if (parent && parent.children.length === 1 && parent.tagName !== "BODY") {
                parent.remove();
            } else {
                link.remove();
            }
        }
    }

    // 2) 移除通用噪音元素
    for (const selector of UNIVERSAL_REMOVE_SELECTORS) {
        try {
            document.querySelectorAll(selector).forEach((el) => el.remove());
        } catch { /* 某些选择器可能在 JSDOM 中不支持 */ }
    }

    // 3) 移除顶层全站页眉/页脚，但不误删文章/卡片内部承载标题或作者的 .footer/.header
    for (const selector of SITE_CHROME_EDGE_SELECTORS) {
        try {
            document.querySelectorAll(selector).forEach((el) => {
                if (el.parentElement?.closest(CARD_OR_ARTICLE_ANCESTOR_SELECTOR)) return;
                el.remove();
            });
        } catch { /* 某些选择器可能在 JSDOM 中不支持 */ }
    }
}

/**
 * 检测提取结果是否是垃圾内容
 * 返回 true 表示内容质量差，应该尝试其他提取策略
 */
function isGarbageContent(
    markdown: string,
    minLength = 100,
    options?: { allowMediaUrls?: boolean },
): boolean {
    if (!markdown || markdown.trim().length < minLength) return true;

    const text = markdown.trim();

    // 1) 页脚垃圾检测
    const hasFooterJunk = FOOTER_PATTERNS.some((p) => text.includes(p));
    if (hasFooterJunk && text.length < 2000) return true;

    // 2) URL 密度检测 — 图文卡片/视频流平台先剥离 Markdown 图片与链接目标 URL，核验真实可读文本达标后再判密度，
    // 彻底避免 X 头像/配图、小红书封面图 CDN 链接误触发 40% URL 密度把整页推文/笔记退化成导航壳。
    if (options?.allowMediaUrls) {
        const visibleText = text
            .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
            .replace(/\[([^\]]*)\]\([^)]+\)/g, "$1")
            .replace(/https?:\/\/\S+/g, "")
            .replace(/[#*_`>|~\-\s]+/g, " ")
            .trim();
        if (visibleText.length < minLength) {
            console.error(`[web-fetcher] 垃圾检测: 剥离媒体URL后可见文本不足 (${visibleText.length} < ${minLength})`);
            return true;
        }
    } else {
        const urlMatches = text.match(/https?:\/\/\S{20,}/g) || [];
        const totalUrlChars = urlMatches.reduce((sum, u) => sum + u.length, 0);
        const urlDensity = totalUrlChars / text.length;
        if (urlDensity > 0.4) {
            console.error(`[web-fetcher] 垃圾检测: URL密度 ${(urlDensity * 100).toFixed(1)}% (${urlMatches.length} 个长URL)`);
            return true;
        }
    }

    // 3) Base64/追踪数据密度检测 — 仅检查剥离正规 http(s) URL 后的文本，保留对 data: URI 与纯乱码 Base64 的拦截
    const textWithoutHttpUrls = text.replace(/https?:\/\/[^\s)]+/g, " ");
    const base64Chunks = textWithoutHttpUrls.match(/[A-Za-z0-9+/=]{100,}/g) || [];
    const totalBase64Chars = base64Chunks.reduce((sum, c) => sum + c.length, 0);
    const base64BaseLen = Math.max(1, textWithoutHttpUrls.trim().length);
    if (totalBase64Chars > base64BaseLen * 0.3) {
        console.error(`[web-fetcher] 垃圾检测: base64密度 ${((totalBase64Chars / base64BaseLen) * 100).toFixed(1)}%`);
        return true;
    }

    return false;
}

/**
 * 尝试使用平台专用选择器提取内容
 */
function platformConsumesShadowHost(config: PlatformConfig, hostTag: string): boolean {
    const needle = `data-shadow-host="${hostTag}"`;
    if (config.contentSelectors.some((s) => s.includes(needle))) return true;
    if (config.sections?.some((sec) => sec.selectors.some((s) => s.includes(needle)))) return true;
    return false;
}

function extractByPlatformSelectors(
    document: Document,
    config: PlatformConfig,
    docTitle: string,
    shadowContainer: Element | null,
): { content: string; consumedShadow: boolean } | null {
    const detached: Array<{ element: Node; parent: Node; next: ChildNode | null }> = [];
    let reattachedShadow = false;
    let consumedShadow = false;
    try {
        // 若平台配置显式消费某个 Shadow DOM 展平宿主（如 B 站 bili-comments），
        // 临时挂回展平容器并清空原 Light DOM 宿主子节点，避免同一宿主的 <slot> 投影被平台选择器提取两遍。
        if (shadowContainer && document.body) {
            const shadowSections = Array.from(shadowContainer.querySelectorAll('section[data-web-fetcher-shadow-flattened="true"]'));
            const consumedHosts = shadowSections
                .map((sec) => (sec.getAttribute("data-shadow-host") || "").trim().toLowerCase())
                .filter((host) => host && platformConsumesShadowHost(config, host));
            if (consumedHosts.length > 0) {
                consumedShadow = true;
                for (const hostTag of new Set(consumedHosts)) {
                    try {
                        for (const hostEl of Array.from(document.querySelectorAll(hostTag))) {
                            for (const child of Array.from(hostEl.childNodes)) {
                                detached.push({ element: child, parent: hostEl, next: child.nextSibling });
                                child.remove();
                            }
                        }
                    } catch { /* ignore invalid tag selector */ }
                }
                document.body.appendChild(shadowContainer);
                reattachedShadow = true;
            }
        }
        for (const selector of config.removeSelectors) {
            try {
                document.querySelectorAll(selector).forEach(element => {
                    if (!element.parentNode) return;
                    detached.push({ element, parent: element.parentNode, next: element.nextSibling });
                    element.remove();
                });
            } catch { /* 可能不支持的选择器 */ }
        }
        const extracted = extractPlatformContent(document, config, docTitle);
        if (!extracted) return null;
        return { content: extracted, consumedShadow };
    } finally {
        if (reattachedShadow && shadowContainer?.parentNode) {
            shadowContainer.remove();
        }
        for (let index = detached.length - 1; index >= 0; index--) {
            const { element, parent, next } = detached[index];
            parent.insertBefore(element, next);
        }
    }
}

function normalizeSlotCompareText(text: string): string {
    return text
        .replace(/[#*_`>~]/g, " ")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
}

function countLiteralOccurrences(haystack: string, needle: string): number {
    if (!haystack || !needle) return 0;
    let count = 0;
    let pos = 0;
    while (pos <= haystack.length - needle.length) {
        const idx = haystack.indexOf(needle, pos);
        if (idx === -1) break;
        count++;
        pos = idx + needle.length;
    }
    return count;
}

function getShadowHostTags(shadowContainer: Element): string[] {
    const tags = new Set<string>();
    for (const sec of Array.from(shadowContainer.querySelectorAll('section[data-web-fetcher-shadow-flattened="true"]'))) {
        const host = (sec.getAttribute("data-shadow-host") || "").trim().toLowerCase();
        if (host) tags.add(host);
    }
    return Array.from(tags);
}

/**
 * 在一般站点（Readability）或未显式消费 Shadow DOM 的平台提取之后，
 * 以原正文为先附加分离出来的 Shadow DOM 内容，并仅对「确实由 <slot> 分配自 Light DOM 且已在主正文中展示」的节点精确去重，
 * 绝不误删用户真实重复段落或 Shadow DOM 自身内容。
 */
function renderShadowSupplementaryMarkdown(
    shadowContainer: Element,
    primaryMarkdown: string,
    withoutHostMarkdown: string | null,
    articleHtmlFallback: string | null,
): string {
    const shadowClone = shadowContainer.cloneNode(true) as Element;
    const slottedNodes = Array.from(shadowClone.querySelectorAll('[data-wf-slotted="true"]'));

    if (slottedNodes.length > 0 && primaryMarkdown.trim().length > 0) {
        const primaryNorm = normalizeSlotCompareText(primaryMarkdown);
        const withoutNorm = withoutHostMarkdown !== null ? normalizeSlotCompareText(withoutHostMarkdown) : null;
        const canUseDelta = withoutNorm !== null && (withoutNorm.length > 0 || primaryNorm.length > 0);
        const articleHtmlNorm = articleHtmlFallback ? normalizeSlotCompareText(articleHtmlFallback.replace(/<[^>]+>/g, " ")) : "";

        const budgetByText = new Map<string, number>();
        for (const node of slottedNodes) {
            const slotNorm = normalizeSlotCompareText(node.textContent || "");
            if (!slotNorm) continue;
            if (!budgetByText.has(slotNorm)) {
                if (canUseDelta && withoutNorm !== null) {
                    const countWith = countLiteralOccurrences(primaryNorm, slotNorm);
                    const countWithout = countLiteralOccurrences(withoutNorm, slotNorm);
                    budgetByText.set(slotNorm, Math.max(0, countWith - countWithout));
                } else if (slotNorm.length >= 6 && countLiteralOccurrences(articleHtmlNorm, slotNorm) > 0) {
                    budgetByText.set(slotNorm, 1);
                } else {
                    budgetByText.set(slotNorm, 0);
                }
            }
            const remaining = budgetByText.get(slotNorm) ?? 0;
            if (remaining > 0) {
                budgetByText.set(slotNorm, remaining - 1);
                node.remove();
            }
        }
    }

    const md = turndown.turndown(shadowClone.innerHTML).trim();
    return md.length >= 5 ? md : "";
}

/**
 * 单趟线性 O(N) HTML 状态机预瘦身：
 * 在进入 JSDOM 解析前剥离 <script>/<style>/<noscript>/HTML 注释及纯装饰大 <svg>（>512 字符且不含 <text>/aria-label）。
 * 严格规避正则多遍扫描导致的“<script> 内字面 <style> 跨正文吞噬”、属性值内标签误匹配、
 * <pre>/<code>/<textarea>/<title> 代码示例误删及畸形未闭合标签引发的 O(N^2) 回溯。
 */
export function stripHeavyNonContentTags(html: string): string {
    if (!html || html.length < 256) return html;
    const len = html.length;
    const lower = html.toLowerCase();
    const out: string[] = [];
    const unclosedPreserved = new Set<string>();
    let i = 0;

    const findTagEnd = (start: number): number => {
        let j = start;
        let quote = 0;
        while (j < len) {
            const ch = html.charCodeAt(j);
            if (quote !== 0) {
                if (ch === quote) quote = 0;
            } else if (ch === 34 || ch === 39) { // " or '
                quote = ch;
            } else if (ch === 62) { // >
                return j;
            }
            j++;
        }
        return -1;
    };

    const findCloseTag = (tagName: string, from: number): number => {
        const needle = `</${tagName}`;
        let pos = from;
        while (pos < len) {
            const idx = lower.indexOf(needle, pos);
            if (idx === -1) return -1;
            let k = idx + needle.length;
            while (k < len && /\s/.test(lower[k])) k++;
            if (k < len && lower[k] === ">") {
                return k + 1;
            }
            pos = idx + needle.length;
        }
        return -1;
    };

    const isBoundary = (idx: number): boolean => {
        if (idx >= len) return true;
        const c = lower[idx];
        return c === ">" || c === "/" || /\s/.test(c);
    };

    while (i < len) {
        const lt = html.indexOf("<", i);
        if (lt === -1) {
            out.push(html.slice(i));
            break;
        }
        if (lt > i) {
            out.push(html.slice(i, lt));
        }

        // 1. HTML 注释 <!-- ... -->
        if (lower.startsWith("<!--", lt)) {
            const endComment = html.indexOf("-->", lt + 4);
            if (endComment === -1) {
                // 未闭合注释：原样保留并停止，杜绝 O(N^2) 扫描
                out.push(html.slice(lt));
                break;
            }
            i = endComment + 3;
            continue;
        }

        // 2. 完整原样保留的文本/代码容器（<textarea>/<title>/<pre>/<code>）
        let preservedTag: string | null = null;
        for (const t of ["textarea", "title", "pre", "code"]) {
            if (lower.startsWith(`<${t}`, lt) && isBoundary(lt + 1 + t.length)) {
                preservedTag = t;
                break;
            }
        }
        if (preservedTag) {
            const openEnd = findTagEnd(lt + 1 + preservedTag.length);
            if (openEnd === -1) {
                out.push(html.slice(lt));
                break;
            }
            if (unclosedPreserved.has(preservedTag)) {
                out.push(html.slice(lt, openEnd + 1));
                i = openEnd + 1;
                continue;
            }
            const closeAfter = findCloseTag(preservedTag, openEnd + 1);
            if (closeAfter === -1) {
                unclosedPreserved.add(preservedTag);
                out.push(html.slice(lt, openEnd + 1));
                i = openEnd + 1;
            } else {
                out.push(html.slice(lt, closeAfter));
                i = closeAfter;
            }
            continue;
        }

        // 3. 剥离 <script>/<style>/<noscript>
        let stripTag: string | null = null;
        for (const t of ["script", "style", "noscript"]) {
            if (lower.startsWith(`<${t}`, lt) && isBoundary(lt + 1 + t.length)) {
                stripTag = t;
                break;
            }
        }
        if (stripTag) {
            const openEnd = findTagEnd(lt + 1 + stripTag.length);
            if (openEnd === -1) {
                out.push(html.slice(lt));
                break;
            }
            if (html[openEnd - 1] === "/") {
                i = openEnd + 1;
                continue;
            }
            const closeAfter = findCloseTag(stripTag, openEnd + 1);
            if (closeAfter === -1) {
                // 未闭合标签不跨正文吞噬：原样保留剩余并停止
                out.push(html.slice(lt));
                break;
            }
            i = closeAfter;
            continue;
        }

        // 4. 嵌套感知 <svg>：仅剥离 >512 字符且不含 <text> / aria-label 的纯装饰矢量
        if (lower.startsWith("<svg", lt) && isBoundary(lt + 4)) {
            const openEnd = findTagEnd(lt + 4);
            if (openEnd === -1) {
                out.push(html.slice(lt));
                break;
            }
            if (html[openEnd - 1] === "/") {
                const chunk = html.slice(lt, openEnd + 1);
                if (chunk.length <= 512 || /aria-label\s*=/i.test(chunk)) out.push(chunk);
                i = openEnd + 1;
                continue;
            }
            let depth = 1;
            let cursor = openEnd + 1;
            let closedEnd = -1;
            while (cursor < len && depth > 0) {
                const nextLt = html.indexOf("<", cursor);
                if (nextLt === -1) break;
                if (lower.startsWith("<svg", nextLt) && isBoundary(nextLt + 4)) {
                    const subEnd = findTagEnd(nextLt + 4);
                    if (subEnd === -1) break;
                    if (html[subEnd - 1] !== "/") depth++;
                    cursor = subEnd + 1;
                } else if (lower.startsWith("</svg", nextLt)) {
                    let k = nextLt + 5;
                    while (k < len && /\s/.test(lower[k])) k++;
                    if (k < len && lower[k] === ">") {
                        depth--;
                        cursor = k + 1;
                        if (depth === 0) closedEnd = cursor;
                    } else {
                        cursor = nextLt + 5;
                    }
                } else {
                    cursor = nextLt + 1;
                }
            }
            if (closedEnd === -1) {
                out.push(html.slice(lt));
                break;
            }
            const svgChunk = html.slice(lt, closedEnd);
            if (svgChunk.length <= 512 || /<text\b/i.test(svgChunk) || /aria-label\s*=/i.test(svgChunk)) {
                out.push(svgChunk);
            }
            i = closedEnd;
            continue;
        }

        // 5. 其它普通标签：先判断 `<` 后是否为合法标签起始字符，避免正文裸 `<`（如 `x < 5, it's ok`）误入属性值扫描
        const nextCh = lt + 1 < len ? lower.charCodeAt(lt + 1) : 0;
        const looksLikeTag = (nextCh >= 97 && nextCh <= 122) || nextCh === 47 || nextCh === 33 || nextCh === 63; // a-z / ! ?
        if (!looksLikeTag) {
            out.push("<");
            i = lt + 1;
            continue;
        }
        const tagEnd = findTagEnd(lt + 1);
        if (tagEnd === -1) {
            out.push(html.slice(lt));
            break;
        }
        out.push(html.slice(lt, tagEnd + 1));
        i = tagEnd + 1;
    }

    return out.join("");
}

function formatBilibiliRecommendList(containers: Element[], maxItems: number): string {
    const lines: string[] = [];
    const seenHref = new Set<string>();
    for (const container of containers) {
        const cards = Array.from(container.querySelectorAll(".video-page-card-small, .video-page-operator-card-small, .bili-video-card, .card-box"));
        for (const card of cards) {
            if (lines.length >= maxItems) break;
            const linkEl = (card.querySelector('a[href*="/video/"]') || card.querySelector("a[href]")) as HTMLAnchorElement | null;
            const titleEl = card.querySelector(".title, .info .title, .bili-video-card__info--tit, p[title]") as HTMLElement | null;
            const title = (titleEl?.getAttribute("title") || titleEl?.textContent || linkEl?.getAttribute("title") || linkEl?.textContent || "")
                .replace(/\s+/g, " ")
                .trim();
            if (!title || title.length < 2) continue;
            let href = (linkEl?.getAttribute("href") || "").trim();
            if (href.startsWith("//")) href = `https:${href}`;
            else if (href.startsWith("/")) href = `https://www.bilibili.com${href}`;
            const bvMatch = href.match(/(https?:\/\/[^?#]+\/video\/(?:BV[A-Za-z0-9]+|av\d+)\/?)/i);
            const cleanHref = bvMatch ? bvMatch[1] : href.split("?")[0];
            if (cleanHref && seenHref.has(cleanHref)) continue;
            if (cleanHref) seenHref.add(cleanHref);
            const upEl = card.querySelector(".upname, .name, .up, .bili-video-card__info--author") as HTMLElement | null;
            const statEl = card.querySelector(".playinfo, .stat") as HTMLElement | null;
            const up = (upEl?.textContent || "").replace(/\s+/g, " ").trim();
            const stat = (statEl?.textContent || "").replace(/\s+/g, " ").trim();
            const meta = [up ? `UP: ${up}` : "", stat].filter(Boolean).join(" | ");
            const linkPart = cleanHref && /^https?:\/\//i.test(cleanHref) ? `[${title}](${cleanHref})` : title;
            lines.push(`- ${linkPart}${meta ? ` (${meta})` : ""}`);
        }
        if (lines.length >= maxItems) break;
    }
    return lines.join("\n");
}

function collectMarkdownFromSelectors(
    document: Document,
    selectors: string[],
    claimedElements: Element[],
    maxItems?: number,
): string[] {
    const parts: string[] = [];
    for (const selector of selectors) {
        try {
            const elements = document.querySelectorAll(selector);
            for (const el of Array.from(elements)) {
                if (maxItems && parts.length >= maxItems) break;
                // 双向包含去重：已被外层祖先收录的子节点，以及包含已提取精细子块的兜底大容器，均跳过不重复输出
                if (claimedElements.some((prev) => prev === el || prev.contains(el) || el.contains(prev))) {
                    continue;
                }
                const html = (el as HTMLElement).innerHTML;
                if (html && html.trim().length > 0) {
                    const md = turndown.turndown(html).trim();
                    if (md.length >= 2) {
                        claimedElements.push(el);
                        parts.push(md);
                    }
                }
            }
        } catch { /* 选择器不匹配 */ }
    }
    return parts;
}

function extractPlatformContent(document: Document, config: PlatformConfig, docTitle: string): string | null {
    const claimedElements: Element[] = [];
    const contentParts: string[] = [];

    if (config.sections && config.sections.length > 0) {
        for (const section of config.sections) {
            if (section.mode === "bilibili-recommend") {
                const containers: Element[] = [];
                for (const selector of section.selectors) {
                    try {
                        for (const container of Array.from(document.querySelectorAll(selector))) {
                            if (claimedElements.some((prev) => prev === container || prev.contains(container) || container.contains(prev))) {
                                continue;
                            }
                            if (containers.some((prev) => prev === container || prev.contains(container) || container.contains(prev))) {
                                continue;
                            }
                            containers.push(container);
                        }
                    } catch { /* ignore */ }
                }
                if (containers.length > 0) {
                    const recMd = formatBilibiliRecommendList(containers, section.maxItems ?? 25);
                    if (recMd.trim().length > 20) {
                        claimedElements.push(...containers);
                        contentParts.push(section.heading ? `## ${section.heading}\n\n${recMd}` : recMd);
                    }
                }
                continue;
            }
            const sectionParts = collectMarkdownFromSelectors(document, section.selectors, claimedElements, section.maxItems);
            if (sectionParts.length > 0) {
                const body = sectionParts.join("\n\n");
                contentParts.push(section.heading ? `## ${section.heading}\n\n${body}` : body);
            }
        }
    } else {
        contentParts.push(...collectMarkdownFromSelectors(document, config.contentSelectors, claimedElements));
    }

    if (contentParts.length === 0) return null;

    const minLen = config.minContentLength ?? 80;
    const combined = contentParts.join("\n\n---\n\n");
    if (combined.trim().length < minLen) return null;

    // 质量检查
    if (isGarbageContent(combined, minLen, { allowMediaUrls: Boolean(config.allowHighMediaUrlDensity) })) {
        console.error(`[web-fetcher] 平台选择器提取的内容未通过质量检查`);
        return null;
    }

    return deduplicateHeadings(cleanFooterGarbage(truncateContent(`# ${docTitle}\n\n${combined}`)));
}

/**
 * 去除重复的标题块（同标题+同URL视为重复）
 * 适用于B站等网站HTML中存在轮播/预渲染导致的DOM重复
 */
export function deduplicateHeadings(content: string): string {
    const lines = content.split("\n");
    const result: string[] = [];
    const seenHeadings = new Set<string>();
    let skipping = false;

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();

        // 检测 markdown 标题行（## 或 ###）
        if (/^#{2,4}\s/.test(trimmed)) {
            // 提取标题的标准化 key（去掉 # 前缀，去掉首尾空格）
            const headingKey = trimmed.replace(/^#+\s*/, "").trim();

            if (seenHeadings.has(headingKey)) {
                // 重复标题，开始跳过直到下一个同级或更高级标题
                skipping = true;
                continue;
            }
            seenHeadings.add(headingKey);
            skipping = false;
        }

        if (!skipping) {
            result.push(lines[i]);
        }
    }

    return result.join("\n");
}

// ===== "加载更多" 按钮检测 (v6.8) =====

/** 常见的"加载更多"按钮文本模式（小写匹配） */
const LOAD_MORE_TEXT_PATTERNS = [
    "加载更多", "查看更多", "展开全部", "显示更多", "点击加载", "查看全部",
    "展开所有", "加载全部", "更多内容", "展示更多", "显示全部",
    "load more", "show more", "view more", "see more", "expand all",
    "show all", "load all", "view all", "read more",
];

/** 常见的"加载更多"按钮 CSS 类名模式 */
const LOAD_MORE_CLASS_PATTERNS = [
    "loadmore", "load-more", "load_more",
    "show-more", "show_more", "showmore",
    "expand-all", "expand_all", "expandall",
    "view-more", "view_more", "viewmore",
    "read-more", "read_more", "readmore",
    "more-btn", "more_btn", "morebtn",
    "load-all", "load_all", "loadall",
];

/**
 * 检测页面 DOM 中是否存在"加载更多"按钮
 * @param document JSDOM Document 对象
 * @returns 匹配到的按钮信息（含建议 selector 和文本），或 null
 */
function detectLoadMore(document: Document): { selector: string; text: string } | null {
    // 策略1: 扫描可点击元素（a, button, [role=button]）的文本内容
    const clickables = document.querySelectorAll('a, button, [role="button"], span[class*="load"], div[class*="load"], span[class*="more"], div[class*="more"]');
    for (const el of Array.from(clickables)) {
        const text = (el.textContent || '').trim().toLowerCase();
        if (text.length > 50) continue; // 过长的文本不太可能是按钮

        for (const pattern of LOAD_MORE_TEXT_PATTERNS) {
            if (text.includes(pattern)) {
                // 构造建议 selector
                const tag = el.tagName.toLowerCase();
                const className = (el as HTMLElement).className || '';
                const id = el.id;
                let selector: string;

                if (id) {
                    selector = `#${id}`;
                } else if (className) {
                    // 取第一个有意义的 class
                    const mainClass = className.split(/\s+/).find(c =>
                        c.length > 2 && !c.startsWith('el-') && !c.startsWith('v-')
                    ) || className.split(/\s+/)[0];
                    selector = `${tag}.${mainClass}`;
                } else {
                    selector = `${tag}:has-text("${(el.textContent || '').trim().slice(0, 20)}")`;
                }

                return { selector, text: (el.textContent || '').trim().slice(0, 30) };
            }
        }
    }

    // 策略2: 通过 CSS 类名匹配
    for (const classPattern of LOAD_MORE_CLASS_PATTERNS) {
        try {
            const els = document.querySelectorAll(`[class*="${classPattern}"]`);
            for (const el of Array.from(els)) {
                const text = (el.textContent || '').trim();
                if (text.length > 0 && text.length <= 50) {
                    const tag = el.tagName.toLowerCase();
                    const className = (el as HTMLElement).className || '';
                    const mainClass = className.split(/\s+/).find(c => c.includes(classPattern)) || classPattern;
                    return { selector: `${tag}.${mainClass}`, text: text.slice(0, 30) };
                }
            }
        } catch { /* 某些选择器可能在 JSDOM 中不支持 */ }
    }

    return null;
}

// ===== SPA 框架指纹检测 (v6.8) =====

function detectSPAFramework(document: Document, rawHtml?: string): string | null {
    const html = rawHtml ?? document.documentElement?.outerHTML ?? '';
    if (html.includes('data-v-') || html.includes('__vue')) return 'Vue';
    if (html.includes('data-reactroot') || html.includes('__next') || html.includes('_reactRoot')) return 'React';
    if (html.includes('ng-app') || html.includes('ng-version')) return 'Angular';
    if (document.querySelector('[class*="svelte-"]')) return 'Svelte';
    if (document.querySelector('#app') || document.querySelector('#root')) {
        const appEl = document.querySelector('#app') || document.querySelector('#root');
        if (appEl && (appEl.children.length > 0) && (appEl.getAttribute('data-server-rendered') || html.includes('__NUXT__') || html.includes('__NEXT_DATA__'))) {
            return 'SSR-SPA';
        }
    }
    return null;
}

// ===== 交互式隐藏内容检测 (v6.8) =====

interface HiddenContentInfo { type: string; count: number; selector: string; }

function detectHiddenContent(document: Document): HiddenContentInfo[] {
    const findings: HiddenContentInfo[] = [];
    try {
        const collapsed = document.querySelectorAll('[aria-expanded="false"]');
        if (collapsed.length > 0) findings.push({ type: '折叠面板', count: collapsed.length, selector: '[aria-expanded="false"]' });
    } catch { }
    try {
        const hiddenTabs = document.querySelectorAll('[role="tabpanel"][hidden], [role="tabpanel"][aria-hidden="true"]');
        if (hiddenTabs.length > 0) findings.push({ type: '隐藏标签页', count: hiddenTabs.length, selector: '[role="tabpanel"]' });
    } catch { }
    try {
        const pagination = document.querySelectorAll('[class*="pagination"], [class*="pager"], [role="navigation"] a[href*="page"]');
        if (pagination.length > 2) findings.push({ type: '分页器', count: pagination.length, selector: '[class*="pagination"]' });
    } catch { }
    return findings;
}

// ===== 统一内容完整性分析 (v6.8) =====

interface ContentAnalysis {
    loadMore: { selector: string; text: string } | null;
    spaFramework: string | null;
    htmlTextRatio: number;
    hiddenContent: HiddenContentInfo[];
    riskLevel: 'low' | 'medium' | 'high';
    findings: string[];
}

function analyzeContentCompleteness(document: Document, html: string, extractedText: string): ContentAnalysis {
    const loadMore = detectLoadMore(document);
    const spaFramework = detectSPAFramework(document, html);
    const hiddenContent = detectHiddenContent(document);
    const plainText = extractedText.replace(/[#*\-_\[\]()>|`\n\r]/g, '').replace(/\s+/g, '').trim();
    const htmlTextRatio = html.length > 0 ? plainText.length / html.length : 1;

    const findings: string[] = [];
    let riskScore = 0;

    if (loadMore) {
        findings.push(`检测到可展开按钮（\`${loadMore.selector}\`，文本: "${loadMore.text}"）`);
        riskScore += 35;
    }
    if (spaFramework) {
        findings.push(`检测到 ${spaFramework} 框架，页面为 SPA 动态渲染`);
        riskScore += 20;
    }
    if (htmlTextRatio < 0.05 && html.length > 10000) {
        findings.push(`HTML体积(${(html.length / 1024).toFixed(0)}KB)远大于提取文本(${(plainText.length / 1024).toFixed(1)}KB)，存在大量未提取内容`);
        riskScore += 20;
    }
    for (const h of hiddenContent) {
        findings.push(`发现 ${h.count} 个${h.type}（\`${h.selector}\`）`);
        riskScore += 15;
    }

    const riskLevel = riskScore >= 40 ? 'high' : riskScore >= 20 ? 'medium' : 'low';
    return { loadMore, spaFramework, htmlTextRatio, hiddenContent, riskLevel, findings };
}

/**
 * 从 HTML 中提取正文内容并转换为 Markdown
 *
 * 提取优先级：
 * 1. 平台专用 CSS 选择器（如果 URL 匹配已知平台）
 * 2. Readability 智能提取
 * 3. body 全文 fallback
 *
 * 每一层都经过垃圾内容质量检查，不合格则降级到下一层。
 */
export function extractContent(
    html: string,
    url: string
): { title: string; content: string } {
    const jsdom = jsdomModule ??= (requireForExtractor("jsdom") as typeof import("jsdom"));
    const virtualConsole = new jsdom.VirtualConsole();
    virtualConsole.on("jsdomError", (err: Error) => {
        if (typeof err?.message === "string" && err.message.includes("Could not parse CSS stylesheet")) {
            return;
        }
        console.error(err);
    });
    const cleanedHtml = stripHeavyNonContentTags(html);
    const dom = new jsdom.JSDOM(cleanedHtml, { url, virtualConsole });
    const window = dom.window;
    try {
        return extractDocument(window.document, html, url);
    } finally {
        window.close();
    }
}

function extractDocument(document: Document, html: string, url: string): { title: string; content: string } {
    const docTitle = document.title || "无标题";

    // === 第0步：预清洗 DOM 并分离 Shadow DOM 附加块 ===
    // 将 #__web_fetcher_shadow_flattened__ 先从主文档摘出，确保一般站点的 Readability 永远以原正文为先，
    // 彻底杜绝评论区/展开回复等开放 Shadow 组件在 Readability 打分中反超并替换主正文。
    preCleanDOM(document);
    const shadowContainer = document.getElementById("__web_fetcher_shadow_flattened__");
    const shadowHostTags = shadowContainer ? getShadowHostTags(shadowContainer) : [];
    if (shadowContainer) {
        shadowContainer.remove();
    }

    // === 第1步：尝试平台专用选择器 ===
    if (isXUrl(url)) {
        const xOutcome = extractXMarkdown(document, url, docTitle);
        if (xOutcome) {
            let finalXContent = cleanFooterGarbage(truncateContent(xOutcome.content));
            if (shadowContainer) {
                const extraMd = renderShadowSupplementaryMarkdown(shadowContainer, finalXContent, null, finalXContent);
                if (extraMd) {
                    finalXContent = cleanFooterGarbage(truncateContent(`${finalXContent}\n\n---\n\n${extraMd}`));
                }
            }
            console.error(
                `[web-fetcher] X 结构化提取成功 (${xOutcome.result.stats.extractedTweets} 条推文, 含正文 ${xOutcome.result.stats.tweetsWithBody} 条, ${finalXContent.length} 字符)`
            );
            return { title: docTitle, content: finalXContent };
        }
        if (hasEmptyStatusTweetShell(document, url)) {
            console.error(`[web-fetcher] X 检测到推文卡片外壳但未发现正文/引用/媒体，拒绝将作者名或导航壳误判为正文`);
            return {
                title: docTitle,
                content: `# ${docTitle}\n\n> ⚠️ 检测到 X 推文卡片框架，但当前页面未包含可确认的独立推文正文、引用正文或媒体内容（仅含作者/链接/互动栏外壳），已避免将作者名或导航栏误作正文返回。`,
            };
        }
    }

    const platformConfig = PLATFORM_CONFIGS.find((p) => p.match(url));
    if (platformConfig) {
        console.error(`[web-fetcher] 检测到平台配置，使用专用选择器提取`);
        const platformOutcome = extractByPlatformSelectors(document, platformConfig, docTitle, shadowContainer);
        if (platformOutcome) {
            let finalPlatformContent = platformOutcome.content;
            if (shadowContainer && !platformOutcome.consumedShadow) {
                const extraMd = renderShadowSupplementaryMarkdown(shadowContainer, finalPlatformContent, null, finalPlatformContent);
                if (extraMd) {
                    finalPlatformContent = cleanFooterGarbage(truncateContent(`${finalPlatformContent}\n\n---\n\n${extraMd}`));
                }
            }
            console.error(`[web-fetcher] 平台选择器提取成功 (${finalPlatformContent.length} 字符)`);
            return { title: docTitle, content: finalPlatformContent };
        }
        console.error(`[web-fetcher] 平台选择器提取失败，降级到 Readability`);
    }

    // === 第2步：Readability 提取（在纯净原页面 DOM 上执行，原正文优先） ===
    try {
        const reader = new Readability(document.cloneNode(true) as Document);
        const article = reader.parse();

        if (article && article.content) {
            const markdown = turndown.turndown(article.content);
            const title = article.title || docTitle;

            if (!isGarbageContent(markdown)) {
                let readabilityContent = deduplicateHeadings(cleanFooterGarbage(truncateContent(`# ${title}\n\n${markdown}`)));

                // Preserve genuine omitted-image placeholders (e.g. Gemini shared pages) if Readability focused only on the answer block
                const rawDocText = document.body?.textContent ?? "";
                const omittedMatch = rawDocText.match(/Uploaded image not shown|上传的图片未显示(?:（分享时已隐去图片）|\s*分享时已隐去图片)?/i);
                if (omittedMatch && !readabilityContent.includes(omittedMatch[0]) && !/!\[[^\]]*\]\([^)]+\)/.test(readabilityContent)) {
                    const noticeLine = `> [原页面未下发图片占位：${omittedMatch[0].trim()}]`;
                    readabilityContent = readabilityContent.replace(/^(# [^\n]+\n\n)/, `$1${noticeLine}\n\n`);
                }

                // 若存在分离出来的开放 Shadow DOM 附加内容，在主正文后附加，并仅对已在主正文中展示的 Light DOM 槽位投影去重
                if (shadowContainer) {
                    let withoutHostMarkdown: string | null = null;
                    const hasSlotted = shadowContainer.querySelector('[data-wf-slotted="true"]') !== null;
                    if (hasSlotted && shadowHostTags.length > 0) {
                        try {
                            const docWithoutHosts = document.cloneNode(true) as Document;
                            for (const hostTag of shadowHostTags) {
                                try {
                                    docWithoutHosts.querySelectorAll(hostTag).forEach((el) => el.remove());
                                } catch { /* ignore */ }
                            }
                            const altArticle = new Readability(docWithoutHosts).parse();
                            withoutHostMarkdown = altArticle?.content ? turndown.turndown(altArticle.content) : "";
                        } catch {
                            withoutHostMarkdown = null;
                        }
                    }
                    const shadowMd = renderShadowSupplementaryMarkdown(
                        shadowContainer,
                        markdown,
                        withoutHostMarkdown,
                        article.content,
                    );
                    if (shadowMd) {
                        readabilityContent = cleanFooterGarbage(truncateContent(`${readabilityContent}\n\n---\n\n${shadowMd}`));
                    }
                }

                // v6.8: 多信号内容完整性分析
                const analysis = analyzeContentCompleteness(document, html, readabilityContent);
                let hint = '';
                if (analysis.riskLevel === 'low') {
                    hint = `\n\n---\n💡 Readability 自动提取，未发现内容缺失风险。如需精准提取可用 content + selector。`;
                } else {
                    const icon = analysis.riskLevel === 'high' ? '⚠️' : '🔍';
                    const lines = [`\n\n---\n${icon} 内容完整性分析（风险: ${analysis.riskLevel}）：`];
                    for (const f of analysis.findings) lines.push(`  - ${f}`);
                    if (analysis.loadMore) {
                        lines.push(`建议: \`web_pipeline(url, steps=[{action:"click", selector:"${analysis.loadMore.selector}"}, {action:"wait", waitMs:2000}, {action:"content", selector:"<主内容区>"}])\``);
                    }
                    lines.push(`  → 用 web_fetch_html 查看 DOM 结构，用 content + selector 精准提取`);
                    hint = lines.join('\n');
                }

                return {
                    title,
                    content: readabilityContent + hint,
                };
            }
            console.error(`[web-fetcher] Readability 提取未通过质量检查 (${markdown.length} 字符), 降级到 body`);
        }
    } catch (e) {
        console.error(`[web-fetcher] Readability 解析异常: ${e}`);
    }

    // === 第3步：body 全文 fallback ===
    const body = document.body;
    if (body) {
        const bodyClone = body.cloneNode(true) as HTMLElement;
        // 平台特定噪音在 fallback 时也需要移除
        if (platformConfig) {
            for (const selector of platformConfig.removeSelectors) {
                try {
                    bodyClone.querySelectorAll(selector).forEach((el: Element) => el.remove());
                } catch { /* ignore */ }
            }
        }
        // 在 body fallback 中用展平后的 Shadow 节原地替换原宿主元素（多出的追加在末尾），天然 0 重复且保持原文顺序
        if (shadowContainer) {
            const sections = Array.from(shadowContainer.querySelectorAll('section[data-web-fetcher-shadow-flattened="true"]'));
            const usedHosts = new Set<Element>();
            for (const sec of sections) {
                const hostTag = (sec.getAttribute("data-shadow-host") || "").trim().toLowerCase();
                let targetHost: Element | null = null;
                if (hostTag) {
                    try {
                        for (const candidate of Array.from(bodyClone.querySelectorAll(hostTag))) {
                            if (!usedHosts.has(candidate)) {
                                targetHost = candidate;
                                usedHosts.add(candidate);
                                break;
                            }
                        }
                    } catch { /* ignore */ }
                }
                const clonedSec = sec.cloneNode(true) as Element;
                if (targetHost && targetHost.parentNode) {
                    targetHost.parentNode.replaceChild(clonedSec, targetHost);
                } else {
                    bodyClone.appendChild(clonedSec);
                }
            }
        }

        const markdown = turndown.turndown(bodyClone.innerHTML);
        // body fallback 也需要内容完整性分析
        const fallbackContent = deduplicateHeadings(cleanFooterGarbage(truncateContent(`# ${docTitle}\n\n${markdown}`)));
        const analysis = analyzeContentCompleteness(document, html, fallbackContent);
        let hint = '';
        if (analysis.riskLevel !== 'low') {
            const icon = analysis.riskLevel === 'high' ? '⚠️' : '🔍';
            const lines = [`\n\n---\n${icon} 内容完整性分析（风险: ${analysis.riskLevel}）：`];
            for (const f of analysis.findings) lines.push(`  - ${f}`);
            if (analysis.loadMore) {
                lines.push(`建议: \`web_pipeline(url, steps=[{action:"click", selector:"${analysis.loadMore.selector}"}, {action:"wait", waitMs:2000}, {action:"content", selector:"<主内容区>"}])\``);
            }
            lines.push(`  → 用 web_fetch_html 查看 DOM 结构，用 content + selector 精准提取`);
            hint = lines.join('\n');
        }
        return {
            title: docTitle,
            content: fallbackContent + hint,
        };
    }

    return {
        title: "无标题",
        content: "无法从页面中提取内容。",
    };
}

/**
 * 清除 footer 垃圾内容（ICP备案、营业执照、举报电话等）
 * 
 * 双重策略：
 * 1. 从文本末尾向前扫描，找到连续垃圾区域并截断
 * 2. 全文逐行过滤：短行（<200字）中包含垃圾关键词的行直接删除
 *    （解决 SPA 站点垃圾信息出现在文本中间的问题，如小红书）
 */
export function cleanFooterGarbage(content: string): string {
    const lines = content.split("\n");

    // === 策略1：末尾截断 ===
    let cutIndex = lines.length;
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 50); i--) {
        const line = lines[i].trim();
        if (line.length === 0) continue;
        const isGarbage = FOOTER_GARBAGE_PATTERNS.some(p => line.includes(p));
        if (isGarbage) {
            cutIndex = i;
        } else if (cutIndex < lines.length && line.length > 20) {
            break;
        }
    }

    const afterCut = cutIndex < lines.length
        ? lines.slice(0, cutIndex)
        : lines;

    // === 策略2：全文逐行过滤（垃圾关键词密度策略） ===
    const filtered = afterCut.filter(line => {
        const trimmed = line.trim();
        if (trimmed.length === 0) return true;

        // 计算匹配的垃圾关键词数量
        const matchCount = FOOTER_GARBAGE_PATTERNS.filter(p => trimmed.includes(p)).length;

        // 2+ 个关键词命中 → 确定是垃圾行，不管多长都删
        if (matchCount >= 2) return false;
        // 1 个关键词命中 + 短行 → 删除（长行可能是正文讨论）
        if (matchCount === 1 && trimmed.length <= 500) return false;

        return true;
    });

    return filtered.join("\n").trimEnd();
}

/**
 * 截断过长的内容
 */
export function truncateContent(content: string): string {
    if (content.length <= CHARACTER_LIMIT) {
        return content;
    }

    const truncated = content.slice(0, CHARACTER_LIMIT);
    const lastNewline = truncated.lastIndexOf("\n");
    const cutPoint = lastNewline > CHARACTER_LIMIT * 0.8 ? lastNewline : CHARACTER_LIMIT;

    return (
        truncated.slice(0, cutPoint) +
        `\n\n---\n*[内容已截断，原始长度: ${content.length} 字符，已显示: ${cutPoint} 字符]*`
    );
}

/**
 * 多挡位紧凑模式内容压缩
 * @param mode - 压缩模式 compact(8000字/3行) | minimal(3000字/1行) | headings(1500字/0行)
 */
export function compactContent(content: string, mode: OutputMode = "compact"): string {
    if (mode === "full") return content;

    const charLimit = OUTPUT_MODE_LIMITS[mode as keyof typeof OUTPUT_MODE_LIMITS] || OUTPUT_MODE_LIMITS.compact;
    const maxBodyLines = OUTPUT_MODE_LINES[mode as keyof typeof OUTPUT_MODE_LINES] ?? 3;

    // 先清理 footer 垃圾 + 标题去重
    content = deduplicateHeadings(cleanFooterGarbage(content));

    if (content.length <= charLimit) {
        return content;
    }

    // 预处理：去除 markdown 图片（含嵌套链接图片）
    let cleaned = content
        .replace(/\[!\[.*?\]\(.*?\)\]\(.*?\)/g, "")  // [![alt](img)](link)
        .replace(/!\[.*?\]\(.*?\)/g, "");              // ![alt](url)

    const lines = cleaned.split("\n");
    const result: string[] = [];
    let totalLength = 0;
    let consecutiveBodyLines = 0;
    let lastWasEmpty = false;
    const MAX_LIST_ITEM_LEN = mode === "headings" ? 60 : 120;

    for (const line of lines) {
        const trimmed = line.trim();

        // 跳过纯链接残留 + 孤立的 [ 残留（如 HN 投票按钮）
        if (/^\]?\(/.test(trimmed) || trimmed === "[" || (/^\[?\s*$/.test(trimmed) && trimmed.startsWith("["))) {
            continue;
        }

        // 压缩连续空行
        if (trimmed === "") {
            if (lastWasEmpty) continue;
            lastWasEmpty = true;
            result.push("");
            totalLength += 1;
            continue;
        }
        lastWasEmpty = false;

        // 标题行：始终保留
        if (trimmed.startsWith("#")) {
            consecutiveBodyLines = 0;
            result.push(line);
            totalLength += line.length + 1;
        }
        // 分隔符
        else if (trimmed === "---" || trimmed === "***") {
            result.push(trimmed);
            totalLength += trimmed.length + 1;
        }
        // headings 模式只保留标题
        else if (mode === "headings") {
            // 跳过所有非标题内容
            continue;
        }
        // 列表项（含独占一行的编号如 "1." "30."）：保留但截断
        else if (/^[-*]\s|^\d+\.\s|^\d+\.$/.test(trimmed)) {
            consecutiveBodyLines = 0;
            const truncated = trimmed.length > MAX_LIST_ITEM_LEN
                ? trimmed.slice(0, MAX_LIST_ITEM_LEN) + "…"
                : trimmed;
            result.push(truncated);
            totalLength += truncated.length + 1;
        }
        // 普通段落：每章节只留前 N 行
        else {
            consecutiveBodyLines++;
            if (consecutiveBodyLines <= maxBodyLines) {
                const truncated = trimmed.length > 200
                    ? trimmed.slice(0, 200) + "…"
                    : trimmed;
                result.push(truncated);
                totalLength += truncated.length + 1;
            } else if (consecutiveBodyLines === maxBodyLines + 1 && maxBodyLines > 0) {
                result.push("*[…]*");
                totalLength += 6;
            }
        }

        if (totalLength >= charLimit) {
            result.push(`\n---\n*[${mode}: ${totalLength}/${content.length} 字符]*`);
            break;
        }
    }

    // 最终清理：压缩 3+ 连续空行为 1 空行（防止过滤残留导致稀疏输出）
    return result.join("\n").replace(/\n{3,}/g, "\n\n");
}

// ===== safePageEvaluate：导航安全的 page.evaluate 封装 =====

import type { Page } from "playwright-core";
import { readDuringNavigation } from './navigation-read.js';

/**
 * 安全执行 page.evaluate，在遇到 "Execution context was destroyed" 时
 * 自动等待导航完成并重试。适用于页面可能发生重定向的场景。
 * 
 * @param page Playwright 页面对象
 * @param fn 要在页面中执行的函数
 * @param args 传给 fn 的参数
 * @param maxRetries 最大重试次数（默认 2）
 */
export async function safePageEvaluate<T>(
    page: Page,
    fn: (...args: any[]) => T,
    args?: any,
    maxRetries = 2,
): Promise<T> {
    return readDuringNavigation(page, () => args !== undefined ? page.evaluate(fn, args) : page.evaluate(fn), { phase: 'content.evaluate', maxRetries });
}

/**
 * 安全执行 page.content()，在遇到 context destroyed 时自动等待并重试
 */
export async function safePageContent(page: Page, maxRetries = 2): Promise<string> {
    return readDuringNavigation(page, () => page.content(), { phase: 'content.html', maxRetries });
}
