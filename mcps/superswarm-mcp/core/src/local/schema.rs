use super::{
    MAX_BATCH,
    pool::{DOT_EFFORTS, GEMINI_MODES},
};
use serde_json::{Value, json};

fn identifier() -> Value {
    json!({ "type": "string", "pattern": "^[A-Za-z0-9_-]{1,96}$" })
}

fn string(max: usize) -> Value {
    json!({ "type": "string", "minLength": 1, "maxLength": max })
}

fn boolean(default: bool) -> Value {
    json!({ "type": "boolean", "default": default })
}

fn integer(max: u64, default: u64) -> Value {
    json!({ "type": "integer", "minimum": 0, "maximum": max, "default": default })
}

fn list(items: Value, min: usize, max: usize) -> Value {
    json!({ "type": "array", "items": items, "minItems": min, "maxItems": max })
}

fn object(properties: Value, required: &[&str]) -> Value {
    let mut schema = json!({ "type": "object", "properties": properties });
    if !required.is_empty() {
        schema["required"] = json!(required);
    }
    schema
}

fn tool(name: &str, description: &str, input: Value, read_only: bool, destructive: bool) -> Value {
    json!({ "name": name, "description": description, "inputSchema": input,
        "annotations": { "readOnlyHint": read_only, "destructiveHint": destructive,
            "openWorldHint": !read_only, "idempotentHint": read_only },
    })
}

fn attachment() -> Value {
    json!({"anyOf":[string(4096),{"type":"object",
        "properties":{"path":{"type":"string"},"rel_path":{"type":"string"},"local_path":{"type":"string"},"alias":{"type":"string"}},
        "anyOf":[{"required":["path"]},{"required":["local_path"]}]}]})
}

fn worker() -> Value {
    json!({
        "name": string(72),
        "provider": { "type": "string", "enum": ["auto", "dot", "gemini_web"], "default": "auto" },
        "model": string(80),
        "effort": { "type": "string", "enum": DOT_EFFORTS },
        "mode": { "type": "string", "enum": GEMINI_MODES },
        "subagent_count": { "type": "integer", "minimum": 1, "maximum": 64, "default": 1 },
        "lease_ttl_sec": { "type": "integer", "minimum": 300, "maximum": 3600 },
        "soft_deadline_minutes": { "type": "integer", "minimum": 5, "maximum": 120 },
        "prompt": string(49152),
        "instructions": string(32768),
        "attachments": list(attachment(), 0, 64),
        "workspace": object(json!({
            "root_path": string(4096), "access": { "type": "string", "enum": ["ro", "rw"] },
            "allowed_globs": list(string(256), 1, 64),
        }), &["root_path", "access"]),
        "attach_artifacts_from_tasks": list(object(json!({
            "task_id": identifier(), "artifact_ids": list(identifier(), 1, 64),
        }), &["task_id"]), 0, 64),
        "iteration": object(json!({
            "group_id": identifier(), "round_index": { "type": "integer", "minimum": 0 },
            "baseline_artifact_id": identifier(), "stop_condition": string(2048), "mark_as_best_criteria": string(2048),
        }), &["group_id", "round_index"]),
        "notify_caller": object(json!({
            "machine_id": string(128), "host": string(64), "surface": string(64), "conversation_id": string(256),
        }), &["host", "conversation_id"]),
        "idempotency_key": string(160),
    })
}

fn manage() -> Value {
    object(
        json!({
            "action": { "type": "string", "enum": ["list_accounts", "add_account", "set_account_state",
                "set_account_scopes", "set_slot_caps", "issue_oauth_otp", "list_runners", "pair_runner", "set_ingress", "probe_health",
                "export_usage", "mark_iteration_best"] },
            "principal_id": identifier(), "queue": identifier(),
            "provider": { "type": "string", "enum": ["dot", "gemini_web"] },
            "enabled": { "type": "boolean" },
            "state": { "type": "string", "enum": ["enabled", "disabled", "cooldown"] },
            "scopes": list(json!({ "type": "string", "enum": ["read", "work", "subscribe"] }), 0, 3),
            "models": list(string(80), 0, 64),
            "static_token": { "type": "string", "minLength": 32, "maxLength": 512, "writeOnly": true },
            "soft_cap": { "type": "integer", "minimum": 0, "maximum": 64 },
            "hard_cap": { "type": "integer", "minimum": 0, "maximum": 64 },
            "cooldown_until": { "type": "integer", "minimum": 0, "description": "结束时间，Unix 毫秒。" },
            "cooldown_seconds": { "type": "integer", "minimum": 0, "maximum": 604800 },
            "runner_id": identifier(),
            "machine_role": { "type": "string", "enum": ["training", "dev_fallback"] },
            "slots": list(identifier(), 1, 20), "rotate": boolean(false),
            "logical_ingress_urls": list(json!({ "type": "string", "format": "uri" }), 0, 8),
            "iteration_group_id": identifier(), "task_id": identifier(),
            "artifact_id": identifier(), "reason": string(512),
            "cursor": integer(1000000, 0), "after": identifier(), "since": { "type": "integer", "minimum": 0 },
            "limit": { "type": "integer", "minimum": 1, "maximum": 32 },
        }),
        &["action"],
    )
}

pub(super) fn tools() -> Value {
    let mut spawn = worker();
    let mut batch_worker = spawn.clone();
    for field in [
        "workspace",
        "attach_artifacts_from_tasks",
        "iteration",
        "notify_caller",
    ] {
        batch_worker[field] = json!({ "$ref": format!("#/properties/{field}") });
    }
    spawn["workers"] = list(object(batch_worker, &[]), 1, MAX_BATCH);
    let mut spawn = object(spawn, &[]);
    spawn["anyOf"] = json!([{ "required": ["prompt"] }, { "required": ["workers"] }]);
    json!([
        tool(
            "pool_status",
            "查看模型、容量、三态计数与入口健康。",
            object(
                json!({ "include_usage": boolean(true), "include_slots": boolean(false) }),
                &[]
            ),
            true,
            false
        ),
        tool(
            "swarm_spawn",
            "单个或批量派发。Gemini 默认 4_carbon/task；只传 mode 选 Gemini。auto 均省用 dot_defaults。页满可排队。领单、续租未传 lease_seconds 时用 lease_ttl_sec，Gemini task 默认 1800 秒；soft_deadline_minutes 仅建议，不取消。",
            spawn,
            false,
            false
        ),
        tool(
            "swarm_send",
            "追加消息；网页续聊只交给原执行器。",
            object(
                json!({ "task_id": identifier(), "message": string(49152),
                    "attachments": list(attachment(), 0, 64), "idempotency_key": string(160),
                    "delivery_mode": { "type": "string", "enum": ["auto", "steer_only", "reopen_page"], "default": "auto",
                        "description": "仅用于已领单的 Gemini：auto 在原页未关或空闲≤300秒时随续租/进度回包，否则请求续聊；steer_only 只走回包；reopen_page 请求重开原页。返回 delivery_route 和 idle_sec。" },
                }),
                &["task_id", "message"]
            ),
            false,
            false
        ),
        tool(
            "swarm_collect",
            "查询任务或迭代组的进展、核验、产物和用量。Gemini 网页核验可补 verified_runtime，不覆盖模型自报。",
            object(
                json!({ "task_ids": list(identifier(), 1, MAX_BATCH), "iteration_group_id": identifier(),
                    "view": { "type": "string", "enum": ["compact", "summary", "tail", "full"], "default": "summary",
                        "description": "compact 仅查概况，columns+rows，enum_columns 指定列按 dictionary 零基取值；均含 idle_sec、lease_remaining_sec，其余视图另有 last_activity_at。" },
                    "verify_checksums": boolean(true), "wait_seconds": integer(30, 0), "cursor": integer(1000000, 0),
                    "artifact_cursor": integer(1000000, 0), "limit": { "type": "integer", "minimum": 1, "maximum": MAX_BATCH },
                }),
                &[]
            ),
            true,
            false
        ),
        tool(
            "swarm_release",
            "取消任务并释放名额；未知结果须先人工核查。主动取消默认不回推，suppress_notification=false 沿用原通知设置。",
            object(
                json!({ "task_ids": list(identifier(), 1, MAX_BATCH), "cancel_running": boolean(false),
                    "force_reconcile": boolean(false), "reason": string(1024),
                    "suppress_notification": boolean(true),
                }),
                &["task_ids"]
            ),
            false,
            true
        ),
        tool(
            "pool_manage",
            "本地登记、配对、审批、探测及导出用量。",
            manage(),
            false,
            true
        ),
    ])
}

#[cfg(test)]
mod tests {
    #[test]
    fn long_task_options_keep_defaults_and_worker_constraints() {
        let local_tools = super::tools();
        let input = |name: &str| {
            &local_tools
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap()["inputSchema"]
        };
        let spawn = input("swarm_spawn");
        let properties = &spawn["properties"];
        let workers = &properties["workers"]["items"]["properties"];
        for (field, minimum, maximum) in [
            ("lease_ttl_sec", 300, 3600),
            ("soft_deadline_minutes", 5, 120),
        ] {
            assert_eq!(properties[field], workers[field]);
            assert_eq!(properties[field]["type"], "integer");
            assert_eq!(properties[field]["minimum"], minimum);
            assert_eq!(properties[field]["maximum"], maximum);
            assert!(properties[field].get("default").is_none());
        }
        for field in [
            "workspace",
            "attach_artifacts_from_tasks",
            "iteration",
            "notify_caller",
        ] {
            let reference = workers[field]["$ref"].as_str().unwrap();
            assert_eq!(
                spawn.pointer(reference.strip_prefix('#').unwrap()),
                Some(&properties[field])
            );
        }
        let delivery = &input("swarm_send")["properties"]["delivery_mode"];
        assert_eq!(delivery["default"], "auto");
        assert_eq!(
            delivery["enum"],
            serde_json::json!(["auto", "steer_only", "reopen_page"])
        );
        let view = &input("swarm_collect")["properties"]["view"];
        assert_eq!(view["default"], "summary");
        assert_eq!(
            view["enum"],
            serde_json::json!(["compact", "summary", "tail", "full"])
        );
        assert_eq!(
            input("swarm_release")["properties"]["suppress_notification"],
            serde_json::json!({ "type": "boolean", "default": true })
        );
    }
}
