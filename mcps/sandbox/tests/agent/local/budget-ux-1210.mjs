import assert from 'node:assert/strict';
import test from 'node:test';
import { describeMethodSpec, METHOD_SPECS } from '../../../src/agent-server/protocol.ts';
import { errorExplanationLines } from '../../../src/agent-client/results.ts';
import { assertProfileCanSend } from '../../../src/agent-server/profiles/dispatch-policy.ts';
import { buildModelPickerCatalog, formatImageGenerationLines } from '../../../src/agent-cli/model-picker.ts';
import { usageOverviewLines } from '../../../src/agent-cli/usage-view.ts';
import { parseArguments } from '../../../src/agent-cli/arguments.ts';
import { parseCommand } from '../../../src/agent-cli/commands.ts';

test('server.describeMethod and budgets.listLimits are registered and expose multi-ref & terminal notify examples', () => {
    assert.ok(METHOD_SPECS['server.describeMethod']);
    assert.ok(METHOD_SPECS['budgets.listLimits']);
    const startSpec = describeMethodSpec('runs.startInteractive');
    assert.equal(startSpec.method, 'runs.startInteractive');
    assert.ok(startSpec.fields.onTerminalEvent);
    assert.ok(startSpec.fields.callerHost);
    assert.ok(startSpec.fields.callerConversationId);
    assert.match(String(startSpec.usage?.note ?? ''), /references|onTerminalEvent/);

    const refSpec = describeMethodSpec('conversations.references.prepare');
    assert.match(String(refSpec.usage?.note ?? ''), /file.*attachment.*conversation/);
});

test('model-picker surfaces imageGeneration multi-reference limits, sizes, aspect ratios, and refreshRequired', () => {
    const entry = {
        modelId: 'gemini-nano-banana-3',
        displayName: 'Nano Banana 3',
        tools: { status: 'unsupported', value: false },
        imageGeneration: {
            maxReferenceImages: 14,
            recommendedReferenceImages: 14,
            referenceLimits: { objects: 10, characters: 4 },
            imageSizes: ['1K', '2K', '4K'],
            aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4'],
            defaultAttachmentBytes: 16 * 1024 * 1024,
            refreshRequired: true,
            sourceRef: 'https://ai.google.dev/gemini-api/docs/image-generation',
            observedAt: '2026-12-13T07:50:00.000Z',
        },
    };
    const picker = buildModelPickerCatalog([entry], { freshness: 'current' });
    assert.equal(picker.items.length, 1);
    assert.match(picker.items[0].detail, /最多14参考图/);
    assert.match(picker.items[0].detail, /1K\/2K\/4K/);

    const lines = formatImageGenerationLines(entry);
    assert.ok(lines.every(line => !line.includes('imageGeneration')), `user-facing lines must not expose jargon: ${JSON.stringify(lines)}`);
    assert.ok(lines.some(line => line.includes('参考图：最多 14 张') && line.includes('角色最多 4 张') && line.includes('物品最多 10 张')));
    assert.ok(lines.some(line => line.includes('支持分辨率：1K / 2K / 4K')));
    assert.ok(lines.some(line => line.includes('本次材料合计默认上限 16 MiB（含编码和文字）')));
    assert.ok(lines.some(line => line.includes('当前目录缺少部分参数，请先刷新模型列表')));
});

test('usage-view shows unknown amount notice and clearly separates estimatedCosts from charged costs', () => {
    const overview = {
        asOf: '2026-12-13T08:00:00.000Z',
        account: { status: 'unsupported', source: 'Google Gemini', balances: [] },
        conversation: {
            inputTokens: 5426,
            outputTokens: 8696,
            cachedInputTokens: null,
            totalTokens: 14122,
            tokensStatus: 'known',
            costs: [],
            estimatedCosts: [{ currency: 'USD', amountMicros: 111159 }],
            amountStatus: 'unknown',
        },
        providerUsage: { scope: 'local_tool', costs: [], amountStatus: 'unknown' },
    };
    const chatLines = usageOverviewLines(overview, '', { details: false });
    assert.ok(chatLines.some(line => line.includes('金额未知') && line.includes('最高单价估算') && line.includes('USD 0.111159') && line.includes('非已扣')), JSON.stringify(chatLines));

    const detailLines = usageOverviewLines(overview, '', { details: true });
    assert.ok(detailLines.some(line => line.includes('对话费用 金额未知')));
    assert.ok(detailLines.some(line => line.includes('金额未知部分按最高单价估算（非已扣）：USD 0.111159')));
});

test('results.ts gives actionable guidance for E_GLOBAL_BUDGET_EXCEEDED, E_PROFILE_EXPIRED, and MODEL_RULES_INVALID', () => {
    const budgetLines = errorExplanationLines({
        code: 'E_GLOBAL_BUDGET_EXCEEDED',
        message: '超出供应商总费用上限',
        details: { quotaLimitId: 'limit-old', currency: 'USD', maxCostMicros: 1500000, spentMicros: 330000, heldMicros: 1170000 },
    });
    assert.ok(budgetLines.some(l => l.includes('limit-old') && l.includes('USD 1.5') && l.includes('USD 1.17')));
    assert.ok(budgetLines.some(l => l.includes('--clear-quota-limit')));

    const profileLines = errorExplanationLines({
        code: 'E_PROFILE_EXPIRED',
        message: '当前API配置已过停发时间',
        details: { expiresAt: '2026-11-10T00:00:00.000Z' },
    });
    assert.ok(profileLines.some(l => l.includes('dispatchPolicy')));

    let costLimitErr;
    try {
        assertProfileCanSend({
            profileId: 'prof-cost-limit',
            dispatchPolicy: { enabled: true, maxCumulativeCost: { currency: 'USD', amountMicros: 2_000_000 } },
        }, {
            amountMicros: 2_500_000,
            currency: 'USD',
            status: 'known',
            sourceRef: 'local-ledger',
            observedAt: '2026-12-13T08:00:00.000Z',
        }, Date.parse('2026-12-13T08:05:00.000Z'));
    } catch (error) {
        costLimitErr = error;
    }
    assert.ok(costLimitErr && costLimitErr.code === 'E_PROFILE_COST_LIMIT');
    const costLimitLines = errorExplanationLines(costLimitErr);
    assert.ok(costLimitLines.some(l => l.includes('停止额 USD 2') && l.includes('已累计 USD 2.5')), JSON.stringify(costLimitLines));

    let costUnresolvedErr;
    try {
        assertProfileCanSend({
            profileId: 'prof-cost-unresolved',
            dispatchPolicy: { enabled: true, maxCumulativeCost: { currency: 'USD', amountMicros: 3_000_000 } },
        }, {
            amountMicros: 1_200_000,
            currency: 'USD',
            status: 'partial',
            sourceRef: 'local-ledger',
            observedAt: '2026-12-13T08:00:00.000Z',
        }, Date.parse('2026-12-13T08:05:00.000Z'));
    } catch (error) {
        costUnresolvedErr = error;
    }
    assert.ok(costUnresolvedErr && costUnresolvedErr.code === 'E_PROFILE_COST_UNRESOLVED');
    const costUnresolvedLines = errorExplanationLines(costUnresolvedErr);
    assert.ok(costUnresolvedLines.some(l => l.includes('停止额 USD 3') && l.includes('已累计 USD 1.2') && l.includes('partial')), JSON.stringify(costUnresolvedLines));

    const rulesLines = errorExplanationLines({
        code: 'MODEL_RULES_INVALID',
        message: '未命中任务类型',
        details: { availableTaskKinds: ['code_review', 'docs'], hint: '请改用已配置 taskKind' },
    });
    assert.ok(rulesLines.some(l => l.includes('code_review') && l.includes('docs')));
});

test('CLI parser accepts profile edit --clear-quota-limit, budget limits, and budget reconcile', () => {
    const edit = parseCommand(parseArguments(['profile', 'edit', 'prof-1', '--clear-quota-limit']));
    assert.equal(edit.spec.name, 'profile edit');
    assert.equal(edit.parsed.options['clear-quota-limit'], true);

    const limits = parseCommand(parseArguments(['budget', 'limits', 'limit-1']));
    assert.equal(limits.spec.name, 'budget limits');
    assert.equal(limits.positionals[0], 'limit-1');

    const reconcile = parseCommand(parseArguments(['budget', 'reconcile', '--attempt-ids', 'att-1,att-2']));
    assert.equal(reconcile.spec.name, 'budget reconcile');
    assert.equal(reconcile.parsed.options['attempt-ids'], 'att-1,att-2');
});
