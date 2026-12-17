import type { ElementHandle, Page } from 'playwright';
import { performance } from 'node:perf_hooks';
import { remainingRequestMs, throwIfRequestExpired } from './request-context.js';
import {
    DocumentChangedError,
    isNavigationReadError,
    NavigationReadError,
    readDuringNavigation,
} from './navigation-read.js';
import { getSharp } from './sharp-runtime.js';

export interface ScrollStateSnapshot {
    mode: 'window' | 'container';
    scroll: number;
    height: number;
    clientHeight: number;
    documentVersion: number;
}

export interface FullPageContainerCapture {
    buffer: Buffer;
    detail: string;
    segments: number;
    totalHeight: number;
    truncated: boolean;
}

const MAX_CONTAINER_STITCH_PHYSICAL_HEIGHT = 16000;
const MAX_CONTAINER_STITCH_SEGMENTS = 16;

async function pauseWithDeadline(durationMs: number): Promise<void> {
    if (durationMs > 0) {
        await new Promise<void>(resolve => setTimeout(resolve, durationMs));
    }
    throwIfRequestExpired();
}

/**
 * Self-contained browser-side helper that resolves the primary embedded scroll
 * container only when the root document itself is scroll-locked (`overflow: hidden|clip`)
 * or has negligible overflow (`<= 24px`) while a dominant content container holds the
 * main vertical flow.
 *
 * Returns null for ordinary window-scrolling pages (including short pages with
 * docOverflow > 24px containing code blocks or sidebars).
 */
function findPrimaryEmbeddedContainerInDoc(minOverflowPx: number): HTMLElement | null {
    if (!document.body) return null;
    const docElem = document.documentElement;
    const viewW = docElem?.clientWidth || window.innerWidth;
    const viewH = docElem?.clientHeight || window.innerHeight;
    const docHeight = Math.max(document.body.scrollHeight, docElem?.scrollHeight ?? 0);
    const docOverflow = Math.max(0, docHeight - viewH);
    const htmlOvY = docElem ? window.getComputedStyle(docElem).overflowY : '';
    const bodyOvY = window.getComputedStyle(document.body).overflowY;
    const htmlLocked = /^(hidden|clip)$/i.test(htmlOvY);
    const bodyLocked = /^(hidden|clip)$/i.test(bodyOvY);

    // Case 1: html is locked (height:100%; overflow:hidden) while body itself is the scrollable element
    if (htmlLocked && /^(auto|scroll|overlay)$/i.test(bodyOvY)
        && document.body.scrollHeight - document.body.clientHeight > minOverflowPx) {
        return document.body;
    }

    const rootLocked = htmlLocked || (bodyLocked && (docElem?.scrollHeight ?? 0) <= document.body.scrollHeight + 4);

    // Ordinary window-scrolling page: never hijack scroll/fullPage for an inner widget
    if (!rootLocked && docOverflow > 24) {
        return null;
    }

    // When root is not explicitly locked (docOverflow <= 24), require a dominant main-pane container (>=55% w & h)
    // When root is explicitly locked, allow standard app-shell content panes (>=40% w, >=35% h)
    const minWidth = rootLocked
        ? Math.max(240, viewW * 0.4)
        : Math.max(260, viewW * 0.55);
    const minHeight = rootLocked
        ? Math.max(200, viewH * 0.35)
        : Math.max(260, viewH * 0.55);

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    let scanned = 0;
    let best: HTMLElement | null = null;
    let bestScore = 0;
    for (let node = walker.nextNode() as HTMLElement | null; node && scanned < 6000; node = walker.nextNode() as HTMLElement | null) {
        scanned++;
        if (node === document.body || node === docElem) continue;
        const overflowPx = node.scrollHeight - node.clientHeight;
        if (overflowPx <= minOverflowPx) continue;
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
        if (!/^(auto|scroll|overlay)$/i.test(style.overflowY)) continue;
        const rect = node.getBoundingClientRect();
        if (rect.width < minWidth || rect.height < minHeight) continue;
        if (rect.bottom <= 0 || rect.top >= viewH || rect.right <= 0 || rect.left >= viewW) continue;
        // Never treat auxiliary widgets/code blocks/sidebars as the page scroll container unless near full viewport
        if (/^(TEXTAREA|SELECT|PRE|CODE|ASIDE|NAV)$/i.test(node.tagName)
            && (rect.width < viewW * 0.8 || rect.height < viewH * 0.7)) {
            continue;
        }
        const visibleW = Math.min(rect.right, viewW) - Math.max(rect.left, 0);
        const visibleH = Math.min(rect.bottom, viewH) - Math.max(rect.top, 0);
        if (visibleW < minWidth * 0.8 || visibleH < minHeight * 0.8) continue;
        const textLen = node.innerText ? node.innerText.length : 0;
        const textBonus = Math.min(2, 1 + textLen / 1000);
        const overflowRatio = Math.min(12, 1 + overflowPx / Math.max(1, node.clientHeight));
        const score = visibleW * visibleH * overflowRatio * textBonus;
        if (score > bestScore) {
            bestScore = score;
            best = node;
        }
    }
    return best;
}

async function resolveEmbeddedContainerHandle(page: Page, minOverflowPx: number): Promise<ElementHandle<HTMLElement> | null> {
    const jsHandle = await page.evaluateHandle(findPrimaryEmbeddedContainerInDoc, minOverflowPx);
    const el = jsHandle.asElement() as ElementHandle<HTMLElement> | null;
    if (!el) {
        await jsHandle.dispose().catch(() => undefined);
        return null;
    }
    return el;
}

/**
 * Scroll either the window (normal documents) or the primary embedded scrollable
 * container (app-shell SPAs where html/body are scroll-locked).
 * Locks onto the same ElementHandle across steps to prevent mid-scroll container drift.
 */
export async function scrollPageContainerAware(
    page: Page,
    count: number,
    direction: 'up' | 'down' = 'down',
    waitAfterScroll?: (page: Page, maxWaitMs: number, minimumObserveMs: number) => Promise<unknown>,
): Promise<void> {
    const settleAfterScroll = waitAfterScroll ?? (async (targetPage: Page, maxWait: number, minimumObserveMs: number) => {
        const { waitForPageReadiness } = await import('./readiness.js');
        await waitForPageReadiness(targetPage, { mode: 'content', maxWait, minimumObserveMs });
    });

    let lockedContainer: ElementHandle<HTMLElement> | null = null;
    let lockedDocumentVersion: number | null = null;

    const releaseHandle = async () => {
        if (lockedContainer) {
            await lockedContainer.dispose().catch(() => undefined);
            lockedContainer = null;
            lockedDocumentVersion = null;
        }
    };

    const readPosition = (phase: string) => readDuringNavigation<ScrollStateSnapshot>(page, async () => {
        const docVersion = await page.evaluate(() => (document.body ? performance.timeOrigin : null));
        if (docVersion === null) {
            await page.locator('body').waitFor({ state: 'attached', timeout: Math.max(1, remainingRequestMs()) });
            throw new DocumentChangedError();
        }
        if (lockedContainer && lockedDocumentVersion !== docVersion) {
            await releaseHandle();
        }
        if (!lockedContainer) {
            lockedContainer = await resolveEmbeddedContainerHandle(page, 80);
            if (lockedContainer) lockedDocumentVersion = docVersion;
        }
        if (lockedContainer) {
            const snap = await lockedContainer.evaluate((el): ScrollStateSnapshot | null => {
                if (!el.isConnected) return null;
                return {
                    mode: 'container',
                    scroll: Math.round(el.scrollTop),
                    height: el.scrollHeight,
                    clientHeight: el.clientHeight,
                    documentVersion: performance.timeOrigin,
                };
            }).catch(() => null);
            if (snap) return snap;
            await releaseHandle();
        }
        const winSnap = await page.evaluate((): ScrollStateSnapshot | null => (document.body ? {
            mode: 'window',
            scroll: Math.round(window.scrollY),
            height: Math.max(document.body.scrollHeight, document.documentElement?.scrollHeight ?? 0),
            clientHeight: window.innerHeight,
            documentVersion: performance.timeOrigin,
        } : null));
        if (winSnap) return winSnap;
        await page.locator('body').waitFor({ state: 'attached', timeout: Math.max(1, remainingRequestMs()) });
        throw new DocumentChangedError();
    }, { phase });

    try {
        for (let i = 0; i < count; i++) {
            try {
                throwIfRequestExpired();
                const previous = await readPosition('scroll.before');
                const prevScroll = previous.scroll;
                const prevHeight = previous.height;

                const activeContainer = lockedContainer as ElementHandle<HTMLElement> | null;
                if (previous.mode === 'container' && activeContainer) {
                    await activeContainer.evaluate((el, dir) => {
                        const before = el.scrollTop;
                        const nextTop = dir === 'up'
                            ? 0
                            : Math.min(el.scrollHeight, el.scrollTop + Math.max(Math.round(el.clientHeight * 0.9), 500));
                        if (typeof el.scrollTo === 'function') {
                            el.scrollTo({ top: nextTop, behavior: 'instant' as ScrollBehavior });
                        } else {
                            el.scrollTop = nextTop;
                        }
                        if (el.scrollTop !== before) {
                            return new Promise<void>(resolve => {
                                let done = false;
                                let sawScroll = false;
                                el.addEventListener('scroll', () => { sawScroll = true; }, { once: true });
                                setTimeout(() => {
                                    if (!done) {
                                        done = true;
                                        if (!sawScroll) el.dispatchEvent(new Event('scroll'));
                                        resolve();
                                    }
                                }, 120);
                                requestAnimationFrame(() => requestAnimationFrame(() => {
                                    if (!done) {
                                        done = true;
                                        if (!sawScroll) el.dispatchEvent(new Event('scroll'));
                                        resolve();
                                    }
                                }));
                            });
                        }
                    }, direction);
                } else {
                    await page.evaluate(({ dir, targetHeight, documentVersion }) => {
                        if (performance.timeOrigin !== documentVersion) return;
                        if (dir === 'up') {
                            window.scrollTo({ top: 0, behavior: 'smooth' });
                        } else {
                            window.scrollTo({ top: targetHeight, behavior: 'smooth' });
                        }
                    }, {
                        dir: direction,
                        targetHeight: prevHeight,
                        documentVersion: previous.documentVersion,
                    });
                }

                await settleAfterScroll(page, 4000, 1000);

                const current = await readPosition('scroll.after');
                const newScroll = current.scroll;
                const newHeight = current.height;
                const targetTag = current.mode === 'container' ? ' (container)' : '';

                console.error(
                    `[web-fetcher] 滚动${direction === 'up' ? '↑' : '↓'} ${i + 1}/${count}${targetTag}，${current.mode === 'container' ? 'scrollTop' : 'scrollY'}: ${prevScroll} → ${newScroll}，页面高度: ${prevHeight} → ${newHeight}`
                );

                if (newScroll === prevScroll && newHeight === prevHeight) {
                    console.error(`[web-fetcher] 页面已滚动到${direction === 'up' ? '顶部' : '底部'}，停止滚动`);
                    break;
                }
            } catch (error) {
                if (isNavigationReadError(error)) {
                    await releaseHandle();
                    console.error(`[web-fetcher] 滚动 ${i + 1}/${count} 时页面发生导航，等待当前文档后处理下一步`);
                    await settleAfterScroll(page, Math.min(4000, remainingRequestMs()), 500);
                    continue;
                }
                throw error;
            }
        }
    } finally {
        await releaseHandle();
    }
}

/**
 * Scroll through either window or an embedded primary scroll container to prime
 * lazy-loaded images, then restore the exact original scroll offset using
 * `behavior: 'instant'` (immune to CSS `scroll-behavior: smooth`).
 *
 * Preserves the exact three-stage page.evaluate signature expected by
 * readiness-navigation-budget tests:
 *  1) initial state callback references `scrollX`
 *  2) step scroll callback receives numeric `top` position
 *  3) restore callback receives `{ x, y, height, documentVersion, ... }`
 */
export async function primeLazyImagesContainerAware(
    page: Page,
    deadline: number,
): Promise<{ complete: boolean; documentVersion: number }> {
    const remaining = Math.max(0, deadline - performance.now());
    const workDeadline = deadline - Math.min(250, remaining / 4);
    const original = await readDuringNavigation<{
        x: number;
        y: number;
        height: number;
        documentVersion: number;
        container?: boolean;
    }>(page, () => page.evaluate(() => {
        if (document.body) {
            const docElem = document.documentElement;
            const docHeight = Math.max(document.body.scrollHeight, docElem?.scrollHeight ?? 0);
            const docOverflow = Math.max(0, docHeight - window.innerHeight);
            const htmlOvY = docElem ? window.getComputedStyle(docElem).overflowY : '';
            const bodyOvY = window.getComputedStyle(document.body).overflowY;
            const htmlLocked = /^(hidden|clip)$/i.test(htmlOvY);
            const bodyLocked = /^(hidden|clip)$/i.test(bodyOvY);

            let best: HTMLElement | null = null;
            if (htmlLocked && /^(auto|scroll|overlay)$/i.test(bodyOvY)
                && document.body.scrollHeight - document.body.clientHeight > 80) {
                best = document.body;
            } else {
                const rootLocked = htmlLocked || (bodyLocked && (docElem?.scrollHeight ?? 0) <= document.body.scrollHeight + 4);
                if (rootLocked || docOverflow <= 24) {
                    const minWidth = rootLocked ? Math.max(280, window.innerWidth * 0.4) : Math.max(360, window.innerWidth * 0.55);
                    const minHeight = rootLocked ? Math.max(200, window.innerHeight * 0.35) : Math.max(260, window.innerHeight * 0.55);
                    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
                    let scanned = 0;
                    let bestScore = 0;
                    for (let node = walker.nextNode() as HTMLElement | null; node && scanned < 6000; node = walker.nextNode() as HTMLElement | null) {
                        scanned++;
                        if (node === document.body || node === docElem) continue;
                        const overflowPx = node.scrollHeight - node.clientHeight;
                        if (overflowPx <= 80) continue;
                        const style = window.getComputedStyle(node);
                        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
                        if (!/^(auto|scroll|overlay)$/i.test(style.overflowY)) continue;
                        const rect = node.getBoundingClientRect();
                        if (rect.width < minWidth || rect.height < minHeight) continue;
                        if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) continue;
                        if (/^(TEXTAREA|SELECT|PRE|CODE|ASIDE|NAV)$/i.test(node.tagName)
                            && (rect.width < window.innerWidth * 0.8 || rect.height < window.innerHeight * 0.7)) continue;
                        const visibleW = Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0);
                        const visibleH = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
                        if (visibleW < minWidth * 0.8 || visibleH < minHeight * 0.8) continue;
                        const score = visibleW * visibleH * Math.min(12, 1 + overflowPx / Math.max(1, node.clientHeight));
                        if (score > bestScore) {
                            bestScore = score;
                            best = node;
                        }
                    }
                }
            }
            if (best) {
                return {
                    x: scrollX,
                    y: best.scrollTop,
                    height: best.clientHeight || innerHeight,
                    documentVersion: performance.timeOrigin,
                    container: true,
                };
            }
        }
        return { x: scrollX, y: scrollY, height: innerHeight, documentVersion: performance.timeOrigin };
    }), { phase: 'readiness.visual.scroll-state', timeoutMs: Math.max(0, workDeadline - performance.now()) });

    let reachedBottom = false;
    let moved = false;
    let restored = false;
    try {
        for (let step = 0; step < 30 && performance.now() + 100 < workDeadline; step++) {
            const position = step * Math.max(200, original.height - 80);
            moved = true;
            const result = await readDuringNavigation(page, () => page.evaluate(top => {
                if (document.body) {
                    const docElem = document.documentElement;
                    const docHeight = Math.max(document.body.scrollHeight, docElem?.scrollHeight ?? 0);
                    const docOverflow = Math.max(0, docHeight - window.innerHeight);
                    const htmlOvY = docElem ? window.getComputedStyle(docElem).overflowY : '';
                    const bodyOvY = window.getComputedStyle(document.body).overflowY;
                    const htmlLocked = /^(hidden|clip)$/i.test(htmlOvY);
                    const bodyLocked = /^(hidden|clip)$/i.test(bodyOvY);

                    let best: HTMLElement | null = null;
                    if (htmlLocked && /^(auto|scroll|overlay)$/i.test(bodyOvY)
                        && document.body.scrollHeight - document.body.clientHeight > 80) {
                        best = document.body;
                    } else {
                        const rootLocked = htmlLocked || (bodyLocked && (docElem?.scrollHeight ?? 0) <= document.body.scrollHeight + 4);
                        if (rootLocked || docOverflow <= 24) {
                            const minWidth = rootLocked ? Math.max(280, window.innerWidth * 0.4) : Math.max(360, window.innerWidth * 0.55);
                            const minHeight = rootLocked ? Math.max(200, window.innerHeight * 0.35) : Math.max(260, window.innerHeight * 0.55);
                            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
                            let scanned = 0;
                            let bestScore = 0;
                            for (let node = walker.nextNode() as HTMLElement | null; node && scanned < 6000; node = walker.nextNode() as HTMLElement | null) {
                                scanned++;
                                if (node === document.body || node === docElem) continue;
                                const overflowPx = node.scrollHeight - node.clientHeight;
                                if (overflowPx <= 80) continue;
                                const style = window.getComputedStyle(node);
                                if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
                                if (!/^(auto|scroll|overlay)$/i.test(style.overflowY)) continue;
                                const rect = node.getBoundingClientRect();
                                if (rect.width < minWidth || rect.height < minHeight) continue;
                                if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) continue;
                                if (/^(TEXTAREA|SELECT|PRE|CODE|ASIDE|NAV)$/i.test(node.tagName)
                                    && (rect.width < window.innerWidth * 0.8 || rect.height < window.innerHeight * 0.7)) continue;
                                const visibleW = Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0);
                                const visibleH = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
                                if (visibleW < minWidth * 0.8 || visibleH < minHeight * 0.8) continue;
                                const score = visibleW * visibleH * Math.min(12, 1 + overflowPx / Math.max(1, node.clientHeight));
                                if (score > bestScore) {
                                    bestScore = score;
                                    best = node;
                                }
                            }
                        }
                    }
                    if (best) {
                        if (typeof best.scrollTo === 'function') {
                            best.scrollTo({ top, behavior: 'instant' as ScrollBehavior });
                        } else {
                            best.scrollTop = top;
                        }
                        return {
                            bottom: best.scrollTop + best.clientHeight,
                            height: best.scrollHeight,
                            documentVersion: performance.timeOrigin,
                        };
                    }
                }
                window.scrollTo({ top, behavior: 'instant' as ScrollBehavior });
                return {
                    bottom: scrollY + innerHeight,
                    height: document.documentElement.scrollHeight,
                    documentVersion: performance.timeOrigin,
                };
            }, position), {
                phase: 'readiness.visual.lazy-scroll',
                maxRetries: 0,
                timeoutMs: Math.max(0, workDeadline - performance.now()),
            });
            if (result.documentVersion !== original.documentVersion) break;
            await pauseWithDeadline(80);
            if (result.bottom >= result.height - 2) {
                reachedBottom = true;
                break;
            }
        }
    } finally {
        throwIfRequestExpired();
        if (moved && !page.isClosed() && performance.now() < deadline) {
            await readDuringNavigation(page, () => page.evaluate(position => {
                if (performance.timeOrigin !== position.documentVersion) return;
                if (position.container && document.body) {
                    const docElem = document.documentElement;
                    const htmlOvY = docElem ? window.getComputedStyle(docElem).overflowY : '';
                    const bodyOvY = window.getComputedStyle(document.body).overflowY;
                    const htmlLocked = /^(hidden|clip)$/i.test(htmlOvY);
                    let best: HTMLElement | null = null;
                    if (htmlLocked && /^(auto|scroll|overlay)$/i.test(bodyOvY)
                        && document.body.scrollHeight - document.body.clientHeight > 80) {
                        best = document.body;
                    } else {
                        const minWidth = Math.max(280, window.innerWidth * 0.4);
                        const minHeight = Math.max(200, window.innerHeight * 0.35);
                        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
                        let scanned = 0;
                        let bestScore = 0;
                        for (let node = walker.nextNode() as HTMLElement | null; node && scanned < 6000; node = walker.nextNode() as HTMLElement | null) {
                            scanned++;
                            if (node === document.body || node === docElem) continue;
                            const overflowPx = node.scrollHeight - node.clientHeight;
                            if (overflowPx <= 80) continue;
                            const style = window.getComputedStyle(node);
                            if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
                            if (!/^(auto|scroll|overlay)$/i.test(style.overflowY)) continue;
                            const rect = node.getBoundingClientRect();
                            if (rect.width < minWidth || rect.height < minHeight) continue;
                            if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) continue;
                            if (/^(TEXTAREA|SELECT|PRE|CODE|ASIDE|NAV)$/i.test(node.tagName)
                                && (rect.width < window.innerWidth * 0.8 || rect.height < window.innerHeight * 0.7)) continue;
                            const visibleW = Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0);
                            const visibleH = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
                            if (visibleW < minWidth * 0.8 || visibleH < minHeight * 0.8) continue;
                            const score = visibleW * visibleH * Math.min(12, 1 + overflowPx / Math.max(1, node.clientHeight));
                            if (score > bestScore) {
                                bestScore = score;
                                best = node;
                            }
                        }
                    }
                    if (best) {
                        if (typeof best.scrollTo === 'function') {
                            best.scrollTo({ top: position.y, behavior: 'instant' as ScrollBehavior });
                        } else {
                            best.scrollTop = position.y;
                        }
                        return;
                    }
                }
                window.scrollTo({ left: position.x, top: position.y, behavior: 'instant' as ScrollBehavior });
            }, original), {
                phase: 'readiness.visual.restore-scroll',
                maxRetries: 0,
                timeoutMs: Math.max(0, deadline - performance.now()),
            }).then(() => { restored = true; }).catch(error => {
                if (!isNavigationReadError(error) && !(error instanceof NavigationReadError && error.diagnostics.code === 'page_read_timeout')) throw error;
            });
        }
    }
    return { complete: reachedBottom && (!moved || restored), documentVersion: original.documentVersion };
}

interface ContainerGeometry {
    documentVersion: number;
    originalTop: number;
    scrollHeight: number;
    clientHeight: number;
    viewportWidth: number;
    viewportHeight: number;
    dpr: number;
    contentRect: { left: number; top: number; width: number; height: number; bottom: number };
    safeTop: number;
    safeBottom: number;
}

/**
 * Capture a full-length screenshot for app-shell SPAs where window itself is
 * scroll-locked or has negligible overflow (`<= 24px`) while a dominant embedded
 * container scrolls vertically.
 *
 * Key guarantees:
 *  - Locks onto a single ElementHandle (zero DOM mutation, zero mid-scroll drift)
 *  - Uses `scrollTo({ behavior: 'instant' })` (immune to CSS `scroll-behavior: smooth`)
 *  - Bounds total output height in physical pixels (accounting for DPR)
 *  - Keeps fixed bottom footers (below the scroll container) at the true bottom of the
 *    stitched image instead of embedding them between page 1 and page 2
 *  - Unconditionally restores original scrollTop on the exact locked element
 *
 * Returns null for ordinary window-scrolling pages so caller falls back to native
 * Playwright `page.screenshot({ fullPage: true })`.
 */
export async function captureFullPageScrollContainer(
    page: Page,
    jpegQuality: number,
    options: { maxHeight?: number; maxSegments?: number } = {},
): Promise<FullPageContainerCapture | null> {
    throwIfRequestExpired();
    const containerHandle = await resolveEmbeddedContainerHandle(page, 120).catch(() => null);
    if (!containerHandle) return null;

    const slices: Array<{ png: Buffer; leftCss: number; cssHeight: number }> = [];
    let footerSlice: { png: Buffer; leftCss: number; cssHeight: number } | null = null;
    let geometry: ContainerGeometry | null = null;
    let truncated = false;

    try {
        const pwViewport = page.viewportSize();
        geometry = await containerHandle.evaluate((el, vp): ContainerGeometry | null => {
            if (!el.isConnected) return null;
            const viewW = vp?.width || document.documentElement?.clientWidth || window.innerWidth;
            const viewH = vp?.height || document.documentElement?.clientHeight || window.innerHeight;
            const style = window.getComputedStyle(el);
            const borderTop = parseFloat(style.borderTopWidth) || 0;
            const borderLeft = parseFloat(style.borderLeftWidth) || 0;
            const rect = el.getBoundingClientRect();
            const rawLeft = rect.left + borderLeft;
            const rawTop = rect.top + borderTop;
            const rawRight = rawLeft + el.clientWidth;
            const rawBottom = rawTop + el.clientHeight;

            const clampedLeft = Math.max(0, Math.floor(rawLeft));
            const clampedTop = Math.max(0, Math.floor(rawTop));
            const clampedRight = Math.min(viewW, Math.floor(rawRight));
            const clampedBottom = Math.min(viewH, Math.floor(rawBottom));
            const width = clampedRight - clampedLeft;
            const height = clampedBottom - clampedTop;
            if (width < 240 || height < 160) return null;

            // Detect real visual overlays (fixed/sticky/sibling bars such as bottom CTA buttons or disclaimers)
            // occluding the bottom or top band of the scroll container using native hit-testing.
            let safeTop = clampedTop;
            let safeBottom = clampedBottom;
            const sampleXs = [
                clampedLeft + Math.round(width * 0.25),
                clampedLeft + Math.round(width * 0.5),
                clampedLeft + Math.round(width * 0.75),
            ].filter(x => x >= 0 && x < viewW);

            const overlayHelper = {
                isVisualOverlay(hit: Element): boolean {
                    if (hit === el || hit === document.body || hit === document.documentElement) return false;
                    const insideContainer = el.contains(hit);
                    if (insideContainer) {
                        let cur: Element | null = hit;
                        let hasFixedAncestor = false;
                        while (cur && cur !== el) {
                            const pos = window.getComputedStyle(cur).position;
                            if (pos === 'fixed' || pos === 'sticky') {
                                hasFixedAncestor = true;
                                break;
                            }
                            cur = cur.parentElement;
                        }
                        if (!hasFixedAncestor) return false;
                    }
                    const hs = window.getComputedStyle(hit);
                    if (hs.display === 'none' || hs.visibility === 'hidden' || Number(hs.opacity) === 0) return false;
                    const hasBg = (hs.backgroundColor && hs.backgroundColor !== 'rgba(0, 0, 0, 0)' && hs.backgroundColor !== 'transparent')
                        || (hs.backgroundImage && hs.backgroundImage !== 'none');
                    const hasText = Boolean((hit.textContent || '').trim().length > 0);
                    const isControl = /^(BUTTON|A|INPUT|SVG|IMG|FOOTER|HEADER|NAV)$/i.test(hit.tagName);
                    return hasBg || hasText || isControl;
                },
            };

            const maxBottomScan = Math.min(280, Math.floor(height * 0.4));
            let highestBottomOverlayTop = clampedBottom;
            for (let dy = 4; dy <= maxBottomScan; dy += 8) {
                const probeY = clampedBottom - dy;
                if (probeY <= clampedTop + 120) break;
                let occludedAtY = false;
                for (const px of sampleXs) {
                    const stack = document.elementsFromPoint(px, probeY);
                    for (const hit of stack) {
                        if (hit === el) break;
                        if (overlayHelper.isVisualOverlay(hit)) {
                            const hr = hit.getBoundingClientRect();
                            if (hr.height < height * 0.5 && hr.top >= clampedTop + 120 && hr.bottom >= clampedBottom - maxBottomScan) {
                                occludedAtY = true;
                                highestBottomOverlayTop = Math.min(highestBottomOverlayTop, Math.floor(hr.top));
                                break;
                            }
                        }
                    }
                    if (occludedAtY) break;
                }
            }
            if (highestBottomOverlayTop < clampedBottom && highestBottomOverlayTop - clampedTop >= 180) {
                safeBottom = Math.max(clampedTop + 180, highestBottomOverlayTop - 6);
            }

            const maxTopScan = Math.min(180, Math.floor(height * 0.3));
            let lowestTopOverlayBottom = clampedTop;
            for (let dy = 4; dy <= maxTopScan; dy += 8) {
                const probeY = clampedTop + dy;
                if (probeY >= safeBottom - 160) break;
                for (const px of sampleXs) {
                    const stack = document.elementsFromPoint(px, probeY);
                    for (const hit of stack) {
                        if (hit === el) break;
                        if (overlayHelper.isVisualOverlay(hit)) {
                            const hr = hit.getBoundingClientRect();
                            if (hr.height < height * 0.4 && hr.top <= clampedTop + 40) {
                                lowestTopOverlayBottom = Math.max(lowestTopOverlayBottom, Math.ceil(hr.bottom));
                                break;
                            }
                        }
                    }
                }
            }
            if (lowestTopOverlayBottom > clampedTop && safeBottom - lowestTopOverlayBottom >= 180) {
                safeTop = Math.min(safeBottom - 180, lowestTopOverlayBottom + 4);
            }

            return {
                documentVersion: performance.timeOrigin,
                originalTop: el.scrollTop,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
                viewportWidth: viewW,
                viewportHeight: viewH,
                dpr: Math.max(1, window.devicePixelRatio || 1),
                contentRect: { left: clampedLeft, top: clampedTop, width, height, bottom: clampedBottom },
                safeTop,
                safeBottom,
            };
        }, pwViewport).catch(() => null);

        if (!geometry) return null;
        const geom = geometry;

        const maxPhysicalHeight = Math.max(
            Math.round(geom.viewportHeight * geom.dpr * 2),
            options.maxHeight ?? MAX_CONTAINER_STITCH_PHYSICAL_HEIGHT,
        );
        const maxCssHeight = Math.max(geom.viewportHeight * 2, Math.floor(maxPhysicalHeight / geom.dpr));
        const maxSegments = Math.max(2, options.maxSegments ?? MAX_CONTAINER_STITCH_SEGMENTS);

        const setLockedScrollTop = async (targetTop: number): Promise<{ actualTop: number; scrollHeight: number; clientHeight: number } | null> => {
            return await containerHandle.evaluate((el, { top, expectedVersion }) => {
                if (performance.timeOrigin !== expectedVersion || !el.isConnected) return null;
                if (typeof el.scrollTo === 'function') {
                    el.scrollTo({ top, behavior: 'instant' as ScrollBehavior });
                } else {
                    el.scrollTop = top;
                }
                return {
                    actualTop: el.scrollTop,
                    scrollHeight: el.scrollHeight,
                    clientHeight: el.clientHeight,
                };
            }, { top: targetTop, expectedVersion: geom.documentVersion }).catch(() => null);
        };

        throwIfRequestExpired();
        const resetState = await setLockedScrollTop(0);
        if (!resetState) return null;
        await pauseWithDeadline(80);

        const safeHeight = Math.max(160, geom.safeBottom - geom.safeTop);
        const hasBottomBand = geom.viewportHeight - geom.safeBottom >= 8;
        const firstHeightCss = hasBottomBand ? geom.safeBottom : geom.viewportHeight;
        if (firstHeightCss < 160) return null;

        const firstShot = hasBottomBand
            ? await page.screenshot({
                type: 'png',
                clip: { x: 0, y: 0, width: geom.viewportWidth, height: firstHeightCss },
            })
            : await page.screenshot({ type: 'png', fullPage: false });
        slices.push({ png: firstShot, leftCss: 0, cssHeight: firstHeightCss });

        const footerHeightCss = hasBottomBand ? geom.viewportHeight - geom.safeBottom : 0;
        let lastTop = resetState.actualTop;
        let currentCssHeight = firstHeightCss;
        let scrollHeight = resetState.scrollHeight;
        let clientHeight = resetState.clientHeight;
        // Step strictly inside the unoccluded safe band so occluded bottom content scrolls cleanly above safeBottom
        const stepSize = Math.max(120, Math.floor(safeHeight - 40));

        for (let seg = 1; seg < maxSegments; seg++) {
            const contentBudget = maxCssHeight - footerHeightCss;
            if (currentCssHeight >= contentBudget) {
                truncated = true;
                break;
            }
            if (lastTop + clientHeight >= scrollHeight - 2) break;
            throwIfRequestExpired();

            const nextTarget = Math.min(scrollHeight - clientHeight, lastTop + stepSize);
            const moved = await setLockedScrollTop(nextTarget);
            if (!moved) return null;
            await pauseWithDeadline(80);

            const delta = Math.round(moved.actualTop - lastTop);
            if (delta <= 4) break;

            const remainingHeight = Math.max(0, contentBudget - currentCssHeight);
            const clipHeight = Math.min(delta, safeHeight, remainingHeight);
            if (clipHeight < 4) {
                truncated = true;
                break;
            }
            // Capture strictly above safeBottom (never including bottom overlay buttons/footers)
            const clipY = Math.max(geom.safeTop, geom.safeBottom - clipHeight);
            const clipX = geom.contentRect.left;
            const clipWidth = Math.min(geom.contentRect.width, geom.viewportWidth - clipX);
            if (clipWidth < 1 || clipY + clipHeight > geom.viewportHeight) break;

            const stripPng = await page.screenshot({
                type: 'png',
                clip: { x: clipX, y: clipY, width: clipWidth, height: clipHeight },
            });
            slices.push({ png: stripPng, leftCss: clipX, cssHeight: clipHeight });
            currentCssHeight += clipHeight;
            lastTop = moved.actualTop;
            scrollHeight = moved.scrollHeight;
            clientHeight = moved.clientHeight;
            if (clipHeight < delta) {
                truncated = true;
                break;
            }
        }

        if (lastTop + clientHeight < scrollHeight - 4) {
            truncated = true;
        }

        if (hasBottomBand && slices.length > 1 && footerHeightCss >= 4) {
            const footerPng = await page.screenshot({
                type: 'png',
                clip: { x: 0, y: geom.safeBottom, width: geom.viewportWidth, height: footerHeightCss },
            });
            footerSlice = { png: footerPng, leftCss: 0, cssHeight: footerHeightCss };
        }
    } finally {
        if (geometry && !page.isClosed()) {
            await containerHandle.evaluate((el, { top, expectedVersion }) => {
                if (performance.timeOrigin !== expectedVersion || !el.isConnected) return;
                if (typeof el.scrollTo === 'function') {
                    el.scrollTo({ top, behavior: 'instant' as ScrollBehavior });
                } else {
                    el.scrollTop = top;
                }
            }, { top: geometry.originalTop, expectedVersion: geometry.documentVersion }).catch(() => undefined);
        }
        await containerHandle.dispose().catch(() => undefined);
    }

    if (!geometry || slices.length <= 1) return null;

    const allSlices = footerSlice ? [...slices, footerSlice] : slices;
    const sharp = await getSharp();
    const metas = await Promise.all(allSlices.map(slice => sharp(slice.png).metadata()));
    const firstMeta = metas[0];
    const canvasWidth = firstMeta.width ?? Math.round(geometry.viewportWidth * geometry.dpr);
    const scaleX = geometry.viewportWidth > 0 ? canvasWidth / geometry.viewportWidth : geometry.dpr;

    let canvasHeight = 0;
    const composites: Array<{ input: Buffer; left: number; top: number }> = [];
    for (let i = 0; i < allSlices.length; i++) {
        const meta = metas[i];
        const rawW = meta.width ?? 0;
        const rawH = meta.height ?? Math.round(allSlices[i].cssHeight * scaleX);
        if (rawW <= 0 || rawH <= 0) continue;
        const leftPx = Math.max(0, Math.min(canvasWidth - 1, Math.round(allSlices[i].leftCss * scaleX)));
        const maxAvailW = canvasWidth - leftPx;
        const inputBuf = rawW > maxAvailW
            ? await sharp(allSlices[i].png).extract({ left: 0, top: 0, width: maxAvailW, height: rawH }).toBuffer()
            : allSlices[i].png;
        composites.push({ input: inputBuf, left: leftPx, top: canvasHeight });
        canvasHeight += rawH;
    }

    if (canvasWidth <= 0 || canvasHeight <= 0) return null;

    const buffer = await sharp({
        create: {
            width: canvasWidth,
            height: canvasHeight,
            channels: 4,
            background: { r: 255, g: 255, b: 255, alpha: 1 },
        },
    })
        .composite(composites)
        .jpeg({ quality: jpegQuality })
        .toBuffer();

    const detail = `container-fullpage=true | segments=${slices.length} | height=${canvasHeight}px${truncated ? ' | truncated=true' : ''}`;
    return { buffer, detail, segments: slices.length, totalHeight: canvasHeight, truncated };
}
