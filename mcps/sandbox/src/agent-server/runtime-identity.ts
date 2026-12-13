import { isOpenCodeGo } from './providers/request-identity.js';
import type { ProviderProfile } from './providers/types.js';

type RuntimeProfile = Pick<ProviderProfile, 'baseUrl' | 'protocol'>;

function serviceName(baseUrl: string): string {
    if (isOpenCodeGo(baseUrl)) return 'OpenCode Go';
    const endpoint = new URL(baseUrl);
    switch (endpoint.origin) {
        case 'https://api.deepseek.com': return 'DeepSeek';
        case 'https://generativelanguage.googleapis.com': return 'Google Gemini';
        case 'https://api.anthropic.com': return 'Anthropic';
        case 'https://api.openai.com': return 'OpenAI';
    }
    return ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) ? '本地兼容服务' : '自定义服务';
}

export function renderRuntimeIdentity(profile: RuntimeProfile, modelId: string, child: boolean, now = new Date()): string {
    const offset = -now.getTimezoneOffset();
    const local = new Date(now.getTime() + offset * 60000).toISOString().slice(0, 19);
    const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
    const minutes = String(Math.abs(offset) % 60).padStart(2, '0');
    const time = `${local}${offset < 0 ? '-' : '+'}${hours}:${minutes}`;
    const system = process.platform === 'win32' ? 'Windows' : process.platform;
    return JSON.stringify({ 当前角色: child ? 'Sandbox Agent 子任务' : 'Sandbox Agent',
        请求模型: modelId, 服务商入口: serviceName(profile.baseUrl), 接口: profile.protocol,
        本机时间: time, 时区: Intl.DateTimeFormat().resolvedOptions().timeZone, 操作系统: system, 架构: process.arch });
}
