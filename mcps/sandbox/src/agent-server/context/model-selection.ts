function nonEmptyString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function resolveOptionModelSelection(opts?: Record<string, unknown> | null): { profileId?: string; modelId?: string } {
    if (!opts || typeof opts !== 'object') return {};
    const ms = opts.modelSelection && typeof opts.modelSelection === 'object' && !Array.isArray(opts.modelSelection)
        ? opts.modelSelection as Record<string, unknown> : undefined;
    const topProfileId = nonEmptyString(opts.profileId);
    const msProfileId = nonEmptyString(ms?.profileId);
    const profileId = topProfileId ?? msProfileId;
    const topModelId = nonEmptyString(opts.modelId);
    const msModelId = nonEmptyString(ms?.modelId);
    const sameMsProfile = !topProfileId || !msProfileId || topProfileId === msProfileId;
    const modelId = topModelId ?? (sameMsProfile ? msModelId : undefined);
    return { profileId, modelId };
}

export function resolveLayeredModelSelection(
    ...layers: Array<Record<string, unknown> | undefined | null>
): { profileId?: string; modelId?: string } {
    let profileId: string | undefined;
    let modelId: string | undefined;
    for (const layer of layers) {
        const sel = resolveOptionModelSelection(layer);
        if (!profileId && sel.profileId) {
            profileId = sel.profileId;
            if (!modelId && sel.modelId) modelId = sel.modelId;
            continue;
        }
        if (!modelId && sel.modelId && (!sel.profileId || !profileId || sel.profileId === profileId)) {
            modelId = sel.modelId;
        }
        if (profileId && modelId) break;
    }
    return { profileId, modelId };
}
