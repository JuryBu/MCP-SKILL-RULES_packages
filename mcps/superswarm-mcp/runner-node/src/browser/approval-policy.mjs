/**
 * SuperSwarm MCP Runner V2.2.1-B 审批白名单与停笔忘交卷纯函数判定策略。
 * - 官方 12 工具白名单严格逐字对齐 core/src/rpc.rs 远端 /mcp tools/list，绝不漏项也不放宽；
 * - 自家 Superswarm Mcp 偶发一次性确认卡四重严审白名单，与沙箱运行命令开关完全解耦、零参数注入旁路；
 * - 静默巡检防「网页已停笔/只写 Canvas 忘调 complete_task」双拍稳态判定，任一不确定保守退回 clear。
 */

import { APPROVAL_KINDS, APPROVAL_OUTCOMES } from '../constants.mjs';

/**
 * 严格逐字对齐 core/src/rpc.rs:249-339 远端 /mcp 官方 12 工具清单（一个不多、一个不少）。
 */
export const SUPERSWARM_ALLOWED_TOOL_NAMES = Object.freeze(
  new Set([
    'list_tasks',
    'get_task',
    'claim_task',
    'heartbeat_task',
    'report_progress',
    'complete_task',
    'release_task',
    'workspace_list',
    'workspace_read_chunk',
    'workspace_read_image',
    'workspace_write_chunk',
    'workspace_commit_artifact',
  ]),
);

export const SUPERSWARM_MCP_APP_NAME_PATTERN = /\bSuperswarm\s*Mcp\b/i;

export const MCP_APPROVE_ONCE_BTN_PATTERN = /^(允许|允许一次|Allow|Allow once)$/i;
export const MCP_DENY_BTN_PATTERN = /^(不允许|拒绝|Deny|Don't allow|Decline)$/i;

const SUPERSWARM_STRICT_TITLE_PATTERN =
  /^(?:(?:使用|允许|Allow|Use)\s+)?Superswarm\s*Mcp(?:\s*[:：\-·/|]\s*[A-Za-z0-9_\s-]{2,64})?$/i;

/**
 * 针对自家 Superswarm Mcp 确认卡的严格负向排斥列表：
 * 绝不允许 Gmail / Drive / Calendar / OAuth / 账号操作 / 付款 / 关联外部应用等任何高危或第三方词混入。
 */
export const MCP_CARD_HARD_EXCLUSION_PATTERNS = Object.freeze([
  /\bOAuth\b/i,
  /\bGmail\b/i,
  /Google\s*(?:账号|账户|Account|Workspace|Drive|Calendar|Docs|Sheets|Mail)/i,
  /删除(?:你的|您的)?(?:账号|账户)|delete\s+(?:your\s+)?account/i,
  /付款|支付|信用卡|billing|payment|credit\s+card/i,
  /\bsign\s*in\b|登录.*账号|关联.*应用|connect\s+(?:your\s+)?app/i,
]);

const GENERIC_CONFIRM_BODY_PATTERN =
  /^(?:您确定要继续执行此操作吗[？?]?|Are you sure you want to continue\??|This action has been flagged as potentially unsafe\.?|请审核你认为可能敏感的操作和信息.*|Please review.*)$/i;

export function normalizeMcpToolName(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '');
}

/**
 * 从自家 Superswarm Mcp 确认卡标题或主说明行精确提取工具名（彻底封死参数/括号/子串注入绕过）：
 * 1. 标题自带显式后缀（如 "Superswarm Mcp: workspace_read_chunk"）；
 * 2. 主说明行（bodyRowText）严格整句锚定匹配：
 *    - 纯短工具名（如 "workspace read chunk"）；
 *    - 整行结构字段 `^(?:工具|Tool)\s*[:：]\s*<tool>$`；
 *    - 整句锚定中文（如 "要允许 Gemini 使用“Superswarm Mcp”中的“workspace read chunk”吗？"）；
 *    - 整句锚定英文（带引号或紧跟介词/标点收尾的非贪婪工具短语，绝不贪婪吞词，也不从非匹配句子的括注/参数里捞 `Tool:`）；
 * 3. 仅当主说明行为空或纯通用提示句（bodyIsGenericOrEmpty）时，才允许检查 detailsText 的唯一首行纯工具字段，
 *    严禁扫描第 2+ 行参数键值、JSON 参数或做自由子串匹配！
 */
export function extractSuperswarmMcpToolName({
  titleText = '',
  bodyRowText = '',
  detailsText = '',
} = {}) {
  const safeTitle = String(titleText || '').replace(/\s+/g, ' ').trim();
  const safeBody = String(bodyRowText || '').replace(/\s+/g, ' ').trim();
  const safeDetails = String(detailsText || '').trim();

  // 1) 标题显式后缀
  const titleSuffixMatch = safeTitle.match(
    /^(?:(?:使用|允许|Allow|Use)\s+)?Superswarm\s*Mcp\s*[:：\-·/|]\s*([A-Za-z][A-Za-z0-9_\s-]{1,63})$/i,
  );
  if (titleSuffixMatch && titleSuffixMatch[1] && !SUPERSWARM_MCP_APP_NAME_PATTERN.test(titleSuffixMatch[1])) {
    const norm = normalizeMcpToolName(titleSuffixMatch[1]);
    if (norm) return norm;
  }

  // 2) 主说明行（bodyRowText）严格整句锚定提取（显式句式优先于裸短工具名，避免英文完整句子被当裸短语）
  const bodyIsGenericOrEmpty = !safeBody || GENERIC_CONFIRM_BODY_PATTERN.test(safeBody);
  if (safeBody && !bodyIsGenericOrEmpty) {
    // 2A) 整行显式 "工具: xxx" / "Tool: xxx"（严禁在句中括号里捞 Tool:）
    const explicitFullLine = safeBody.match(/^(?:工具|Tool)\s*[:：]\s*([A-Za-z][A-Za-z0-9_\s-]{1,63})$/i);
    if (explicitFullLine && explicitFullLine[1] && !SUPERSWARM_MCP_APP_NAME_PATTERN.test(explicitFullLine[1])) {
      return normalizeMcpToolName(explicitFullLine[1]);
    }

    // 2B) 整句锚定中文确认文案
    const zhAnchoredPatterns = [
      /^(?:是否|要)?(?:允许|确认)(?:\s*Gemini)?\s*(?:使用|运行|调用)(?:\s*[“"'「]?Superswarm\s*Mcp[”"'」]?\s*中的)?\s*[“"'「]([A-Za-z][A-Za-z0-9_\s-]{1,63})[”"'」](?:\s*(?:工具|操作))?\s*(?:吗)?[？?。.]?$/i,
      /^Superswarm\s*Mcp\s*[:：\-·/|]\s*([A-Za-z][A-Za-z0-9_\s-]{1,63})$/i,
    ];
    for (const pat of zhAnchoredPatterns) {
      const m = safeBody.match(pat);
      if (m && m[1] && !SUPERSWARM_MCP_APP_NAME_PATTERN.test(m[1])) {
        return normalizeMcpToolName(m[1]);
      }
    }

    // 2C) 整句锚定英文确认文案（优先带引号，次选非贪婪遇介词/句尾停止）
    const enQuotedMatch = safeBody.match(
      /^(?:Do you want(?:\s+Gemini)?\s+to\s+|Allow(?:\s+Gemini)?\s+to\s+|Permit(?:\s+Gemini)?\s+to\s+)?(?:use|run|call)\s+[“"'`]([A-Za-z][A-Za-z0-9_\s-]{1,63})[”"'`](?:\s+(?:from|in|on|with|to|for|now|using|via|tool)\b[^()]*|[?？.]|$)/i,
    );
    if (enQuotedMatch && enQuotedMatch[1] && !SUPERSWARM_MCP_APP_NAME_PATTERN.test(enQuotedMatch[1])) {
      return normalizeMcpToolName(enQuotedMatch[1]);
    }

    const enUnquotedMatch = safeBody.match(
      /^(?:Do you want(?:\s+Gemini)?\s+to\s+|Allow(?:\s+Gemini)?\s+to\s+|Permit(?:\s+Gemini)?\s+to\s+)(?:use|run|call)\s+([A-Za-z][A-Za-z0-9_]*(?:[\s_-][A-Za-z0-9_]+){0,3}?)(?:\s+(?:from|in|on|with|to|for|now|using|via|tool)\b|[?？.]|$)/i,
    );
    if (enUnquotedMatch && enUnquotedMatch[1] && !SUPERSWARM_MCP_APP_NAME_PATTERN.test(enUnquotedMatch[1])) {
      return normalizeMcpToolName(enUnquotedMatch[1]);
    }

    // 2D) 纯短工具名（如 Island 直接显示 "workspace read chunk" 或 "delete everything"，严格限 <=4 词）
    if (/^[A-Za-z][A-Za-z0-9_]*(?:[\s_-][A-Za-z0-9_]+){0,3}$/.test(safeBody) && safeBody.length <= 64 && !SUPERSWARM_MCP_APP_NAME_PATTERN.test(safeBody)) {
      return normalizeMcpToolName(safeBody);
    }

    // 主说明行非空且非通用提示，却未命中上述严格整句模式 -> 按 Fail-Closed 立即拒绝，绝不下潜去扫 detailsText 参数！
    return null;
  }

  // 3) 仅当主说明行为空或纯通用提示句时，才允许检验 detailsText 的唯一首行纯工具字段
  if (bodyIsGenericOrEmpty && safeDetails) {
    const firstLine = safeDetails
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || '';
    if (!firstLine || firstLine.length > 80 || /[{}=\\/]/.test(firstLine)) {
      return null;
    }
    const explicitFirst = firstLine.match(/^(?:工具|Tool)\s*[:：]\s*([A-Za-z][A-Za-z0-9_\s-]{1,63})$/i);
    if (explicitFirst && explicitFirst[1] && !SUPERSWARM_MCP_APP_NAME_PATTERN.test(explicitFirst[1])) {
      return normalizeMcpToolName(explicitFirst[1]);
    }
    if (/^[A-Za-z][A-Za-z0-9_\s-]{1,63}$/.test(firstLine) && !SUPERSWARM_MCP_APP_NAME_PATTERN.test(firstLine)) {
      return normalizeMcpToolName(firstLine);
    }
  }

  return null;
}

/**
 * 四重严审白名单：判定单张活跃确认卡是否为自家 Superswarm Mcp 官方 12 工具偶发一次性确认卡。
 * 1. 容器必须为正规 Gemini 确认卡（remy-confirmation-card-v2 或 Island confirmation-action-card）、可见、非侧边栏、有未禁用按钮；
 * 2. 严格负向排斥 Gmail / Drive / Calendar / OAuth / 账号 / 付款 / 关联外部应用等一切非自家敏感确认；
 * 3. 卡片标题规范化后必须明确归属 Superswarm Mcp（严禁标题为第三方应用仅正文夹带 Superswarm Mcp 的注入卡），
 *    且提取的工具名精确命中 core/src/rpc.rs 官方 12 工具白名单；
 * 4. 按钮行必须同时存在未禁用的一次性「允许 / 允许一次 / Allow / Allow once」按钮（绝不点「始终允许 / Always allow」）与「不允许 / 拒绝 / Deny」拒绝按钮。
 */
export function classifySuperswarmMcpApprovalCard(card = {}) {
  const inSidenav = Boolean(card.inSidenav);
  const visible = card.visible !== false;
  const rawButtons = Array.isArray(card.buttons) ? card.buttons : [];
  const activeButtons = rawButtons
    .filter((b) => b && b.visible !== false && !b.disabled)
    .map((b) => ({
      text: String(b.text || '').replace(/\s+/g, ' ').trim(),
      isPrimary: Boolean(b.isPrimary),
      isSecondary: Boolean(b.isSecondary),
    }))
    .filter((b) => b.text.length > 0);

  if (inSidenav || !visible || activeButtons.length === 0) {
    return {
      isActive: false,
      isSuperswarmMcpCard: false,
      approvalKind: null,
      canAutoApprove: false,
      approveButtonText: null,
      toolName: null,
      reason: 'inactive_or_history_card',
    };
  }

  const isKnownConfirmationCard =
    card.isRemyConfirmationCard === true || card.isIslandConfirmationCard === true;
  const titleText = String(card.titleText || '').replace(/\s+/g, ' ').trim();
  const bodyRowText = String(card.bodyRowText || '').replace(/\s+/g, ' ').trim();
  const detailsText = String(card.detailsText || '');
  const fullText = String(card.fullText || `${titleText}\n${bodyRowText}\n${detailsText}`);

  // 负向排斥优先
  if (MCP_CARD_HARD_EXCLUSION_PATTERNS.some((pat) => pat.test(fullText) || pat.test(titleText))) {
    return {
      isActive: true,
      isSuperswarmMcpCard: false,
      approvalKind: APPROVAL_KINDS.OTHER_CONFIRMATION,
      canAutoApprove: false,
      approveButtonText: null,
      toolName: null,
      reason: 'excluded_sensitive_or_third_party',
    };
  }

  // 标题必须严格归属 Superswarm Mcp（严防第三方卡片正文出现 Superswarm Mcp 词组绕过）
  const titleMatchesSuperswarm = SUPERSWARM_STRICT_TITLE_PATTERN.test(titleText);
  if (!isKnownConfirmationCard || !titleMatchesSuperswarm) {
    return {
      isActive: true,
      isSuperswarmMcpCard: false,
      approvalKind: APPROVAL_KINDS.OTHER_CONFIRMATION,
      canAutoApprove: false,
      approveButtonText: null,
      toolName: null,
      reason: 'title_or_container_not_superswarm_mcp',
    };
  }

  // 精确匹配官方 12 工具白名单
  const toolName = extractSuperswarmMcpToolName({
    titleText,
    bodyRowText,
    detailsText,
  });
  if (!toolName || !SUPERSWARM_ALLOWED_TOOL_NAMES.has(toolName)) {
    return {
      isActive: true,
      isSuperswarmMcpCard: false,
      approvalKind: APPROVAL_KINDS.OTHER_CONFIRMATION,
      canAutoApprove: false,
      approveButtonText: null,
      toolName,
      reason: 'mcp_tool_not_in_official_12_whitelist',
    };
  }

  // 仅允许一次性「允许 / 允许一次 / Allow / Allow once」+ 拒绝按钮（若有 3 按钮亦绝不越权点击「始终允许」）
  const allowButtons = activeButtons.filter((b) => MCP_APPROVE_ONCE_BTN_PATTERN.test(b.text));
  const denyButtons = activeButtons.filter((b) => MCP_DENY_BTN_PATTERN.test(b.text));
  const preferredAllowBtn =
    allowButtons.find((b) => b.isPrimary) || (allowButtons.length === 1 ? allowButtons[0] : null);

  if (!preferredAllowBtn || denyButtons.length < 1) {
    return {
      isActive: true,
      isSuperswarmMcpCard: true,
      approvalKind: APPROVAL_KINDS.OTHER_CONFIRMATION,
      canAutoApprove: false,
      approveButtonText: null,
      toolName,
      reason: 'mcp_allow_once_or_deny_button_missing',
    };
  }

  return {
    isActive: true,
    isSuperswarmMcpCard: true,
    approvalKind: APPROVAL_KINDS.SUPERSWARM_MCP_TOOL,
    canAutoApprove: true,
    approveButtonText: preferredAllowBtn.text,
    toolName,
    reason: 'superswarm_mcp_tool_verified',
  };
}

/**
 * 静默巡检双拍稳态防「网页已停笔/只写 Canvas 忘调 complete_task」纯函数判定：
 * 严守零误报底线——必须同时满足：
 * 1. 两拍均无活跃确认卡、无登录/风控/报错/限流横幅；
 * 2. 两拍均非生成中（无可见 Stop 按钮且无可见加载/进度/思考运行中指示器）；
 * 3. 页面已水合正常会话（hasComposer=true、modelResponseCount > 0，且当存在 userQueryCount 时 modelResponseCount >= userQueryCount 防止续聊未出回复误看上轮）；
 * 4. 双拍间隔期间（默认 2.5s）回合数、末条回答净字数与 Canvas 字数均严格稳定不变（既防增长也防重绘缩水）；
 * 5. 具备明确完工/实质输出证据：两拍均有可见 Canvas（hasCanvas）或末轮 planPillDone 或可见回答操作栏 hasResponseToolbar（搭配非空正文 >=20 字）或稳态长文 >=80 字；
 * 任一条件不满足一律保守退回 outcome="clear"。
 */
export function classifyIdleWithoutComplete({
  firstSnap = null,
  secondSnap = null,
} = {}) {
  if (!firstSnap || !secondSnap) {
    return {
      finishedWithoutComplete: false,
      outcome: APPROVAL_OUTCOMES.CLEAR,
      reason: 'missing_two_phase_snapshots',
    };
  }

  if (
    firstSnap.hasActiveApproval ||
    secondSnap.hasActiveApproval ||
    firstSnap.hasErrorBanner ||
    secondSnap.hasErrorBanner
  ) {
    return {
      finishedWithoutComplete: false,
      outcome: APPROVAL_OUTCOMES.CLEAR,
      reason: 'approval_or_error_banner_present',
    };
  }

  if (
    firstSnap.isGenerating ||
    secondSnap.isGenerating ||
    firstSnap.hasPendingActivityIndicator ||
    secondSnap.hasPendingActivityIndicator
  ) {
    return {
      finishedWithoutComplete: false,
      outcome: APPROVAL_OUTCOMES.CLEAR,
      reason: 'page_still_generating_or_busy',
    };
  }

  const hasComposer = Boolean(firstSnap.hasComposer && secondSnap.hasComposer);
  const userQueryCount1 = Number(firstSnap.userQueryCount || 0);
  const userQueryCount2 = Number(secondSnap.userQueryCount || 0);
  const respCount1 = Number(firstSnap.modelResponseCount || 0);
  const respCount2 = Number(secondSnap.modelResponseCount || 0);
  const len1 = Number(firstSnap.lastResponseTextLen || 0);
  const len2 = Number(secondSnap.lastResponseTextLen || 0);
  const canvasLen1 = Number(firstSnap.canvasTextLen || 0);
  const canvasLen2 = Number(secondSnap.canvasTextLen || 0);
  const hasCanvas = Boolean(firstSnap.hasCanvas && secondSnap.hasCanvas);
  const planPillDone = Boolean(firstSnap.planPillDone && secondSnap.planPillDone);
  const hasResponseToolbar = Boolean(firstSnap.hasResponseToolbar && secondSnap.hasResponseToolbar);

  if (!hasComposer || respCount1 <= 0 || respCount2 <= 0) {
    return {
      finishedWithoutComplete: false,
      outcome: APPROVAL_OUTCOMES.CLEAR,
      reason: 'conversation_not_hydrated',
    };
  }

  if ((userQueryCount1 > 0 && respCount1 < userQueryCount1) || (userQueryCount2 > 0 && respCount2 < userQueryCount2)) {
    return {
      finishedWithoutComplete: false,
      outcome: APPROVAL_OUTCOMES.CLEAR,
      reason: 'latest_turn_response_pending',
    };
  }

  if (
    userQueryCount2 !== userQueryCount1 ||
    respCount2 !== respCount1 ||
    len2 !== len1 ||
    canvasLen2 !== canvasLen1
  ) {
    return {
      finishedWithoutComplete: false,
      outcome: APPROVAL_OUTCOMES.CLEAR,
      reason: 'response_or_canvas_not_stable',
    };
  }

  const hasSubstantialCompletionEvidence =
    hasCanvas ||
    planPillDone ||
    (hasResponseToolbar && len2 >= 20) ||
    len2 >= 80;
  if (!hasSubstantialCompletionEvidence) {
    return {
      finishedWithoutComplete: false,
      outcome: APPROVAL_OUTCOMES.CLEAR,
      reason: 'insufficient_completion_evidence',
    };
  }

  return {
    finishedWithoutComplete: true,
    outcome: APPROVAL_OUTCOMES.FINISHED_WITHOUT_COMPLETE,
    reason: hasCanvas
      ? 'page_idle_canvas_without_complete'
      : (planPillDone
        ? 'page_idle_plan_done_without_complete'
        : (hasResponseToolbar ? 'page_idle_toolbar_response_without_complete' : 'page_idle_response_without_complete')),
  };
}
