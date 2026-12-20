/**
 * SuperSwarm MCP Runner 本地结构化审计事件日志器。
 * 支持递归脱敏敏感字段、防止循环引用崩溃以及按体积上限自动轮转滚存。
 */

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from '../constants.mjs';

const REDACTED_VALUE = '[REDACTED]';
const CIRCULAR_VALUE = '[Circular]';
const MAX_DEPTH_VALUE = '[MaxDepth]';
const MAX_SANITIZE_DEPTH = 32;

const SENSITIVE_EXACT_KEYS = new Set([
  'token',
  'authorization',
  'cookie',
  'cookies',
  'secret',
  'password',
  'passwd',
  'chat_url',
  'chaturl',
  'email',
  'profile_dir',
  'profiledir',
]);

const SENSITIVE_SEGMENT_PATTERN =
  /(?:^|_)(?:token|authorization|cookie|cookies|secret|password|passwd|chat_url|chaturl|email|profile_dir|profiledir)(?:$|_)/;

/**
 * 将键名规范化为小写下划线形式，便于统一匹配驼峰与蛇形敏感键。
 */
function normalizeKeyName(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();
}

/**
 * 判断字段键名是否属于必须脱敏的敏感键。
 * 对明确以 has_/is_ 开头的布尔状态旗标（如 has_local_chat_url）予以放行，
 * 避免误伤不包含实际凭据或 URL 的布尔观测字段。
 */
function isSensitiveKey(key, value) {
  const norm = normalizeKeyName(key);
  if (SENSITIVE_EXACT_KEYS.has(norm)) {
    return true;
  }
  if (typeof value === 'boolean' && (norm.startsWith('has_') || norm.startsWith('is_'))) {
    return false;
  }
  return SENSITIVE_SEGMENT_PATTERN.test(norm);
}

/**
 * 清洗字符串正文中的本机会话 URL、Bearer 令牌、一次性 claim_token_hint、个人路径与邮箱，防止异常消息带出隐私。
 */
export function sanitizeStringValue(str) {
  return String(str)
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/(["']?claim_token_hint["']?\s*[:=]\s*["']?)[A-Za-z0-9_-]{16,}(["']?)/gi, '$1[REDACTED]$2')
    .replace(/https?:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[A-Za-z0-9_-]{6,}/gi, '[REDACTED_CHAT_URL]')
    .replace(/[A-Za-z]:[/\\]Users[/\\][A-Za-z0-9._-]+(?:[/\\][^\s"'`<>|]*)?/gi, '[REDACTED_PATH]')
    .replace(/\/(?:home|Users)\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>|]*)?/g, '[REDACTED_PATH]')
    .replace(/\b[A-Za-z0-9._%+-]+@(?!example\.com\b|google\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]');
}

/**
 * 递归清洗事件载荷，屏蔽敏感键并防御循环引用及不可直接序列化的值。
 */
export function sanitizeEventPayload(obj) {
  const ancestors = new Set();

  function walk(value, depth) {
    if (value === null || value === undefined) {
      return value ?? null;
    }

    const valueType = typeof value;
    if (valueType === 'string') {
      return sanitizeStringValue(value);
    }
    if (valueType === 'boolean') {
      return value;
    }
    if (valueType === 'number') {
      return Number.isFinite(value) ? value : String(value);
    }
    if (valueType === 'bigint') {
      return value.toString();
    }
    if (valueType === 'symbol' || valueType === 'function') {
      return `[${valueType}]`;
    }

    if (depth >= MAX_SANITIZE_DEPTH) {
      return MAX_DEPTH_VALUE;
    }

    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }
    if (value instanceof URL) {
      return value.toString();
    }
    if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) {
      return `[Binary:${value.byteLength}B]`;
    }
    if (value instanceof RegExp) {
      return value.toString();
    }

    if (ancestors.has(value)) {
      return CIRCULAR_VALUE;
    }

    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => walk(item, depth + 1));
      }

      if (value instanceof Set) {
        return Array.from(value, (item) => walk(item, depth + 1));
      }

      if (value instanceof Map) {
        const mapped = {};
        for (const [k, v] of value.entries()) {
          const keyStr = String(k);
          mapped[keyStr] = isSensitiveKey(keyStr, v) ? REDACTED_VALUE : walk(v, depth + 1);
        }
        return mapped;
      }

      if (value instanceof Error) {
        const errOut = {
          name: value.name || 'Error',
          message: sanitizeStringValue(value.message || ''),
        };
        if (value.code !== undefined) {
          errOut.code = walk(value.code, depth + 1);
        }
        for (const key of Object.keys(value)) {
          if (key === 'name' || key === 'message' || key === 'code') continue;
          const v = value[key];
          errOut[key] = isSensitiveKey(key, v) ? REDACTED_VALUE : walk(v, depth + 1);
        }
        return errOut;
      }

      const out = {};
      for (const [key, val] of Object.entries(value)) {
        if (val === undefined) continue;
        if (isSensitiveKey(key, val)) {
          out[key] = REDACTED_VALUE;
        } else {
          out[key] = walk(val, depth + 1);
        }
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  }

  return walk(obj, 0);
}

/**
 * 在 Windows 及通用文件系统上安全覆盖重命名文件。
 */
function safeReplaceFileSync(srcPath, dstPath) {
  if (fs.existsSync(dstPath)) {
    fs.rmSync(dstPath, { force: true });
  }
  fs.renameSync(srcPath, dstPath);
}

/**
 * 本地 JSONL 事件日志器，支持单文件体积上限轮转与最近事件读取。
 */
export class EventLogger {
  constructor({
    filePath,
    maxBytes = DEFAULTS.EVENT_LOG_MAX_BYTES,
    maxRotations = DEFAULTS.EVENT_LOG_MAX_ROTATIONS,
  } = {}) {
    if (!filePath || !String(filePath).trim()) {
      throw new Error('EventLogger 初始化失败：必须提供有效的 filePath');
    }
    const parsedMaxBytes = Number(maxBytes);
    if (!Number.isFinite(parsedMaxBytes) || parsedMaxBytes <= 0) {
      throw new Error(`EventLogger 初始化失败：maxBytes 必须为正数，收到 ${maxBytes}`);
    }
    const parsedMaxRotations = Number(maxRotations);
    if (!Number.isInteger(parsedMaxRotations) || parsedMaxRotations < 0) {
      throw new Error(`EventLogger 初始化失败：maxRotations 必须为非负整数，收到 ${maxRotations}`);
    }

    this.filePath = path.resolve(String(filePath).trim());
    this.maxBytes = Math.floor(parsedMaxBytes);
    this.maxRotations = parsedMaxRotations;
  }

  /**
   * 检查当前日志文件大小，超过上限时按 .2 -> .3、.1 -> .2、file -> .1 顺序轮转。
   */
  _rotateIfNeeded(incomingBytes) {
    let stat;
    try {
      stat = fs.statSync(this.filePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return;
      }
      throw err;
    }

    if (stat.size <= 0) {
      return;
    }
    if (stat.size < this.maxBytes && stat.size + incomingBytes <= this.maxBytes) {
      return;
    }

    if (this.maxRotations === 0) {
      fs.rmSync(this.filePath, { force: true });
      return;
    }

    const oldestPath = `${this.filePath}.${this.maxRotations}`;
    if (fs.existsSync(oldestPath)) {
      fs.rmSync(oldestPath, { force: true });
    }

    for (let idx = this.maxRotations - 1; idx >= 1; idx -= 1) {
      const fromPath = `${this.filePath}.${idx}`;
      const toPath = `${this.filePath}.${idx + 1}`;
      if (fs.existsSync(fromPath)) {
        safeReplaceFileSync(fromPath, toPath);
      }
    }

    safeReplaceFileSync(this.filePath, `${this.filePath}.1`);
  }

  /**
   * 写入一条脱敏后的 UTF-8 JSONL 事件并返回记录对象。
   */
  emit(eventType, details = {}, severity = 'info') {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });

    const record = {
      timestamp: new Date().toISOString(),
      event_type: String(eventType || 'unknown'),
      severity: String(severity || 'info'),
      details: sanitizeEventPayload(details ?? {}),
    };

    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    this._rotateIfNeeded(lineBytes);
    fs.appendFileSync(this.filePath, line, 'utf8');
    return record;
  }

  /**
   * 安全读取最近 limit 条事件（按时间从旧到新排列，必要时跨轮转归档补齐）。
   */
  readRecent(limit = 50) {
    const maxItems = Number(limit);
    if (!Number.isFinite(maxItems) || maxItems <= 0) {
      return [];
    }
    const targetCount = Math.floor(maxItems);

    const candidateFiles = [this.filePath];
    for (let idx = 1; idx <= this.maxRotations; idx += 1) {
      candidateFiles.push(`${this.filePath}.${idx}`);
    }

    const chunksNewestToOldest = [];
    let collected = 0;

    for (const candidate of candidateFiles) {
      if (collected >= targetCount) break;
      let rawText;
      try {
        rawText = fs.readFileSync(candidate, 'utf8');
      } catch {
        continue;
      }

      const lines = rawText.split(/\r?\n/);
      const parsedInFile = [];
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        try {
          parsedInFile.push(JSON.parse(trimmed));
        } catch {
          // 跳过截断或损坏的单行，保证读取不崩溃
        }
      }

      if (parsedInFile.length === 0) continue;

      const remaining = targetCount - collected;
      const slice = parsedInFile.length > remaining
        ? parsedInFile.slice(parsedInFile.length - remaining)
        : parsedInFile;
      chunksNewestToOldest.push(slice);
      collected += slice.length;
    }

    chunksNewestToOldest.reverse();
    return chunksNewestToOldest.flat();
  }
}
