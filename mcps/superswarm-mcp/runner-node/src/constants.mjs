/**
 * SuperSwarm MCP Runner（v0.2）核心协议常量与枚举定义。
 * 严格对齐 docs/PROTOCOL_CONTRACT_V02.md 第 1、4、7 节。
 */

export const PROTOCOL_VERSION = '0.2';

export const MACHINE_ROLES = Object.freeze({
  TRAINING: 'training',
  DEV_FALLBACK: 'dev_fallback',
});

export const PROVIDERS = Object.freeze({
  GEMINI_WEB: 'gemini_web',
});

export const SLOT_STATES = Object.freeze({
  READY: 'ready',
  BUSY: 'busy',
  REAUTH_PAUSED: 'reauth_paused',
  CHALLENGE_PAUSED: 'challenge_paused',
  COOLDOWN: 'cooldown',
  DISABLED: 'disabled',
});

export const ACTION_KINDS = Object.freeze({
  NEW_CHAT: 'new_chat',
  FOLLOW_UP: 'follow_up',
});

export const GEMINI_MODES = Object.freeze({
  CHAT: 'chat',
  TASK: 'task',
});

export const GEMINI_MODELS = Object.freeze({
  HELIUM: 'helium',
  NEON: 'neon',
  CARBON: 'carbon',
});

/**
 * V2.2.4 双向兼容的旧模型名映射（仅限 4_neon -> neon 与 4_carbon -> carbon）。
 * 4_hydrogen / hydrogen 已正式下线，严禁静默映射到 helium。
 */
export const LEGACY_GEMINI_MODEL_ALIASES = Object.freeze({
  '4_neon': GEMINI_MODELS.NEON,
  '4_carbon': GEMINI_MODELS.CARBON,
});

export const DEPRECATED_GEMINI_MODELS = Object.freeze([
  '4_hydrogen',
  'hydrogen',
]);

/**
 * Gemini 网页端 Island 2026 与老 Angular 双槽一致的模型选项 data-test-id / data-mode-id 锚点，
 * 用于精准选模并严格排除「自动」项（bard-mode-option-1d44b34bcaa1c04d）。
 */
export const GEMINI_MODEL_OPTION_TEST_IDS = Object.freeze({
  [GEMINI_MODELS.HELIUM]: 'bard-mode-option-56fdd199312815e2',
  [GEMINI_MODELS.NEON]: 'bard-mode-option-797f3d0293f288ad',
  [GEMINI_MODELS.CARBON]: 'bard-mode-option-95a4c0abcba24364',
});

export const GEMINI_MODEL_OPTION_MODE_IDS = Object.freeze({
  [GEMINI_MODELS.HELIUM]: '56fdd199312815e2',
  [GEMINI_MODELS.NEON]: '797f3d0293f288ad',
  [GEMINI_MODELS.CARBON]: '95a4c0abcba24364',
});

export const GEMINI_AUTO_MODEL_OPTION_TEST_ID = 'bard-mode-option-1d44b34bcaa1c04d';
export const GEMINI_AUTO_MODEL_OPTION_MODE_ID = '1d44b34bcaa1c04d';

/**
 * V2.2.4 Gemini 网页端对话（chat）模式思考等级白名单枚举（task 模式无思考等级）。
 */
export const GEMINI_CHAT_EFFORTS = Object.freeze({
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
});

/**
 * 心跳顶层 admit_reason 严格白名单枚举（区分瞬时开页窗满与真内存/排空熔断）。
 */
export const ADMIT_REASONS = Object.freeze({
  OK: 'ok',
  MAX_BROWSER_PAGES_REACHED: 'max_browser_pages_reached',
  AVAIL_RAM_BELOW_THRESHOLD: 'avail_ram_below_threshold',
  DRAINING: 'draining',
});

/**
 * §4.2 第 6 项：report_progress 完整阶段枚举。
 */
export const PROGRESS_PHASES = Object.freeze({
  DISPATCHING: 'dispatching',
  PROMPT_SENT_UNCONFIRMED: 'prompt_sent_unconfirmed',
  DISPATCH_FAILED: 'dispatch_failed',
  SLOT_PAUSED: 'slot_paused',
  RECONCILE_CONFIRMED_FAILED: 'reconcile_confirmed_failed',
  RECONCILE_UNKNOWN: 'reconcile_unknown',
});

/**
 * §4.2 第 7 项：reconcile_query 网关权威处置动作枚举。
 */
export const RECONCILE_ACTIONS = Object.freeze({
  WAIT_OR_HOLD_PAGE: 'wait_or_hold_page',
  RELEASE_PAGE: 'release_page',
  INSPECT_READONLY_CHAT_URL: 'inspect_readonly_chat_url',
  MARK_UNKNOWN_NEEDS_RECONCILE: 'mark_unknown_needs_reconcile',
});

/**
 * §4.2 第 5 项：begin_send 拒绝原因枚举。
 */
export const PERMIT_DENY_REASONS = Object.freeze({
  STALE_GENERATION: 'stale_generation',
  TASK_CANCELLED: 'task_cancelled',
  SESSION_SUPERSEDED: 'session_superseded',
  RUNNER_MISMATCH: 'runner_mismatch',
  SLOT_FENCED: 'slot_fenced',
});

/**
 * 门控拒发或释页指令命中以下可重试非终态原因时，保留同 task_id 已通过 SHA-256 校验落盘的本地附件，
 * 供下一代租约重试实现零字节秒级缓存命中（最终由真终态指令或 TTL 过期清理兜底）。
 */
export const RETRYABLE_ATTACHMENT_PRESERVE_REASONS = Object.freeze([
  PERMIT_DENY_REASONS.STALE_GENERATION,
  PERMIT_DENY_REASONS.SESSION_SUPERSEDED,
]);

/**
 * §4.1 端口避让与资源默认硬约束。
 */
export const PORT_RANGES = Object.freeze({
  CDP_MIN: 19230,
  CDP_MAX: 19249,
  LOCAL_BRIDGE_MIN: 19890,
  LOCAL_BRIDGE_MAX: 19899,
  FORBIDDEN_PORTS: Object.freeze([9222, 19222, 19877, 19878]),
});

export const DEFAULTS = Object.freeze({
  MIN_AVAIL_RAM_MB: 3584, // 3.5 GiB 物理可用内存熔断红线
  MAX_BROWSER_PAGES: 2, // 首发保守活跃浏览器页数（2..3）
  KEEP_WARM_SLOTS: 1, // 高频保活槽位数，余槽按需拉起与闲置回收
  IDLE_BROWSER_CLOSE_SEC: 300, // 闲置非保活浏览器自动关闭秒数
  KEEP_WARM_ROTATE_INTERVAL_SEC: 18 * 3600, // 保活 Chrome 完全空闲时的定期安全轮换周期（默认 18h，防 PagedPool 长期累积；0 关闭）
  KEEP_WARM_ROTATE_MIN_IDLE_SEC: 60, // 保活 Chrome 安全轮换前要求的最小连续空闲秒数
  KEEP_WARM_ROTATE_LOW_RAM_MB: 4608, // 可用物理内存低于 4.5 GiB 且保活进程运行超阈值并完全空闲时提前安全轮换
  KEEP_WARM_ROTATE_LOW_RAM_MIN_UPTIME_SEC: 3600, // 高内存压力下触发保活安全轮换的最短已运行时长（1h，防频繁重启抖动）
  LEDGER_TERMINAL_RETENTION_MS: 7 * 24 * 3600 * 1000, // 账本终态条目默认留存 7 天（保留跨天 follow_up chat_url，超期惰性裁剪）
  LEDGER_MAX_TERMINAL_ENTRIES: 500, // 账本终态条目数量上限（超出按最旧 updated_at 惰性裁剪，绝不裁剪非终态）
  LEDGER_PRUNE_INTERVAL_MS: 10 * 60 * 1000, // 账本惰性裁剪最小间隔（10 分钟）
  QUOTA_PROBE_INTERVAL_SEC: 900, // 顺风车用量采样最小间隔秒数（默认 15 分钟，0 表示关闭自动采样）
  AUTO_APPROVE_SANDBOX_RUN_COMMAND: false, // 默认关闭：仅显式开启后才允许自动点击 Gemini 沙箱「运行命令」确认卡
  AUTO_APPROVE_SUPERSWARM_MCP_TOOL: false, // 默认关闭：仅显式开启后才允许在静默巡检中自动点击自家 Superswarm Mcp 官方 12 工具偶发确认卡
  AUTO_APPROVE_BLACKLIST_MODE: false, // 默认关闭：公开仓严格保持 false；仅显式开启后才启用「黑名单硬护栏 + 仅点一次性允许」自动放行云端常规能力确认卡
  MAX_AUTO_APPROVALS_PER_TASK: 8, // 单任务自动放行上限防死循环（沙箱命令、官方 MCP 工具与黑名单模式云端能力共享单任务上限）
  APPROVAL_PROBE_SETTLE_WAIT_MS: 2500, // 巡检打开历史会话页时的 SPA 水合等待上限
  APPROVAL_OFFSCREEN_SCROLL_SETTLE_MS: 100, // 离屏确认卡/按钮滚入视口后等待重绘毫秒数
  APPROVAL_CLICK_VERIFY_WAIT_MS: 1800, // 点击「允许」后复核按钮变禁用或消失的等待上限（1.5~2.5s）
  FILE_INPUT_MOUNT_WAIT_MS: 5000, // 上传附件前等待 input[type="file"] 挂载的轮询上限
  FILE_INPUT_MOUNT_POLL_INTERVAL_MS: 250, // 等待 input[type="file"] 挂载的轮询间隔
  APPROVAL_POST_CLICK_MIN_DWELL_MS: 4000, // 点击生效后若未捕获独立审批 POST（如 WS/长连帧），强制最少驻留毫秒数防秒关页砍断提交
  APPROVAL_POST_CLICK_MAX_WAIT_MS: 8000, // 点击生效后等待在途审批 POST 落盘的硬上限毫秒数（防无限挂页）
  APPROVAL_POST_SETTLE_GRACE_MS: 600, // 审批 POST 返回 2xx 或恢复生成态后的二次落盘宽限毫秒数
  APPROVAL_IDLE_VERIFY_WAIT_MS: 2500, // 静默巡检二次复核网页确已停笔无增长的等待时长（覆盖工具切换与思考停顿防误报）
  PLATFORM_TASK_LIMIT_COOLDOWN_MS: 60000, // 命中 Gemini 平台 15 并发任务上限拒单后的单槽轻量冷却毫秒数
  PLATFORM_TASK_LIMIT_CHECK_WAIT_MS: 2500, // 发单后快速检测平台并发上限拒单的等待窗口（见 Stop/实质输出立刻退出）
  FOLLOW_UP_MCP_REATTACH_MENU_WAIT_MS: 1800, // follow_up 键入 @ 后等待关联应用菜单弹出的短超时（超时无损降级纯文本）
  FOLLOW_UP_MCP_REATTACH_APP_NAME: 'Superswarm Mcp', // follow_up 自动热重挂时严格精确匹配的关联应用名称
  HEARTBEAT_INTERVAL_SEC: 15,
  OFFLINE_THRESHOLD_SEC: 60,
  PULL_LEASE_TIMEOUT_MS: 25000, // 长轮询上限 <= 25s
  HTTP_REQUEST_TIMEOUT_MS: 15000,
  ATTACHMENT_DOWNLOAD_RETRY_DELAYS_MS: Object.freeze([400, 1200]), // 幂等附件 GET 下载遇瞬态断流/5xx/429 的有界退避重试间隔（首试 + 2 次退避共 3 试）
  ATTACHMENT_DOWNLOAD_MAX_GLOBAL_CONCURRENCY: 2, // 全机并发附件网络下载总上限（避免多槽并发大流打爆跨机隧道拖垮心跳）
  ATTACHMENT_DOWNLOAD_MAX_LARGE_CONCURRENCY: 1, // 全机大附件（>512 KiB 或未知大小）并发下载硬上限（防双槽同时拉十几 MB PDF 引发 HTTP/2 拥塞）
  ATTACHMENT_DOWNLOAD_LARGE_THRESHOLD_BYTES: 512 * 1024, // 区分小附件快车道与大附件串行通道的体积阈值（512 KiB）
  ATTACHMENT_CACHE_TTL_MS: 30 * 60 * 1000, // 可重试保留附件目录的兜底过期 TTL（30 分钟，防放弃任务长期占盘）
  ATTACHMENT_CACHE_PRUNE_INTERVAL_MS: 5 * 60 * 1000, // 周期闲置回收时扫描过期临时附件目录的最小间隔（5 分钟）
  ATTACHMENT_PART_FILE_TTL_MS: 5 * 60 * 1000, // 非活跃任务目录内残留 .part. 半成品文件的清理 TTL（5 分钟）
  BACKOFF_BASE_MS: 1000,
  BACKOFF_MAX_MS: 30000,
  EVENT_LOG_MAX_BYTES: 16 * 1024 * 1024, // 16 MiB 单文件上限
  EVENT_LOG_MAX_ROTATIONS: 3, // 最多滚存 3 份
  LOCAL_BRIDGE_HOST: '127.0.0.1',
  LOCAL_BRIDGE_PORT: 19890,
  GEMINI_BASE_URL: 'https://gemini.google.com/app',
  GEMINI_USAGE_URL: 'https://gemini.google.com/usage?hl=zh',
  ATTACHMENT_MAX_BYTES: 64 * 1024 * 1024, // 单文件硬上限 64 MiB
});

/**
 * V2.1.2 / V2.2.1-B / V2.2.9 审批、停笔与平台异常短句巡检上报（POST /runner/v1/approval_report）严格白名单枚举。
 */
export const APPROVAL_OUTCOMES = Object.freeze({
  CLEAR: 'clear',
  AUTO_APPROVED: 'auto_approved',
  WAITING_APPROVAL: 'waiting_approval',
  FINISHED_WITHOUT_COMPLETE: 'finished_without_complete',
  PLATFORM_TRANSIENT_ERROR: 'platform_transient_error',
  POLICY_REFUSAL: 'policy_refusal',
});

export const APPROVAL_KINDS = Object.freeze({
  SANDBOX_RUN_COMMAND: 'sandbox_run_command',
  SUPERSWARM_MCP_TOOL: 'superswarm_mcp_tool',
  CLOUD_TOOL_ACTION: 'cloud_tool_action',
  OTHER_CONFIRMATION: 'other_confirmation',
});

/**
 * V2.2.10 outcome="clear" 时的可选细化原因白名单（严禁自由文本；仅实测可见 Stop 按钮时允许上报 "generating"）。
 */
export const APPROVAL_CLEAR_REASONS = Object.freeze({
  GENERATING: 'generating',
});

/**
 * V2.2 双锚流式测速取样（POST /runner/v1/sample_report）严格白名单枚举与默认阈值。
 * 严格对齐交流板 #60 及三端锁死口径。
 */
export const SAMPLE_OUTCOMES = Object.freeze({
  COMPLETED: 'completed',
  SKIPPED: 'skipped',
  TIMEOUT: 'timeout',
  FAILED: 'failed',
});

export const SAMPLE_QUALITIES = Object.freeze({
  OK: 'ok',
  BURSTY: 'bursty',
  RENDER_LAGGED: 'render_lagged',
  SHORT_OUTPUT: 'short_output',
  TRUNCATED: 'truncated',
  LOW_ENTROPY: 'low_entropy',
  DOM_THROTTLED: 'dom_throttled',
  FAILED: 'failed',
  SKIPPED: 'skipped',
});

export const SAMPLE_SKIP_OR_ERROR_REASONS = Object.freeze({
  RAM_BELOW_THRESHOLD: 'ram_below_threshold',
  QUEUE_NOT_EMPTY: 'queue_not_empty',
  SLOT_BUSY: 'slot_busy',
  SLOT_NOT_READY: 'slot_not_ready',
  PROBE_EXPIRED: 'probe_expired',
  RATE_LIMITED: 'rate_limited',
  AUTH_REQUIRED: 'auth_required',
  DOM_ERROR: 'dom_error',
  NETWORK_ERROR: 'network_error',
  TIMEOUT: 'timeout',
  UNKNOWN: 'unknown',
});

/**
 * V2.2.10 / V2.2.14 测速可选诊断字段（仅 speed_probes[].diagnostics_v2 === true 时随 sample_report 扁平上报，严守白名单零原文/URL；
 * 其中 short_turn_verified 仅在核心额外显式下发 short_turn_verify_supported === true 时附带，面对老核心严格省略防 400）。
 */
export const SPEED_DISPATCH_STAGES = Object.freeze({
  BEFORE_SEND: 'before_send',
  SEND_UNCERTAIN: 'send_uncertain',
  SENT_NO_RESPONSE_DOM: 'sent_no_response_dom',
  SENT_NO_ANSWER_TEXT: 'sent_no_answer_text',
  PARTIAL_GENERATING_AT_EXIT: 'partial_generating_at_exit',
  STOPPED_SETTLED: 'stopped_settled',
});

export const SPEED_STOP_CHECK_STATES = Object.freeze({
  STOPPED_CONFIRMED: 'stopped_confirmed',
  STILL_GENERATING: 'still_generating',
  PROBE_TIMEOUT_UNKNOWN: 'probe_timeout_unknown',
});

export const SPEED_SHORT_ANSWER_CLASSES = Object.freeze({
  NONE: 'none',
  PLATFORM_TRANSIENT_ERROR: 'platform_transient_error',
  POLICY_REFUSAL: 'policy_refusal',
  RATE_LIMITED: 'rate_limited',
  AUTH_REQUIRED: 'auth_required',
  UNCLASSIFIED_SHORT: 'unclassified_short',
});

export const SPEED_NET_ANCHOR_MODES = Object.freeze({
  PRIMARY_STREAM: 'primary_stream',
  FALLBACK_STREAM: 'fallback_stream',
  PRECONNECTED_STREAM: 'preconnected_stream',
  NONE: 'none',
});

/**
 * V2.2.11 测速 Token 估算器版本白名单（缺失默认 tok_est_v1，仅核心显式下发 tok_est_v2 时启用 v2 公式与预建长连锚点）。
 */
export const SPEED_TOKENIZER_VERSIONS = Object.freeze({
  TOK_EST_V1: 'tok_est_v1',
  TOK_EST_V2: 'tok_est_v2',
});

/**
 * V2.2.15 测速提示词配置档位白名单（按票面 prompt_profile 双栈零重启切换：v3 自然中文科普栈 / v2 原 RUN_NONCE 栈）。
 */
export const SPEED_PROMPT_PROFILES = Object.freeze({
  HIGH_ENTROPY_ZH_EN_V1: 'high_entropy_zh_en_v1',
  NATURAL_PROSE_ZH_V1: 'natural_prose_zh_v1',
});

export const LEGACY_SPEED_PROMPT_PROFILES = Object.freeze([
  'high_entropy_zh_v1',
]);

export const SPEED_FINISH_BASES = Object.freeze({
  TOOLBAR: 'toolbar',
  STOP_AND_STABLE: 'stop_and_stable',
  NETWORK_AND_STABLE: 'network_and_stable',
  TRUNCATED: 'truncated',
  NO_RESPONSE: 'no_response',
  TIMEOUT: 'timeout',
  ERROR: 'error',
  UNKNOWN: 'unknown',
});

export const SPEED_SAMPLE_DEFAULTS = Object.freeze({
  TOKENIZER_VERSION: SPEED_TOKENIZER_VERSIONS.TOK_EST_V1,
  TOKENIZER_VERSION_V2: SPEED_TOKENIZER_VERSIONS.TOK_EST_V2,
  PROMPT_VERSION_V2: 2,
  PROMPT_VERSION_V3: 3,
  MIN_AVAIL_RAM_MB: 4608, // 4.5 GiB：比常规业务红线更保守，绝不与业务抢内存
  DEFAULT_PROMPT_PROFILE: SPEED_PROMPT_PROFILES.HIGH_ENTROPY_ZH_EN_V1,
  NATURAL_PROSE_PROMPT_PROFILE: SPEED_PROMPT_PROFILES.NATURAL_PROSE_ZH_V1,
  NATURAL_TITLE_PREFIX_SCAN_CHARS: 300, // v3 自然中文标题锚点前 300 Unicode 码点校验窗口
  DEFAULT_TARGET_TOKENS: 3500,
  MIN_TARGET_TOKENS: 600,
  MAX_TARGET_TOKENS: 7000,
  DEFAULT_MAX_DURATION_SEC: 180,
  MIN_MAX_DURATION_SEC: 15,
  MAX_MAX_DURATION_SEC: 360,
  STABLE_DONE_WAIT_MS: 1500, // Stop 消失后连续 1.5s 无增长判完成
  OBSERVER_THROTTLE_MS: 50,
  POLL_INTERVAL_MS: 300,
  BURSTY_MIN_R2: 0.95,
  BURSTY_MAX_JUMP_RATIO: 0.30,
  BURSTY_MIN_CHUNKS: 10,
  STEADY_SEGMENT_MIN_POINTS: 6, // 10%～90% 有效稳态段内最少增长点数（含两端），严禁 2 点 R^2=1 判稳态
  STEADY_SEGMENT_MIN_SPAN_MS: 1000, // 10%～90% 有效稳态段最短跨度（ms）
  RENDER_LAG_THRESHOLD_MS: 1500,
  LOW_ENTROPY_DUP_NGRAM_MAX: 0.25,
  DUP_NGRAM_N: 4,
  SHORT_OUTPUT_MIN_RATIO: 0.35,
  MIN_SHORT_OUTPUT_TOKENS: 200,
  DOM_THROTTLE_MEDIAN_GAP_MS: 900,
  PRECONNECTED_KEEPALIVE_MAX_BYTES: 64, // 预建长连剥离尾部保活小帧（<= 64 B）
  PRECONNECTED_POST_DOM_WINDOW_MS: 2000, // 点击后窗口上界 [tSendClickNodeMs, tDomEndMs + 2000ms]
  PRECONNECTED_MIN_CONTENT_FRAMES: 3, // 预建长连高置信归属要求有效载荷帧（>64 B）>= 3
  PRECONNECTED_MIN_BYTE_RATIO: 0.35, // 累计有效下行字节 / 净正文 UTF-8 字节下限
  PRECONNECTED_MAX_BYTE_RATIO: 8.0, // 累计有效下行字节 / 净正文 UTF-8 字节上限
  SHORT_TURN_MAX_CHARS: 160, // V2.2.14 五重本轮采集自证短答最大码点数（1..=160）
  SHORT_TURN_REVERIFY_DELAY_MS: 400, // 停稳后二次独立读取默认间隔（严格落入 300~500ms）
  SHORT_TURN_REVERIFY_MIN_DELAY_MS: 300,
  SHORT_TURN_REVERIFY_MAX_DELAY_MS: 500,
});

/**
 * 业务与执行器内部稳定错误码。
 */
export const ERROR_CODES = Object.freeze({
  RUNNER_PINNED_OFFLINE: 'RUNNER_PINNED_OFFLINE',
  CHAT_URL_MISSING: 'CHAT_URL_MISSING',
  DOM_VERIFICATION_FAILED: 'DOM_VERIFICATION_FAILED',
  ATTACHMENT_CHECKSUM_MISMATCH: 'ATTACHMENT_CHECKSUM_MISMATCH',
  ATTACHMENT_TOO_LARGE: 'ATTACHMENT_TOO_LARGE',
  MEMORY_PRESSURE_PAUSED: 'MEMORY_PRESSURE_PAUSED',
  SLOT_REAUTH_REQUIRED: 'SLOT_REAUTH_REQUIRED',
  SLOT_CHALLENGE_DETECTED: 'SLOT_CHALLENGE_DETECTED',
  BEGIN_SEND_DENIED: 'BEGIN_SEND_DENIED',
  NETWORK_UNREACHABLE: 'NETWORK_UNREACHABLE',
  PAGE_GENERATING_BUSY: 'page_generating_busy',
  APPROVAL_AUTO_APPROVED: 'approval_auto_approved',
  WAITING_APPROVAL: 'waiting_approval',
  PLATFORM_TASK_LIMIT_REACHED: 'PLATFORM_TASK_LIMIT_REACHED',
  MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE',
});
