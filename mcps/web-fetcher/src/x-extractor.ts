/**
 * X / Twitter 结构化推文与正文提取器（兼容旧版 data-testid 与 2026 无 data-testid 新版前端）
 *
 * 设计目标：
 * 1. 卡片级提取：基于 <article> 与规范 /<handle>/status/<id> 链接识别推文，彻底摆脱对已废弃
 *    data-testid="tweet" / data-testid="tweetText" / <time> 的强依赖；
 * 2. 严格正文分离：明确区分作者显示名/句柄、发布时间、独立推文正文、嵌套引用帖（Quote）与媒体配图，
 *    过滤头像图（profile_images）、内嵌回复框（contenteditable/textbox）、关注/翻译评价按钮与互动计数噪音；
 * 3. 绝不以长作者显示名、导航或纯状态链接冒充推文正文：纯媒体帖如实标记无文字正文，卡片内去重严限当前卡片，
 *    绝不越界匹配 <html lang="..."> 根节点。
 */

export interface ExtractedXQuote {
    authorName?: string;
    authorHandle?: string;
    statusUrl?: string;
    statusId?: string;
    body: string;
    hasBody: boolean;
}

export interface ExtractedXTweet {
    authorName?: string;
    authorHandle?: string;
    statusUrl: string;
    statusId: string;
    timeText?: string;
    socialContext?: string;
    body: string;
    hasBody: boolean;
    isTranslatedView: boolean;
    quote?: ExtractedXQuote;
    mediaUrls: string[];
    engagementLabel?: string;
}

export interface XExtractionStats {
    totalArticles: number;
    statusArticles: number;
    extractedTweets: number;
    tweetsWithBody: number;
    mediaOnlyTweets: number;
    quotedTweets: number;
    skippedEmptyOrNavArticles: number;
}

export interface XExtractionResult {
    isStatusDetailPage: boolean;
    targetStatusId?: string;
    tweets: ExtractedXTweet[];
    stats: XExtractionStats;
}

const X_URL_RE = /(?:^|\/\/)(?:(?:www|mobile)\.)?(?:x|twitter)\.com\//i;
const STATUS_HREF_RE = /^(?:https?:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com)?\/([A-Za-z0-9_]{1,30})\/status\/(\d+)(?:\/(quotes|retweets|likes|analytics|hidden|photo|video)(?:\/.*)?)?(?:[?#].*)?$/i;
const USER_PROFILE_HREF_RE = /^(?:https?:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com)?\/([A-Za-z0-9_]{1,30})\/?(?:[?#].*)?$/i;
const RESERVED_X_PATHS = new Set([
    "home", "explore", "notifications", "messages", "bookmarks", "lists",
    "compose", "search", "settings", "i", "intent", "hashtag", "tos", "privacy", "login", "signup",
]);

const EXCLUDED_BODY_ANCESTORS = [
    "a",
    "button",
    "nav",
    "time",
    "header",
    "footer",
    "form",
    "aside",
    "[role='button']",
    "[role='link']",
    "[role='navigation']",
    "[role='group']",
    "[role='textbox']",
    "[role='complementary']",
    "[contenteditable='true']",
    "[data-testid='User-Name']",
    "[data-testid='UserName']",
    "[data-testid='socialContext']",
    "[data-testid='card.wrapper']",
    "[data-testid='tweetTextarea_0']",
    "[data-testid='reply']",
].join(", ");

const UI_CHROME_TEXT_PATTERNS = [
    /^(?:关注|正在关注|取消关注|回关|Follow|Following|Unfollow|Subscribe|订阅)$/i,
    /^(?:显示原文|查看原文|翻译帖子|Show original|Translate post|Show more|显示更多|查看更多|查看引用|View quotes|展开|收起)$/i,
    /^(?:评价此翻译[:：]?|易于理解|令人困惑或不清楚|关于自动翻译|Rate this translation[:：]?|Helpful|Not helpful)$/i,
    /^(?:翻译自\s*.+|由\s*.+\s*翻译|Translated from\s*.+)$/i,
    /^(?:广告|推广|Ad|Promoted)$/i,
    /^(?:回复\s*@?[A-Za-z0-9_]+|Replying to\s*@?[A-Za-z0-9_]+)$/i,
    /^(?:.+?(?:已转帖|转帖了|已置顶|置顶了)|.+?\s+reposted|Pinned|Reposted)$/i,
    /^(?:发帖|对话|Post|Posts|Conversation|Relevant|相关|最新|热门|为你推荐|正在关注|For you)$/i,
    /^(?:查看\s*\d+\s*条回复|Show\s+\d+\s+repl(?:y|ies)|Read\s+\d+\s+repl(?:y|ies))$/i,
    /^[·•・|]+$/,
];

const TRANSLATION_MARKER_RE = /(?:翻译自\s*\S+|显示原文|评价此翻译|Translated from\s+\S+|Show original)/i;

export function isXUrl(url: string): boolean {
    return X_URL_RE.test(url);
}

function normalizeWhitespace(text: string): string {
    return text.replace(/\u00a0/g, " ").replace(/[ \t\r]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function isSelfHidden(el: Element): boolean {
    const htmlEl = el as HTMLElement;
    if (htmlEl.hidden || el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") return true;
    const style = (el.getAttribute("style") || "").toLowerCase();
    if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/.test(style)) return true;
    return false;
}

/**
 * 判断元素自身或任意祖先是否处于隐藏状态（hidden / aria-hidden="true" / display:none / visibility:hidden）
 */
function isHiddenElement(el: Element): boolean {
    let cur: Element | null = el;
    while (cur) {
        if (isSelfHidden(cur)) return true;
        cur = cur.parentElement;
    }
    return false;
}

const TIMESTAMP_LIKE_TEXT_RE = /^(?:\d{1,2}:\d{2}\s*[·•]\s*\d{4}年|\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日|\d+\s*(?:秒|分钟|小时|天|[smhd])|昨天|前天|刚刚|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}(?:,\s*\d{4})?|\d{4}-\d{2}-\d{2})/i;

function parseStatusHref(href: string): { handle: string; statusId: string; subPath?: string } | null {
    const trimmed = href.trim();
    if (!trimmed) return null;
    const m = trimmed.match(STATUS_HREF_RE);
    if (!m) return null;
    const handle = m[1];
    if (RESERVED_X_PATHS.has(handle.toLowerCase())) return null;
    return {
        handle,
        statusId: m[2],
        subPath: m[3]?.toLowerCase(),
    };
}

function canonicalStatusUrl(handle: string, statusId: string): string {
    return `https://x.com/${handle}/status/${statusId}`;
}

function isUiChromeLine(text: string, authorName?: string, authorHandle?: string): boolean {
    const clean = normalizeWhitespace(text).replace(/\n+/g, " ").trim();
    if (!clean) return true;
    if (UI_CHROME_TEXT_PATTERNS.some((re) => re.test(clean))) return true;
    if (authorName && clean === authorName) return true;
    if (authorHandle && (clean.toLowerCase() === `@${authorHandle.toLowerCase()}` || clean.toLowerCase() === authorHandle.toLowerCase())) {
        return true;
    }
    // 纯转赞评数字（如 1.9万 / 13K / 320 / 2.5M）
    if (/^\d+(?:[.,]\d+)?\s*[KMBkmb万亿]?$/.test(clean)) return true;
    return false;
}

/**
 * 统计字符串中的有效文字字符数（排除 @handle、URL、纯数字与标点）
 */
export function countMeaningfulBodyChars(text: string): number {
    const stripped = text
        .replace(/https?:\/\/\S+/gi, " ")
        .replace(/\bt\.co\/\S+/gi, " ")
        .replace(/@[A-Za-z0-9_]+/g, " ")
        .replace(/\b\d+(?:[.,]\d+)?[KMBkmb万亿]?\b/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    return (stripped.match(/[\p{L}\p{Script=Han}]/gu) || []).length;
}

function isComposerSubtree(el: Element): boolean {
    return Boolean(el.querySelector('[contenteditable="true"], textarea, [role="textbox"], [data-testid="tweetTextarea_0"]'));
}

/**
 * 定位内嵌在主帖 <article> 里的评论回复框容器（不含主状态链接），便于整体跳过避免混入当前登录用户头像和占位词
 */
function findEmbeddedComposerRoot(article: Element, primaryStatusEl?: Element | null): Element | null {
    const input = article.querySelector('[contenteditable="true"], textarea, [role="textbox"], [data-testid="tweetTextarea_0"]');
    if (!input) return null;
    let cur: Element | null = input;
    let best: Element = input;
    while (cur && cur !== article) {
        if (primaryStatusEl && cur.contains(primaryStatusEl)) break;
        if (!primaryStatusEl && cur.querySelector('a[href*="/status/"], [role="group"]')) break;
        best = cur;
        cur = cur.parentElement;
    }
    return best;
}

function isQuoteRoleLinkBox(box: Element, article: Element): boolean {
    if (box === article || box.tagName.toUpperCase() === "A") return false;
    if (box.getAttribute("role") !== "link") return false;
    if (isHiddenElement(box)) return false;
    if (box.closest('[role="group"], [data-testid="card.wrapper"]')) return false;
    if (box.querySelector('[role="group"], [data-testid="card.wrapper"]')) return false;
    if (isComposerSubtree(box)) return false;
    const hasAuthorSignal = Boolean(
        box.querySelector('img[src*="profile_images"], [data-testid="User-Name"], [data-testid="UserName"]')
        || /(?:^|\s)@[A-Za-z0-9_]{1,30}\b/.test(box.textContent || ""),
    );
    const hasBodySignal = Boolean(box.querySelector('[data-testid="tweetText"], div[dir="auto"], p[dir="auto"], div[lang], p[lang]'));
    return hasAuthorSignal && hasBodySignal;
}

/**
 * 判断元素是否位于当前 <article> 内部的嵌套引用子树中（嵌套 <article> / quoteTweet / blockquote / 引用 role="link" 容器）
 */
function isInsideNestedQuoteContainer(el: Element, article: Element): boolean {
    let cur: Element | null = el.parentElement;
    while (cur && cur !== article) {
        const tag = cur.tagName.toUpperCase();
        if (tag === "ARTICLE" || tag === "BLOCKQUOTE" || cur.getAttribute("data-testid") === "quoteTweet") {
            return true;
        }
        if (isQuoteRoleLinkBox(cur, article)) {
            return true;
        }
        cur = cur.parentElement;
    }
    return false;
}

/**
 * 统计元素中排除所有 <a>/<button>/<time>/隐藏节点后的直接正文文字字符数
 */
function countNonLinkMeaningfulChars(container: Element): number {
    const parts: string[] = [];
    const walk = (node: Node) => {
        if (node.nodeType === 3) {
            const val = (node.nodeValue || "").trim();
            if (val) parts.push(val);
            return;
        }
        if (node.nodeType !== 1) return;
        const el = node as Element;
        if (isSelfHidden(el)) return;
        const tag = el.tagName.toUpperCase();
        if (tag === "A" || tag === "BUTTON" || tag === "TIME" || tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG") return;
        if (el.getAttribute("role") === "button") return;
        for (const child of Array.from(el.childNodes)) {
            walk(child);
        }
    };
    walk(container);
    return countMeaningfulBodyChars(parts.join(" "));
}

/**
 * 判断某条 /status/ 链接是否仅仅是推文正文段落里的内联超链接（而非当前卡片自己的规范时间戳链接）
 */
function isInlineBodyStatusLink(anchor: Element, article: Element): boolean {
    const anchorHasTime = Boolean(anchor.querySelector("time"));
    const anchorText = normalizeWhitespace(anchor.textContent || "");
    const anchorLooksLikeTimestamp = anchorHasTime || TIMESTAMP_LIKE_TEXT_RE.test(anchorText);

    let cur: Element | null = anchor.parentElement;
    while (cur && cur !== article) {
        if (cur.getAttribute("data-testid") === "tweetText") {
            return true;
        }
        const tag = cur.tagName.toUpperCase();
        if (tag === "ARTICLE" || tag === "BLOCKQUOTE" || cur.getAttribute("data-testid") === "quoteTweet") {
            break;
        }
        const isParagraphCand =
            (tag === "DIV" || tag === "P")
            && (cur.getAttribute("dir") === "auto" || cur.hasAttribute("lang") || tag === "P");
        if (isParagraphCand) {
            // 排除包裹整张卡片（含互动栏、作者头或嵌套卡片）的外层布局容器
            const isCardWrapper = Boolean(
                cur.querySelector('article, [role="group"], [data-testid="User-Name"], [data-testid="UserName"], img[src*="profile_images"]'),
            );
            if (!isCardWrapper) {
                const nonLinkChars = countNonLinkMeaningfulChars(cur);
                if (nonLinkChars >= 6 || (!anchorLooksLikeTimestamp && nonLinkChars >= 3)) {
                    return true;
                }
            }
        }
        cur = cur.parentElement;
    }
    return false;
}

function collectHeaderProfileHandles(article: Element, composerRoot: Element | null): Set<string> {
    const handles = new Set<string>();
    for (const a of Array.from(article.querySelectorAll("a[href]"))) {
        if (isHiddenElement(a) || isInsideSkippedSubtree(a, [composerRoot])) continue;
        if (isInsideNestedQuoteContainer(a, article) || isInlineBodyStatusLink(a, article)) continue;
        const href = a.getAttribute("href") || "";
        const m = href.match(USER_PROFILE_HREF_RE);
        if (!m) continue;
        const h = m[1].toLowerCase();
        if (!RESERVED_X_PATHS.has(h)) handles.add(h);
    }
    return handles;
}

/**
 * 优先确定当前卡片自己的规范 /<handle>/status/<id> 链接：
 * 严格排除隐藏子树、内嵌回复框、嵌套引用容器及正文内联超链接；详情页 targetStatusId 仅用于匹配本卡片合法候选。
 */
function selectPrimaryStatus(
    article: Element,
    composerRoot: Element | null,
    targetStatusId?: string,
): { handle: string; statusId: string; anchor: Element; isCanonical: boolean } | null {
    const headerHandles = collectHeaderProfileHandles(article, composerRoot);
    const canonical: Array<{ handle: string; statusId: string; anchor: Element; score: number; index: number }> = [];
    const mediaFallback: Array<{ handle: string; statusId: string; anchor: Element; score: number; index: number }> = [];

    const allStatusAnchors = Array.from(article.querySelectorAll('a[href*="/status/"]'));
    allStatusAnchors.forEach((a, index) => {
        if (isHiddenElement(a) || isInsideSkippedSubtree(a, [composerRoot])) return;
        if (isInsideNestedQuoteContainer(a, article)) return;
        if (isInlineBodyStatusLink(a, article)) return;
        const parsed = parseStatusHref(a.getAttribute("href") || "");
        if (!parsed) return;
        if (parsed.subPath && parsed.subPath !== "photo" && parsed.subPath !== "video") return;

        let score = 0;
        if (targetStatusId && parsed.statusId === targetStatusId) score += 100;
        if (a.querySelector("time")) score += 40;
        if (headerHandles.has(parsed.handle.toLowerCase())) score += 25;
        const text = normalizeWhitespace(a.textContent || "");
        if (TIMESTAMP_LIKE_TEXT_RE.test(text)) score += 15;
        if (/^(?:查看|View|quoted|source)/i.test(text)) score -= 20;

        if (!parsed.subPath) {
            canonical.push({ handle: parsed.handle, statusId: parsed.statusId, anchor: a, score, index });
        } else {
            mediaFallback.push({ handle: parsed.handle, statusId: parsed.statusId, anchor: a, score, index });
        }
    });

    const pickBest = (list: typeof canonical) => {
        if (list.length === 0) return null;
        list.sort((x, y) => (y.score - x.score) || (x.index - y.index));
        return list[0];
    };

    const bestCanonical = pickBest(canonical);
    if (bestCanonical) {
        return { handle: bestCanonical.handle, statusId: bestCanonical.statusId, anchor: bestCanonical.anchor, isCanonical: true };
    }
    const bestMedia = pickBest(mediaFallback);
    if (bestMedia) {
        return { handle: bestMedia.handle, statusId: bestMedia.statusId, anchor: bestMedia.anchor, isCanonical: false };
    }
    return null;
}

function isInsideSkippedSubtree(el: Element, skipped: Array<Element | null>): boolean {
    for (const root of skipped) {
        if (root && (el === root || root.contains(el))) return true;
    }
    return false;
}

/**
 * 渲染单个正文 DOM 节点为干净文本：保留换行、emoji alt 与正文内联链接/话题，剥离隐藏节点与按钮噪音
 */
function renderInlineBodyText(root: Element): string {
    const out: string[] = [];

    const walk = (node: Node) => {
        if (node.nodeType === 3) {
            const val = node.nodeValue || "";
            if (val) out.push(val);
            return;
        }
        if (node.nodeType !== 1) return;
        const el = node as Element;
        if (isSelfHidden(el)) return;
        const tag = el.tagName.toUpperCase();
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG") return;
        if (tag === "BUTTON" || el.getAttribute("role") === "button") return;
        if (tag === "BR") {
            out.push("\n");
            return;
        }
        if (tag === "IMG") {
            const alt = (el.getAttribute("alt") || "").trim();
            if (alt && alt.length <= 8) out.push(alt);
            return;
        }
        if (tag === "A") {
            const href = (el.getAttribute("href") || "").trim();
            const inner = (el.textContent || "").replace(/\s+/g, " ").trim();
            if (!inner) return;
            // 站内 #hashtag / @mention 直接保留干净可读文本；真实外链保留 [label](url)
            if (/^https?:\/\//i.test(href) && !/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\//i.test(href)) {
                out.push(`[${inner}](${href})`);
            } else {
                out.push(inner);
            }
            return;
        }
        const isBlock = tag === "P" || tag === "DIV" || tag === "LI";
        if (isBlock && out.length > 0 && !out[out.length - 1].endsWith("\n")) {
            out.push("\n");
        }
        for (const child of Array.from(el.childNodes)) {
            walk(child);
        }
        if (isBlock && out.length > 0 && !out[out.length - 1].endsWith("\n")) {
            out.push("\n");
        }
    };

    walk(root);
    return normalizeWhitespace(out.join(""));
}

/**
 * 识别卡片内部嵌套的引用帖（Quote Tweet）容器：
 * 1. 优先匹配 [data-testid="quoteTweet"]；
 * 2. 否则识别带有不同 statusId 的嵌套容器（role="link" / tabindex="0" / blockquote / 含独立子 status 链接的卡片容器），
 *    且该容器不包含主帖的状态链接。
 */
function findQuoteContainer(
    article: Element,
    primaryStatusId: string,
    primaryStatusAnchor: Element | null,
    composerRoot: Element | null,
): { container: Element; statusInfo?: { handle: string; statusId: string; anchor: Element }; fallbackHandle?: string } | null {
    const extractQuoteStatus = (box: Element): { handle: string; statusId: string; anchor: Element } | undefined => {
        const qLinks = Array.from(box.querySelectorAll('a[href*="/status/"]'));
        let fallback: { handle: string; statusId: string; anchor: Element } | undefined;
        for (const a of qLinks) {
            if (isHiddenElement(a) || isInlineBodyStatusLink(a, box)) continue;
            const parsed = parseStatusHref(a.getAttribute("href") || "");
            if (!parsed) continue;
            if (!parsed.subPath) {
                return { handle: parsed.handle, statusId: parsed.statusId, anchor: a };
            }
            if ((parsed.subPath === "photo" || parsed.subPath === "video") && !fallback) {
                fallback = { handle: parsed.handle, statusId: parsed.statusId, anchor: a };
            }
        }
        return fallback;
    };

    // 1. 显式 [data-testid="quoteTweet"]
    const explicit = article.querySelector('[data-testid="quoteTweet"]');
    if (explicit && !isHiddenElement(explicit) && !isInsideSkippedSubtree(explicit, [composerRoot])
        && !(primaryStatusAnchor && explicit.contains(primaryStatusAnchor))) {
        return { container: explicit, statusInfo: extractQuoteStatus(explicit) };
    }

    // 1.5 嵌套子 <article>（X 详情页与新版卡片常见引用结构）
    for (const nestedArt of Array.from(article.querySelectorAll("article"))) {
        if (nestedArt === article || isHiddenElement(nestedArt) || isInsideSkippedSubtree(nestedArt, [composerRoot])) continue;
        if (primaryStatusAnchor && (nestedArt.contains(primaryStatusAnchor) || primaryStatusAnchor.contains(nestedArt))) continue;
        if (isComposerSubtree(nestedArt)) continue;
        const qStatus = extractQuoteStatus(nestedArt);
        const handleMatch = (nestedArt.textContent || "").match(/(?:^|\s)@([A-Za-z0-9_]{1,30})\b/);
        return {
            container: nestedArt,
            statusInfo: qStatus,
            fallbackHandle: handleMatch?.[1],
        };
    }

    // 2. 扫描不同于 primaryStatusId 的其它非内联 /status/<id> 链接
    const anchors = Array.from(article.querySelectorAll('a[href*="/status/"]'));
    for (const a of anchors) {
        if (isHiddenElement(a) || isInsideSkippedSubtree(a, [composerRoot])) continue;
        if (isInlineBodyStatusLink(a, article)) continue;
        const parsed = parseStatusHref(a.getAttribute("href") || "");
        if (!parsed || parsed.statusId === primaryStatusId) continue;
        if (parsed.subPath && !["photo", "video"].includes(parsed.subPath)) continue;

        // 向上寻找合理的引用卡片边界（停在包含 primaryStatusAnchor 之前）
        let cur: Element | null = a.parentElement;
        let candidate: Element | null = null;
        while (cur && cur !== article) {
            if (primaryStatusAnchor && cur.contains(primaryStatusAnchor)) break;
            if (isComposerSubtree(cur)) break;
            const role = cur.getAttribute("role");
            const tag = cur.tagName.toUpperCase();
            if (role === "link" || cur.getAttribute("tabindex") === "0" || tag === "BLOCKQUOTE" || tag === "SECTION" || tag === "ARTICLE") {
                candidate = cur;
            } else if (!candidate && cur.querySelectorAll('[dir="auto"], [data-testid="tweetText"], [lang]').length >= 2) {
                candidate = cur;
            }
            cur = cur.parentElement;
        }
        if (candidate) {
            return { container: candidate, statusInfo: { handle: parsed.handle, statusId: parsed.statusId, anchor: a } };
        }
    }

    // 3. 兜底识别无内嵌 /status/ 链接的 JS 跳转型引用帖容器（X 2026 常见：<div role="link" tabindex="0"> 内含引用作者与正文）
    for (const box of Array.from(article.querySelectorAll('[role="link"][tabindex="0"], [role="link"]'))) {
        if (box === article || isInsideSkippedSubtree(box, [composerRoot])) continue;
        if (primaryStatusAnchor && (box.contains(primaryStatusAnchor) || primaryStatusAnchor.contains(box))) continue;
        if (!isQuoteRoleLinkBox(box, article)) continue;
        const handleMatch = (box.textContent || "").match(/(?:^|\s)@([A-Za-z0-9_]{1,30})\b/);
        return {
            container: box,
            statusInfo: extractQuoteStatus(box),
            fallbackHandle: handleMatch?.[1],
        };
    }

    return null;
}

function extractAuthorMeta(
    scope: Element,
    expectedHandle: string | undefined,
    skipped: Array<Element | null>,
): { authorName?: string; authorHandle?: string } {
    let authorName: string | undefined;
    let authorHandle: string | undefined = expectedHandle;

    // 1. 兼容旧版 [data-testid="User-Name"]
    const userNameBox = scope.querySelector('[data-testid="User-Name"], [data-testid="UserName"]');
    if (userNameBox && !isInsideSkippedSubtree(userNameBox, skipped)) {
        const spans = Array.from(userNameBox.querySelectorAll("span, div[dir='auto'], a"))
            .map((el) => normalizeWhitespace(el.textContent || ""))
            .filter(Boolean);
        for (const s of spans) {
            const hm = s.match(/^@([A-Za-z0-9_]{1,30})$/);
            if (hm) {
                if (!authorHandle) authorHandle = hm[1];
                continue;
            }
            if (!authorName && !s.startsWith("@") && !/^[·•·]$/.test(s) && !isUiChromeLine(s)) {
                authorName = s;
            }
        }
    }

    // 2. 新版无 data-testid：基于作者 profile 链接 /<handle> 识别显示名与 @handle
    const links = Array.from(scope.querySelectorAll("a[href]"));
    for (const a of links) {
        if (isInsideSkippedSubtree(a, skipped) || isHiddenElement(a)) continue;
        if (a.querySelector("img")) continue; // 跳过头像图片链接
        const href = a.getAttribute("href") || "";
        const m = href.match(USER_PROFILE_HREF_RE);
        if (!m) continue;
        const linkHandle = m[1];
        if (RESERVED_X_PATHS.has(linkHandle.toLowerCase())) continue;
        if (expectedHandle && linkHandle.toLowerCase() !== expectedHandle.toLowerCase()) continue;

        const text = normalizeWhitespace(a.textContent || "");
        if (!text) continue;
        const hm = text.match(/^@([A-Za-z0-9_]{1,30})$/);
        if (hm) {
            if (!authorHandle) authorHandle = hm[1];
        } else if (!authorName && !text.startsWith("@") && !isUiChromeLine(text)) {
            authorName = text;
            if (!authorHandle) authorHandle = linkHandle;
        }
    }

    return { authorName, authorHandle };
}

function extractBodyFromScope(
    scope: Element,
    skipped: Array<Element | null>,
    primaryStatusAnchor: Element | null,
    authorName?: string,
    authorHandle?: string,
): { body: string; hasBody: boolean } {
    // 策略 1：优先使用旧版明确标记 [data-testid="tweetText"]
    const explicitNodes = Array.from(scope.querySelectorAll('[data-testid="tweetText"]')).filter(
        (el) => !isHiddenElement(el) && !isInsideSkippedSubtree(el, skipped),
    );
    if (explicitNodes.length > 0) {
        const blocks: string[] = [];
        const seen = new Set<string>();
        for (const el of explicitNodes) {
            if (explicitNodes.some((other) => other !== el && other.contains(el))) continue;
            const rendered = renderInlineBodyText(el);
            if (!rendered || isUiChromeLine(rendered, authorName, authorHandle)) continue;
            if (!seen.has(rendered)) {
                seen.add(rendered);
                blocks.push(rendered);
            }
        }
        const body = blocks.join("\n\n").trim();
        return { body, hasBody: body.length > 0 };
    }

    // 策略 2：2026 新版无 data-testid —— 在当前卡片范围内提取非链接/非按钮/非作者/非互动区的独立正文块
    // 特别注意：
    // 1. 卡片内去重必须限定在 scope 内部，绝不可越界查到 <html lang="...">；
    // 2. 允许正文段落内包含内联 /status/ 超链接，仅拒绝包含本卡片规范时间戳链接、嵌套卡片、互动栏或头像的外层结构容器。
    const rawCandidates = Array.from(scope.querySelectorAll('div[dir="auto"], p[dir="auto"], div[lang], p[lang]')).filter((el) => {
        if (isHiddenElement(el) || isInsideSkippedSubtree(el, skipped)) return false;
        if (primaryStatusAnchor && (el === primaryStatusAnchor || el.contains(primaryStatusAnchor))) {
            return false;
        }
        if (skipped.some((s) => s && (el === s || el.contains(s)))) {
            return false;
        }
        // 拒绝包裹整张卡片、嵌套引用卡片、互动栏或作者头像的外层结构容器
        if (el.querySelector('article, [data-testid="quoteTweet"], [role="group"], [data-testid="User-Name"], [data-testid="UserName"], img[src*="profile_images"]')) {
            return false;
        }
        // 检查祖先，但只检查到 scope 内部为止（不越过 <article> / quoteContainer 边界）
        let cur: Element | null = el;
        while (cur && cur !== scope) {
            if (cur.matches(EXCLUDED_BODY_ANCESTORS)) return false;
            cur = cur.parentElement;
        }
        return true;
    });

    // 仅在当前 scope 内去重嵌套祖先，避免重复提取
    const topLevelCandidates = rawCandidates.filter(
        (el) => !rawCandidates.some((other) => other !== el && other.contains(el)),
    );

    const blocks: string[] = [];
    const seen = new Set<string>();
    for (const el of topLevelCandidates) {
        const rendered = renderInlineBodyText(el);
        if (!rendered) continue;
        if (isUiChromeLine(rendered, authorName, authorHandle)) continue;
        // 过滤仅包含单个 @handle 或短时间格式（如 "4:50 · 2006年3月22日" / "3小时" / "Mar 21"）的元信息块
        if (/^(?:\d{1,2}:\d{2}\s*[·•]\s*\d{4}年|\d+\s*(?:秒|分钟|小时|天|[smhd])|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}(?:,\s*\d{4})?)$/i.test(rendered)) {
            continue;
        }
        if (!seen.has(rendered)) {
            seen.add(rendered);
            blocks.push(rendered);
        }
    }

    const body = blocks.join("\n\n").trim();
    return { body, hasBody: body.length > 0 };
}

function extractMediaUrls(scope: Element, skipped: Array<Element | null>): string[] {
    const urls: string[] = [];
    const seen = new Set<string>();
    for (const img of Array.from(scope.querySelectorAll("img[src]"))) {
        if (isHiddenElement(img) || isInsideSkippedSubtree(img, skipped)) continue;
        const src = (img.getAttribute("src") || "").trim();
        if (!src || !/^https?:\/\//i.test(src)) continue;
        // 排除用户头像、小图标与表情图
        if (/\/profile_images\/|\/profile_banners\/|\/emoji\/|twemoji|abs-0\.twimg\.com\/emoji/i.test(src)) continue;
        if (img.closest('[data-testid="Tweet-User-Avatar"], [data-testid="UserAvatar-Container"]')) continue;
        const isKnownMedia = /pbs\.twimg\.com\/(?:media|ext_tw_video_thumb|amplify_video_thumb|card_img|tweet_video_thumb)\//i.test(src)
            || Boolean(img.closest('[data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="card.layoutLarge.media"]'));
        if (!isKnownMedia) continue;
        if (!seen.has(src)) {
            seen.add(src);
            urls.push(src);
        }
    }
    return urls;
}

function extractSingleArticle(article: Element, targetStatusId?: string): ExtractedXTweet | null {
    if (isHiddenElement(article)) return null;
    if (article.closest('nav, aside, [role="complementary"], [data-testid="sidebarColumn"], [data-testid="DMDrawer"]')) {
        return null;
    }

    // 1. 先粗定位内嵌回复框，再精准确定当前卡片自己的规范 /<handle>/status/<id> 链接
    //    （排除隐藏子树、嵌套引用卡片、正文内联链接与回复框）
    const preliminaryComposerRoot = findEmbeddedComposerRoot(article, null);
    const chosenStatus = selectPrimaryStatus(article, preliminaryComposerRoot, targetStatusId);
    if (!chosenStatus) return null;

    // 2. 基于最终主状态链接精确定位内嵌回复框与嵌套引用帖容器
    const composerRoot = findEmbeddedComposerRoot(article, chosenStatus.anchor);
    const quoteInfo = findQuoteContainer(article, chosenStatus.statusId, chosenStatus.anchor, composerRoot);
    const skippedMain: Array<Element | null> = [composerRoot, quoteInfo?.container ?? null];

    // 3. 作者、句柄与时间
    const { authorName, authorHandle } = extractAuthorMeta(article, chosenStatus.handle, skippedMain);
    const timeEl = article.querySelector("time");
    let timeText: string | undefined;
    if (timeEl && !isHiddenElement(timeEl) && !isInsideSkippedSubtree(timeEl, skippedMain)) {
        timeText = normalizeWhitespace(timeEl.textContent || timeEl.getAttribute("datetime") || "") || undefined;
    }
    if (!timeText && chosenStatus.isCanonical) {
        const anchorText = normalizeWhitespace(chosenStatus.anchor.textContent || "");
        if (anchorText && anchorText.length <= 40 && !/^查看|View/i.test(anchorText)) {
            timeText = anchorText;
        }
    }

    // 4. 转帖/置顶上下文提示（仅作头部轻注，绝不当正文）
    let socialContext: string | undefined;
    const scEl = article.querySelector('[data-testid="socialContext"]');
    if (scEl && !isHiddenElement(scEl) && !isInsideSkippedSubtree(scEl, skippedMain)) {
        socialContext = normalizeWhitespace(scEl.textContent || "") || undefined;
    }

    // 5. 提取主帖独立正文
    const { body, hasBody } = extractBodyFromScope(article, skippedMain, chosenStatus.anchor, authorName, authorHandle);
    const isTranslatedView = hasBody && TRANSLATION_MARKER_RE.test(article.textContent || "");

    // 6. 提取引用帖（如有）
    let quote: ExtractedXQuote | undefined;
    if (quoteInfo) {
        const expectedQHandle = quoteInfo.statusInfo?.handle ?? quoteInfo.fallbackHandle;
        const qMeta = extractAuthorMeta(quoteInfo.container, expectedQHandle, [composerRoot]);
        const qBody = extractBodyFromScope(
            quoteInfo.container,
            [composerRoot],
            quoteInfo.statusInfo?.anchor ?? null,
            qMeta.authorName,
            qMeta.authorHandle,
        );
        if (qBody.hasBody || quoteInfo.statusInfo) {
            quote = {
                authorName: qMeta.authorName,
                authorHandle: qMeta.authorHandle ?? expectedQHandle,
                statusId: quoteInfo.statusInfo?.statusId,
                statusUrl: quoteInfo.statusInfo
                    ? canonicalStatusUrl(quoteInfo.statusInfo.handle, quoteInfo.statusInfo.statusId)
                    : undefined,
                body: qBody.body,
                hasBody: qBody.hasBody,
            };
        }
    }

    // 7. 媒体配图（排除头像）与互动摘要（仅读取干净的 group aria-label）
    const mediaUrls = extractMediaUrls(article, skippedMain);
    let engagementLabel: string | undefined;
    const groups = Array.from(article.querySelectorAll('[role="group"][aria-label]'));
    for (const g of groups) {
        if (isInsideSkippedSubtree(g, skippedMain)) continue;
        const label = normalizeWhitespace(g.getAttribute("aria-label") || "");
        if (label && /回复|转帖|点赞|收藏|repl|repost|like|bookmark|view/i.test(label)) {
            engagementLabel = label;
            break;
        }
    }

    // 8. 纯空壳卡片防误报：既无文字正文、又无引用帖、又无媒体配图（仅剩作者名/链接/互动按钮）时仍保留条目或过滤？
    // 严格约束：至少有正文、引用帖或媒体配图之一，才视为有实质内容的推文；仅含孤立导航链接的无内容壳跳过。
    if (!hasBody && !quote?.hasBody && mediaUrls.length === 0) {
        return null;
    }

    return {
        authorName,
        authorHandle: authorHandle ?? chosenStatus.handle,
        statusId: chosenStatus.statusId,
        statusUrl: canonicalStatusUrl(chosenStatus.handle, chosenStatus.statusId),
        timeText,
        socialContext,
        body,
        hasBody,
        isTranslatedView,
        quote,
        mediaUrls,
        engagementLabel,
    };
}

export function extractXStructured(document: Document, url: string): XExtractionResult | null {
    if (!isXUrl(url)) return null;

    const urlStatusMatch = url.match(/\/(?:[A-Za-z0-9_]+)\/status\/(\d+)/i);
    const isStatusDetailPage = Boolean(urlStatusMatch);
    const targetStatusId = urlStatusMatch?.[1];

    const articles = Array.from(document.querySelectorAll("article"));
    if (articles.length === 0) return null;

    const tweets: ExtractedXTweet[] = [];
    const seenStatusIds = new Set<string>();
    let skippedEmptyOrNavArticles = 0;
    let statusArticles = 0;

    for (const art of articles) {
        // 跳过嵌套在另一个已处理 <article> 内部的引用子 article
        if (art.parentElement?.closest("article")) continue;
        if (Array.from(art.querySelectorAll('a[href*="/status/"]')).some((a) => !isHiddenElement(a) && Boolean(parseStatusHref(a.getAttribute("href") || "")))) {
            statusArticles++;
        }
        const extracted = extractSingleArticle(art, targetStatusId);
        if (!extracted) {
            skippedEmptyOrNavArticles++;
            continue;
        }
        if (seenStatusIds.has(extracted.statusId)) continue;
        seenStatusIds.add(extracted.statusId);
        tweets.push(extracted);
    }

    if (tweets.length === 0) return null;

    const tweetsWithBody = tweets.filter((t) => t.hasBody).length;
    const mediaOnlyTweets = tweets.filter((t) => !t.hasBody && t.mediaUrls.length > 0).length;
    const quotedTweets = tweets.filter((t) => Boolean(t.quote)).length;

    return {
        isStatusDetailPage,
        targetStatusId,
        tweets,
        stats: {
            totalArticles: articles.length,
            statusArticles,
            extractedTweets: tweets.length,
            tweetsWithBody,
            mediaOnlyTweets,
            quotedTweets,
            skippedEmptyOrNavArticles,
        },
    };
}

export function hasEmptyStatusTweetShell(document: Document, url: string): boolean {
    if (!isXUrl(url)) return false;
    const topArticles = Array.from(document.querySelectorAll("article")).filter(
        (art) => !art.parentElement?.closest("article") && !isHiddenElement(art) && !art.closest('nav, aside, [role="complementary"], [data-testid="sidebarColumn"]'),
    );
    const statusArticles = topArticles.filter((art) =>
        Array.from(art.querySelectorAll('a[href*="/status/"]')).some((a) => !isHiddenElement(a) && Boolean(parseStatusHref(a.getAttribute("href") || ""))),
    );
    if (statusArticles.length === 0) return false;
    return extractXStructured(document, url) === null;
}

function formatSingleTweetMarkdown(tweet: ExtractedXTweet): string {
    const lines: string[] = [];
    const authorLabel = tweet.authorName && tweet.authorHandle
        ? `${tweet.authorName} (@${tweet.authorHandle})`
        : tweet.authorHandle
            ? `@${tweet.authorHandle}`
            : tweet.authorName || "未知作者";
    const headingParts = [authorLabel, tweet.timeText].filter(Boolean);
    lines.push(`### ${headingParts.join(" · ")}`);
    if (tweet.socialContext) {
        lines.push(`*${tweet.socialContext}*`);
    }
    lines.push(`链接: ${tweet.statusUrl}`);
    lines.push("");

    if (tweet.hasBody) {
        lines.push(tweet.body);
        if (tweet.isTranslatedView) {
            lines.push("");
            lines.push("*(注：页面当前呈现为 X 自动翻译文本)*");
        }
    } else if (tweet.mediaUrls.length > 0) {
        lines.push("*(纯媒体帖，无文字正文)*");
    }

    if (tweet.quote) {
        lines.push("");
        const qAuthor = tweet.quote.authorName && tweet.quote.authorHandle
            ? `${tweet.quote.authorName} (@${tweet.quote.authorHandle})`
            : tweet.quote.authorHandle
                ? `@${tweet.quote.authorHandle}`
                : "引用帖";
        const qHeader = tweet.quote.statusUrl
            ? `> **引用 ${qAuthor}** (${tweet.quote.statusUrl})`
            : `> **引用 ${qAuthor}**`;
        lines.push(qHeader);
        if (tweet.quote.hasBody) {
            for (const qLine of tweet.quote.body.split("\n")) {
                lines.push(`> ${qLine}`);
            }
        }
    }

    if (tweet.mediaUrls.length > 0) {
        lines.push("");
        tweet.mediaUrls.forEach((u, idx) => {
            lines.push(`![媒体 ${idx + 1}](${u})`);
        });
    }

    if (tweet.engagementLabel) {
        lines.push("");
        lines.push(`互动: ${tweet.engagementLabel}`);
    }

    return lines.join("\n").trim();
}

export function extractXMarkdown(
    document: Document,
    url: string,
    docTitle: string,
): { content: string; result: XExtractionResult } | null {
    const result = extractXStructured(document, url);
    if (!result || result.tweets.length === 0) return null;

    const blocks: string[] = [`# ${docTitle || "X"}`];
    if (result.isStatusDetailPage && result.targetStatusId) {
        const mainTweet = result.tweets.find((t) => t.statusId === result.targetStatusId);
        const replies = result.tweets.filter((t) => t.statusId !== result.targetStatusId);
        if (mainTweet) {
            blocks.push("## 主帖\n\n" + formatSingleTweetMarkdown(mainTweet));
        } else if (replies.length > 0) {
            blocks.push(`> ⚠️ 未确认目标帖正文，以下为回复（目标状态 ID: ${result.targetStatusId}）`);
        }
        if (replies.length > 0) {
            blocks.push("## 回复\n\n" + replies.map(formatSingleTweetMarkdown).join("\n\n---\n\n"));
        }
    } else {
        blocks.push(result.tweets.map(formatSingleTweetMarkdown).join("\n\n---\n\n"));
    }

    return {
        content: blocks.join("\n\n"),
        result,
    };
}
