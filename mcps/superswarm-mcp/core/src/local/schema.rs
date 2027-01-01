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
        "provider": { "type": "string", "enum": ["auto", "dot", "gemini_web"] },
        "model": string(80),
        "effort": { "type": "string", "enum": DOT_EFFORTS },
        "mode": { "type": "string", "enum": GEMINI_MODES },
        "subagent_count": { "type": "integer", "minimum": 1, "maximum": 64 },
        "lease_ttl_sec": { "type": "integer", "minimum": 300, "maximum": 7200 },
        "soft_deadline_minutes": { "type": "integer", "minimum": 5, "maximum": 120 },
        "prompt": string(49152),
        "instructions": string(32768),
        "attachments": list(attachment(), 0, 64),
        "workspace": object(json!({
            "root_path": string(4096), "access": { "type": "string", "enum": ["ro", "rw"] },
            "allowed_globs": { "$ref": "#/$defs/globs" },
            "read_globs": { "$ref": "#/$defs/globs" },
            "write_globs": { "$ref": "#/$defs/globs" },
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
    let id = json!({"$ref":"#/$defs/id"});
    let mut schema = object(
        json!({
            "action": { "type": "string", "enum": ["list_accounts", "add_account", "set_account_state",
                "set_account_scopes", "set_account_models", "set_slot_caps", "issue_oauth_otp", "list_runners", "pair_runner", "set_ingress", "probe_health",
                "export_usage", "mark_iteration_best"] },
            "principal_id": id, "slot_id": {"$ref":"#/properties/principal_id"},
            "principal_ids": {"$ref":"#/properties/slots"}, "queue": id,
            "provider": { "type": "string", "enum": ["dot", "gemini_web"] },
            "enabled": { "type": "boolean" },
            "state": { "type": "string", "enum": ["enabled", "disabled", "cooldown"] },
            "scopes": list(json!({ "type": "string", "enum": ["read", "work", "subscribe"] }), 0, 3),
            "models": list(string(80), 0, 64),
            "static_token": { "type": "string", "minLength": 32, "maxLength": 512, "writeOnly": true },
            "soft_cap": { "type": "integer", "minimum": 0, "maximum": 64 },
            "hard_cap": {"$ref":"#/properties/soft_cap"},
            "weight": { "type": "integer", "minimum": 1, "maximum": 100, "default": 1 },
            "priority": { "type": "integer", "default": 0 },
            "daily_budget_hours": { "type": "number", "minimum": 0, "maximum": 168 },
            "cooldown_until": { "type": "integer", "minimum": 0, "description": "Unix 毫秒。" },
            "cooldown_seconds": { "type": "integer", "minimum": 0, "maximum": 604800 },
            "ttl_seconds": { "type": "integer", "minimum": 60, "maximum": 3600, "default": 1800, "description": "审批码" },
            "runner_id": id,
            "machine_role": { "type": "string", "enum": ["training", "dev_fallback"] },
            "slots": list(id.clone(), 1, 20), "rotate": boolean(false),
            "logical_ingress_urls": list(json!({ "type": "string", "format": "uri" }), 0, 8),
            "iteration_group_id": id, "task_id": id,
            "artifact_id": id, "reason": string(512),
            "cursor": integer(1000000, 0), "after": id, "since": { "type": "integer", "minimum": 0 },
            "limit": { "type": "integer", "minimum": 1, "maximum": 32 },
        }),
        &["action"],
    );
    schema["$defs"] = json!({"id": identifier()});
    schema
}

pub(super) fn tools() -> Value {
    let mut spawn = worker();
    let mut batch_worker = json!({});
    if let Some(properties) = spawn.as_object() {
        for field in properties.keys() {
            batch_worker[field] = json!({ "$ref": format!("#/properties/{field}") });
        }
    }
    spawn["workers"] = list(object(batch_worker, &[]), 1, MAX_BATCH);
    let mut spawn = object(spawn, &[]);
    spawn["anyOf"] = json!([{ "required": ["prompt"] }, { "required": ["workers"] }]);
    spawn["$defs"] = json!({ "globs": list(string(256), 1, 64) });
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
            "单发/批量。auto 默认 Dot，仅传 mode 用 Gemini。Gemini 仅 task，默认 carbon，禁传 effort；subagent_count 建议 1～10 占一席。Gemini 看图用 attachments（≤10张），不用 workspace_read_image；动态读图用 Dot。默认租期 task 1800s，其余 900s；软截止仅建议。读写沿 allowed_globs，仅设一侧禁另一侧；ro 禁写。",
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
                        "description": "Gemini 已领单：auto 页开或空闲≤300s 随回包，否则续聊；steer_only 仅回包；reopen_page 重开。返 delivery_route、idle_sec。" },
                }),
                &["task_id", "message"]
            ),
            false,
            false
        ),
        tool(
            "swarm_collect",
            "无参查活跃单，recent 查近期。单/组默认 summary。任务、附件翻页用 next_cursor、next_artifact_cursor。正文节选用 result_read 重调，按 next_result_cursor 续读。",
            object(
                json!({ "task_ids": list(json!({}), 1, MAX_BATCH), "iteration_group_id": identifier(),
                    "status_filter": {"type":"string","enum":["active","recent"]},
                    "view": { "type": "string", "enum": ["compact", "summary", "tail", "full"],
                        "description": "compact 的 enum_columns 按 dictionary 从0取值；其余含实核模型。" },
                    "verify_checksums": {"type":"boolean",
                        "description":"文件默认严校 outbox，workspace 标记；compact 默认不验。true 全严校，false 不验。"},
                    "result_cursor": {"type":"string"},
                    "wait_seconds": integer(30, 0),
                    "cursor": {"anyOf":[{"type":"integer","minimum":0,"maximum":1000000},{"type":"string","pattern":"^[ar]:[0-9]{20}$"}]},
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
            "单号 principal_id，批量 principal_ids/slots。调限额、模型和分流；priority 小值优先。",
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
            ("lease_ttl_sec", 300, 7200),
            ("soft_deadline_minutes", 5, 120),
        ] {
            assert_eq!(properties[field]["type"], "integer");
            assert_eq!(properties[field]["minimum"], minimum);
            assert_eq!(properties[field]["maximum"], maximum);
            assert!(properties[field].get("default").is_none());
        }
        for field in workers.as_object().unwrap().keys() {
            let reference = workers[field]["$ref"].as_str().unwrap();
            assert_eq!(
                spawn.pointer(reference.strip_prefix('#').unwrap()),
                Some(&properties[field])
            );
        }
        let workspace = &properties["workspace"];
        for field in ["allowed_globs", "read_globs", "write_globs"] {
            let reference = workspace["properties"][field]["$ref"].as_str().unwrap();
            let patterns = spawn.pointer(reference.strip_prefix('#').unwrap()).unwrap();
            assert_eq!(patterns, &super::list(super::string(256), 1, 64));
        }
        assert_eq!(
            workspace["required"],
            serde_json::json!(["root_path", "access"])
        );
        let delivery = &input("swarm_send")["properties"]["delivery_mode"];
        assert_eq!(delivery["default"], "auto");
        assert_eq!(
            delivery["enum"],
            serde_json::json!(["auto", "steer_only", "reopen_page"])
        );
        let view = &input("swarm_collect")["properties"]["view"];
        assert!(view.get("default").is_none());
        assert!(properties["subagent_count"].get("default").is_none());
        let manage = input("pool_manage");
        let ttl = &manage["properties"]["ttl_seconds"];
        assert_eq!(ttl["type"], "integer");
        assert_eq!(ttl["minimum"], 60);
        assert_eq!(ttl["maximum"], 3600);
        assert_eq!(ttl["default"], 1800);
        for (alias, target) in [
            ("principal_ids", "slots"),
            ("slot_id", "principal_id"),
            ("hard_cap", "soft_cap"),
        ] {
            let reference = manage["properties"][alias]["$ref"].as_str().unwrap();
            assert_eq!(
                manage.pointer(reference.strip_prefix('#').unwrap()),
                Some(&manage["properties"][target])
            );
        }
        for field in [
            "principal_id",
            "queue",
            "runner_id",
            "iteration_group_id",
            "task_id",
            "artifact_id",
            "after",
        ] {
            let reference = manage["properties"][field]["$ref"].as_str().unwrap();
            assert_eq!(
                manage.pointer(reference.strip_prefix('#').unwrap()),
                Some(&super::identifier())
            );
        }
        assert_eq!(
            manage["properties"]["slots"]["items"],
            manage["properties"]["principal_id"]
        );
        assert_eq!(
            manage["properties"]["weight"],
            serde_json::json!({"type": "integer", "minimum": 1, "maximum": 100, "default": 1})
        );
        assert_eq!(
            manage["properties"]["priority"],
            serde_json::json!({"type": "integer", "default": 0})
        );
        assert_eq!(
            manage["properties"]["daily_budget_hours"],
            serde_json::json!({"type": "number", "minimum": 0, "maximum": 168})
        );
        assert!(serde_json::to_vec(&local_tools).unwrap().len() < 10_240);
        assert_eq!(manage["required"], serde_json::json!(["action"]));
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
