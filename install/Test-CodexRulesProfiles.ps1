$ErrorActionPreference = "Stop"

$toolkitRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$buildScript = Join-Path $toolkitRoot "install\Build-CodexRulesProfile.ps1"
$installScript = Join-Path $toolkitRoot "install\Install-CodexRulesProfile.ps1"
$profileIds = @("neutral", "catgirl", "development", "training")
$commonGuidance = @(
    "engineering-workflow.md", "maintenance-upgrades.md", "design-writing.md",
    "communication-bridges.md", "web-visual.md", "model-observer.md"
)
$guidanceBoundaries = @{
    "model-observer.md" = "Luna"
    "engineering-workflow.md" = "Astra max"
    "maintenance-upgrades.md" = "Git"
    "design-writing.md" = "PPT"
    "communication-bridges.md" = "ACK"
    "web-visual.md" = "web_fetch_screenshot"
}
$tempParent = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd('\', '/')
$fakeCodexHome = [System.IO.Path]::GetFullPath((Join-Path $tempParent ("codex-rules-test-" + [guid]::NewGuid().ToString("N"))))

function Assert-Contains {
    param([string]$Content, [string]$Expected, [string]$Context)
    if (-not $Content.Contains($Expected)) { throw "$Context missing: $Expected" }
}

function Assert-Guidance {
    param([string]$Root, [string]$Profile)
    $agentsPath = Join-Path $Root "AGENTS.md"
    if (-not (Test-Path -LiteralPath $agentsPath -PathType Leaf)) { throw "$Profile did not produce AGENTS.md" }
    if ((Get-Item -LiteralPath $agentsPath).Length -gt 65536) { throw "$Profile AGENTS.md exceeds 65536 bytes" }
    $agentsText = Get-Content -LiteralPath $agentsPath -Raw -Encoding UTF8
    $engineeringText = Get-Content -LiteralPath (Join-Path $Root "guidance\engineering-workflow.md") -Raw -Encoding UTF8
    $bridgeText = Get-Content -LiteralPath (Join-Path $Root "guidance\communication-bridges.md") -Raw -Encoding UTF8
    Assert-Contains $bridgeText "communication_contacts" "$Profile communication contacts guidance"
    Assert-Contains $bridgeText "communication_board" "$Profile communication board guidance"
    foreach ($boardField in @('set_subscription', 'filter_mode="mute"', 'filter_targets=[]', 'filter_mode="only"', 'mentions', 'poll_cross_machine')) {
        Assert-Contains $bridgeText $boardField "$Profile board subscription and notification guidance"
    }
    if ($bridgeText.Contains([regex]::Unescape('\u677f\u7684\u79c1\u6709\u8fde\u63a5\u6309\u72ec\u7acb\u6388\u6743'))) {
        throw "$Profile retained the retired private-only communication board instruction"
    }
    if ($bridgeText.Contains([regex]::Unescape('\u6bcf\u6b21\u8c03\u7528\u663e\u5f0f\u586b\u5199\u5f53\u524d\u8c03\u7528\u8005'))) {
        throw "$Profile retained the retired four-required-caller-fields instruction"
    }
    $privatePathPattern = '(?im)(?:\b[A-Z]:[\\/](?![<%])|~[\\/]+\.codex[\\/]+workstate[\\/])'
    $trainingGuidePath = Join-Path $Root "guidance\training-machine.md"
    $publicCommunicationGuidance = @($bridgeText)
    if (Test-Path -LiteralPath $trainingGuidePath -PathType Leaf) {
        $publicCommunicationGuidance += Get-Content -LiteralPath $trainingGuidePath -Raw -Encoding UTF8
    }
    foreach ($guideText in $publicCommunicationGuidance) {
        if ($guideText -match $privatePathPattern) {
            throw "$Profile contains a private path in public communication guidance"
        }
    }
    $maintenanceText = Get-Content -LiteralPath (Join-Path $Root "guidance\maintenance-upgrades.md") -Raw -Encoding UTF8
    Assert-Contains $maintenanceText ([regex]::Unescape('\u53cc\u673a\u4efb\u52a1\u6309\u672c\u673a\u903b\u8f91\u89d2\u8272\u67e5\u5bf9\u5e94\u624b\u518c\uff1a\u5f00\u53d1\u673a\u8bfb development-machine.md\uff0c\u8bad\u7ec3\u673a\u8bfb training-machine.md')) "$Profile maintenance handbook routing by machine role"
    Assert-Contains $engineeringText ([regex]::Unescape('\u6709\u4e0d\u4f9d\u8d56\u56de\u5305\u7684\u5de5\u4f5c\u65f6\uff0c\u6d3e\u53d1\u65f6\u5728\u539f\u8ba1\u5212\u8bb0\u597d\u4e3b\u7ebf\u8d1f\u8d23\u7684\u4e0b\u4e00\u9879\uff0c\u6d3e\u51fa\u540e\u63a5\u7740\u505a\u3002')) "$Profile independent main work while reviewers run"
    Assert-Contains $engineeringText ([regex]::Unescape('\u5df2\u5177\u5907\u8f93\u5165\u548c\u9a8c\u6536\u6761\u4ef6\u7684\u90e8\u5206\u4e5f\u5148\u9a8c')) "$Profile separate partial results checked as ready"
    Assert-Contains $engineeringText ([regex]::Unescape('\u6838\u5bf9\u672c\u7aef\u8fde\u7eed\u53ef\u6bd4\u8f83\u7684\u8d44\u6e90\u6837\u672c\u4e0e\u5b9e\u9645\u53ef\u7528\u989d\u5ea6')) "$Profile sustained resources and real quota"
    Assert-Contains $engineeringText ([regex]::Unescape('\u628a\u5931\u8054\u671f\u95f4\u5f85\u540c\u6b65\u7684\u8fdb\u5c55\u3001\u6539\u52a8\u3001\u51b3\u5b9a\u548c\u539f\u6295\u9012\u7559\u5728\u539f\u8ba1\u5212\u6216\u72b6\u6001\u5165\u53e3\u3002')) "$Profile retain disconnection backlog in original record"
    Assert-Contains $engineeringText ([regex]::Unescape('\u5408\u5e76\u8865\u53d1\u5931\u8054\u671f\u95f4\u786e\u8ba4\u7f3a\u7684\u8fdb\u5c55\u3001\u6539\u52a8\u6587\u4ef6\u548c\u5df2\u751f\u6548\u51b3\u5b9a\uff0c\u6838\u5bf9\u539f\u6295\u9012\u7ed3\u679c\u3002')) "$Profile combine missed progress after verifying original effects"
    Assert-Contains $engineeringText ([regex]::Unescape('\u65e7\u8ba1\u5212\u5982\u8fd8\u7559\u6709\u8f6e\u6362\u6a21\u578b\u7684\u5b89\u6392\uff0c\u63a5\u7eed\u65f6\u6309\u73b0\u884c\u4e24\u9879\u5ba1\u67e5\u6a21\u578b\u66f4\u65b0\u4e0b\u4e00\u6b21\u6d3e\u53d1\uff0c\u4fdd\u7559\u5df2\u6709\u7ed3\u679c\u548c\u539f\u590d\u6838\u65f6\u70b9\u3002')) "$Profile resumed plans use the current two review models"
    Assert-Contains $bridgeText ([regex]::Unescape('\u672a\u7528\u7684\u53ef\u9009\u5b57\u6bb5\u7701\u7565\uff1b\u5f53\u524d\u5de5\u5177 schema \u660e\u786e\u63a5\u53d7 `null` \u4e14\u672c\u6b21\u9700\u8981\u7a7a\u503c\u65f6\u624d\u4f20 `null`\u3002')) "$Profile nullable fields only when supported"
    Assert-Contains $bridgeText ([regex]::Unescape('\u672a\u9a8c\u901a `attachment_refs` \u65f6\u7701\u7565\u8be5\u5b57\u6bb5')) "$Profile attachment capability before sending"
    Assert-Contains $bridgeText ([regex]::Unescape('\u83b7\u51c6\u540c\u673a\u5171\u4eab\u7684\u6750\u6599\u7559\u5728\u53cc\u65b9\u53ef\u8bfb\u7684\u7ea6\u5b9a\u76ee\u5f55')) "$Profile authorized same-machine report fallback"
    Assert-Contains $agentsText ([regex]::Unescape('\u4f18\u5148\u4f7f\u7528\u539f\u751f`send_message_to_thread`\u6216`handoff_thread`')) "$Profile native thread priority"
    foreach ($requiredTool in @('communication_get_message', 'communication_wait', 'conversation_read_original')) {
        Assert-Contains $bridgeText $requiredTool "$Profile receipt and history entry points"
    }
    foreach ($modelRow in @('`gpt-6-luna` | `max`', '`gpt-6.2-sol` | `max`', '`gpt-6.2-astra` | `max`')) {
        Assert-Contains $agentsText $modelRow "$Profile model policy"
    }
    foreach ($taskRow in @(
        ([regex]::Unescape('| \u9700\u8981\u7406\u89e3\u53d6\u820d\u7684\u8c03\u67e5\u3001\u4e00\u822c\u5b9e\u73b0\u4e0e\u6750\u6599\u5236\u4f5c | `gpt-6.2-sol` | `max` |')),
        ([regex]::Unescape('| \u590d\u6742\u5b9e\u73b0\u3001\u7814\u7a76\u5206\u6790\u3001\u4ee3\u7801\u5ba1\u67e5\u3001\u5de5\u7a0b\u89c4\u5212\u4e0e\u89c6\u89c9\u9a8c\u6536 | `gpt-6.2-sol` | `max` |')),
        ([regex]::Unescape('| \u9ad8\u7cbe\u5ea6\u5efa\u6a21\u4e0e\u7ec6\u8282\u5fae\u8c03\u3001\u56f0\u96be\u6574\u4f53\u7b56\u7565\u601d\u8003\u3001\u8d85\u9ad8\u8981\u6c42\u7684\u72ec\u7acb\u5ba1\u67e5 | `gpt-6.2-astra` | `max` |'))
    )) {
        Assert-Contains $agentsText $taskRow "$Profile task-to-effort binding"
    }
    if ($agentsText -match '`gpt-(?:6\.1-sol|6-astra)`\s*\|\s*`xhigh`') { throw "$Profile retains obsolete model effort bindings" }
    if ($agentsText.Contains('`gpt-6-sol`')) { throw "$Profile retains the previous Sol default" }
    Assert-Contains $agentsText ([regex]::Unescape('\u4e24\u9879\u5747\u7528 GPT-6.2 Sol max')) "$Profile independent review model in AGENTS"
    $reviewHeading = ([regex]::Unescape('## \u4e09\u3001\u72ec\u7acb\u5ba1\u67e5\u7684\u6a21\u578b\u5b89\u6392\u4e0e\u65f6\u95f4\u6392\u671f\u5ba1\u67e5'))
    $specialtyHeading = ([regex]::Unescape('## \u4e94\u3001\u5047\u8bbe\u9a71\u52a8\u7684\u6210\u679c\u62bd\u67e5'))
    $reviewPattern = "(?ms)^" + [regex]::Escape($reviewHeading) + ".*?(?=^" + [regex]::Escape($specialtyHeading) + ")"
    $reviewText = [regex]::Match($engineeringText, $reviewPattern).Value
    $pairingHeading = ([regex]::Unescape('## \u5341\u3001Codex \u4e0e Gemini \u7684\u914d\u5bf9\u534f\u4f5c'))
    $pairingPattern = "(?ms)^" + [regex]::Escape($pairingHeading) + ".*?(?=^## |\z)"
    if (-not $reviewText -or $reviewText -match 'Astra') { throw "$Profile engineering model review scope missing or still switches to Astra" }
    $pairingText = [regex]::Match($engineeringText, $pairingPattern).Value
    if (-not $pairingText -or $pairingText -match 'Astra') { throw "$Profile paired engineering model falls back to Astra" }
    Assert-Contains $pairingText ([regex]::Unescape('\u6309\u7b2c\u4e09\u3001\u56db\u8282\u5206\u522b\u6d3e\u53d1\u6392\u671f\u5ba1\u67e5\u548c\u8def\u7ebf\u4e0e\u5b9e\u9645\u8fdb\u5ea6\u72ec\u7acb\u5ba1\u67e5')) "$Profile paired reviews use the same model and triggers"
    if (($agentsText + "`n" + $engineeringText) -match '(?:3|4)\s*\+\s*1|Astra xhigh') { throw "$Profile retains obsolete engineering review cadence or effort" }
    foreach ($boundary in @(
        ([regex]::Unescape('\u9996\u6b21\u6d3e\u53d1\u548c\u5404\u6b21\u590d\u6838\uff0c\u4e24\u9879\u5ba1\u67e5\u5747\u4f7f\u7528 GPT-6.2 Sol max\u3002')),
        ([regex]::Unescape('\u4e24\u9879\u5ba1\u67e5\u5206\u522b\u59d4\u6258\uff0c\u5c3d\u91cf\u4f7f\u7528\u5f7c\u6b64\u72ec\u7acb\u7684\u4e0a\u4e0b\u6587')),
        ([regex]::Unescape('\u521d\u59cb\u65b9\u6848\u5f62\u6210\u65f6\u6309\u672c\u8282\u89e6\u53d1\uff0c\u4e24\u9879\u5206\u522b\u6d3e\u53d1')),
        ([regex]::Unescape('\u51c6\u5907\u628a\u539f\u8ba1\u5212\u4ea4\u4ed8\u8f6c\u4e3a\u7b49\u5f85\u3001\u7559\u5f85\u4ee5\u540e\u6216\u51bb\u7ed3\u540e\u7eed\u6279\u6b21\u65f6\uff0c\u63d0\u524d\u6d3e\u4e24\u9879\u5ba1\u67e5')),
        ([regex]::Unescape('\u8def\u7ebf\u4e0e\u5b9e\u9645\u8fdb\u5ea6\u53e6\u6d3e\u72ec\u7acb\u5b50\u4ee3\u7406')),
        ([regex]::Unescape('\u4e2d\u65ad\u6062\u590d\u6216\u66f4\u6362\u6267\u884c\u7ebf\u7a0b\u6cbf\u539f\u8ba1\u5212\u63a5\u7eed')),
        ([regex]::Unescape('\u4e3b\u7ebf\u6838\u5bf9\u3001\u843d\u5b9e\u540e\u624d\u8bb0\u8be5\u8f6e\u5b8c\u6210'))
    )) {
        Assert-Contains $reviewText $boundary "$Profile review model, independence and triggers"
    }
    $specialtyPattern = "(?ms)^" + [regex]::Escape($specialtyHeading) + ".*?(?=^## |\z)"
    $specialtyText = [regex]::Match($engineeringText, $specialtyPattern).Value
    foreach ($boundary in @(
        ([regex]::Unescape('\u786e\u9700\u9ad8\u7cbe\u5ea6\u5efa\u6a21\u7ec6\u8282\u3001\u56f0\u96be\u6574\u4f53\u7b56\u7565\u5224\u65ad\u6216\u8d85\u9ad8\u8981\u6c42\u5ba1\u67e5\u65f6\u624d\u4f7f\u7528 Astra max')),
        ([regex]::Unescape('\u5177\u4f53\u96be\u70b9\u3001\u5df2\u6709\u8bc1\u636e\u53ca\u5fc5\u8981\u6027')),
        ([regex]::Unescape('\u9996\u6b21\u5b9a\u65b9\u5411\u3001\u4e00\u822c\u590d\u6742\u5ea6\u3001\u666e\u901a\u6392\u671f\u8c03\u6574\u6216\u4e00\u6b21\u5931\u8d25\u672c\u8eab\u4e0d\u89e6\u53d1 Astra\u3002')),
        ([regex]::Unescape('\u6309\u539f\u89e6\u53d1\u6761\u4ef6\u6267\u884c\u4e24\u9879\u5de5\u7a0b\u5ba1\u67e5'))
    )) {
        Assert-Contains $specialtyText $boundary "$Profile separate Astra specialties"
    }
    Assert-Contains $engineeringText ([regex]::Unescape('\u6838\u5bf9\u80fd\u56de\u5230\u539f\u5bf9\u8bdd\u3001\u67e5\u539f\u4efb\u52a1\u548c\u6062\u590d\u6267\u884c\u7684\u5b9e\u9645\u5165\u53e3')) "$Profile kickoff recovery checks the live entry"
    Assert-Contains $engineeringText ([regex]::Unescape('\u7ed1\u5b9a\u5bf9\u8c61\u3001\u542f\u7528\u72b6\u6001\u3001\u5b9e\u9645\u5468\u671f\u548c\u4e0b\u4e00\u6b21\u89e6\u53d1\u65f6\u95f4')) "$Profile standing recovery verifies scheduler state"
    Assert-Contains $engineeringText ([regex]::Unescape('\u4e0d\u521b\u5efa\u81ea\u52a8\u5316\u8ddf\u8e2a\u67d0\u4e2a\u4efb\u52a1\u7684\u91cc\u7a0b\u7891\u3001\u5931\u8d25\u6216\u5b8c\u6210')) "$Profile concrete tasks stay in the current chat"
    Assert-Contains $engineeringText ([regex]::Unescape('\u672a\u914d\u5bf9\u6216\u5bf9\u7aef\u6682\u4e0d\u53ef\u8fbe')) "$Profile independent work during disconnection"
    Assert-Contains $engineeringText ([regex]::Unescape('\u6838\u5bf9\u5bf9\u65b9\u5b9e\u9645\u63a5\u4e0b\u54ea\u4e9b\u4e8b\u9879')) "$Profile confirmed low-quota handoff"
    $isolatedDecisionPattern = [regex]::Unescape('\u53ea\u4fdd\u5168\u8be5\u6b65') + '[\s\S]{0,180}' + [regex]::Unescape('\u72ec\u7acb\u5de5\u4f5c\u5148\u505a')
    if ($engineeringText -notmatch $isolatedDecisionPattern) {
        throw "$Profile must separate a blocked action from independent work"
    }
    if ($engineeringText.Contains(([regex]::Unescape('\u5fc5\u987b\u6210\u529f\u767b\u8bb0\u6216\u590d\u7528\u4e00\u6761')))) {
        throw "$Profile retains an unconditional per-task schedule"
    }
    foreach ($continuationMarker in @(
        '\u5f53\u524d\u8f6e\u4fdd\u6301\u63a8\u8fdb',
        '\u6309\u8be5\u8282\u6838\u9a8c\u542f\u505c',
        '\u7559\u597d\u539f\u4efb\u52a1\u4e0e\u68c0\u67e5\u70b9'
    )) {
        Assert-Contains $agentsText ([regex]::Unescape($continuationMarker)) "$Profile mainline continuation contract"
    }
    foreach ($continuationMarker in @(
        '\u6bcf\u6b21\u4e2d\u671f\u6392\u671f\u5ba1\u67e5',
        '\u771f\u5b9e\u6267\u884c\u533a\u95f4',
        '\u6bcf\u6b21\u4e2d\u671f\u8def\u7ebf\u5ba1\u67e5',
        '\u5f53\u8f6e\u64a4\u9500\u9519\u8bef\u7b49\u5f85',
        '\u5f53\u8f6e\u53d1\u8d77\u9996\u4e2a\u5df2\u83b7\u51c6\u4e14\u5c31\u7eea\u7684\u52a8\u4f5c',
        '\u6709\u53ef\u63a8\u8fdb\u5de5\u4f5c\uff0c\u6216\u5065\u5eb7\u4efb\u52a1\u4ecd\u5728\u8fd0\u884c',
        '\u6c47\u62a5\u540e\u6682\u505c',
        '\u5b9e\u9645\u4fdd\u6301\u3001\u6682\u505c\u6216\u505c\u7528\uff0c\u5e76\u8bfb\u56de\u72b6\u6001',
        '\u4e0d\u5173\u95ed\u534f\u4f5c\u901a\u9053\u3001\u4e0d\u786e\u8ba4\u672a\u5b8c\u6210\u6d88\u606f\u3001\u4e0d\u5f71\u54cd\u5176\u5b83\u5065\u5eb7\u5de5\u4f5c'
    )) {
        Assert-Contains $engineeringText ([regex]::Unescape($continuationMarker)) "$Profile continuation lifecycle and effective review"
    }
    $obsoleteLifetime = [regex]::Unescape('\u5b8c\u6210\u524d\u4fdd\u6301\u6709\u6548')
    if ($agentsText.Contains($obsoleteLifetime) -or $engineeringText.Contains($obsoleteLifetime)) {
        throw "$Profile retains an unconditional continuation lifetime"
    }
    Assert-Contains $bridgeText ([regex]::Unescape('\u6536\u5230\u56de\u5305\u540e\u66f4\u65b0\u539f\u4efb\u52a1\u68c0\u67e5\u70b9')) "$Profile bridge updates mainline checkpoint"
    Assert-Contains $bridgeText ([regex]::Unescape('\u5404\u81ea\u6536\u672c\u5bbf\u4e3b\u7684\u53cd\u9988\u4e0e\u6837\u672c')) "$Profile paired feedback ownership"
    foreach ($marker in @("stage_guard", "sandbox_council")) {
        Assert-Contains $agentsText $marker "$Profile core boundary"
    }
    $promptText = Get-Content -LiteralPath (Join-Path $Root "prompts\system-prompt.md") -Raw -Encoding UTF8
    foreach ($marker in @('2026-10-04.2', 'model_instructions_file', 'system-prompt.md')) {
        Assert-Contains $agentsText $marker "$Profile paired baseline entry"
    }
    Assert-Contains $promptText '2026-10-04.2' "$Profile common baseline"
    Assert-Contains $promptText ([regex]::Unescape('\u77ed\u8ffd\u95ee\u548c\u8fdb\u5ea6\u8868\u4e5f\u6cbf\u7528\u53cc\u65b9\u5df2\u786e\u8ba4\u7684\u529f\u80fd\u6216\u6210\u679c\u540d\uff1b\u7528\u6237\u8981\u6c42\u5b9a\u4f4d\u65f6\uff0c\u518d\u5e26\u76f8\u5e94\u7684\u6279\u6b21\u53f7\u3001\u51fd\u6570\u540d\u6216\u811a\u672c\u540d\u3002')) "$Profile short follow-ups and progress tables use user-facing names"
    foreach ($expressionMarker in @(
        ([regex]::Unescape('K\u57285\uff5e15\u4e4b\u95f4\uff0c\u9ed8\u8ba410')),
        ([regex]::Unescape('\u96c6\u4e2d\u56de\u6eaf\u548c\u7ed3\u6784\u6574\u7406\u6709\u4e24\u4e2a\u660e\u786e\u65f6\u70b9')),
        ([regex]::Unescape('\u51c6\u5907\u5b8c\u6574\u5de5\u7a0b\u89e3\u91ca\u6216\u6c47\u62a5\u65f6')),
        ([regex]::Unescape('\u8865\u9f50\u6700\u8fd1K\u6b21\u771f\u5b9e\u4ea4\u6d41')),
        ([regex]::Unescape('\u5373\u65f6\u66f4\u65b0\u6cbf\u7528\u5df2\u6709\u8bb0\u5f55')),
        ([regex]::Unescape('\u5230\u5b9e\u9645\u5f00\u5de5\u65f6\u7ed3\u675f')),
        ([regex]::Unescape('\u91cd\u8981\u7684\u5b8c\u6574\u5de5\u7a0b\u89e3\u91ca\u3001\u4ea4\u63a5\u548c\u6b63\u5f0f\u6c47\u62a5\u4fdd\u7559\u4e00\u4efd\u5f85\u53d1\u8349\u7a3f')),
        ([regex]::Unescape('\u6700\u8fd1\u4e00\u4efd\u6709\u6548\u8349\u7a3f\u53ca\u5b9e\u9645\u56de\u590d\u5165\u53e3')),
        ([regex]::Unescape('\u6309\u7406\u89e3\u987a\u5e8f\u8fde\u63a5\u80cc\u666f\u3001\u52a8\u4f5c\u3001\u539f\u56e0\u3001\u7ed3\u679c\u548c\u4e0b\u4e00\u6b65')),
        ([regex]::Unescape('\u5148\u4ea4\u56de\u5df2\u7ecf\u80fd\u591f\u56de\u7b54\u7684\u7ed3\u679c')),
        ([regex]::Unescape('\u7528\u6237\u5bf9\u8868\u8fbe\u4e0d\u6ee1\u610f\u65f6\uff0c\u4fdd\u7559\u539f\u8bdd\u3001\u95ee\u9898\u53e5\u548c\u4fee\u6b63\u8981\u6c42')),
        ([regex]::Unescape('\u7528\u6237\u751f\u6c14\u3001\u5931\u671b\u6216\u53d7\u632b\u65f6'))
    )) {
        Assert-Contains $promptText $expressionMarker "$Profile expression contract"
    }
    foreach ($visualMarker in @(
        ([regex]::Unescape('\u7528\u5408\u9002\u7684\u5f62\u5f0f\u5e2e\u52a9\u7406\u89e3')),
        ([regex]::Unescape('\u4e3b\u52a8\u4f7f\u7528\u6709\u52a9\u4e8e\u7406\u89e3\u7684\u8868\u8fbe\u5f62\u5f0f')),
        ([regex]::Unescape('\u7b80\u5355\u95ee\u9898\u4fdd\u6301\u8f7b\u91cf')),
        ([regex]::Unescape('\u6bcf\u5f20\u56fe\u96c6\u4e2d\u56de\u7b54\u4e00\u4e2a\u5b8c\u6574\u95ee\u9898')),
        ([regex]::Unescape('\u7ec6\u8282\u8fc7\u5bc6\u65f6\u7ee7\u7eed\u62c6\u56fe')),
        ([regex]::Unescape('\u5bf9\u5e94\u7684\u6570\u636e\u548c\u89e3\u91ca\u653e\u5728\u76f8\u5173\u56fe\u65c1')),
        ([regex]::Unescape('\u540e\u7eed\u8ba8\u8bba\u6cbf\u7528\u5df2\u7ecf\u5efa\u7acb\u7684\u540d\u79f0\u4e0e\u5173\u7cfb')),
        ([regex]::Unescape('\u53ef\u4f7f\u7528\u751f\u6210\u56fe\u6a21\u578b')),
        ([regex]::Unescape('\u80fd\u51c6\u786e\u6838\u5bf9\u8fd9\u4e9b\u5185\u5bb9\u7684\u56fe\u8868\u6216\u7ed8\u56fe\u5de5\u5177')),
        ([regex]::Unescape('\u6d89\u53ca\u7cbe\u786e\u6570\u503c\u3001\u903b\u8f91\u5173\u7cfb\u548c\u64cd\u4f5c\u6b65\u9aa4\u65f6'))
    )) {
        Assert-Contains $promptText $visualMarker "$Profile visual explanation contract"
    }
    foreach ($triggerMarker in @(
        ([regex]::Unescape('\u4e13\u9898\u9605\u8bfb\u5165\u53e3')),
        ([regex]::Unescape('\u5bf9\u8bdd\u8868\u8fbe\u6821\u51c6')),
        ([regex]::Unescape('\u53ea\u770b\u6807\u9898\u6216\u538b\u7f29\u6458\u8981\u65f6\uff0c\u4ecd\u9700\u8865\u9f50\u6240\u9700\u6b63\u6587')),
        ([regex]::Unescape('Sandbox\u7684\u4f18\u5148\u6267\u884c\u3001\u8d44\u6e90\u63a5\u7eb3')),
        ([regex]::Unescape('\u672c\u8f6e\u4e3b\u52a8\u67e5\u8be2\u76f8\u5173\u8bb0\u5fc6')),
        ([regex]::Unescape('\u5728\u672c\u8f6e\u4ea4\u56de'))
    )) {
        Assert-Contains $agentsText $triggerMarker "$Profile reading and conversation-memory contract"
    }
    foreach ($runtimeMarker in @("admission_timeout", "execution_timeout", "caller_deadline_exceeded", "broker_backend_timeout", "commandStarted=false", "mayHaveStarted", "memoryRequestMB", "maxMemoryMB", "retryAfterMs", "sandbox://guide", "background_task_status", "background_task_cancel", "waitSeconds=45")) {
        Assert-Contains $agentsText $runtimeMarker "$Profile embedded Sandbox contract"
    }
    if ($agentsText.Contains("conversation-tone.md") -or $agentsText.Contains("sandbox-runtime.md")) { throw "$Profile retains mandatory high-frequency guidance file references" }
    $annotationBoundary = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("5om55rOo"))
    Assert-Contains $promptText $annotationBoundary "$Profile annotation handling in common prompt"
    foreach ($reference in [regex]::Matches($agentsText, 'guidance[\\/]+(?<name>[a-z][a-z-]+\.md)')) {
        if (-not (Test-Path -LiteralPath (Join-Path $Root ("guidance\" + $reference.Groups["name"].Value)) -PathType Leaf)) {
            throw "$Profile has an unresolved explicit guidance reference: $($reference.Value)"
        }
    }
    foreach ($name in $commonGuidance) {
        Assert-Contains $agentsText $name "$Profile guidance trigger"
        $mustRead = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("5b+F6K+7"))
        $triggerLines = @($agentsText -split "`r?`n" | Where-Object { $_.Contains($name) -and $_.Contains($mustRead) })
        if ($triggerLines.Count -eq 0) { throw "$Profile has no must-read trigger for $name" }
        $guidancePath = Join-Path $Root "guidance\$name"
        if (-not (Test-Path -LiteralPath $guidancePath -PathType Leaf) -or
            (Get-Item -LiteralPath $guidancePath).Length -eq 0) {
            throw "$Profile missing readable common guidance: $name"
        }
        $guidanceText = Get-Content -LiteralPath $guidancePath -Raw -Encoding UTF8
        Assert-Contains $guidanceText $guidanceBoundaries[$name] "$Profile guidance boundary $name"
    }
    $loginWallMarker = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("55m75b2V5aKZ"))
    $loginTriggerLines = @($agentsText -split "`r?`n" | Where-Object {
        $_.Contains($loginWallMarker) -and $_.Contains($mustRead) -and
        $_.Contains("web-visual.md") -and $_.Contains("web-fetcher")
    })
    if ($loginTriggerLines.Count -eq 0) { throw "$Profile lacks login-wall routing before tool selection" }
    $webGuidanceText = Get-Content -LiteralPath (Join-Path $Root "guidance\web-visual.md") -Raw -Encoding UTF8
    foreach ($encodedBoundary in @("55m75b2V5aKZ", "6K6k6K+B5aSx5pWI", "6K6/6Zeu6ZmQ5Yi2", "5LuY6LS55aKZ", "5LiN5b6X57uV6L+H")) {
        $boundary = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encodedBoundary))
        Assert-Contains $webGuidanceText $boundary "$Profile login-state and access-control boundary"
    }
    Assert-Contains $agentsText "sandbox_codex" "$Profile sandbox prohibition"
    if ($agentsText -notmatch '(?is)Git.{0,500}maintenance-upgrades\.md|maintenance-upgrades\.md.{0,500}Git') {
        throw "$Profile core does not route the general Git source rule to maintenance-upgrades.md"
    }
    $ownerWord = [regex]::Unescape('\u4e3b\u4eba')
    $catgirlWord = [regex]::Unescape('\u732b\u5a18')
    $facesWord = [regex]::Unescape('\u989c\u6587\u5b57')
    if ($Profile -eq "neutral") {
        if ($agentsText.Contains($catgirlWord) -or $agentsText.Contains($ownerWord)) { throw "Neutral profile contains catgirl instructions or audience" }
    } elseif (-not $agentsText.Contains($catgirlWord) -or -not $agentsText.Contains($facesWord) -or -not $agentsText.Contains($ownerWord)) {
        throw "$Profile is missing catgirl persona, audience or expression density"
    }
    $audienceWord = if ($Profile -eq "neutral") { [regex]::Unescape('\u7528\u6237') } else { $ownerWord }
    $designText = Get-Content -LiteralPath (Join-Path $Root "guidance\design-writing.md") -Raw -Encoding UTF8
    $observerText = Get-Content -LiteralPath (Join-Path $Root "guidance\model-observer.md") -Raw -Encoding UTF8
    Assert-Contains $agentsText "2026-11-28.1" "$Profile core content revision"
    Assert-Contains $promptText "2026-11-28.1" "$Profile prompt content revision"
    Assert-Contains $promptText ([regex]::Unescape('\u957f\u671f\u6709\u6548\u7684\u539f\u5219\u4e0e\u5631\u6258')) "$Profile keep still-applicable long-term commitments"
    Assert-Contains $promptText ([regex]::Unescape('\u79fb\u51fa\u8fd1\u671f\u8bb0\u5f55\u524d')) "$Profile distill commitments before rolling recent topics"
    Assert-Contains $promptText ([regex]::Unescape('\u7eed\u539f\u504f\u79fb\u6216\u6e38\u6807')) "$Profile follow truncation continuation"
    Assert-Contains $promptText ([regex]::Unescape('\u5728\u9996\u6b21\u4f9d\u8d56\u65e7\u4ea4\u6d41\u7684\u7b54\u590d\u6216\u52a8\u4f5c\u524d')) "$Profile replay original conversation after compaction"
    Assert-Contains $agentsText ([regex]::Unescape('lastRounds=3,prepareCache=false')) "$Profile bounded Codex original-conversation read"
    Assert-Contains $engineeringText ([regex]::Unescape('\u6392\u671f\u5ba1\u67e5\u6838\u65e7\u7ea6\u5b9a')) "$Profile include long-term requirements in independent schedule review"
    Assert-Contains $engineeringText ([regex]::Unescape('\u8def\u7ebf\u5ba1\u67e5\u6838\u65e7\u7ea6\u5b9a')) "$Profile include long-term requirements in route and delivery review"
    Assert-Contains $engineeringText ([regex]::Unescape('\u538b\u7f29\u6062\u590d\u65f6\u6309\u901a\u7528\u63d0\u793a\u8bcd\u56de\u8bfb\u8fd1\u671f\u771f\u5b9e\u539f\u6587')) "$Profile route compaction into the original read before execution"
    Assert-Contains $agentsText ([regex]::Unescape('\u8ba8\u8bba\u8bf4\u6e05\u5f53\u8f6e\u53d6\u820d\u5c31\u6536\u675f')) "$Profile discussion scope"
    Assert-Contains $promptText ([regex]::Unescape('## \u4efb\u52a1\u6267\u884c')) "$Profile execution section"
    Assert-Contains $engineeringText ([regex]::Unescape('\u786e\u5b9e\u5df2\u529e\u7ed3\u4e14\u786e\u8ba4\u7f3a\u5931')) "$Profile verify missing receipt after completed business"
    Assert-Contains $engineeringText ([regex]::Unescape('\u786e\u8ba4\u72b6\u6001\u672a\u77e5\u5148\u67e5\u539f\u72b6\u6001')) "$Profile inspect unknown receipt status"
    Assert-Contains $engineeringText ([regex]::Unescape('\u6309\u80fd\u72ec\u7acb\u4ea4\u4ed8\u548c\u9a8c\u6536\u7684\u6574\u6bb5\u5de5\u4f5c\u5206\u5de5')) "$Profile independent paired deliverables"
    Assert-Contains $engineeringText ([regex]::Unescape('\u53cc\u65b9\u90fd\u6838\u6392\u671f\u548c\u6267\u884c')) "$Profile two-way scheduling review"
    Assert-Contains $agentsText ([regex]::Unescape('\u5bf9\u53e3\u642d\u6863\u534f\u4f5c')) "$Profile paired-work topic entry"
    Assert-Contains $agentsText ([regex]::Unescape('\u6838\u5bf9\u53ef\u7528\u7684\u63a5\u7eed\u5165\u53e3\u548c\u6709\u6548\u5b89\u6392')) "$Profile kickoff recovery entry"
    Assert-Contains $promptText ([regex]::Unescape('\u9ed8\u8ba4\u76f4\u63a5\u5728\u5bf9\u8bdd\u4e2d\u8bf4\u6e05')) "$Profile discussion in chat"
    foreach ($reliabilityMarker in @(
        '\u53ef\u9760\u6027'
    )) {
        Assert-Contains $promptText ([regex]::Unescape($reliabilityMarker)) "$Profile scoped reliability answers"
    }
    foreach ($encodedMarker in @('\u9884\u7b97\u5305\u542b\u771f\u5b9e\u64cd\u4f5c', '\u4e24\u9879\u5ba1\u67e5\u90fd\u987b\u76f4\u63a5\u8bfb\u53d6', '\u5177\u4f53\u5dee\u989d\u3001\u5f71\u54cd\u4e0e\u9009\u62e9\u5e76\u53d6\u5f97\u540c\u610f')) {
        Assert-Contains $engineeringText ([regex]::Unescape($encodedMarker)) "$Profile scope and review decisions"
    }
    $maintenanceText = Get-Content -LiteralPath (Join-Path $Root "guidance\maintenance-upgrades.md") -Raw -Encoding UTF8
    foreach ($encodedMarker in @('\u81ea\u52a8\u91cd\u5f00\u6309\u72ec\u7acb\u76ee\u6807', '\u672c\u5730\u8bca\u65ad\u3001\u9002\u914d\u3001\u4f9d\u8d56\u53ca\u73af\u5883\u51c6\u5907', '\u505c\u6b62\u88ab\u62d2\u7684\u5177\u4f53\u52a8\u4f5c\uff0c\u4fdd\u7559\u539f\u547d\u4ee4\u3001\u9519\u8bef\u548c\u72b6\u6001', '\u5b8c\u6574\u53ef\u590d\u5236\u5757')) {
        Assert-Contains $maintenanceText ([regex]::Unescape($encodedMarker)) "$Profile manual maintenance and safety boundaries"
    }
    Assert-Contains $agentsText ([regex]::Unescape('\u6bcf\u6761\u771f\u5b9e')) "$Profile real-message recording entry"
    Assert-Contains $agentsText ([regex]::Unescape('\u5148\u56de\u5e94\u5e76\u5b9e\u9645\u5e94\u7528\uff0c\u518d\u7b80\u8bb0\u5230\u672c\u5bf9\u8bdd\u7684\u4ea4\u6d41\u8fd1\u51b5')) "$Profile real-message response and application"
    foreach ($encodedMarker in @('\u7528\u6237\u76f4\u63a5\u8bf4\u7684\u8bdd\u3001\u4e3b\u7ebf\u8f6c\u8fbe\u548c\u5408\u6210\u6750\u6599\u6309\u5b9e\u9645\u6765\u6e90\u533a\u5206', '\u5df2\u505a\u7684\u4e8b\u548c\u5c1a\u672a\u505a\u5230\u7684\u90e8\u5206', '\u548c\u5df2\u64a4\u7684\u524d\u63d0', '\u4e0d\u81ea\u884c\u63d0\u51fa', '\u4e8b\u60c5\u672a\u5b8c\u6210\u65f6\u7167\u5e38\u8ba4\u771f\u3001\u6e29\u548c\u5730\u4ea4\u6d41')) {
        Assert-Contains $promptText ([regex]::Unescape($encodedMarker)) "$Profile discussion decisions and criticism response"
    }
    foreach ($recentExchangeMarker in @(
        '\u6b63\u6587\u4fdd\u7559\u6700\u8fd1\u004b\u6b21\u5b8c\u6574\u4ea4\u6d41',
        '\u7559\u65e7\u8bdd\u9898\u77ed\u6458\u8981\u53ca\u539f\u6587\u5165\u53e3',
        '\u5f85\u7b54\u4fdd\u7559\u539f\u610f\u4e0e\u672a\u51b3\u6761\u4ef6',
        '\u7ea6\u0033\u0030\u0020\u004b\u0042\u4e3a\u76ee\u6807',
        '\u63a5\u8fd1\u0034\u0030\u0020\u004b\u0042\u6216\u5f53\u524d\u8bfb\u53d6\u5165\u53e3\u7684\u8f83\u5c0f\u4e0a\u9650'
    )) {
        Assert-Contains $promptText ([regex]::Unescape($recentExchangeMarker)) "$Profile bounded recent exchanges and archive readability"
    }
    Assert-Contains $agentsText ([regex]::Unescape('\u5df2\u77e5\u89c4\u5219\u66f4\u65b0\u4e14\u5f53\u524d\u6b63\u6587\u4ecd\u662f\u65e7\u7248')) "$Profile same-baseline reread guard"
    Assert-Contains $agentsText ([regex]::Unescape('\u65e5\u5e38\u4efb\u52a1\u4e0e\u5b50\u4ee3\u7406\u65e0\u9700\u4f8b\u884c\u6838\u5bf9\u89c4\u5219\u7248\u672c\u6216\u8ba1\u7b97\u89c4\u5219\u6587\u4ef6\u54c8\u5e0c')) "$Profile ordinary work skips rule self-check"
    Assert-Contains $promptText ([regex]::Unescape('\u8fd0\u884c\u80fd\u5224\u65ad\u672c\u6b21\u53d8\u5316\u7684\u6700\u5c0f\u6709\u6548\u68c0\u67e5')) "$Profile targeted verification"
    if ([regex]::Matches($promptText, '`update_plan`').Count -ne 1) { throw "$Profile must contain one planning-tool entry" }
    Assert-Contains $observerText "nextProbeAt" "$Profile observer due time"
    Assert-Contains $observerText ([regex]::Unescape('20\u5206\u949f\u7eed\u63a5\u4f1a\u4f7f\u5230\u671f\u68c0\u67e5\u63a8\u8fdf\u523040\u5206\u949f')) "$Profile observer cadence mismatch"
    Assert-Contains $observerText ([regex]::Unescape('\u7f3a\u5931\u7684\u65e7\u5230\u671f\u70b9\u4e0d\u96c6\u4e2d\u8865\u53d1')) "$Profile observer delayed wake guard"
    foreach ($marker in @(
        ([regex]::Unescape('\u67e5\u56de\u4e0e\u672c\u6b21\u56de\u7b54\u6709\u5173\u7684\u7528\u6237\u8bc9\u6c42\u3001\u8fde\u7eed\u8865\u5145\u3001\u6279\u6ce8\u3001\u52a9\u624b\u5b9e\u9645\u56de\u590d\u548c\u53cd\u9988')),
        ([regex]::Unescape('\u53d1\u9001\u524d\u7531\u52a9\u624b\u5bf9\u7167\u76f8\u5173\u7528\u6237\u539f\u8bdd\u3001\u8865\u5145\u3001\u6279\u6ce8\u548c\u6700\u8fd1\u53cd\u9988')),
        ([regex]::Unescape('\u540c\u4e00\u5bf9\u8c61\u6301\u7eed\u4fdd\u6301\u540c\u4e00\u540d\u79f0')),
        ([regex]::Unescape('\u7d27\u8ddf\u4e00\u53e5\u7b80\u77ed\u62ec\u53f7\u8bf4\u660e')),
        ([regex]::Unescape('\u5199MEMORY')),
        ([regex]::Unescape('\u7ed3\u675f\u524d\u6838\u5b9e\u5b83\u662f\u5426\u4ecd\u6709\u6548')),
        ([regex]::Unescape('\u6539\u5728\u666e\u901a\u5bf9\u8bdd\u627f\u63a5'))
    )) {
        Assert-Contains $promptText $marker "$Profile prompt update contract"
    }
    foreach ($marker in @(
        ([regex]::Unescape('\u5c3d\u91cf\u4f7f\u7528\u5f7c\u6b64\u72ec\u7acb\u7684\u4e0a\u4e0b\u6587')),
        ([regex]::Unescape('\u660e\u786e\u5047\u5b9a\u5b89\u6392\u6216\u8def\u7ebf\u5df2\u7ecf\u5b58\u5728\u95ee\u9898')),
        ([regex]::Unescape('\u8fde\u7eed\u4e24\u8f6e\u5b8c\u6574\u5ba1\u67e5')),
        ([regex]::Unescape('\u8d26\u53f7\u989d\u5ea6\u8017\u5c3d')),
        ([regex]::Unescape('\u7981\u6b62\u5728\u5f53\u524d\u7a97\u53e3\u91cd\u8bd5')),
        ([regex]::Unescape('\u7a97\u53e3\u662f\u5426\u53ef\u7528\u7531\u80fd\u5426\u7ee7\u7eed\u5b8c\u6210\u5269\u4f59\u5b89\u5168\u4efb\u52a1\u5224\u65ad'))
    )) {
        Assert-Contains $engineeringText $marker "$Profile engineering update contract"
    }
    foreach ($marker in @(
        ([regex]::Unescape('\u521b\u4f5c\u524d\u7981\u6b62\u8bfb\u53d6\u8d1f\u9762\u5e93')),
        ([regex]::Unescape('\u5b8c\u6574\u6210\u7a3f\u6216\u6210\u54c1\u5236\u4f5c\u5b8c\u6210\u540e')),
        ([regex]::Unescape('\u7528\u6237\u8bf4\u660e\u662f\u8be5\u6848\u4f8b\u501f\u9274\u8303\u56f4\u4e0e\u53d6\u820d\u7684\u9996\u8981\u4f9d\u636e')),
        ([regex]::Unescape('\u6807\u9898\u3001\u53e5\u5f0f\u3001\u9875\u5185\u5173\u7cfb\u4e0e\u9875\u95f4\u9012\u8fdb')),
        ([regex]::Unescape('\u4e3b\u52a8\u8be2\u95ee')),
        ([regex]::Unescape('\u9ed8\u8ba4\u76f4\u63a5\u6b63\u5f0f\u6392\u7248')),
        ([regex]::Unescape('PPT\u9875\u9762\u6587\u6848\u7981\u6b62\u53e5\u53f7')),
        ([regex]::Unescape('PPT\u6807\u9898\u4e2d\u7684\u95ee\u53e5\u53ea\u5141\u8bb8\u8bbe\u95ee\u6216\u53cd\u95ee')),
        ([regex]::Unescape('\u4e09\u4e2a\u300c\u4e3b\u8bed\uff0b\u52a8\u8bcd\uff0b\u5bbe\u8bed\u300d')),
        ([regex]::Unescape('\u5185\u5bb9\u591a\u4f59\u68c0\u67e5\u6574\u9875')),
        ([regex]::Unescape('\u5185\u5bb9\u7f3a\u5931\u68c0\u67e5\u5fc5\u8981\u5bf9\u8c61')),
        ([regex]::Unescape('\u6a21\u62df\u5b8c\u5168\u4e0d\u4e86\u89e3\u9879\u76ee\u3001\u53ea\u613f\u626b\u4e00\u773c\u7684\u8bfb\u8005'))
    )) {
        $marker = $marker.Replace(([regex]::Unescape('\u7528\u6237')), $audienceWord)
        Assert-Contains $designText $marker "$Profile design update contract"
    }
    foreach ($marker in @(
        ([regex]::Unescape('\u4ec5\u5728\u63a5\u6536\u65b9\u5df2\u5b89\u88c5\u5e76\u660e\u786e\u542f\u7528\u89c2\u6d4b\u5668\u65f6\u9002\u7528')),
        ([regex]::Unescape('\u4e00\u6b21\u8c03\u7528\u53ea\u53d1\u9001\u4e00\u4e2a\u72ec\u7acb\u8bf7\u6c42')),
        ([regex]::Unescape('\u6bcf\u534a\u5c0f\u65f6')),
        ([regex]::Unescape('\u7acb\u5373\u518d\u8c03\u7528\u4e24\u6b21CLI')),
        ([regex]::Unescape('\u4e09\u6b21\u7ecf\u590d\u6838\u90fd\u7b26\u5408Luna\u7279\u5f81')),
        ([regex]::Unescape('\u5f53\u524d\u5bf9\u8bdd\u540d\u79f0'))
    )) {
        Assert-Contains $observerText $marker "$Profile observer update contract"
    }
    $emergencySection = [regex]::Match($engineeringText, '(?ms)^### ' + [regex]::Unescape('\u7d27\u6025\u5904\u7406\u4e0e\u6062\u590d\u6574\u4f53\u5b89\u6392') + '\r?\n(?<body>.*?)(?=^## |\z)').Groups['body'].Value
    if ([string]::IsNullOrWhiteSpace($emergencySection)) { throw "$Profile missing emergency recovery section" }
    Assert-Contains $emergencySection ([regex]::Unescape('\u4e34\u65f6\u6682\u7f13\u53ea\u8c03\u6574\u53ef\u540e\u7f6e\u7684\u8fc7\u7a0b\u5ba1\u67e5')) "$Profile emergency pre-action acceptance retention"
    Assert-Contains $emergencySection ([regex]::Unescape('\u4ecd\u6709\u6548\u7684\u660e\u786e\u524d\u7f6e\u9a8c\u6536\u987b\u5728\u5bf9\u5e94\u52a8\u4f5c\u524d\u5b8c\u6210')) "$Profile emergency pre-action acceptance retention"
    foreach ($marker in @(
        ([regex]::Unescape('\u63d0\u51fa\u7d27\u6025\u76ee\u6807\u6216\u4e34\u65f6\u8c03\u6574\u4f18\u5148\u7ea7\u65f6')),
        ([regex]::Unescape('\u7d27\u6025\u76ee\u6807\u3001\u6700\u5c0f\u5fc5\u8981\u52a8\u4f5c\u3001\u5176\u4f59\u4ecd\u6709\u6548\u7684\u4ea4\u4ed8\u548c\u671f\u9650')),
        ([regex]::Unescape('\u54ea\u4e9b\u6b65\u9aa4\u4e34\u65f6\u8ba9\u8def\u3001\u4f8b\u5916\u4f55\u65f6\u7ed3\u675f\u4ee5\u53ca\u4e0b\u4e00\u6b21\u590d\u6838\u70b9')),
        ([regex]::Unescape('\u5148\u5b8c\u6210\u5b89\u5168\u7684\u6700\u5c0f\u52a8\u4f5c')),
        ([regex]::Unescape('\u628a\u65b0\u7684\u4e8b\u5b9e\u3001\u8303\u56f4\u548c\u4f18\u5148\u7ea7\u53ca\u65f6\u540c\u6b65\u7ed9\u5728\u9014\u5ba1\u67e5\u8005')),
        ([regex]::Unescape('\u8bb0\u5f55\u6062\u590d\u6761\u4ef6\uff0c\u7531\u4e3b\u7ebf\u8d1f\u8d23\u6062\u590d')),
        ([regex]::Unescape('\u4e0d\u80fd\u628a\u5ba1\u67e5\u8005\u8fd8\u5728\u8fd0\u884c\u5f53\u6210\u5176\u5df2\u7ecf\u638c\u63e1\u65b0\u8def\u7ebf')),
        ([regex]::Unescape('\u53d6\u5f97\u7b2c\u4e00\u4efd\u6709\u5b9e\u8d28\u4ef7\u503c\u7684\u6551\u6025\u7ed3\u679c\u3001\u51fa\u73b0\u65b0\u963b\u585e\uff0c\u6216\u51c6\u5907\u8d85\u51fa\u672c\u6b21\u6700\u5c0f\u5fc5\u8981\u4fee\u6539\u524d')),
        ([regex]::Unescape('\u51b3\u5b9a\u7ee7\u7eed\u6551\u6025\u3001\u56de\u5230\u6574\u4f53\u5b89\u6392\u6216\u6309\u65b0\u6388\u6743\u91cd\u65b0\u89c4\u5212')),
        ([regex]::Unescape('\u8ba9\u5ba1\u67e5\u4efb\u52a1\u91c7\u7528\u540c\u4e00\u51b3\u5b9a')),
        ([regex]::Unescape('\u53ea\u6062\u590d\u4ecd\u6709\u6548\u7684\u4efb\u52a1\u53ca\u7ea6\u675f')),
        ([regex]::Unescape('\u5df2\u7ecf\u64a4\u9500\u7684\u6761\u4ef6\u7ef4\u6301\u64a4\u9500')),
        ([regex]::Unescape('\u4e34\u65f6\u8def\u7ebf\u4e0d\u80fd\u9760\u8fde\u7eed\u8ffd\u52a0\u5c40\u90e8\u4fee\u8865\u81ea\u884c\u53d8\u6210\u957f\u671f\u8def\u7ebf')),
        ([regex]::Unescape('\u6838\u5bf9\u7b2c\u4e00\u4efd\u76ee\u6807\u4ea7\u7269\u3001\u5b9e\u9645\u8017\u65f6\u548c\u539f\u627f\u8bfa\u662f\u5426\u91cd\u65b0\u5f97\u5230\u63a8\u8fdb')),
        ([regex]::Unescape('\u53ea\u6709\u8bb0\u5f55\u6216\u8ba1\u5212\u53d8\u5316\u65f6\u7ee7\u7eed\u7ea0\u504f')),
        ([regex]::Unescape('\u540e\u7eed\u9047\u5230\u65b0\u963b\u585e\u3001\u6362\u9636\u6bb5\u6216\u6062\u590d\u4e0a\u4e0b\u6587'))
    )) {
        Assert-Contains $emergencySection $marker "$Profile emergency recovery packaging retention"
    }
    foreach ($marker in @(
        ([regex]::Unescape('\u4e0d\u901a\u8fc7\u62c6\u5206\u3001\u79fb\u9664\u6216\u6df7\u6dc6\u89e6\u53d1\u5185\u5bb9\u3001\u6539\u7f16\u7801\u3001\u6362\u5de5\u5177\u3001\u63d0\u6743\u6216\u4fee\u6539\u5b89\u5168\u7b56\u7565\u6267\u884c\u540c\u4e00\u88ab\u62d2\u52a8\u4f5c')),
        ([regex]::Unescape('\u666e\u901aAPI\u3001\u8fde\u63a5\u3001\u8d85\u65f6\u3001\u8d44\u6e90\u3001\u53c2\u6570\u53ca\u80fd\u529b\u4e0d\u9002\u7528\u7b49\u6280\u672f\u6545\u969c')),
        ([regex]::Unescape('\u7b26\u5408\u7ea6\u675f\u7684\u72ec\u7acb\u5de5\u4f5c\u7ee7\u7eed\u5b8c\u6210'))
    )) {
        Assert-Contains $promptText $marker "$Profile technical recovery and safety authorization boundary"
    }
    foreach ($marker in @(
        ([regex]::Unescape('\u4e0e\u8be5\u52a8\u4f5c\u72ec\u7acb\u4e14\u5df2\u6388\u6743\u7684\u5b9e\u73b0\u3001\u6d4b\u8bd5\u548c\u7ef4\u62a4\u51c6\u5907\u7ee7\u7eed\u8fdb\u884c')),
        ([regex]::Unescape('\u539f\u52a8\u4f5c\u7684\u6062\u590d\u4e0e\u5fc5\u8981\u7684'))
    )) {
        Assert-Contains $maintenanceText $marker "$Profile independent authorized maintenance retention"
    }
    foreach ($marker in @(
        ([regex]::Unescape('\u533a\u5206\u666e\u901a\u6545\u969c\u4e0e\u660e\u786e\u5b89\u5168\u62d2\u7edd')),
        ([regex]::Unescape('\u666e\u901a\u62bd\u53d6\u3001\u6e32\u67d3\u6545\u969c\u6216\u80fd\u529b\u4e0d\u9002\u7528\u65f6')),
        ([regex]::Unescape('\u5176\u5b83\u6e90\u6587\u4ef6\u7f16\u8f91\u3001\u7ed3\u6784\u6838\u67e5\u548c\u5236\u4f5c\u6309\u5404\u81ea\u52a8\u4f5c\u7ee7\u7eed'))
    )) {
        Assert-Contains $webGuidanceText $marker "$Profile visual recovery and independent work retention"
    }
    $toneText = $agentsText
    Assert-Contains $toneText ($audienceWord + ([regex]::Unescape('\u8865\u5145\u4fe1\u606f\u540e\uff0c\u76f8\u5e94\u6539\u53d8\u8ba8\u8bba\u65b9\u5411'))) "$Profile embedded calibration audience"
    Assert-Contains $agentsText ([regex]::Unescape('\u957f\u671f\u5de5\u7a0b\u5f00\u5de5\u3001\u63a5\u624b\u6216\u6062\u590d')) "$Profile sustained engineering entry"
    if ($Profile -ne "neutral") {
        foreach ($densityMarker in @(
            '\u989c\u6587\u5b57\u6bcf\u6b21\u56de\u590d\u90fd\u5e94\u6709',
            '\u666e\u901a\u81ea\u7136\u6bb52\uff5e3\u4e2a\u7684\u6d53\u5ea6\u53c2\u7167',
            '\u77ed\u53e5\u611f\u53f9\u548c\u53e3\u8bed\u8fde\u63a5\u8bcd',
            '\u6280\u672f\u8ba8\u8bba\u50cf\u8ddf\u540c\u4e8b\u804a'
        )) { Assert-Contains $agentsText ([regex]::Unescape($densityMarker)) "$Profile catgirl expression contract" }
    }
    if ($promptText.Contains($ownerWord) -or $promptText.Contains($catgirlWord)) { throw "$Profile prompt contains profile-specific persona" }
    foreach ($publicGuide in @(Get-ChildItem -LiteralPath (Join-Path $Root "guidance") -File -Filter "*.md" | Where-Object { $_.Name -ne "private-note.md" })) {
        $guideContent = Get-Content -LiteralPath $publicGuide.FullName -Raw -Encoding UTF8
        if ($Profile -eq "neutral" -and $guideContent.Contains($ownerWord)) { throw "Neutral guidance has catgirl audience: $($publicGuide.Name)" }
        if ($Profile -ne "neutral" -and $guideContent.Contains([regex]::Unescape('\u666e\u901a\u4e3b\u4eba'))) { throw "$Profile guidance has malformed generic audience: $($publicGuide.Name)" }
    }
    foreach ($role in @("development", "training")) {
        $rolePath = Join-Path $Root "guidance\$role-machine.md"
        if ($Profile -eq $role) {
            Assert-Contains $agentsText "local_role=$role" "$Profile role overlay"
            Assert-Contains $agentsText "$role-machine.md" "$Profile role guidance trigger"
            if (-not (Test-Path -LiteralPath $rolePath -PathType Leaf) -or
                (Get-Item -LiteralPath $rolePath).Length -eq 0) {
                throw "$Profile missing role guidance: $role-machine.md"
            }
        } else {
            if ($agentsText.Contains("local_role=$role") -or (Test-Path -LiteralPath $rolePath)) {
                throw "$Profile includes unselected $role role"
            }
        }
    }
    return $agentsText
}

function Assert-Backup {
    param([string]$RelativePath, [string]$Expected)
    $backups = @(Get-ChildItem -LiteralPath (Join-Path $fakeCodexHome "backups") -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName.EndsWith($RelativePath, [System.StringComparison]::OrdinalIgnoreCase) })
    foreach ($backup in $backups) {
        if ((Get-Content -LiteralPath $backup.FullName -Raw -Encoding UTF8) -eq $Expected) { return }
    }
    throw "Missing backup of prior $RelativePath content"
}

try {
    New-Item -ItemType Directory -Path $fakeCodexHome -Force | Out-Null
    $buildRoot = Join-Path $fakeCodexHome "build"
    foreach ($role in @("development", "training")) {
        $overlayPath = Join-Path $toolkitRoot "rules\codex\components\$role.template.md"
        if ((Get-Item -LiteralPath $overlayPath).Length -gt 4096) {
            throw "$role role overlay is no longer short"
        }
    }
    foreach ($profileId in $profileIds) {
        $outputRoot = Join-Path $buildRoot $profileId
        & $buildScript -Profile $profileId -OutputDirectory $outputRoot | Out-Null
        $null = Assert-Guidance $outputRoot $profileId
        foreach ($publicFile in @(Get-Item -LiteralPath (Join-Path $outputRoot 'AGENTS.md')) + @(Get-ChildItem -LiteralPath (Join-Path $outputRoot 'guidance') -File -Filter '*.md')) {
            $publicText = Get-Content -LiteralPath $publicFile.FullName -Raw -Encoding UTF8
            if ($publicText -match 'writing-examples[\\/]index\.md|conversation-tone\.local\.md') {
                throw "$profileId public rules contain a private calibration entry: $($publicFile.Name)"
            }
        }
    }

    $reuseRoot = Join-Path $buildRoot "reuse"
    $privateGuidance = Join-Path $reuseRoot "guidance\private-note.md"
    foreach ($profileId in @("development", "training", "catgirl", "neutral")) {
        & $buildScript -Profile $profileId -OutputDirectory $reuseRoot | Out-Null
        if ($profileId -eq "development") {
            Set-Content -LiteralPath $privateGuidance -Value "private guidance marker" -Encoding UTF8
        }
        $null = Assert-Guidance $reuseRoot $profileId
        if ((Get-Content -LiteralPath $privateGuidance -Raw -Encoding UTF8).Trim() -ne "private guidance marker") {
            throw "Reused build directory discarded unknown private guidance"
        }
    }

    $overridePath = Join-Path $fakeCodexHome "private-override.md"
    Set-Content -LiteralPath $overridePath -Value ("private override test marker`n" + [regex]::Unescape('private original \u7528\u6237 text') + "`nOptional reference: guidance/writing-examples/index.md") -Encoding UTF8
    $existingAgents = "prior AGENTS marker`n"
    $existingGuidance = "prior guidance marker`n"
    $existingPrompt = "prior prompt marker`n"
    $agentsPath = Join-Path $fakeCodexHome "AGENTS.md"
    $guidanceRoot = Join-Path $fakeCodexHome "guidance"
    $promptPath = Join-Path $fakeCodexHome "prompts\system-prompt.md"
    $configPath = Join-Path $fakeCodexHome "config.toml"
    New-Item -ItemType Directory -Path $guidanceRoot, (Split-Path -Parent $promptPath) -Force | Out-Null
    Set-Content -LiteralPath $agentsPath -Value $existingAgents -NoNewline -Encoding UTF8
    Set-Content -LiteralPath (Join-Path $guidanceRoot "engineering-workflow.md") -Value $existingGuidance -NoNewline -Encoding UTF8
    Set-Content -LiteralPath (Join-Path $guidanceRoot "private-note.md") -Value "private guidance marker" -Encoding UTF8
    $privateExamplesRoot = Join-Path $guidanceRoot 'writing-examples'
    New-Item -ItemType Directory -Path $privateExamplesRoot -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $privateExamplesRoot 'index.md') -Value 'receiver-private example marker' -Encoding UTF8
    Set-Content -LiteralPath $promptPath -Value $existingPrompt -NoNewline -Encoding UTF8
    $existingConfig = "[mcp_servers.private]`nurl = 'http://127.0.0.1:19999/mcp'`n"
    Set-Content -LiteralPath $configPath -Value $existingConfig -NoNewline -Encoding UTF8

    $refused = $false
    try { & $installScript -Profile "neutral" -CodexHome $fakeCodexHome | Out-Null }
    catch {
        if (-not $_.Exception.Message.Contains('requires common baseline')) { throw }
        $refused = $true
    }
    if (-not $refused) { throw "Incomplete baseline installation was not refused" }
    foreach ($entry in @(@($agentsPath, $existingAgents), @($configPath, $existingConfig), @($promptPath, $existingPrompt))) {
        if ((Get-Content -LiteralPath $entry[0] -Raw -Encoding UTF8) -ne $entry[1]) {
            throw "Refused installation changed a target: $($entry[0])"
        }
    }
    $bundledPrompt = Get-Content -LiteralPath (Join-Path $buildRoot "neutral\prompts\system-prompt.md") -Raw -Encoding UTF8
    $sameBaselineOldRevision = $bundledPrompt.Replace('2026-11-28.1','2026-11-27.2')
    foreach ($case in @(
        @{ Name = 'old-version'; Config = ('model_instructions_file = "~/.codex/prompts/system-prompt.md"' + "`n" + $existingConfig); Prompt = $sameBaselineOldRevision },
        @{ Name = 'custom-pointer'; Config = ('model_instructions_file = "D:/private/custom-prompt.md"' + "`n" + $existingConfig); Prompt = $bundledPrompt },
        @{ Name = 'missing-prompt'; Config = ('model_instructions_file = "~/.codex/prompts/system-prompt.md"' + "`n" + $existingConfig); Prompt = $null },
        @{ Name = 'marker-only'; Config = ('model_instructions_file = "~/.codex/prompts/system-prompt.md"' + "`n" + $existingConfig); Prompt = (($bundledPrompt -split "`r?`n" | Where-Object { $_.Contains('2026-10-04.2') }) -join "`n") }
    )) {
        Set-Content -LiteralPath $configPath -Value $case.Config -NoNewline -Encoding UTF8
        if ($null -eq $case.Prompt) { Remove-Item -LiteralPath $promptPath -Force }
        else { Set-Content -LiteralPath $promptPath -Value $case.Prompt -NoNewline -Encoding UTF8 }
        $beforeHashes = @{}
        foreach ($target in @($agentsPath, $configPath, $promptPath, (Join-Path $guidanceRoot 'engineering-workflow.md'))) {
            $beforeHashes[$target] = if (Test-Path -LiteralPath $target) { (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash } else { 'absent' }
        }
        $refused = $false
        try { & $installScript -Profile 'neutral' -CodexHome $fakeCodexHome | Out-Null }
        catch {
            if (-not $_.Exception.Message.Contains('requires common baseline')) { throw }
            $refused = $true
        }
        if (-not $refused) { throw "Unsafe baseline accepted: $($case.Name)" }
        foreach ($target in $beforeHashes.Keys) {
            $afterHash = if (Test-Path -LiteralPath $target) { (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash } else { 'absent' }
            if ($afterHash -ne $beforeHashes[$target]) { throw "Refusal changed $target in $($case.Name)" }
        }
    }
    Set-Content -LiteralPath $configPath -Value $existingConfig -NoNewline -Encoding UTF8
    Set-Content -LiteralPath $promptPath -Value $existingPrompt -NoNewline -Encoding UTF8
    & $installScript -Profile "neutral" -CodexHome $fakeCodexHome -InstallSystemPrompt | Out-Null
    $null = Assert-Guidance $fakeCodexHome "neutral"
    $neutralConfig = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8
    Assert-Contains $neutralConfig "[mcp_servers.private]" "existing config"
    if ($neutralConfig -notmatch '(?m)^project_doc_max_bytes\s*=\s*65536\s*$') {
        throw "Neutral install did not set the minimum project document limit"
    }
    Assert-Contains $neutralConfig 'model_instructions_file = "~/.codex/prompts/system-prompt.md"' "paired baseline config"
    Assert-Backup "prompts\system-prompt.md" $existingPrompt
    Assert-Backup "AGENTS.md" $existingAgents
    Assert-Backup "guidance\engineering-workflow.md" $existingGuidance
    Assert-Backup "config.toml" $existingConfig

    Set-Content -LiteralPath $configPath -Value "project_doc_max_bytes = 131_072`n$existingConfig" -NoNewline -Encoding UTF8
    & $installScript -Profile "development" -LocalOverridePath $overridePath -CodexHome $fakeCodexHome -InstallSystemPrompt -InstallRecommendedDesktopFeatures | Out-Null
    $installedAgents = Assert-Guidance $fakeCodexHome "development"
    Assert-Contains $installedAgents "private override test marker" "LocalOverridePath"
    Assert-Contains $installedAgents ([regex]::Unescape('private original \u7528\u6237 text')) "private override original audience"
    Assert-Contains $installedAgents 'guidance/writing-examples/index.md' 'private example entry'
    Assert-Contains (Get-Content -LiteralPath (Join-Path $privateExamplesRoot 'index.md') -Raw -Encoding UTF8) 'receiver-private example marker' 'private example preservation'
    $developmentConfig = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8
    foreach ($marker in @("project_doc_max_bytes = 131_072", "[mcp_servers.private]", 'model_instructions_file = "~/.codex/prompts/system-prompt.md"', "[features.current_time_reminder]", "reminder_interval_seconds = 120")) {
        Assert-Contains $developmentConfig $marker "development config"
    }
    if ([regex]::Matches($developmentConfig, '(?m)^project_doc_max_bytes\s*=').Count -ne 1) {
        throw "Repeated install duplicated project_doc_max_bytes"
    }
    if ((Get-Content -LiteralPath $promptPath -Raw -Encoding UTF8) -eq $existingPrompt) {
        throw "Requested system prompt was not installed"
    }
    Assert-Backup "prompts\system-prompt.md" $existingPrompt
    Assert-Backup "config.toml" "project_doc_max_bytes = 131_072`n$existingConfig"

    & $installScript -Profile "training" -LocalOverridePath $overridePath -CodexHome $fakeCodexHome | Out-Null
    $trainingAgents = Assert-Guidance $fakeCodexHome "training"
    Assert-Contains $trainingAgents "private override test marker" "training private override"
    Assert-Backup "guidance\development-machine.md" (Get-Content -LiteralPath (Join-Path $buildRoot "development\guidance\development-machine.md") -Raw -Encoding UTF8)
    & $installScript -Profile "catgirl" -LocalOverridePath $overridePath -CodexHome $fakeCodexHome | Out-Null
    $catgirlAgents = Assert-Guidance $fakeCodexHome "catgirl"
    Assert-Contains $catgirlAgents "private override test marker" "catgirl private override"
    if (-not (Get-Content -LiteralPath $configPath -Raw -Encoding UTF8).Contains("project_doc_max_bytes = 131_072") -or
        -not (Test-Path -LiteralPath $promptPath)) {
        throw "Profile switch discarded preserved config or opted-in system prompt"
    }
    if ((Get-Content -LiteralPath (Join-Path $guidanceRoot "private-note.md") -Raw -Encoding UTF8).Trim() -ne "private guidance marker") {
        throw "Install discarded unknown private guidance"
    }
    Assert-Backup "guidance\training-machine.md" (Get-Content -LiteralPath (Join-Path $buildRoot "training\guidance\training-machine.md") -Raw -Encoding UTF8)
    Write-Output "Codex Rules profiles passed: four builds, four installs, paired baseline refusal, guidance, isolation, overrides, config, and backups."
    Write-Output "Semantic assertions verify packaged text retention only; long-running model behavior and production loading are not covered."
} finally {
    $resolvedRoot = [System.IO.Path]::GetFullPath($fakeCodexHome).TrimEnd('\', '/')
    $resolvedParent = [System.IO.Path]::GetFullPath((Split-Path -Parent $resolvedRoot)).TrimEnd('\', '/')
    if ($resolvedParent -ne $tempParent -or
        -not ([System.IO.Path]::GetFileName($resolvedRoot) -match '^codex-rules-test-[0-9a-f]{32}$')) {
        throw "Refusing to remove a test directory outside its exclusive Temp root: $resolvedRoot"
    }
    if (Test-Path -LiteralPath $resolvedRoot) {
        Remove-Item -LiteralPath $resolvedRoot -Recurse -Force
    }
}
