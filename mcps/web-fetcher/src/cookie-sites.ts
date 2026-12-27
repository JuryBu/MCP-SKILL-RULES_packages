import { isIP } from "node:net";

const siteGroups = [
    ["google.com", "youtube.com", "youtu.be", "share.gemini.google"],
    ["bilibili.com", "b23.tv"],
    ["twitter.com", "x.com", "t.co"],
    ["xiaohongshu.com", "xhslink.com"],
    ["zhihu.com"],
    ["douyin.com"],
];

export const LARGE_COOKIE_POOL = 2800;

export function navigationHost(url?: string): string | undefined {
    if (!url) return;
    try {
        const parsed = new URL(url);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.hostname.toLowerCase();
    } catch {
        return;
    }
}

function belongsTo(host: string, root: string): boolean {
    return host === root || host.endsWith("." + root);
}

export function cookieSiteMatcher(host: string): (domain: string) => boolean {
    const group = siteGroups.find(sites => sites.some(site => belongsTo(host, site)));
    const exact = host.startsWith("[") || !!isIP(host) || !host.includes(".");
    return domain => {
        const name = domain.toLowerCase().replace(/^\./, "");
        if (exact) return host === name;
        if (name === host || (domain.startsWith(".") && belongsTo(host, name))) return true;
        if (group) return group.some(site => belongsTo(name, site));
        return belongsTo(name, host);
    };
}
