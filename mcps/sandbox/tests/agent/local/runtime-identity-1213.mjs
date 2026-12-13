import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentBaseView } from '../../../src/agent-server/agent-instructions.ts';
import { appendDynamicContext } from '../../../src/agent-server/context/service.ts';
import { renderRuntimeIdentity } from '../../../src/agent-server/runtime-identity.ts';

const instant = new Date('2026-12-13T05:00:00Z');
const origin = { protocol: 'compatible_chat', baseUrl: 'https://api.deepseek.com/v1' };

test('active route and selected model override hints from old workspace names, without a timestamp in the cache prefix', () => {
    const base = createAgentBaseView(origin.protocol, '项目同时有 .claude.json 与 Gemini 记录');
    const first = renderRuntimeIdentity(origin, 'deepseek-flash', false, instant);
    const next = renderRuntimeIdentity({ ...origin, baseUrl: 'https://opencode.ai/zen/go/v1' }, 'deepseek-v4-pro', false,
        new Date(instant.getTime() + 60000));
    const original = appendDynamicContext(base, first);
    const switched = appendDynamicContext(base, next);
    assert.deepEqual(original.messages[0], switched.messages[0]);
    assert.doesNotMatch(base.messages[0].content, /deepseek-flash|deepseek-v4-pro|2026-12-13/);
    assert.equal(JSON.parse(first).请求模型, 'deepseek-flash');
    assert.equal(JSON.parse(first).服务商入口, 'DeepSeek');
    assert.equal(Date.parse(JSON.parse(first).本机时间), instant.getTime());
    assert.equal(JSON.parse(first).架构, process.arch);
    assert.equal(JSON.parse(next).服务商入口, 'OpenCode Go');
    assert.match(switched.messages.at(-1).content, /deepseek-v4-pro/);
    assert.doesNotMatch(switched.messages.at(-1).content, /deepseek-flash/);
});

test('custom proxies, child jobs and native protocols publish only their current public routing identity', () => {
    for (const [protocol, baseUrl, expected, field] of [
        ['compatible_chat', 'http://127.0.0.1:3141/private', '本地兼容服务', 'messages'],
        ['gemini', 'https://generativelanguage.googleapis.com/v1beta', 'Google Gemini', 'contents'],
        ['openai_responses', 'https://api.openai.com/v1', 'OpenAI', 'input'],
        ['anthropic', 'https://api.anthropic.com', 'Anthropic', 'messages'],
        ['compatible_chat', 'https://api.deepseek.com.invalid/private?name=private', '自定义服务', 'messages'],
    ]) {
        const runtime = renderRuntimeIdentity({ protocol, baseUrl, label: 'private' }, 'sample-chat', true, instant);
        assert.equal(JSON.parse(runtime).服务商入口, expected);
        assert.equal(JSON.parse(runtime).当前角色, 'Sandbox Agent 子任务');
        assert.doesNotMatch(runtime, /private|127\.0\.0\.1|\.invalid|https?:/);
        const base = createAgentBaseView(protocol);
        const count = base[field]?.length ?? 0;
        const request = appendDynamicContext(base, runtime);
        assert.equal(request[field].length, count + 1);
        assert.match(JSON.stringify(request[field].at(-1)), /sample-chat/);
        assert.equal(base[field]?.length ?? 0, count);
    }
});
