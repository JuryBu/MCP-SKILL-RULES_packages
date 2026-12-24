"use strict";

const find = id => document.getElementById(id);
const services = {dot: "Dot", gemini_web: "Gemini 网页版"};
const number = (value, unit = "") => value == null ? "未知" : value.toLocaleString("zh-CN") + unit;
const duration = millis => millis == null ? "未知" : number(millis / 1000, " 秒");
const date = stamp => stamp == null ? "未知" : new Date(stamp).toLocaleString("zh-CN", {hour12: false});
const savedPage = Number(sessionStorage.getItem("page"));
let page = Number.isSafeInteger(savedPage) && savedPage >= 0 ? savedPage : 0;
for (const filter of ["source","period"]) {
  const selected = sessionStorage.getItem(filter);
  if ([...find(filter).options].some(option => option.value === selected)) find(filter).value = selected;
}
let pages = 0;
let lastReport = 0;
let pending = null;
let refreshTimer;
let proof = sessionStorage.getItem("viewer");
if (!proof) {
  proof = crypto.randomUUID().replaceAll("-", "");
  sessionStorage.setItem("viewer", proof);
}

function element(tag, text, className) {
  const item = document.createElement(tag);
  if (text != null) item.textContent = text;
  if (className) item.className = className;
  return item;
}

function field(label, value, emphasis = false) {
  const item = element("span");
  item.append(element("small", label), element("strong", value ?? "未知", emphasis ? "warn" : ""));
  return item;
}

function stat(label, value, emphasis = false) {
  const group = element("div", null, "stat");
  group.append(element("small", label), element("b", number(value), emphasis ? "warn" : ""));
  return group;
}

function capacity(provider, data) {
  const stats = data.providers[provider];
  const accounts = data.accounts.filter(account => account.provider === provider);
  const cap = accounts.reduce((sum, account) => sum + account.soft_cap, 0);
  const group = element("article", null, "pool");
  const title = element("div", null, "capacityhead");
  title.append(element("h2", services[provider]), element("small", number(accounts.length, " 个账号")));
  const space = element("div", null, "space");
  space.append(element("b", number(stats.soft_free)), "常规空位", element("span", "最多可用 " + number(stats.hard_free)));
  const meter = element("meter");
  meter.max = Math.max(cap, 1);
  meter.value = stats.soft_free;
  meter.setAttribute("aria-label", "共 " + cap + " 个常规名额，空闲 " + stats.soft_free);
  const row = element("div", null, "stats");
  row.append(stat("排队", stats.queued), stat("浏览器页", stats.browser_active_pages),
    stat("云端在途", stats.cloud_in_flight), stat("待核实", stats.unknown_needs_reconcile, stats.unknown_needs_reconcile > 0));
  group.append(title, space, meter, row);
  return group;
}

function list(name, items, view, empty) {
  find(name).replaceChildren(...items.map(entry => {
    const row = element("div", null, "grid");
    row.append(...view(entry));
    return row;
  }));
  if (!items.length) find(name).append(element("p", empty, "empty"));
}

const quotaDate = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});

function usageBar(label, percent, reset, now) {
  const block = element("div", null, "usage-bar");
  const heading = element("div");
  const expired = reset != null && reset <= now;
  heading.append(element("strong", label), element("b", number(percent, "%"), percent === 100 && !expired ? "warn" : ""));
  block.append(heading);
  if (percent != null) {
    const bar = element("meter");
    bar.max = 100;
    bar.value = percent;
    bar.setAttribute("aria-label", label + "已使用");
    block.append(bar);
  }
  const timing = reset == null ? "重置时间未知" :
    (expired ? "已过重置时间 · " : "重置于 ") + quotaDate.format(reset);
  block.append(element("small", timing));
  return block;
}

function quotaRow(sample, now) {
  const row = element("div", null, "quota");
  const meta = element("div", null, "quota-meta");
  const tier = sample.plan_tier === "unknown" ? "方案未知" : sample.plan_tier.toUpperCase();
  meta.append(element("strong", tier), element("small", "采样于 " + quotaDate.format(sample.observed_at)));
  row.append(meta,
    usageBar("当前用量", sample.current_used_pct, sample.current_reset_at_ms, now),
    usageBar("每周限额", sample.weekly_used_pct, sample.weekly_reset_at_ms, now));
  return row;
}

function renderLive(data) {
  find("capacity").replaceChildren(...Object.keys(services).map(provider => capacity(provider, data)));
  const count = Object.values(data.providers).reduce((sum, stats) => sum + stats.held_tasks, 0);
  const phases = {queued:"排队中",lease_reserved:"已预留",send_permitted_unclaimed:"等待领取",
    claimed_by_model:"已领取",unknown_needs_reconcile:"待核实"};
  find("ongoing").hidden = count === 0;
  find("active-count").textContent = "进行中与待核实 · " + count + " 单" +
    (data.active.length < count ? "（显示前 " + data.active.length + " 单）" : "");
  list("active",data.active, entry => [field(services[entry.provider], phases[entry.phase], entry.phase === "unknown_needs_reconcile"),
    field("任务代号", entry.id),field("账号代号", entry.account),field("发出时间", date(entry.created_at)),field("已交文件",number(entry.artifacts," 份"))], "没有进行中的任务。");
  list("accounts", data.accounts, account => {
    const cooling = account.cooldown_until > data.at;
    const state = !account.enabled ? "已停用" : cooling ? "冷却至 " + date(account.cooldown_until) :
      account.soft_free ? "可接单" : account.hard_free ? "常规名额已满" :
      account.held_units >= account.hard_cap ? "已满" : "暂不可用";
    const identity = field(services[account.provider], account.id);
    const fields = [identity, field("账号状态", state, cooling),
      field("已占用", number(account.held_units)), field("常规空位", number(account.soft_free) + " / " + account.soft_cap),
      field("最多可用", number(account.hard_free) + " / " + account.hard_cap)];
    if (account.quota_observation) fields.push(quotaRow(account.quota_observation, data.at));
    else identity.append(element("small", "用量未上报", "quota-empty"));
    return fields;
  }, "尚未添加账号。");
  list("runners", data.runners, runner => {
    const name = {training:"训练机 · 主用",dev_fallback:"开发机 · 备用"}[runner.role] || "其他设备";
    const state = !runner.enabled ? "已停用" : !runner.online ? "离线" :
      runner.drain ? "在线 · 等待收工" : runner.accepting ? "在线 · 可接单" : "在线 · 暂停接单";
    return [field(name, runner.id), field("连接", state), field("可用内存", number(runner.avail_ram_mb, " MiB")),
      field("内存占用率", number(runner.mem_load_pct, "%"))];
  }, "尚未配对网页执行器。");
  list("ingress", data.ingress, entry => [field("入口", number(entry.index)),
    field("状态", {healthy:"正常",unhealthy:"异常",unknown:"未知"}[entry.status], entry.status === "unhealthy"),
    field("响应耗时", number(entry.latency_ms, " ms")), field("上次检查", date(entry.checked_at))], "尚未配置服务入口。");
  find("time").textContent = new Date(data.at).toLocaleTimeString("zh-CN", {hour12:false}) + " 更新";
}

function runtimeLabel(mode, effort, fallback = "档位未核实") {
  if (mode === "task") return "任务";
  if (mode !== "chat") return effort;
  return "对话 · " + (sampleLabel(effortLevels, effort) ?? fallback);
}

function record(row, expanded) {
  const item = element("details", null, "record");
  item.dataset.record = row.id;
  item.open = expanded.has(row.id);
  const heading = element("summary", null, "grid");
  heading.append(field(services[row.provider] || "未知服务", row.reason, row.status !== "completed"),
    field("实际模型", row.model), field("总耗时", duration(row.duration_ms)), field("交回文件", number(row.artifacts, " 份") +
      (row.reported_partial ? " · 报告草稿 " + row.reported_partial + " 项" : "")),
    field("网关估算词元", number(row.estimated_tokens)), field("结束时间", date(row.completed_at)));
  const quota = row.quota?.remaining != null ? "剩余 " + number(row.quota.remaining) +
    (row.quota.limit == null ? "" : " / " + number(row.quota.limit)) : number(row.quota);
  const facts = element("div", null, "facts");
  facts.append(field("任务代号", row.id), field("账号代号",row.account), field("发出时间", date(row.created_at)),
    field("领取时间", date(row.claimed_at)),field("要求模型", row.requested_model),
    field("要求模式与档位", runtimeLabel(row.requested_mode, row.requested_effort, "网页默认")),
    field("要求子代理数", number(row.requested_count)),
    field("实际模式与档位", runtimeLabel(row.mode, row.effort)),
    field("实际子代理数", number(row.subagent_count)), field("领取后耗时", duration(row.claimed_ms)),
    field("重试次数", number(row.retries)), field("网关收 / 发（字节）", number(row.bytes_in) + " / " + number(row.bytes_out)),
    field("网关非空消息数", number(row.token_floor)), field("文件字节数", number(row.artifact_bytes)),
    field("平台额度", quota),field("任务计时（秒）",number(row.active_seconds)),
    field("冷却截止",row.cooldown_until ? date(row.cooldown_until) : "无记录"),
    field("估算方法",row.estimate_method === "estimated_v1" ? "按字节估算 · 版本 1" : "未知"));
  if (row.reported_partial) facts.append(field("执行方报告的草稿", row.reported_partial + " 项，未核验，可能与已交文件重合"));
  item.append(heading, facts);
  return item;
}

function renderGeminiModels(models = []) {
  find("gemini-models")?.remove();
  if (!models.length) return;
  const section = element("section", null, "note");
  section.id = "gemini-models";
  section.setAttribute("aria-label", "Gemini 实际模型汇总");
  section.append(element("strong", "Gemini 实际模型汇总"));
  for (const model of models) {
    const row = element("div");
    row.append(element("strong", model.model ?? "模型未核实"),
      " · " + number(model.total, " 单") + "（完成 " + number(model.completed) + "，失败 " + number(model.failed) + "）" +
      " · 领取后合计 " + number(model.active_seconds, " 秒") +
      " · 网关估算词元 " + number(model.estimated_tokens) + "（" + number(model.measured_tasks, " 单可估算") + "）");
    section.append(row);
  }
  find("totals").after(section);
}

const usageIds = ["usage-measured", "usage-gateway", "usage-calibration"];
const estimateNames = {
  unscaled: "不缩放", fixed_work: "固定工作量", proportional: "速度同比"
};
const estimateReasons = {
  unavailable_profile: "待离线标定",
  missing_cloud_sample: "缺少与默认型号及档位匹配的空载标定样本",
  loaded_only: "仅带载样本，暂不缩放",
  missing_local_baseline: "缺本机速度基线",
  missing_duty_alpha: "缺生成时间占比",
  missing_timing: "部分成功单缺耗时",
  out_of_range: "数据超出可估范围"
};
const sampleKinds = {
  dot_progress_diff: "单代理直写 · 长短段交付速度",
  dot_result_long: "子代理生成、主代理转交 · 长短文交付速度",
  gemini_cdp_stream: "页面正文 10%–90% 可见速度"
};
const sampleModes = {persistent: "持久会话", chat: "历史对话", task: "任务"};
const effortLevels = {low: "低", medium: "中", high: "高"};
const sampleQuality = {
  ok: "通过", bursty: "分批跳出", render_lagged: "渲染滞后", short_output: "输出过短",
  truncated: "输出截断", low_entropy: "重复过多", dom_throttled: "页面节奏受限",
  model_unverified: "实际型号未核实",
  failed: "失败", skipped: "跳过", incomplete: "步骤未完成", missing_ready: "缺开始标记",
  invalid_ready: "开始标记不符", missing_sample: "缺短段或长段", out_of_order: "取样顺序不符",
  duplicate_step: "重复提交步骤", missing_tail_marker: "缺结尾标记", missing_clock: "缺同源计时",
  timing_inconsistent: "回报耗时超过实际取样窗口",
  non_text_result: "返回的不是纯文本", unexpected_result: "返回方式不符", contaminated: "出现额外操作",
  invalid_pair: "短长样本没有配对", non_positive_delta_tokens: "长段词元未超过短段",
  non_positive_delta_ms: "长段耗时未超过短段", nonpositive_delta_ms: "长段耗时未超过短段",
  delta_ms_too_small: "两段耗时差太小",
  capture_unverified: "正文或停笔证据不足", dispatch_expired: "等待派发超时",
  runtime_mismatch: "运行设置不匹配", model_mismatch: "实核型号不匹配",
  unexpected_heartbeat: "区间内多了一次心跳", workspace_attempt: "调用了文件工具",
  slot_changed: "样本未能沿原席位完成", rate_limited: "达到平台限额",
  expired: "已过期", cancelled: "已取消"
};
const sampleTerminalReasons = {
  policy_refusal: "策略拒绝", auth_required: "需要重新认证", rate_limited: "达到平台限额",
  platform_transient_error: "平台暂时出错", timeout: "取样超时", probe_expired: "取样超时",
  report_timeout: "未按时收到取样报告", load_changed: "取样期间负载变化", load_unknown: "取样负载未核实",
  sample_quality: "样本质量未通过", runtime_unverified: "运行设置未核实",
  runner_restarted: "执行器重启", dom_error: "页面取样出错", network_error: "网络出错",
  ram_below_threshold: "可用内存不足", queue_not_empty: "已有任务排队",
  slot_busy: "席位正在使用", slot_not_ready: "席位尚未就绪", page_close_unconfirmed: "页面关闭未确认",
  send_unconfirmed: "发送结果未确认", unclassified_short: "回复过短，原因未确认"
};
const sampleLabel = (labels, key) => typeof key === "string" && Object.hasOwn(labels, key) ? labels[key] : null;
const compactTokens = new Intl.NumberFormat("zh-CN", {notation:"compact", maximumSignificantDigits:3});
const percentFormat = new Intl.NumberFormat("zh-CN", {style:"percent", maximumFractionDigits:1});
const formatTokens = value => compactTokens.format(value);
const percent = fraction => fraction == null ? "未知" : percentFormat.format(fraction);
const validSpeed = rate => Number.isFinite(rate) && rate > 0;
const sampleSpeed = rate => validSpeed(rate)
  ? "约 " + number(Number(rate.toFixed(1)), " 词元/秒") : "暂无可用速度";
const sampleDate = stamp => date(Number.isFinite(stamp) && stamp > 0 ? stamp : null);

function usageMetric(label, value) {
  const block = element("div", null, "usage-metric");
  block.append(element("small", label), element("p", value));
  return block;
}

function sampleLoad(count, changed = false) {
  if (changed) return "负载有变";
  if (count == null) return "负载未知";
  return count === 0 ? "空载" : "带载（同槽 " + number(count, " 单并发）");
}

function sampleEffort(effort, mode) {
  if (typeof effort !== "string" || !effort.trim() || effort === "unknown" || effort === "unverified") return null;
  const level = mode === "chat" ? sampleLabel(effortLevels, effort) : null;
  return level == null ? effort : level + "档";
}

function attemptResult(attempt, provider) {
  const {invalid_streak: streak, latest_quality: quality, terminal_reason: reason} = attempt;
  if (attempt.latest?.experience_valid === true) {
    if (attempt.latest.baseline_eligible) return "最近一次有效 · 空载实测";
    if (provider === "gemini_web" && attempt.mode === "task") return "最近一次有效";
    return "最近一次有效 · 仅看渠道体验";
  }
  const passed = (streak === 0 || (streak == null && quality === "ok")) && (reason == null || reason === "ok");
  if (passed && attempt.latest?.experience_valid !== false) return "最近一次通过";
  const qualityLabel = quality === "ok" ? null : sampleLabel(sampleQuality, quality);
  const terminal = reason === "ok" ? null : sampleLabel(sampleTerminalReasons, reason) ?? sampleLabel(sampleQuality, reason);
  const cause = reason === "failed" || reason === "sample_quality" ? qualityLabel ?? terminal : terminal ?? qualityLabel;
  return "最近一次未通过：" + (cause ?? "原因未知");
}

function sampleEvidence(row, mode, provider) {
  const web = provider === "gemini_web";
  const showEffort = !web || mode === "chat";
  const observed = showEffort ? sampleEffort(row.actual_effort ?? row.effort, mode) : null;
  const requested = showEffort ? sampleEffort(row.requested_effort, mode) : null;
  const version = sampleLabel({tok_est_v1:"估算 v1", tok_est_v2:"估算 v2"}, row.tokenizer_version);
  const details = [];
  if (row.identity_status === "mismatch") details.push("实报与请求冲突");
  else if (row.identity_status === "unconfirmed_receipt") {
    details.push(requested ? "请求 " + requested + "，实际未核实" : "实际运行设置未核实");
  } else if (row.identity_status === "verified") {
    const source = web ? "网页实核" : "执行方回报";
    details.push(observed ? source + " " + observed : source);
  } else {
    details.push(observed ? "历史记录 " + observed : showEffort ? "旧记录，档位未核实" : "旧记录");
  }
  if (web && mode === "task") details.push("任务模式不分档");
  details.push(sampleLoad(row.load_unknown ? null : row.concurrent_tasks, row.load_changed));
  if (version) details.push(version);
  if (row.prompt_version != null) details.push("题库 v" + row.prompt_version);
  return details.join(" · ");
}

function sampleAttempt(provider, attempt) {
  const entry = element("section", null, "usage-metric");
  const showRequest = ["mismatch", "unconfirmed_receipt"].includes(attempt.latest?.identity_status);
  entry.append(element("strong", (showRequest ? "请求 " : "") + (attempt.model || "型号未核实")),
    provider === "dot" ? " · " : " · " + (sampleLabel(sampleModes, attempt.mode) ?? "模式未知") + " · ",
    element("small", sampleLabel(sampleKinds, attempt.sample_kind) ?? "取样方法未知", "usage-meta"));
  const latest = element("p", null, "usage-meta");
  latest.append(element("strong", attemptResult(attempt, provider), attempt.invalid_streak > 0 ? "warn" : ""),
    " · " + sampleDate(attempt.latest_at));
  if (attempt.invalid_streak > 0) latest.append(" · 连续 " + number(attempt.invalid_streak, " 次不合格"));
  if (attempt.n != null && attempt.total != null) {
    latest.append(" · 累计有效 " + number(attempt.n) + " / " + number(attempt.total));
  }
  if (attempt.latest?.attempt_role === "retry") latest.append(" · 补测");
  if (attempt.failure_denominator > 0) {
    latest.append(" · 新版 " + number(attempt.first_attempts) + " 次首测、" +
      number(attempt.retry_attempts) + " 次补测，其中 " + number(attempt.failed_attempts) + " 次无效");
  } else if (attempt.legacy_attempts > 0) {
    latest.append(" · 仅有旧版记录");
  }
  if (attempt.latest && attempt.latest.experience_valid === false) {
    latest.append(" · " + sampleEvidence(attempt.latest, attempt.mode, provider));
  }
  const valid = element("p", "最近有效：", "usage-meta");
  if (validSpeed(attempt.last_valid_tps) || (Number.isFinite(attempt.last_valid_at) && attempt.last_valid_at > 0)) {
    const effort = sampleEffort(attempt.last_valid_effort, attempt.mode);
    const runtime = provider === "gemini_web" && attempt.mode === "task" ? "任务模式不分档" :
      effort == null ? "档位未核实" : "实核档位 " + effort;
    const description = attempt.last_valid ? sampleEvidence(attempt.last_valid, attempt.mode, provider) :
      sampleLoad(attempt.last_valid_concurrent_tasks) + " · " + runtime;
    valid.append(element("strong", sampleSpeed(attempt.last_valid_tps)), " · " + sampleDate(attempt.last_valid_at),
      " · " + description);
  } else {
    valid.append("暂无有效样本");
  }
  entry.append(latest, valid);
  return entry;
}

function sampleLayers(block, provider, layers, expanded) {
  const useful = layers.filter(group => validSpeed(group.median_tps));
  if (!useful.length) return;
  const details = element("details", null, "usage-company");
  details.open = expanded;
  const fields = provider === "gemini_web" ? "型号、模式和负载" : "路径、档位和负载";
  details.append(element("summary", "按" + fields + "查看 " + number(useful.length) + " 组历史中位数"));
  for (const group of useful) {
    const row = element("p");
    const path = sampleLabel(sampleKinds, group.sample_kind) ?? "取样方法未知";
    const model = (group.identity_status === "unconfirmed_receipt" ? "请求 " : "") + group.model;
    const mode = provider === "gemini_web" ? " · " + (sampleLabel(sampleModes, group.mode) ?? "模式未知") : "";
    row.append(element("b", sampleSpeed(group.median_tps)), " · " + model + mode + " · " + path);
    const info = sampleEvidence(group, group.mode, provider);
    const bytes = group.sample_kind === "dot_progress_diff";
    const target = bytes ? group.target_bytes : group.target_tokens;
    if (Number.isSafeInteger(target) && target > 0) {
      row.append(" · 目标 " + number(target, bytes ? " 字节" : " 词元"));
    }
    const count = "有效 " + number(group.n) + " / " + number(group.total);
    const at = group.last_valid_at ? " · 最近有效 " + sampleDate(group.last_valid_at) : "";
    details.append(row, element("p", info + " · " + count + at, "usage-meta"));
  }
  block.append(details);
}

function chatSpeeds(block, groups, expanded, legacy) {
  if (!groups.length) {
    block.append(element("p", "对话历史中位：暂无可用样本", "usage-meta"));
    return;
  }
  const ordered = [...groups].sort((left, right) => legacy ? right.latest_at - left.latest_at :
    Number(validSpeed(right.median_tps)) - Number(validSpeed(left.median_tps)) ||
    (right.last_observed_at ?? right.latest_at) - (left.last_observed_at ?? left.latest_at));
  const more = element("details", null, "usage-company");
  more.open = expanded;
  const visibleModels = new Set();
  let folded = 0;
  for (const [index, group] of ordered.entries()) {
    const line = element("p");
    const effort = sampleEffort(group.effort, "chat");
    line.append("对话历史中位：", element("b", sampleSpeed(group.median_tps)), " · " + group.model,
      " · " + (effort == null ? "档位未核实" : "记录档位 " + effort));
    const note = sampleLoad(group.concurrent_tasks, group.load_changed) + " · 通过 " + group.n + " / " + group.total +
      " · 本组末次记录 " + sampleDate(group.latest_at);
    const hidden = legacy ? index > 0 : visibleModels.has(group.model);
    visibleModels.add(group.model);
    if (hidden) folded += 1;
    (hidden ? more : block).append(line, element("p", note, "usage-meta"));
  }
  if (folded) {
    more.prepend(element("summary", "其余 " + folded + " 组对话历史中位"));
    block.append(more);
  }
}

function historicalSpeed(block, model, group, rate, legacy) {
  const line = element("p");
  line.append("历史中位：", element("b", sampleSpeed(rate)), " · " + model);
  if (group) line.append(" · " + sampleLoad(group.concurrent_tasks));
  if (group?.calibration_eligible === true) line.append(" · 可用于标定");
  if (group?.calibration_eligible === false && validSpeed(rate)) line.append(" · 仅供参考");
  block.append(line);
  if (!group) return;
  const kind = sampleLabel(sampleKinds, group.sample_kind) ?? "取样方法未知";
  const quality = sampleLabel(sampleQuality, group.latest_quality) ?? "未知";
  const last = legacy ? " · 本组末次记录 " + sampleDate(group.latest_at) + "（" + quality + "）" : "";
  block.append(element("p", kind + " · 通过 " + group.n + " / " + group.total + last, "usage-meta"));
  if (group.quality_flag === "interval_crosses_zero") {
    block.append(element("p", "这组差分跨过零点，不能换算成速度。", "usage-meta"));
  }
}

function measuredBlock(provider, data, expanded) {
  const block = element("div", null, "usage-metric");
  block.dataset.provider = provider;
  const measured = element("p");
  measured.append(element("b", number(data.active_agent_seconds, " 秒")),
    " · 计时 " + data.timed_tasks + " / " + data.successful_tasks + " 个成功单");
  const sample = data.sample;
  const loaded = data.loaded_sample;
  const model = data.default_model == null ? "默认型号未识别" : data.default_model;
  block.append(element("strong", services[provider]), measured);
  const attempts = data.latest_attempts;
  if (Array.isArray(attempts)) {
    if (attempts.length) {
      for (const attempt of attempts) block.append(sampleAttempt(provider, attempt));
    } else {
      block.append(element("p", "尚无已判定的取样尝试。", "usage-meta"));
    }
  }
  if (Array.isArray(data.sample_layers)) {
    if (validSpeed(data.v_cloud)) {
      const path = sampleLabel(sampleKinds, data.v_cloud_sample_kind) ?? "取样方法未知";
      const load = data.v_cloud_load_status;
      const source = load === "stable_loaded" || load === "changed"
        ? sampleLoad(data.loaded_sample?.concurrent_tasks, load === "changed") + "，非空载基线" : "空载";
      const mode = provider === "gemini_web" ? " · 任务模式 · " + source : "";
      block.append(element("p", "标定采用 " + model + mode + " · " + path + " · " + sampleSpeed(data.v_cloud), "usage-meta"));
    }
    sampleLayers(block, provider, data.sample_layers, expanded);
    return block;
  }
  const hasChatHistory = provider === "gemini_web" && Array.isArray(data.chat_samples);
  const legacy = !Array.isArray(attempts);
  if (data.v_cloud != null || sample || (!loaded && !hasChatHistory)) {
    historicalSpeed(block, model, sample, sample?.median_tps ?? data.v_cloud, legacy);
  }
  if (loaded) {
    historicalSpeed(block, model, loaded, loaded.median_tps, legacy);
  }
  if (data.load_changed) {
    block.append(element("p", "长短差分负载变化，仅作观测", "usage-meta"));
  }
  if (hasChatHistory) chatSpeeds(block, data.chat_samples, expanded, legacy);
  return block;
}

function estimateRow(label, amount, reason, showParts = false) {
  const row = element("div", null, "usage-scenario");
  const figure = element("div");
  row.append(element("strong", label), figure);
  if (!amount) {
    figure.append(element("small", reason));
    return row;
  }
  figure.append(element("b", "约 " + formatTokens(amount.total_est) + " 词元"));
  if (amount.interval) {
    const {low, high} = amount.interval;
    figure.append(element("small", "区间 " + formatTokens(low.total_est) + "–" + formatTokens(high.total_est)));
  } else {
    figure.append(element("small", "区间未知"));
  }
  if (showParts) {
    figure.append(element("small", "输入 " + formatTokens(amount.input_est) + " · 输出 " +
      formatTokens(amount.output_est)));
  }
  return row;
}

function estimateReason(provider, service, scenario) {
  if (scenario !== "unscaled" && service.scenario_status[scenario] === "missing_cloud_sample") {
    if (service.n_segments != null && service.v_cloud == null && service.v_local == null) {
      return "待取样 · 缺本机速度基线";
    }
    if (provider === "gemini_web") {
      if (service.task_samples?.length) return "缺少默认型号的有效任务模式标定样本";
      if (service.chat_samples?.length) return "仅有对话测速，不用于任务模式";
      return "缺少默认型号的有效任务模式标定样本";
    }
  }
  return estimateReasons[service.scenario_status[scenario]] ?? "无法估算";
}

function renderUsage(calibration) {
  const [measured, gateway, estimate] = usageIds.map(find);
  const expanded = estimate.querySelector("details")?.open ?? false;
  const openHistory = new Set([...measured.children]
    .filter(block => block.querySelector("details[open]")).map(block => block.dataset.provider));
  for (const target of [measured, gateway, estimate]) target.replaceChildren();
  if (!calibration) return;
  const providers = Object.keys(services).filter(provider => calibration.providers[provider]);
  for (const provider of providers) {
    measured.append(measuredBlock(provider, calibration.providers[provider], openHistory.has(provider)));
  }
  estimate.append(element("p", "Dot 按型号和档位匹配空载样本。Gemini 只用同型号的任务模式测速，优先空载，没有时采用已核实的并发实测。", "usage-meta"));
  gateway.append(
    usageMetric("网关接收", number(calibration.gateway.bytes_in, " 字节")),
    usageMetric("网关发出", number(calibration.gateway.bytes_out, " 字节")),
    usageMetric("网关估算词元", number(calibration.gateway.estimated_tokens)),
    element("p", "可折算 " + calibration.gateway.measured_tasks + " 个已结束任务（含未成功单）。", "usage-meta"));
  const loadedOnly = providers.filter(provider =>
    calibration.providers[provider].scenario_status.proportional === "loaded_only");
  if (loadedOnly.length) {
    estimate.append(element("p", loadedOnly.map(provider => services[provider]).join("、") +
      "：" + estimateReasons.loaded_only, "usage-meta"));
  }
  if (!calibration.available) {
    estimate.append(element("p", "待离线标定。实测耗时和取样速度仍可查看。", "usage-empty"));
    return;
  }
  const {from, to} = calibration.date_range;
  estimate.append(element("p", "标定于 " + date(calibration.generated_at) +
    "；本机账本 " + from + " 至 " + to + "。", "usage-caption"));
  const hasWork = providers.some(provider => calibration.providers[provider].successful_tasks > 0);
  for (const [scenario, label] of Object.entries(estimateNames)) {
    estimate.append(estimateRow(label, calibration.pool[scenario],
      hasWork ? "有渠道缺数据，暂不合计" : "尚无成功单"));
  }
  const cohorts = element("div", null, "usage-cohorts");
  const detail = element("details", null, "usage-company");
  detail.open = expanded;
  detail.append(element("summary", "按渠道查看三种估算及缺项"));
  for (const provider of providers) {
    const service = calibration.providers[provider];
    const holdout = service.holdout;
    const cohort = holdout == null ? "待离线标定" :
      "标定 " + service.n_segments + " 段 · 盲验 " + holdout.n_segments +
      " 段，输出误差 " + percent(holdout.output_wape) + "，输入误差 " + percent(holdout.input_wape);
    cohorts.append(element("p", services[provider] + "： " + cohort, "usage-meta"));
    const group = element("section");
    group.append(element("h4", services[provider]));
    for (const [scenario, label] of Object.entries(estimateNames)) {
      group.append(estimateRow(label, service[scenario], estimateReason(provider, service, scenario), true));
    }
    detail.append(group);
  }
  detail.append(
    element("p", "不缩放直接沿用本机速率；固定工作量只按速度调整生成时间；速度同比直接按云端与本机的速度比折算。", "usage-meta"),
    element("p", "盲验用未参与标定的记录计算加权误差。区间组合了历史速率和输入输出比的第 10–90 百分位，不是云端实测范围。", "usage-meta")
  );
  estimate.append(cohorts, detail);
}

function renderHistory(history) {
  pages = history.pages;
  sessionStorage.setItem("page",String(page));
  for (const filter of ["source","period"]) sessionStorage.setItem(filter,find(filter).value);
  find("totals").replaceChildren(stat("已完成", history.completed), stat("失败", history.failed, history.failed > 0),
    stat("交回文件", history.artifacts), stat("领取后合计（秒）", history.active_seconds),
    stat("网关接收字节", history.bytes_in), stat("网关估算词元", history.estimated_tokens));
  renderGeminiModels(history.gemini_models);
  find("basis").textContent = "统计说明 · " + history.measured_tasks + " 单可按网关折算词元，网关发出 " +
    number(history.bytes_out, " 字节") + "，平台额度见明细";
  const expanded = new Set([...document.querySelectorAll(".record[open]")].map(item => item.dataset.record));
  find("result").replaceChildren(...history.rows.map(row => record(row, expanded)));
  if (!history.rows.length) find("result").append(element("p","这段时间没有已结束的任务。","empty"));
  find("count").textContent = "共 " + history.total + " 单" + (pages > 1 ? " · " + (page + 1) + " / " + pages + " 页" : "");
  find("previous").disabled = page === 0;
  find("next").disabled = page + 1 >= pages;
  find("previous").parentElement.hidden = pages <= 1;
  lastReport = Date.now();
}

async function post(path, signal, body) {
  return fetch("/ui/" + path, {method:"POST", headers:{"X-Swarm-View":proof}, signal, body,
    cache:"no-store", credentials:"same-origin", redirect:"error"});
}

function lock(message) {
  find("board").hidden = true;
  find("links").hidden = true;
  find("lock").hidden = false;
  for (const id of ["totals","result","accounts","runners","ingress","capacity","active",...usageIds]) find(id).replaceChildren();
  renderGeminiModels();
  if (message) find("message").textContent = message;
}

async function update(full = true, code) {
  clearTimeout(refreshTimer);
  pending?.abort();
  const request = new AbortController();
  pending = request;
  const timeout = setTimeout(() => request.abort(), 15000);
  try {
    if (code !== undefined) {
      const login = await post("unlock", request.signal, code);
      if (login.status === 429) return lock("尝试次数过多，请在 " + (login.headers.get("Retry-After") || "60") + " 秒后再试。");
      if (!login.ok) return lock("查看码无效、已使用或已过期，请重新获取。");
    }
    const query = new URLSearchParams({period:find("period").value,provider:find("source").value,page,live:!full});
    const response = await post("snapshot?" + query, request.signal);
    if (response.status === 401) return lock(find("board").hidden && !code ? "" : "查看权限已失效，请重新获取查看码。");
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (pending !== request) return;
    renderLive(data);
    if (data.history) {
      if (page && page >= data.history.pages) {
        page = 0;
        return update();
      }
      renderHistory(data.history);
      renderUsage(data.calibration);
    }
    find("problem").hidden = true;
    find("lock").hidden = true;
    find("links").hidden = false;
    find("board").hidden = false;
  } catch {
    if (pending !== request) return;
    if (find("board").hidden) return lock("没有读到本机状态，请确认服务仍在运行后刷新。");
    const problem = find("problem");
    problem.hidden = false;
    problem.textContent = "刷新失败，当前显示上次取得的数据。请检查本机服务。";
  } finally {
    clearTimeout(timeout);
    if (pending === request) {
      pending = null;
      if (!find("board").hidden && !document.hidden) {
        refreshTimer = setTimeout(() => update(Date.now() - lastReport >= 30000), 8000);
      }
    }
  }
}

function switchPage(index) {
  page = index;
  lastReport = 0;
  find("previous").disabled = true;
  find("next").disabled = true;
  find("result").replaceChildren();
  find("totals").replaceChildren();
  renderGeminiModels();
  find("count").textContent = "正在读取…";
  find("basis").textContent = "统计说明";
  update();
}

find("login").onsubmit = event => {
  event.preventDefault();
  const code = find("code").value.trim();
  find("code").value = "";
  update(true, code);
};
find("refresh").onclick = () => update();
find("previous").onclick = () => switchPage(Math.max(0, page - 1));
find("next").onclick = () => switchPage(Math.min(page + 1, pages - 1));
for (const filter of ["source","period"]) find(filter).onchange = () => switchPage(0);
document.addEventListener("visibilitychange", () => {
  clearTimeout(refreshTimer);
  if (!document.hidden && !find("board").hidden) update();
});
update();
