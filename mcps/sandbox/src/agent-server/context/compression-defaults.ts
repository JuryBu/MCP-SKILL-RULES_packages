import { AgentFault, type JsonObject } from '../protocol.js';
import type { ProviderProfile } from '../providers/types.js';
import { modelScope, resolveRuntimeOutputBudget } from '../models/catalog.js';
import type { ModelEntry } from '../models/catalog.js';
import { requireEvidence } from '../models/evidence.js';
import { ContextFault } from './errors.js';

const effortFields = ['reasoningEffort', 'thinkingLevel'] as const;
const defaultCompressionOutput = 16_384;

export function automaticRootOutputCeiling(chatMaximum: number, meteredWithImplicitLimit: boolean): number {
    return meteredWithImplicitLimit ? Math.max(chatMaximum, defaultCompressionOutput) : chatMaximum;
}

export function checkCompressionThinking(parameters: JsonObject, maxOutputTokens: number): void {
    const thinking = parameters.thinking;
    const nestedBudget = thinking && typeof thinking === 'object' && !Array.isArray(thinking)
        ? thinking.budget_tokens ?? thinking.budgetTokens : null;
    for (const amount of [parameters.thinkingBudget, nestedBudget]) {
        if (typeof amount === 'number' && amount >= maxOutputTokens) {
            throw new ContextFault('CONFIG_INVALID', '整理模型的思考预算需要小于本次输出上限，请调低整理思考预算或提高允许的输出量',
                { thinkingBudget: amount, maxOutputTokens });
        }
    }
}

export function compressionDefaults(entry: ModelEntry, profile: ProviderProfile, input: {
    inherited: JsonObject; explicit?: JsonObject; selectedMax?: number; rootMaximum: number; window: number; now: number;
}): { parameters: JsonObject; maxOutputTokens: number } {
    const explicit = input.explicit ?? {};
    const requested = input.selectedMax ?? explicit.maxOutputTokens ?? defaultCompressionOutput;
    if (typeof requested !== 'number' || !Number.isSafeInteger(requested) || requested < 1) {
        throw new ContextFault('CONFIG_INVALID', '请把整理模型的最大输出设为正整数');
    }
    const maximum = Math.min(requested, input.rootMaximum, Math.max(1, Math.floor(input.window / 2)));
    const maxOutputTokens = resolveRuntimeOutputBudget(entry, profile, maximum, input.now);
    const hasOverride = [...effortFields, 'thinkingBudget', 'thinking'].some(key => Object.hasOwn(explicit, key));
    const inherited = { ...input.inherited };
    if (hasOverride) {
        for (const field of [...effortFields, 'thinkingBudget', 'thinking']) delete inherited[field];
    } else {
        if (inherited.thinkingBudget !== 0) delete inherited.thinkingBudget;
        const thinking = inherited.thinking;
        const disabled = thinking === false || thinking && typeof thinking === 'object' && !Array.isArray(thinking)
            && thinking.type === 'disabled' && !('budget_tokens' in thinking || 'budgetTokens' in thinking);
        if (!disabled) delete inherited.thinking;
        if (disabled || inherited.thinkingBudget === 0) {
            for (const field of effortFields) delete inherited[field];
        }
    }
    const parameters: JsonObject = { ...inherited, ...explicit, maxOutputTokens };
    checkCompressionThinking(parameters, maxOutputTokens);
    if (Array.isArray(parameters.responseModalities)) parameters.responseModalities = ['TEXT'];
    if (!hasOverride && parameters.thinkingBudget === undefined && parameters.thinking === undefined) {
        for (const field of effortFields) {
            const capability = entry.parameters[field];
            if (capability?.status !== 'supported') continue;
            let spec;
            try {
                spec = requireEvidence(capability, modelScope(profile, entry.modelId, entry.routeId), input.now);
            } catch (error) {
                if (error instanceof AgentFault && error.code === 'E_CAPABILITY_UNKNOWN' && parameters[field] === undefined) continue;
                throw error;
            }
            const levels = (spec.enum ?? []).filter((value): value is string => typeof value === 'string');
            const preferred = ['low', 'medium', 'minimal'].map(level => levels.find(value => value.toLowerCase() === level))
                .find(value => value !== undefined);
            if (preferred) {
                parameters[field] = preferred;
                break;
            }
        }
    }
    return { parameters, maxOutputTokens };
}
