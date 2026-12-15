const localTime = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', timeZoneName: 'shortOffset',
});

export function formatCatalogLocalTime(value: string | null | undefined): string | null {
    const timestamp = value ? Date.parse(value) : NaN;
    return Number.isFinite(timestamp) ? localTime.format(timestamp) : null;
}

function profileArgument(profileId: string): string {
    return /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(profileId) ? profileId : '<配置ID>';
}

export const catalogDiscoveryDisabled = '此 API 配置的模型目录发现已关闭（discovery.enabled=false），当前不能刷新目录。';

export function catalogRefreshCommand(profileId: string): string {
    return 'sandbox_agent model refresh --profile ' + profileArgument(profileId);
}

export function catalogDeclarationGuidance(profileId: string): string {
    const profile = profileArgument(profileId);
    return '可用 sandbox_agent model list --profile ' + profile + ' --json 查看可用模型。'
        + '若已从同一端点和路由核实上限，可用 sandbox_agent model declare --profile ' + profile
        + ' --model <模型ID> --context-window <窗口> --max-output <输出上限> --source-ref <依据> 补充；指定路由时加 --route-id。'
        + '直接调用 models.declare 时传完整 entry，expectedCatalogVersion 填 models.list 返回的 catalogVersion（空目录填 null）。';
}

export function catalogRefreshAfterRecovery(profileId: string): string {
    return '等该 API 的模型列表接口恢复后，用 ' + catalogRefreshCommand(profileId) + '（models.refresh）单独刷新目录。';
}
