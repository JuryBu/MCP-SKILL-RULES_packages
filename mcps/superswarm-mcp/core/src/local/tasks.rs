use super::pool::{DOT_EFFORTS, GEMINI_MODELS, GEMINI_MODES, Pool, valid_model_query};
use super::{
    MAX_BATCH, excerpt, flag, idempotency, optional_id, optional_text, remember, replay,
    required_id, revise, size, task, task_ids, uint,
};
use crate::{App, Tx, active, ident, now, phase, text, uid};
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const MAX_PROMPT_BYTES: usize = 48 * 1024;
const MAX_STEER_BYTES: usize = 256 * 1024;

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
    if let Some(globs) = policy.get("allowed_globs").filter(|globs| !globs.is_null()) {
        let globs = globs
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT allowed_globs 必须为数组"))?;
        ensure!(
            !globs.is_empty() && globs.len() <= 64,
            "INVALID_ARGUMENT allowed_globs 须包含 1 至 64 个模式"
        );
        for item in globs {
            let glob = item
                .as_str()
                .filter(|value| !value.is_empty() && value.len() <= 256);
            ensure!(
                glob.is_some_and(|value| globset::Glob::new(value).is_ok()),
                "INVALID_ARGUMENT allowed_globs 含无效模式"
            );
        }
        result["allowed_globs"] = json!(globs);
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

struct SpawnRequest<'arg> {
    provider: &'arg str,
    model: &'arg str,
    effort: Option<&'arg str>,
    mode: Option<&'arg str>,
    units: u64,
    prompt: &'arg str,
    name: Option<&'arg str>,
    instructions: Option<&'arg str>,
    workspace: Value,
    notify: Value,
    iteration: Value,
}

impl<'arg> SpawnRequest<'arg> {
    fn parse(args: &'arg Value, config: &'arg Value) -> Result<Self> {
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
            optional_text(&config["gemini_defaults"], "model", 80)?.unwrap_or("4_carbon")
        } else {
            provider = "dot";
            text(&config["dot_defaults"], "model")?
        };
        ensure!(
            valid_model_query(model),
            "INVALID_ARGUMENT model 格式不合法"
        );
        let effort = optional_text(args, "effort", 16)?;
        if provider == "gemini_web" && effort.is_some() {
            bail!("EFFORT_UNSUPPORTED_FOR_PROVIDER Gemini 网页端不支持独立思考档位");
        }
        ensure!(
            effort.is_none_or(|effort| DOT_EFFORTS.contains(&effort)),
            "INVALID_ARGUMENT effort 不支持"
        );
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
            units: uint(args, "subagent_count", 1, 1, 64)?,
            prompt,
            name,
            instructions: optional_text(args, "instructions", 32 * 1024)?,
            workspace: claimed_workspace,
            notify: notify(args)?,
            iteration: iteration(args)?,
        })
    }

    fn candidates(&self, pool: &Pool<'_>) -> Result<Vec<(&'static str, String)>> {
        let dot = pool.resolve("dot", self.model);
        let gemini = pool.resolve("gemini_web", self.model);
        let compact: String = self
            .model
            .to_ascii_lowercase()
            .chars()
            .filter(|character| character.is_ascii_alphanumeric())
            .collect();
        let explicit_gemini = GEMINI_MODELS.iter().any(|model| {
            let native = model.replace('_', "");
            native == compact || native.strip_prefix('4') == Some(compact.as_str())
        });
        let mut candidates = Vec::new();
        if self.provider == "gemini_web"
            || (self.provider == "auto" && (explicit_gemini || gemini.is_some()))
        {
            if self.effort.is_some()
                && (self.provider == "gemini_web" || explicit_gemini || dot.is_none())
            {
                bail!("EFFORT_UNSUPPORTED_FOR_PROVIDER Gemini 网页端不支持独立思考档位");
            }
            if (self.provider == "gemini_web" || explicit_gemini) && self.units > 1 {
                bail!("SUBAGENT_COUNT_UNSUPPORTED_FOR_PROVIDER Gemini 网页端不支持同号分组子代理");
            }
            if self.effort.is_none() && self.units == 1 {
                if let Some(model) = gemini {
                    candidates.push(("gemini_web", model));
                }
            }
        }
        if self.provider != "gemini_web"
            && !(self.provider == "auto" && explicit_gemini)
            && self.mode.is_none()
        {
            if let Some(model) = dot {
                candidates.push(("dot", model));
            }
        }
        ensure!(
            !candidates.is_empty(),
            "MODEL_UNAVAILABLE 动态目录中没有符合所选平台和选项的模型"
        );
        Ok(candidates)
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
        gemini_defaults: &Value,
    ) -> Result<Value> {
        let provider = text(account, "provider")?;
        let effort = match (self.effort, provider) {
            (None, "dot") => pool.default_effort(model)?,
            (explicit, _) => explicit,
        };
        let slot = required_id(account, "principal_id")?;
        let queue = text(account, "queue")?;
        let id = uid("task_");
        let mode = match (provider, self.mode) {
            ("gemini_web", Some(mode)) => Some(mode),
            ("gemini_web", None) => {
                let mode = optional_text(gemini_defaults, "mode", 16)?.unwrap_or("task");
                ensure!(
                    GEMINI_MODES.contains(&mode),
                    "INVALID_ARGUMENT gemini_defaults.mode 不支持"
                );
                Some(mode)
            }
            _ => None,
        };
        Ok(json!({
            "id": id, "task_id": id, "provider": provider, "slot_id": slot, "queue": queue,
            "name": name, "model": model, "mode": mode, "effort": effort,
            "prompt": self.prompt, "instructions": self.instructions,
            "requested_runtime": { "provider": provider, "model": model, "mode": mode,
                "effort": effort, "subagent_count": self.units },
            "verified_runtime": null, "subagent_count": self.units, "created_at": now(),
            "revision": 1, "internal_phase": "queued", "status": "queued",
            "lease_generation": 0, "message_seq": 0, "workspace": self.workspace,
            "inbox_manifest": [], "manifest": [], "steers": [], "notify_caller": self.notify,
            "iteration": self.iteration, "claimed_at": null, "completed_at": null, "result_id": null,
        }))
    }
}

fn receipt(task: &Value) -> Value {
    json!({
        "task_id": task["id"], "provider": task["provider"], "status": task["status"],
        "name": excerpt(task["name"].as_str().unwrap_or_default(), 40, false),
    })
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
            let mut pending = Vec::new();
            for (index, request) in &requests {
                let candidates = request.candidates(&pool)?;
                let fitting = pool.fitting_slots(&candidates, request.units);
                pending.push((
                    *index,
                    request,
                    candidates,
                    request.choose_name(tx)?,
                    fitting,
                ));
            }
            let mut chosen = Vec::new();
            pending.sort_by_key(|(index, request, _, _, fitting)| {
                (*fitting, std::cmp::Reverse(request.units), *index)
            });
            for (index, request, candidates, name, _) in pending {
                let account = pool.choose(&candidates, request.units)?;
                let provider = text(&account, "provider")?;
                let model = candidates
                    .iter()
                    .find(|(choice, _)| *choice == provider)
                    .map(|(_, model)| model.as_str())
                    .ok_or_else(|| anyhow::anyhow!("MODEL_UNAVAILABLE 所选槽位没有对应模型"))?;
                let task =
                    request.create(name, &account, model, &pool, &app.config["gemini_defaults"])?;
                pool.record(&task);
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
                    "total_bytes": entry["total_bytes"],
                    "download_path": format!("/runner/v1/tasks/{task_id}/attachments/{file}"),
                }),
            )
        })
        .collect()
}

pub(super) fn send(app: &App, args: &Value) -> Result<Value> {
    let id = required_id(args, "task_id")?;
    let prompt = optional_text(args, "message", MAX_PROMPT_BYTES)?
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT message 不能为空"))?;
    validate_list(args, "attachments")?;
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
        if task["provider"] == "gemini_web" {
            ensure!(
                phase(&task) == "claimed_by_model",
                "TASK_NOT_RUNNING Gemini 须先完成首轮认领"
            );
            crate::runner::check_follow_up(tx, &task)?;
        }
        ensure!(
            size(&task["steers"]).saturating_add(prompt.len()) < MAX_STEER_BYTES
                && task["steers"].as_array().map_or(0, Vec::len) < 128,
            "STEER_LIMIT 已达到该任务的续聊容量"
        );
        let sequence = task["message_seq"]
            .as_u64()
            .unwrap_or_default()
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("STEER_LIMIT 续聊序号已达上限"))?;
        let previous = task["inbox_manifest"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| entry["file_id"].as_str().map(str::to_owned))
            .collect::<BTreeSet<_>>();
        let ingest = json!({ "attachments": args["attachments"] });
        crate::workspace::ingest(app, tx, &mut task, &ingest)?;
        let attachments = fallback_attachments(&task, &previous, id);
        let operation = uid("steer_");
        let steer = json!({ "op_id": operation, "message_seq": sequence, "prompt": prompt,
            "fallback_attachments": attachments });
        ensure!(
            size(&task["steers"]).saturating_add(size(&steer)) <= MAX_STEER_BYTES,
            "STEER_LIMIT 已达到该任务的续聊容量"
        );
        task["message_seq"] = json!(sequence);
        if task["steers"].is_null() {
            task["steers"] = json!([]);
        }
        task["steers"]
            .as_array_mut()
            .ok_or_else(|| anyhow::anyhow!("INVALID_TASK_STATE 续聊账本不合法"))?
            .push(steer);
        revise(&mut task)?;
        tx.save_task(&task)?;
        let response =
            json!({ "ok": true, "task_id": id, "message_seq": sequence, "op_id": operation });
        remember(tx, key.as_ref(), &response)?;
        Ok(response)
    })
}

pub(super) fn release(app: &App, args: &Value) -> Result<Value> {
    let ids = task_ids(args, "task_ids")?;
    let cancel_running = flag(args, "cancel_running", false)?;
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
