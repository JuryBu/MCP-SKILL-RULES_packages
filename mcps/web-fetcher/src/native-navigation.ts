import type { Frame, Page, Request } from 'playwright';
import { isLoopbackPageUrl } from './cache.js';

export function localCacheHeaders(request: {
    url: string; method: string; headers: Record<string, string>; navigation: boolean; frameUrl: string;
}): Record<string, string> | undefined {
    const { url, method, navigation, frameUrl } = request;
    if (!isLoopbackPageUrl(url) || !['GET', 'HEAD'].includes(method)) return;
    if (!navigation) {
        try {
            const origin = new URL(url).origin;
            if (new URL(frameUrl).origin !== origin) return;
            for (const [key, value] of Object.entries(request.headers)) {
                if (/^origin$/i.test(key) && value !== origin) return;
                if (/^sec-fetch-site$/i.test(key) && value !== 'same-origin') return;
            }
        } catch {
            return;
        }
    }
    const headers = { ...request.headers };
    for (const key of Object.keys(headers)) {
        if (key.startsWith(':') || /^(cache-control|pragma|expires)$/i.test(key)) delete headers[key];
    }
    return {
        ...headers,
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'Pragma': 'no-cache',
        'Expires': '0',
    };
}

export function observeNavigation(page: Page) {
    let firstDocument: Request | undefined;
    let anotherDocument = false;
    let committed = false;
    let submitted = false;
    const onRequest = (request: Request) => {
        if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) submitted = true;
        if (!request.isNavigationRequest()) return;
        if (firstDocument) anotherDocument = true;
        else firstDocument = request;
    };
    const onFrame = (frame: Frame) => {
        if (frame === page.mainFrame() && !frame.url().startsWith('chrome-error://')) committed = true;
    };
    page.on('request', onRequest);
    page.on('framenavigated', onFrame);
    return {
        canRetryFirstConnection() {
            if (committed || submitted || anotherDocument || !firstDocument || firstDocument.redirectedFrom()) return false;
            const failure = firstDocument.failure()?.errorText;
            return firstDocument.method() === 'GET' && !!failure
                && /^net::ERR_(NAME_NOT_RESOLVED|CONNECTION_REFUSED|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED)$/.test(failure);
        },
        hasSubmitted: () => submitted,
        dispose() {
            page.removeListener('request', onRequest);
            page.removeListener('framenavigated', onFrame);
        },
    };
}
