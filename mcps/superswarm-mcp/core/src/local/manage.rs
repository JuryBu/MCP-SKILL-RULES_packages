use super::{
    DEFAULT_BYTES, collect, flag, optional_id, optional_text, pool, required_id, size, uint,
};
use crate::auth::{INVALID_OTP_TTL, OTP_TTL_SECONDS_RANGE, issue_otp};
use crate::{App, Tx, active, ident, now, sha, text, token};
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::BTreeSet;

mod caps;

#[cfg(test)]
mod tests;

pub(crate) fn caps_error(error: &anyhow::Error) -> Option<serde_json::Value> {
    caps::error_value(error)
}

pub(super) async fn manage(app: &App, args: &Value) -> Result<Value> {
    if text(args, "action")? == "probe_health" {
        return probe_health(app).await;
    }
    super::blocking(app, args, manage_sync).await
}

fn manage_sync(app: &App, args: &Value) -> Result<Value> {
    match text(args, "action")? {
        "list_accounts" => {
            app.read(|tx| page(args, "accounts", pool::Pool::load(app, tx)?.accounts_view()))
        }
        "add_account" => add_account(app, args),
        "set_account_state" => account_state(app, args),
        "set_account_scopes" => account_scopes(app, args),
        "set_account_models" => account_models(app, args),
        "set_slot_caps" => caps::set_slot_caps(app, args),
        "issue_oauth_otp" => {
            let id = principal(args)?;
            let ttl_seconds = args
                .get("ttl_seconds")
                .map(|value| {
                    value
                        .as_u64()
                        .filter(|seconds| OTP_TTL_SECONDS_RANGE.contains(seconds))
                        .ok_or_else(|| anyhow::anyhow!("{INVALID_OTP_TTL}"))
                })
                .transpose()?;
            app.write(|tx| {
                let account = account(tx, id)?;
                ensure!(account["enabled"] == true, "ACCOUNT_DISABLED 账号未启用");
                ensure!(
                    account["scopes"]
                        .as_array()
                        .is_some_and(|scopes| !scopes.is_empty()),
                    "SCOPE_REQUIRED 尚未授予可批准的范围"
                );
                issue_otp(tx, id, ttl_seconds)
            })
        }
        "list_runners" => {
            app.read(|tx| page(args, "runners", pool::Pool::load(app, tx)?.runners_view()))
        }
        "pair_runner" => pair_runner(app, args),
        "set_ingress" => set_ingress(app, args),
        "export_usage" => collect::export_usage(app, args),
        "mark_iteration_best" => collect::mark_best(app, args),
        _ => bail!("UNKNOWN_ACTION 未知号池管理操作"),
    }
}

fn page(args: &Value, key: &str, rows: Vec<Value>) -> Result<Value> {
    let cursor = uint(args, "cursor", 0, 0, 1_000_000)? as usize;
    let limit = uint(args, "limit", 12, 1, 32)? as usize;
    let mut result = json!({ "ok": true, "next_cursor": null });
    result[key] = json!([]);
    let total = rows.len();
    let mut count = 0;
    for row in rows.into_iter().skip(cursor).take(limit) {
        if size(&result).saturating_add(size(&row)) > DEFAULT_BYTES.saturating_sub(64) {
            break;
        }
        if let Some(items) = result[key].as_array_mut() {
            items.push(row);
        }
        count += 1;
    }
    if cursor + count < total {
        ensure!(count > 0, "POOL_RECORD_TOO_LARGE 单项状态超出安全响应预算");
        result["next_cursor"] = json!(cursor + count);
    }
    Ok(result)
}

fn principal(args: &Value) -> Result<&str> {
    let principal = optional_id(args, "principal_id")?;
    let slot = optional_id(args, "slot_id")?;
    ensure!(
        principal
            .zip(slot)
            .is_none_or(|(principal, slot)| principal == slot),
        "INVALID_ARGUMENT 槽位和账号标识不一致"
    );
    principal
        .or(slot)
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT 须提供匿名账号标识"))
}

fn account(tx: &Tx<'_>, id: &str) -> Result<Value> {
    tx.get(&format!("acct:{id}"))?
        .ok_or_else(|| anyhow::anyhow!("ACCOUNT_NOT_FOUND 未登记这个槽位"))
}

fn scopes(args: &Value) -> Result<Vec<&str>> {
    if args["scopes"].is_null() {
        return Ok(Vec::new());
    }
    let requested = args["scopes"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT scopes 须为数组"))?;
    ensure!(requested.len() <= 3, "INVALID_ARGUMENT scopes 超出范围");
    let mut granted = BTreeSet::new();
    for entry in requested {
        let scope = entry
            .as_str()
            .filter(|scope| matches!(*scope, "read" | "subscribe" | "work"))
            .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT scopes 存在未知权限"))?;
        ensure!(granted.insert(scope), "INVALID_ARGUMENT scopes 含重复权限");
    }
    Ok(granted.into_iter().collect())
}

fn models(args: &Value, provider: &str) -> Result<Option<Vec<String>>> {
    if args["models"].is_null() {
        return Ok(None);
    }
    let requested = args["models"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT models 须为数组"))?;
    ensure!(requested.len() <= 64, "INVALID_ARGUMENT models 超出范围");
    let mut allowed = BTreeSet::new();
    for entry in requested {
        let model = entry
            .as_str()
            .filter(|model| pool::valid_model(model))
            .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT models 存在不合法模型"))?;
        let model = if provider == "gemini_web" {
            ensure!(
                !crate::gemini::retired(model),
                "MODEL_UNAVAILABLE {}",
                crate::gemini::RETIRED_HINT
            );
            crate::gemini::resolve(model)
                .ok_or_else(|| anyhow::anyhow!("MODEL_UNAVAILABLE Gemini 模型不合法"))?
                .to_owned()
        } else {
            model.trim().to_owned()
        };
        ensure!(allowed.insert(model), "INVALID_ARGUMENT models 含重复模型");
    }
    if provider == "dot" {
        let mut unique = BTreeSet::new();
        ensure!(
            allowed
                .iter()
                .all(|name| unique.insert(name.to_ascii_lowercase())),
            "INVALID_ARGUMENT models 含重复模型（Dot 不区分大小写）"
        );
    }
    Ok(Some(allowed.into_iter().collect()))
}

fn add_account(app: &App, args: &Value) -> Result<Value> {
    let id = principal(args)?;
    let provider = text(args, "provider")?;
    ensure!(
        pool::PROVIDERS.contains(&provider),
        "INVALID_ARGUMENT provider 须为 dot 或 gemini_web"
    );
    let queue = required_id(args, "queue")?;
    let scopes = scopes(args)?;
    let (soft, hard) = caps::initial_caps(&app.config, args, provider)?;
    let (weight, priority) = caps::initial_scheduling(args)?;
    let daily_budget_seconds = caps::initial_budget(args, provider)?;
    let models = models(args, provider)?;
    let enabled = flag(args, "enabled", true)?;
    let static_token = optional_text(args, "static_token", 512)?;
    if let Some(raw) = static_token {
        ensure!(
            raw.len() >= 32 && raw.bytes().all(|byte| byte.is_ascii_graphic()),
            "INVALID_ARGUMENT 静态令牌长度不足或含非法字符"
        );
        ensure!(!scopes.is_empty(), "SCOPE_REQUIRED 静态令牌须显式绑定权限");
    }
    app.write(|tx| {
        let key = format!("acct:{id}");
        ensure!(
            tx.get(&key)?.is_none(),
            "ACCOUNT_EXISTS 此槽位已登记，请使用状态或容量操作"
        );
        if let Some(raw) = static_token {
            let key = format!("static:{}", sha(raw));
            ensure!(
                tx.get(&key)?.is_none(),
                "STATIC_TOKEN_CONFLICT 静态令牌已绑定"
            );
            tx.put(&key, &json!({ "principal_id": id }))?;
        }
        let mut record = json!({ "principal_id": id, "provider": provider, "queue": queue,
            "enabled": enabled, "scopes": scopes, "soft_cap": soft, "hard_cap": hard,
            "weight": weight, "priority": priority, "cooldown_until": 0 });
        if let Some(seconds) = daily_budget_seconds {
            record["daily_budget_seconds"] = json!(seconds);
        }
        if let Some(models) = models {
            record["models"] = json!(models);
        }
        tx.put(&key, &record)?;
        tx.ensure_slot_alias(provider, id)?;
        if let Some(models) = record["models"].as_array_mut() {
            let count = models.len();
            models.truncate(12);
            record["model_count"] = json!(count);
        }
        Ok(json!({ "ok": true, "account": record }))
    })
}

fn account_models(app: &App, args: &Value) -> Result<Value> {
    ensure!(
        args.as_object()
            .is_some_and(|fields| fields.keys().all(|key| matches!(
                key.as_str(),
                "action" | "principal_id" | "slot_id" | "principal_ids" | "slots" | "models"
            ))),
        "INVALID_ARGUMENT set_account_models 仅接受账号标识和 models"
    );
    let ids = caps::target_ids(args)?;
    app.write(|tx| {
        let mut changes = Vec::with_capacity(ids.len());
        let mut platform = None;
        for id in &ids {
            let mut record = account(tx, id)?;
            let provider = text(&record, "provider")?;
            ensure!(pool::PROVIDERS.contains(&provider), "INTERNAL_ERROR");
            ensure!(
                *platform.get_or_insert(provider.to_owned()) == provider,
                "INVALID_ARGUMENT 模型名单须按平台分批设置"
            );
            let allowed = models(args, provider)?
                .filter(|items| !items.is_empty())
                .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT models 须为非空数组"))?;
            record["models"] = json!(allowed);
            changes.push((format!("acct:{id}"), record));
        }
        for (key, record) in changes {
            tx.put(&key, &record)?;
        }
        Ok(json!({"ok":true, "principal_ids":ids, "updated":ids.len()}))
    })
}

fn account_scopes(app: &App, args: &Value) -> Result<Value> {
    let id = principal(args)?;
    ensure!(
        args["scopes"].is_array(),
        "INVALID_ARGUMENT 须显式提供 scopes 数组"
    );
    let requested = scopes(args)?;
    app.write(|tx| {
        let mut record = account(tx, id)?;
        let previous = record["scopes"].clone();
        if previous != json!(requested) {
            let mut cursor = "static:".to_owned();
            loop {
                let entries = tx.page("static:", &cursor, 32)?;
                if entries.is_empty() {
                    break;
                }
                for (key, mut credential) in entries {
                    if credential["principal_id"] == id && credential.get("scopes").is_none() {
                        credential["scopes"] = previous.clone();
                        tx.put(&key, &credential)?;
                    }
                    cursor = key;
                }
            }
            record["scopes"] = json!(requested);
            if caps::has_work_scope(&previous) != requested.contains(&"work") {
                caps::reset_stride(&mut record);
            }
            tx.put(&format!("acct:{id}"), &record)?;
        }
        Ok(json!({"ok":true,"principal_id":id,"previous_scopes":previous,"scopes":requested}))
    })
}

fn account_state(app: &App, args: &Value) -> Result<Value> {
    let id = principal(args)?;
    let state = optional_text(args, "state", 16)?;
    ensure!(
        state.is_none_or(|state| matches!(state, "enabled" | "disabled" | "cooldown")),
        "INVALID_ARGUMENT state 须为 enabled、disabled 或 cooldown"
    );
    let has_enabled = !args["enabled"].is_null();
    let has_until = !args["cooldown_until"].is_null();
    let has_seconds = !args["cooldown_seconds"].is_null();
    ensure!(
        !(has_until && has_seconds),
        "INVALID_ARGUMENT 冷却时间只能指定一种形式"
    );
    ensure!(
        state.is_some() || has_enabled || has_until || has_seconds,
        "INVALID_ARGUMENT 须提供要修改的状态"
    );
    ensure!(
        state != Some("cooldown") || has_until || has_seconds,
        "INVALID_ARGUMENT 须提供冷却结束时间"
    );
    let explicit_enable = state == Some("enabled") && !has_until && !has_seconds;
    let may_close = state == Some("disabled") || has_enabled || has_until || has_seconds;
    let assignment_lane = may_close.then(|| app.try_assignment_lane()).flatten();
    app.write(|tx| {
        let mut account = account(tx, id)?;
        let time = now();
        let was_open = caps::schedule_open(&account, time);
        let previous_until = account["cooldown_until"].as_u64().unwrap_or_default();
        if let Some(state @ ("enabled" | "disabled")) = state {
            let enabled = state == "enabled";
            ensure!(
                !has_enabled || flag(args, "enabled", enabled)? == enabled,
                "INVALID_ARGUMENT 启用状态冲突"
            );
            account["enabled"] = json!(enabled);
        } else if has_enabled {
            account["enabled"] = json!(flag(args, "enabled", false)?);
        }
        let requested_until = if explicit_enable {
            Some(0)
        } else if has_until || has_seconds {
            let until = if has_until {
                uint(args, "cooldown_until", 0, 0, u64::MAX)?
            } else {
                let seconds = uint(args, "cooldown_seconds", 0, 0, 7 * 24 * 3_600)?;
                if seconds == 0 {
                    0
                } else {
                    time.saturating_add(seconds * 1_000)
                }
            };
            ensure!(
                state != Some("cooldown") || until > time,
                "INVALID_ARGUMENT 冷却结束时间须晚于当前时间"
            );
            Some(until)
        } else {
            None
        };
        let cooldown_cleared = requested_until.is_some_and(|until| {
            until <= time
                && ((previous_until != 0 && previous_until != until)
                    || !account["cooldown_reason"].is_null())
        });
        let mut cooldown_transition = explicit_enable && cooldown_cleared;
        if let Some(until) = requested_until {
            account["cooldown_until"] = json!(until);
            if explicit_enable || until != previous_until || cooldown_cleared {
                cooldown_transition |= (previous_until <= time && until > time)
                    || (previous_until != 0 && until <= time);
                crate::lifecycle::reset_unclaimed(&mut account, time);
                if let Some(fields) = account.as_object_mut() {
                    fields.remove("cooldown_reason");
                }
            }
        }
        if (explicit_enable || cooldown_cleared) && account["provider"] == "dot" {
            crate::lifecycle::reset_stalled(tx, id, time)?;
        }
        if cooldown_transition || (!was_open && caps::schedule_open(&account, time)) {
            caps::reset_stride(&mut account);
        }
        tx.put(&format!("acct:{id}"), &account)?;
        if assignment_lane.is_some() && super::reroute::account_closed(&account, time) {
            super::reroute::redistribute_slot(app, tx, id)?;
        }
        Ok(json!({
            "ok": true, "principal_id": id, "enabled": account["enabled"],
            "cooldown_until": account["cooldown_until"], "cooldown_cleared": cooldown_cleared,
        }))
    })
}

fn pair_runner(app: &App, args: &Value) -> Result<Value> {
    let id = required_id(args, "runner_id")?;
    let role = text(args, "machine_role")?;
    ensure!(
        matches!(role, "training" | "dev_fallback"),
        "INVALID_ARGUMENT machine_role 不支持"
    );
    let slots = args["slots"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT slots 须为数组"))?;
    ensure!(
        (1..=20).contains(&slots.len()),
        "INVALID_ARGUMENT slots 须包含 1 至 20 个槽位"
    );
    let mut unique = BTreeSet::new();
    for slot in slots {
        let slot = slot
            .as_str()
            .filter(|slot| ident(slot))
            .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT slots 存在不合法标识"))?;
        ensure!(unique.insert(slot), "INVALID_ARGUMENT slots 含重复槽位");
    }
    let slots = unique.into_iter().collect::<Vec<_>>();
    let rotate = flag(args, "rotate", false)?;
    app.write(|tx| {
        for slot in &slots {
            let account = account(tx, slot)?;
            ensure!(account["provider"] == "gemini_web", "SLOT_NOT_GEMINI 此槽位不能绑定网页执行器");
        }
        let key = format!("device:{id}");
        if let Some(previous) = tx.get(&key)? {
            ensure!(rotate, "RUNNER_ALREADY_PAIRED 已有配对；轮换须显式确认");
            ensure!(previous["machine_role"] == role && previous["slots"] == json!(slots),
                "RUNNER_BINDING_CONFLICT 令牌轮换不能顺带改变原绑定");
            for task in tx.active_tasks()? {
                ensure!(!active(&task) || task["runner_id"] != id,
                    "RUNNER_BUSY 执行器仍有归属任务，须排空后轮换");
            }
        }
        let raw = token();
        tx.put(&key, &json!({ "hash": sha(&raw), "slots": slots, "machine_role": role, "enabled": true }))?;
        Ok(json!({ "ok": true, "runner_id": id, "runner_token": raw, "slots": slots, "machine_role": role }))
    })
}

fn set_ingress(app: &App, args: &Value) -> Result<Value> {
    let urls = args
        .get("logical_ingress_urls")
        .or_else(|| args.get("urls"))
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT logical_ingress_urls 须为数组"))?;
    ensure!(
        urls.len() <= pool::INGRESS_MAX,
        "INVALID_ARGUMENT 逻辑入口数量超出范围"
    );
    let mut unique = BTreeSet::new();
    let mut ready = Vec::new();
    for entry in urls {
        let url = entry.as_str().and_then(pool::ingress_url).ok_or_else(|| {
            anyhow::anyhow!("INVALID_INGRESS 逻辑入口须为无凭据、无路径的 HTTPS 域名入口")
        })?;
        let url = url.as_str().trim_end_matches('/').to_owned();
        ensure!(unique.insert(url.clone()), "INVALID_ARGUMENT 逻辑入口重复");
        ready.push(url);
    }
    app.write(|tx| {
        tx.put("config:ingress", &json!(ready))?;
        Ok(json!({ "ok": true, "ingress_count": ready.len() }))
    })
}

async fn probe_health(app: &App) -> Result<Value> {
    let worker = app.clone();
    let urls =
        tokio::task::spawn_blocking(move || worker.read(|tx| pool::ingress_urls(&worker, tx)))
            .await??;
    let mut results = tokio::task::JoinSet::new();
    for url in urls {
        let worker = app.clone();
        results.spawn(async move {
            let started = tokio::time::Instant::now();
            let healthy = crate::events::probe(&worker, &url).await.ok();
            (url, json!({ "healthy": healthy, "checked_at": now(), "latency_ms": started.elapsed().as_millis() as u64 }))
        });
    }
    let mut records = Vec::new();
    while let Some(result) = results.join_next().await {
        records.push(result.map_err(|_| anyhow::anyhow!("INGRESS_PROBE_FAILED 入口探测中断"))?);
    }
    let worker = app.clone();
    tokio::task::spawn_blocking(move || {
        worker.write(|tx| {
            let configured = pool::ingress_urls(&worker, tx)?;
            for (url, record) in &records {
                if configured.contains(url) {
                    tx.put(&pool::ingress_key(url), record)?;
                }
            }
            let snapshot = pool::Pool::load(&worker, tx)?;
            let runners = snapshot
                .runners_view()
                .into_iter()
                .take(8)
                .collect::<Vec<_>>();
            Ok(json!({ "ok": true, "ingress": snapshot.health_view(), "runners": runners }))
        })
    })
    .await?
}
