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

function record(row, expanded) {
  const item = element("details", null, "record");
  item.dataset.record = row.id;
  item.open = expanded.has(row.id);
  const heading = element("summary", null, "grid");
  heading.append(field(services[row.provider] || "未知服务", row.reason, row.status !== "completed"),
    field("实际模型", row.model), field("总耗时", duration(row.duration_ms)), field("交回文件", number(row.artifacts, " 份") +
      (row.reported_partial ? " · 报告草稿 " + row.reported_partial + " 项" : "")),
    field("估算词元", number(row.estimated_tokens)), field("结束时间", date(row.completed_at)));
  const quota = row.quota?.remaining != null ? "剩余 " + number(row.quota.remaining) +
    (row.quota.limit == null ? "" : " / " + number(row.quota.limit)) : number(row.quota);
  const facts = element("div", null, "facts");
  facts.append(field("任务代号", row.id), field("账号代号",row.account), field("发出时间", date(row.created_at)),
    field("领取时间", date(row.claimed_at)),field("要求模型", row.requested_model),
    field("要求档位或模式", row.requested_effort || row.requested_mode),field("要求子代理数", number(row.requested_count)), field("实际档位或模式", row.effort || row.mode),
    field("实际子代理数", number(row.subagent_count)), field("领取后耗时", duration(row.claimed_ms)),
    field("重试次数", number(row.retries)), field("网关收 / 发（字节）", number(row.bytes_in) + " / " + number(row.bytes_out)),
    field("可见词元下界", number(row.token_floor)), field("文件字节数", number(row.artifact_bytes)),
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
      " · 估算词元 " + number(model.estimated_tokens) + "（" + number(model.measured_tasks, " 单可估算") + "）");
    section.append(row);
  }
  find("totals").after(section);
}

function renderHistory(history) {
  pages = history.pages;
  sessionStorage.setItem("page",String(page));
  for (const filter of ["source","period"]) sessionStorage.setItem(filter,find(filter).value);
  find("totals").replaceChildren(stat("已完成", history.completed), stat("失败", history.failed, history.failed > 0),
    stat("交回文件", history.artifacts), stat("领取后合计（秒）", history.active_seconds),
    stat("网关接收字节", history.bytes_in), stat("估算词元", history.estimated_tokens));
  renderGeminiModels(history.gemini_models);
  find("basis").textContent = "统计说明 · " + history.measured_tasks + " 单可估算词元，网关发出 " +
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
  for (const id of ["totals","result","accounts","runners","ingress","capacity","active"]) find(id).replaceChildren();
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
