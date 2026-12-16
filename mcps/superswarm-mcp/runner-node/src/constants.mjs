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
  HYDROGEN: '4_hydrogen',
  NEON: '4_neon',
  CARBON: '4_carbon',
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
  QUOTA_PROBE_INTERVAL_SEC: 900, // 顺风车用量采样最小间隔秒数（默认 15 分钟，0 表示关闭自动采样）
  AUTO_APPROVE_SANDBOX_RUN_COMMAND: false, // 默认关闭：仅显式开启后才允许自动点击 Gemini 沙箱「运行命令」确认卡
  MAX_AUTO_APPROVALS_PER_TASK: 8, // 单任务自动放行上限防死循环
  APPROVAL_PROBE_SETTLE_WAIT_MS: 2500, // 巡检打开历史会话页时的 SPA 水合等待上限
  APPROVAL_CLICK_VERIFY_WAIT_MS: 1800, // 点击「允许」后复核按钮变禁用或消失的等待上限（1.5~2.5s）
  HEARTBEAT_INTERVAL_SEC: 15,
  OFFLINE_THRESHOLD_SEC: 60,
  PULL_LEASE_TIMEOUT_MS: 25000, // 长轮询上限 <= 25s
  HTTP_REQUEST_TIMEOUT_MS: 15000,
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
 * V2.1.2 审批巡检上报（POST /runner/v1/approval_report）严格白名单枚举。
 */
export const APPROVAL_OUTCOMES = Object.freeze({
  CLEAR: 'clear',
  AUTO_APPROVED: 'auto_approved',
  WAITING_APPROVAL: 'waiting_approval',
});

export const APPROVAL_KINDS = Object.freeze({
  SANDBOX_RUN_COMMAND: 'sandbox_run_command',
  OTHER_CONFIRMATION: 'other_confirmation',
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
});
