use super::pool::{GEMINI_MODES, Pool, valid_model_query, validate_dot_effort};
use super::{
    MAX_BATCH, excerpt, flag, idempotency, optional_id, optional_text, remember, replay,
    required_id, revise, size, task, task_ids, uint,
};
use crate::ledger::ASSIGNMENT_COUNTER;
use crate::lifecycle::{GEMINI_MAX_SUBAGENTS, GeminiParallelism};
use crate::{App, Tx, active, gemini, ident, now, phase, text, uid};
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const MAX_PROMPT_BYTES: usize = 48 * 1024;
const MAX_STEER_BYTES: usize = 256 * 1024;

#[cfg(test)]
mod tests;

fn validate_list(args: &Value, key: &str) -> Result<()> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::Array(items)) if items.len() <= 64 => Ok(()),
        _ => bail!("INVALID_ARGUMENT {key} 须为不超过 64 项的数组"),
    }
}

fn workspace(args: &Value) -> Result<Value> {
    let policy = &args["workspace"];
    if policy.is_null() {
        return Ok(Value::Null);
    }
    ensure!(policy.is_object(), "INVALID_ARGUMENT workspace 必须是对象");
    let root = optional_text(policy, "root_path", 4_096)?
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT workspace.root_path 不能为空"))?;
    ensure!(
        std::path::Path::new(root).is_absolute(),
        "WORKSPACE_OUT_OF_BOUNDS 工作区须为绝对路径"
    );
    let access = text(policy, "access")?;
    ensure!(
        matches!(access, "ro" | "rw"),
        "INVALID_ARGUMENT workspace.access 须为 ro 或 rw"
    );
    let mut result = json!({ "root_path": root, "access": access });
    for (field, error_field) in [
        ("allowed_globs", "allowed_globs"),
        ("read_globs", "workspace read_globs"),
        ("write_globs", "workspace write_globs"),
    ] {
        let Some(globs) = policy.get(field) else {
            continue;
        };
        if field == "allowed_globs" && globs.is_null() {
            continue;
        }
        let globs = globs
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT {error_field} 必须为数组"))?;
        ensure!(
            !globs.is_empty() && globs.len() <= 64,
            "INVALID_ARGUMENT {error_field} 须包含 1 至 64 个模式"
        );
        for item in globs {
            let glob = item
                .as_str()
                .filter(|value| !value.is_empty() && value.len() <= 256);
            ensure!(
                glob.is_some_and(|value| {
                    globset::GlobBuilder::new(value)
                        .literal_separator(true)
                        .backslash_escape(false)
                        .build()
                        .is_ok()
                }),
                "INVALID_ARGUMENT {error_field} 含无效模式"
            );
        }
        result[field] = json!(globs);
    }
    Ok(result)
}

fn notify(args: &Value) -> Result<Value> {
    let target = &args["notify_caller"];
    if target.is_null() {
        return Ok(Value::Null);
    }
    ensure!(
        crate::notice::valid_target(target),
        "INVALID_ARGUMENT notify_caller 地址不合法"
    );
    Ok(target.clone())
}

fn iteration(args: &Value) -> Result<Value> {
    let selection = &args["iteration"];
    if selection.is_null() {
        return Ok(Value::Null);
    }
    ensure!(
        selection.is_object(),
        "INVALID_ARGUMENT iteration 必须为对象"
    );
    let round = selection["round_index"]
        .as_u64()
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT iteration.round_index 须为非负整数"))?;
    Ok(json!({
        "group_id": required_id(selection, "group_id")?,
        "round_index": round,
        "baseline_artifact_id": optional_id(selection, "baseline_artifact_id")?,
        "stop_condition": optional_text(selection, "stop_condition", 2_048)?,
        "mark_as_best_criteria": optional_text(selection, "mark_as_best_criteria", 2_048)?,
    }))
}

fn merge_workers(args: &Value) -> Result<Vec<Value>> {
    let Some(workers) = args.get("workers").filter(|workers| !workers.is_null()) else {
        return Ok(vec![args.clone()]);
    };
    let workers = workers
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT workers 必须为数组"))?;
    ensure!(
        (1..=MAX_BATCH).contains(&workers.len()),
        "INVALID_ARGUMENT workers 须包含 1 至 {MAX_BATCH} 项"
    );
    let mut defaults = args.as_object().cloned().unwrap_or_default();
    for key in ["idempotency_key", "workers"] {
        defaults.remove(key);
    }
    workers
        .iter()
        .map(|worker| {
            let fields = worker
                .as_object()
                .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT workers 中每项必须为对象"))?;
            ensure!(
                !fields.contains_key("workers"),
                "INVALID_ARGUMENT workers 不可嵌套"
            );
            let mut merged = defaults.clone();
            merged.extend(fields.clone());
            Ok(Value::Object(merged))
        })
        .collect()
}

fn optional_limit(args: &Value, key: &str, min: u64, max: u64) -> Result<Option<u64>> {
    if args[key].is_null() {
        return Ok(None);
    }
    uint(args, key, min, min, max).map(Some)
}

struct SpawnRequest<'arg> {
    provider: &'arg str,
    model: &'arg str,
    effort: Option<&'arg str>,
    mode: Option<&'arg str>,
    requested_count: Option<u64>,
    lease_ttl_sec: Option<u64>,
    soft_deadline_minutes: Option<u64>,
    prompt: &'arg str,
    name: Option<&'arg str>,
    instructions: Option<&'arg str>,
    workspace: Value,
    notify: Value,
    iteration: Value,
}

struct SpawnCandidates<'config> {
    models: Vec<(&'static str, String)>,
    gemini_mode: Option<&'config str>,
}

impl<'arg> SpawnRequest<'arg> {
    fn parse(args: &'arg Value, config: &'arg Value) -> Result<Self> {
        ensure!(
            ![
                "purpose",
                "sample_id",
                "sample_group_id",
                "sample_kind",
                "sample_role",
                "sample_order"
            ]
            .iter()
            .any(|key| args.get(*key).is_some()),
            "INVALID_ARGUMENT 采样字段仅限本机管理口"
        );
        let mut provider = optional_text(args, "provider", 16)?.unwrap_or("auto");
        ensure!(
            matches!(provider, "auto" | "dot" | "gemini_web"),
            "INVALID_ARGUMENT provider 不支持"
        );
        let mode = optional_text(args, "mode", 16)?;
        if provider == "dot" && mode.is_some() {
            bail!("MODE_UNSUPPORTED_FOR_PROVIDER dot 不接受网页对话模式");
        }
        let model = if !args["model"].is_null() {
            text(args, "model")?
        } else if provider == "gemini_web" || mode.is_some() {
            provider = "gemini_web";
            optional_text(&config["gemini_defaults"], "model", 80)?.unwrap_or("carbon")
        } else {
            provider = "dot";
            text(&config["dot_defaults"], "model")?
        };
        ensure!(
            valid_model_query(model),
            "INVALID_ARGUMENT model 格式不合法"
        );
        ensure!(
            !gemini::retired(model),
            "MODEL_UNAVAILABLE {}",
            gemini::RETIRED_HINT
        );
        let effort = optional_text(args, "effort", 16)?;
        if mode.is_some_and(|value| value.trim().eq_ignore_ascii_case("chat")) {
            bail!(
                "MODE_UNSUPPORTED_FOR_PROVIDER mode=\"chat\" 已全面下线，Gemini 业务派单仅支持 mode=\"task\"（不传 effort）"
            );
        }
        ensure!(
            mode.is_none_or(|mode| GEMINI_MODES.contains(&mode)),
            "INVALID_ARGUMENT mode 不支持"
        );
        let prompt = optional_text(args, "prompt", MAX_PROMPT_BYTES)?
            .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT prompt 不能为空"))?;
        let name = optional_text(args, "name", 72)?;
        ensure!(
            name.is_none_or(|name| !name.chars().any(char::is_control)),
            "INVALID_ARGUMENT name 不可含控制字符"
        );
        let claimed_workspace = workspace(args)?;
        validate_list(args, "attachments")?;
        validate_list(args, "attach_artifacts_from_tasks")?;
        Ok(Self {
            provider,
            model,
            effort,
            mode,
            requested_count: optional_limit(args, "subagent_count", 1, 64)?,
            lease_ttl_sec: optional_limit(args, "lease_ttl_sec", 300, 7200)?,
            soft_deadline_minutes: optional_limit(args, "soft_deadline_minutes", 5, 120)?,
            prompt,
            name,
            instructions: optional_text(args, "instructions", 32 * 1024)?,
            workspace: claimed_workspace,
            notify: notify(args)?,
            iteration: iteration(args)?,
        })
    }

    fn count(&self) -> u64 {
        self.requested_count.unwrap_or(1)
    }

    fn seat_units(&self, candidates: &SpawnCandidates<'_>) -> u64 {
        if candidates
            .models
            .iter()
            .any(|(provider, _)| *provider == "dot")
        {
            self.count()
        } else {
            1
        }
    }

    fn effective_gemini_mode<'config>(
        &'config self,
        defaults: &'config Value,
    ) -> Result<&'config str> {
        let mode = match self.mode {
            Some(mode) => mode,
            None => optional_text(defaults, "mode", 16)?.unwrap_or("task"),
        };
        if mode.trim().eq_ignore_ascii_case("chat") {
            bail!(
                "MODE_UNSUPPORTED_FOR_PROVIDER gemini_defaults.mode=\"chat\" 已全面下线，仅支持 task"
            );
        }
        ensure!(
            GEMINI_MODES.contains(&mode),
            "INVALID_ARGUMENT gemini_defaults.mode 不支持"
        );
        Ok(mode)
    }

    fn candidates<'config>(
        &'config self,
        pool: &Pool<'_>,
        gemini_defaults: &'config Value,
    ) -> Result<SpawnCandidates<'config>> {
        let (explicit_gemini, gemini) = if self.provider == "dot" {
            (false, None)
        } else {
            pool.gemini_choice(self.model)?
        };
        let dot = pool.resolve("dot", self.model);
        let shared_alias = explicit_gemini
            && gemini::resolve(self.model).is_none()
            && dot
                .as_ref()
                .is_some_and(|name| pool.catalog("dot").contains(name));
        let requires_gemini = self.provider == "gemini_web"
            || (self.provider == "auto"
                && (self.mode.is_some() || (explicit_gemini && !shared_alias)));
        let gemini_mode = if requires_gemini {
            let mode = self.effective_gemini_mode(gemini_defaults)?;
            ensure!(
                self.effort.is_none(),
                "EFFORT_UNSUPPORTED_FOR_PROVIDER Gemini 仅支持 task 模式，不支持传 effort"
            );
            ensure!(
                self.count() <= GEMINI_MAX_SUBAGENTS,
                "SUBAGENT_COUNT_UNSUPPORTED_FOR_PROVIDER subagent_count 在 Gemini task 不得超过 {GEMINI_MAX_SUBAGENTS}"
            );
            Some(mode)
        } else if shared_alias && self.effort.is_none() && self.count() == 1 {
            self.effective_gemini_mode(gemini_defaults).ok()
        } else {
            None
        };
        let mut models = Vec::new();
        if let (Some(model), Some(_)) = (gemini, gemini_mode) {
            models.push(("gemini_web", model));
        }
        if !requires_gemini {
            if let Some(model) = dot {
                if let Some(effort) = self.effort {
                    validate_dot_effort(&model, effort)?;
                } else if models.is_empty() {
                    pool.default_effort(&model)?;
                }
                models.push(("dot", model));
            }
        }
        ensure!(
            !models.is_empty(),
            "MODEL_UNAVAILABLE 动态目录中没有符合所选平台和选项的模型"
        );
        Ok(SpawnCandidates {
            models,
            gemini_mode,
        })
    }

    fn choose_name(&self, tx: &mut Tx<'_>) -> Result<String> {
        Ok(match self.name {
            Some(name) => name.to_owned(),
            None => {
                let previous = tx
                    .get("counter:local_task_name")?
                    .and_then(|count| count.as_u64())
                    .unwrap_or_default();
                let next = previous
                    .checked_add(1)
                    .ok_or_else(|| anyhow::anyhow!("LEDGER_FULL 自动任务名已达上限"))?;
                tx.put("counter:local_task_name", &json!(next))?;
                format!("swarm-{next}")
            }
        })
    }

    fn create(
        &self,
        name: String,
        account: &Value,
        model: &str,
        pool: &Pool<'_>,
        gemini_mode: Option<&str>,
    ) -> Result<Value> {
        let provider = text(account, "provider")?;
        let effort = match (self.effort, provider) {
            (None, "dot") => pool.default_effort(model)?,
            (explicit, _) => explicit,
        };
        let slot = required_id(account, "principal_id")?;
        let queue = text(account, "queue")?;
        let id = uid("task_");
        let mode = if provider == "gemini_web" {
            gemini_mode
        } else {
            None
        };
        let count = self.count();
        let mut task = json!({
            "id": id, "task_id": id, "provider": provider, "slot_id": slot, "queue": queue,
            "name": name, "model": model, "mode": mode, "effort": effort,
            "prompt": self.prompt, "instructions": self.instructions,
            "lease_ttl_sec": self.lease_ttl_sec, "soft_deadline_minutes": self.soft_deadline_minutes,
            "requested_runtime": { "provider": provider, "model": model, "mode": mode,
                "effort": effort, "subagent_count": count },
            "verified_runtime": null, "subagent_count": count, "created_at": now(),
            "revision": 1, "internal_phase": "queued", "status": "queued",
            "lease_generation": 0, "message_seq": 0, "workspace": self.workspace,
            "inbox_manifest": [], "manifest": [], "steers": [], "notify_caller": self.notify,
            "iteration": self.iteration, "claimed_at": null, "completed_at": null, "result_id": null,
        });
        if mode == Some("task") {
            task["gemini_parallelism"] = self
                .requested_count
                .map_or(GeminiParallelism::Auto, GeminiParallelism::Hint)
                .as_json();
        }
        Ok(task)
    }
}

pub(crate) fn sample_slot(
    app: &App,
    tx: &Tx<'_>,
    provider: &str,
    requested: &str,
    slot: Option<&str>,
    effort: Option<&str>,
    duration_sec: u64,
) -> Result<(Value, String)> {
    Pool::load(app, tx)?.sample_account(tx, provider, requested, slot, effort, duration_sec)
}

pub(crate) fn sample_task(
    app: &App,
    tx: &Tx<'_>,
    account: &Value,
    model: &str,
    effort: Option<&str>,
) -> Result<Value> {
    let request = json!({
        "provider":"dot", "model":model, "prompt":"PROBE", "subagent_count":1, "effort":effort
    });
    let parsed = SpawnRequest::parse(&request, &app.config)?;
    parsed.create(
        "speed_sample".to_owned(),
        account,
        model,
        &Pool::load(app, tx)?,
        None,
    )
}

fn image_extension(extension: &str) -> bool {
    let mut suffix = String::new();
    let mut letters = extension.chars();
    while let Some(letter) = letters.next() {
        if letter == '[' {
            let Some((class, rest)) = letters.as_str().split_once(']') else {
                return false;
            };
            let Some(first) = class.chars().next() else {
                return false;
            };
            if !class.chars().all(|ch| ch.eq_ignore_ascii_case(&first)) {
                return false;
            }
            suffix.push(first.to_ascii_lowercase());
            letters = rest.chars();
        } else {
            suffix.push(letter.to_ascii_lowercase());
        }
    }
    matches!(suffix.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif")
}

fn image_glob(pattern: &str) -> bool {
    if let Some((prefix, choices)) = pattern
        .strip_suffix('}')
        .and_then(|head| head.rsplit_once('{'))
    {
        return choices.split(',').any(|choice| {
            (prefix.ends_with('.') && image_extension(choice))
                || choice
                    .rsplit_once('.')
                    .is_some_and(|(_, ext)| image_extension(ext))
        });
    }
    pattern
        .rsplit_once('.')
        .is_some_and(|(_, ext)| image_extension(ext))
}

fn image_warning(task: &Value) -> Option<&'static str> {
    if task["provider"] != "gemini_web" {
        return None;
    }
    let count = task["inbox_manifest"].as_array().map_or(0, Vec::len);
    if count > 10 {
        return Some("Gemini 附件超过 10 个可能丢件，请拆单或拼图至 10 个以内。");
    }
    if count != 0 {
        return None;
    }
    let workspace = &task["workspace"];
    let patterns = workspace
        .get("read_globs")
        .or_else(|| workspace.get("allowed_globs"))?
        .as_array()?;
    patterns
        .iter()
        .filter_map(Value::as_str)
        .any(image_glob)
        .then_some("Gemini 的 workspace_read_image 可能丢图，请用 attachments 传图或改派 dot。")
}

fn receipt(task: &Value) -> Value {
    let mut name = excerpt(task["name"].as_str().unwrap_or_default(), 40, false);
    let mut receipt = json!({
        "task_id": task["id"], "provider": task["provider"], "status": task["status"],
        "name": name,
    });
    if let Some(warning) = image_warning(task) {
        receipt["warnings"] = json!([warning]);
        while size(&receipt["name"]) > 42 && !name.is_empty() {
            name = excerpt(name, name.len() / 2, false);
            receipt["name"] = json!(name);
        }
    }
    receipt
}

pub(super) fn spawn(app: &App, args: &Value) -> Result<Value> {
    let merged = merge_workers(args)?;
    let whole_key = idempotency(args, "spawn")?;
    let batch = args["workers"].is_array();
    let keys = merged
        .iter()
        .map(|worker| {
            if batch {
                idempotency(worker, "spawn_worker")
            } else {
                Ok(None)
            }
        })
        .collect::<Result<Vec<_>>>()?;
    let mut unique = BTreeSet::new();
    for (key, _) in keys.iter().flatten() {
        ensure!(
            unique.insert(key),
            "INVALID_ARGUMENT 批次中存在重复的工位幂等键"
        );
    }
    app.file_write(None, |tx| {
        if let Some(response) = replay(tx, whole_key.as_ref())? {
            return Ok(response);
        }
        let mut receipts = vec![Value::Null; merged.len()];
        let mut requests = Vec::new();
        for (index, worker) in merged.iter().enumerate() {
            if let Some(response) = replay(tx, keys[index].as_ref())? {
                receipts[index] = response;
            } else {
                requests.push((index, SpawnRequest::parse(worker, &app.config)?));
            }
        }
        if !requests.is_empty() {
            let mut pool = Pool::load(app, tx)?;
            pool.restrict_routes(tx, false);
            let mut pending = Vec::new();
            for (index, request) in &requests {
                let candidates = request.candidates(&pool, &app.config["gemini_defaults"])?;
                let seats = request.seat_units(&candidates);
                let fitting = pool.fitting_slots(&candidates.models, seats, request.effort);
                pending.push((
                    *index,
                    request,
                    candidates,
                    request.choose_name(tx)?,
                    fitting,
                    seats,
                ));
            }
            let mut chosen = Vec::new();
            let mut assigned_seq = tx
                .get(ASSIGNMENT_COUNTER)?
                .and_then(|value| value.as_u64())
                .unwrap_or_default();
            pending.sort_by_key(|(index, _, _, _, fitting, seats)| {
                (*fitting, std::cmp::Reverse(*seats), *index)
            });
            for (index, request, candidates, name, _, seats) in pending {
                let (account, cohort) =
                    pool.choose_for_spawn(&candidates.models, seats, request.effort)?;
                let provider = text(&account, "provider")?;
                let model = candidates
                    .models
                    .iter()
                    .find(|(choice, _)| *choice == provider)
                    .map(|(_, model)| model.as_str())
                    .ok_or_else(|| anyhow::anyhow!("MODEL_UNAVAILABLE 所选槽位没有对应模型"))?;
                let mut task =
                    request.create(name, &account, model, &pool, candidates.gemini_mode)?;
                assigned_seq = assigned_seq
                    .checked_add(1)
                    .ok_or_else(|| anyhow::anyhow!("LEDGER_FULL 派单序号已达上限"))?;
                task["assigned_seq"] = json!(assigned_seq);
                pool.record_assignment(tx, &task, cohort)?;
                chosen.push((index, task));
            }
            chosen.sort_by_key(|(index, _)| *index);
            for (index, mut task) in chosen {
                crate::workspace::ingest(app, tx, &mut task, &merged[index])?;
                tx.save_task(&task)?;
                receipts[index] = receipt(&task);
                remember(tx, keys[index].as_ref(), &receipts[index])?;
            }
        }
        let mut response = json!({ "ok": true, "tasks": receipts });
        if !batch {
            response["task_id"] = response["tasks"][0]["task_id"].clone();
            if let Some(warnings) = response["tasks"][0].get("warnings").cloned() {
                response["warnings"] = warnings;
            }
        }
        remember(tx, whole_key.as_ref(), &response)?;
        Ok(response)
    })
}

fn fallback_attachments(task: &Value, previous: &BTreeSet<String>, task_id: &str) -> Vec<Value> {
    task["inbox_manifest"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let file = entry["file_id"].as_str().filter(|id| ident(id))?;
            if previous.contains(file) {
                return None;
            }
            Some(
                json!({ "file_id": file, "rel_path": entry["rel_path"], "sha256": entry["sha256"],
                    "mime_type": entry["mime_type"],
                    "total_bytes": entry["total_bytes"],
                    "download_path": format!("/runner/v1/tasks/{task_id}/attachments/{file}"),
                }),
            )
        })
        .collect()
}

fn delivery_route(tx: &Tx<'_>, task: &Value, mode: &str, at: u64) -> Result<&'static str> {
    ensure!(!crate::lifecycle::lease_elapsed(task, at), "LEASE_EXPIRED");
    if task["provider"] != "gemini_web" {
        ensure!(mode != "reopen_page", "INVALID_ARGUMENT delivery_mode");
        return Ok("pending_steers");
    }
    ensure!(
        phase(task) == "claimed_by_model",
        "TASK_NOT_RUNNING Gemini 须先完成首轮认领"
    );
    let recent = crate::lifecycle::last_activity_at(task)
        .is_none_or(|last| at.saturating_sub(last) <= 300_000);
    if mode == "steer_only" || (mode == "auto" && (recent || crate::runner::page_open(tx, task)?)) {
        return Ok("pending_steers");
    }
    crate::runner::check_follow_up(tx, task)?;
    Ok("follow_up")
}

#[test]
fn automatic_delivery_uses_the_latest_model_activity_to_the_millisecond() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut task = json!({
        "provider":"gemini_web","internal_phase":"claimed_by_model",
        "id":"time_test","slot_id":"time_slot","lease_generation":1,
        "claimed_at":100,"progress":{"at":500},"last_heartbeat_at":700
    });
    app.read(|tx| {
        assert_eq!(
            delivery_route(tx, &task, "auto", 300_700)?,
            "pending_steers"
        );
        assert_eq!(
            delivery_route(tx, &task, "steer_only", 300_701)?,
            "pending_steers"
        );
        assert!(delivery_route(tx, &task, "auto", 300_701).is_err());
        assert!(delivery_route(tx, &task, "reopen_page", 700).is_err());
        task["progress"]["at"] = json!(800);
        assert_eq!(
            delivery_route(tx, &task, "auto", 300_701)?,
            "pending_steers"
        );
        Ok(())
    })
}

pub(crate) fn append_steer(
    task: &mut Value,
    prompt: &str,
    attachments: Vec<Value>,
    route: &str,
    mode: &str,
) -> Result<Option<(u64, String)>> {
    let Some(sequence) = task["message_seq"]
        .as_u64()
        .unwrap_or_default()
        .checked_add(1)
    else {
        return Ok(None);
    };
    let operation = uid("steer_");
    let steer = json!({ "op_id": operation, "message_seq": sequence, "prompt": prompt,
        "fallback_attachments": attachments, "delivery_route": route, "delivery_mode": mode });
    if size(&task["steers"]).saturating_add(size(&steer)) > MAX_STEER_BYTES
        || task["steers"]
            .as_array()
            .is_some_and(|items| items.len() >= 128)
    {
        return Ok(None);
    }
    if task["steers"].is_null() {
        task["steers"] = json!([]);
    }
    task["steers"]
        .as_array_mut()
        .ok_or_else(|| anyhow::anyhow!("INVALID_TASK_STATE 续聊账本不合法"))?
        .push(steer);
    task["message_seq"] = json!(sequence);
    Ok(Some((sequence, operation)))
}

fn record_manual_follow_up(task: &mut Value, sequence: u64) {
    let report = &task["runner_approval"];
    let generation = &task["lease_generation"];
    if task["provider"] != "gemini_web"
        || task["mode"] != "task"
        || !generation.as_u64().is_some_and(|value| value != 0)
        || report["lease_generation"] != *generation
    {
        return;
    }
    let observed = match report["outcome"].as_str() {
        Some("finished_without_complete" | "platform_transient_error") => report["at"].as_u64(),
        Some("clear") if task["manual_follow_up"]["lease_generation"] == *generation => {
            task["manual_follow_up"]["observed_at"].as_u64()
        }
        _ => None,
    };
    let Some(observed) = observed else {
        return;
    };
    if crate::lifecycle::last_activity_at(task).is_some_and(|at| at > observed) {
        return;
    }
    task["manual_follow_up"] = json!({
        "lease_generation": generation, "message_seq": sequence, "observed_at": observed
    });
    if let Some(automatic) = task["last_auto_nudge_seq"]
        .as_u64()
        .filter(|auto| *auto < sequence)
        && task["runner_gates"][automatic.to_string().as_str()]["send_permitted_at"].is_null()
        && let Some(steer) = task["steers"].as_array_mut().and_then(|steers| {
            steers.iter_mut().find(|steer| {
                steer["message_seq"] == automatic
                    && steer["delivery_route"] == "follow_up"
                    && steer["delivery_mode"] == "auto"
            })
        })
    {
        steer["delivery_route"] = json!("nudge_withdrawn");
    }
}

pub(super) fn send(app: &App, args: &Value) -> Result<Value> {
    let id = required_id(args, "task_id")?;
    let prompt = optional_text(args, "message", MAX_PROMPT_BYTES)?
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT message 不能为空"))?;
    validate_list(args, "attachments")?;
    let mode = optional_text(args, "delivery_mode", 16)?.unwrap_or("auto");
    ensure!(
        matches!(mode, "auto" | "steer_only" | "reopen_page"),
        "INVALID_ARGUMENT delivery_mode"
    );
    let key = idempotency(args, "send")?;
    app.file_write(Some(id), |tx| {
        if let Some(response) = replay(tx, key.as_ref())? {
            return Ok(response);
        }
        let mut task = task(tx, id)?;
        if phase(&task) == "unknown_needs_reconcile" {
            bail!("UNKNOWN_NEEDS_RECONCILE 请先核实原消息发送结果");
        }
        ensure!(active(&task), "TASK_NOT_ACTIVE 任务已结束，不能追加消息");
        let at = now();
        let route = delivery_route(tx, &task, mode, at)?;
        let idle_sec = crate::lifecycle::idle_sec(&task, at);
        ensure!(
            size(&task["steers"]).saturating_add(prompt.len()) < MAX_STEER_BYTES
                && task["steers"].as_array().map_or(0, Vec::len) < 128,
            "STEER_LIMIT 已达到该任务的续聊容量"
        );
        let previous = task["inbox_manifest"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| entry["file_id"].as_str().map(str::to_owned))
            .collect::<BTreeSet<_>>();
        let ingest = json!({ "attachments": args["attachments"] });
        crate::workspace::ingest(app, tx, &mut task, &ingest)?;
        let attachments = fallback_attachments(&task, &previous, id);
        let (sequence, operation) = append_steer(&mut task, prompt, attachments, route, mode)?
            .ok_or_else(|| anyhow::anyhow!("STEER_LIMIT 已达到该任务的续聊容量"))?;
        if route == "follow_up" {
            record_manual_follow_up(&mut task, sequence);
        }
        revise(&mut task)?;
        tx.save_task(&task)?;
        let mut response = json!({
            "ok": true, "task_id": id, "message_seq": sequence, "op_id": operation,
            "delivery_route": route, "idle_sec": idle_sec
        });
        if task["provider"] == "dot" {
            response["queued_at_acceptance"] = json!(true);
            response["delivery_note"] = json!(
                "受理时已排队，尚未交付。等执行端下次心跳或上报进度时随回包提供；用 swarm_collect 查看最新确认情况。"
            );
        }
        remember(tx, key.as_ref(), &response)?;
        Ok(response)
    })
}

pub(super) fn release(app: &App, args: &Value) -> Result<Value> {
    let ids = task_ids(args, "task_ids")?;
    let cancel_running = flag(args, "cancel_running", false)?;
    let suppress = flag(args, "suppress_notification", true)?;
    let force = flag(args, "force_reconcile", false)?;
    let reason = optional_text(args, "reason", 1_024)?;
    app.write(|tx| {
        let mut tasks = Vec::new();
        for id in ids {
            let task = task(tx, id)?;
            match phase(&task) {
                "unknown_needs_reconcile" if !force => {
                    bail!("UNKNOWN_NEEDS_RECONCILE 核实原任务后才能强制释放待核名额");
                }
                "send_permitted_unclaimed" | "claimed_by_model" if !cancel_running => {
                    bail!("TASK_RUNNING 正在运行，须明确指定取消运行中任务");
                }
                _ => {}
            }
            tasks.push(task);
        }
        let mut results = Vec::new();
        for mut task in tasks {
            let changed = active(&task);
            if changed {
                let unknown = phase(&task) == "unknown_needs_reconcile";
                task["internal_phase"] = json!("cancelled");
                task["suppress_terminal_notice"] = json!(suppress);
                task["completed_at"] = json!(now());
                task["release_reason"] = json!(reason.unwrap_or(if unknown { "人工核实后释放" } else { "本地调用方取消" }));
                if unknown { task["reconciled_at"] = task["completed_at"].clone(); }
                revise(&mut task)?;
                tx.save_task(&task)?;
            }
            results.push(json!({
                "task_id": task["id"], "status": if changed { json!("cancelled") } else { task["status"].clone() },
                "released": changed,
            }));
        }
        Ok(json!({ "ok": true, "tasks": results }))
    })
}
