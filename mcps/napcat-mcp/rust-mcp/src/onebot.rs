use crate::config::{
    should_attach_cloud_relay_hint_for_status, Binding, Config, ToolError, ToolOutcome,
    CLOUD_RELAY_HINT_MESSAGE,
};
use chrono::{DateTime, SecondsFormat, Utc};
use reqwest::redirect::Policy;
use serde_json::{json, Map, Number, Value};
use std::error::Error as StdError;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::time::Duration;

const SUPERVISOR_RUNTIME_MAX_AGE_MS: i64 = 150_000;
const SUPERVISOR_RUNTIME_MAX_BYTES: u64 = 256 * 1024;
const OFFLINE_RECOVERY_BARRIER_MAX_BYTES: u64 = 512;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const OFFLINE_REASON_MANUAL_QUICK_LOGIN: &str = "manual_quick_login_required";
const LOCAL_RECOVERY_ENTRY: &str = "restart-napcat-qr-login.ps1";

pub struct OneBotClient {
    client: reqwest::Client,
    no_redirect_client: reqwest::Client,
}

#[derive(Debug)]
struct OneBotCallError {
    error: ToolError,
    is_connect_refused: bool,
}

struct CheckedTarget {
    login: Value,
    group_name: String,
    member_count: u64,
}

struct CheckedConfiguredTarget {
    login: Value,
    target_kind: String,
    target_id: String,
    target_json: Value,
}

impl OneBotClient {
    pub fn new(cfg: &Config) -> Self {
        let default_timeout = Duration::from_millis(cfg.timeout_ms);
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(default_timeout)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let no_redirect_client = reqwest::Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(default_timeout)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            client,
            no_redirect_client,
        }
    }

    pub async fn handle_napcat_status(&self, cfg: &Config, args: &Value) -> ToolOutcome {
        self.status_at(cfg, args, Utc::now().timestamp_millis())
            .await
    }

    pub async fn handle_napcat_group_file_status(&self, cfg: &Config, args: &Value) -> ToolOutcome {
        match self.group_file_status_inner(cfg, args).await {
            Ok(val) => ToolOutcome::Value(val),
            Err(err) => ToolOutcome::Error(err),
        }
    }

    async fn status_at(&self, cfg: &Config, args: &Value, now_ms: i64) -> ToolOutcome {
        let binding = match cfg
            .load_binding()
            .and_then(|b| cfg.require_connection_configuration().map(|()| b))
        {
            Ok(b) => b,
            Err(err) => {
                let mut obj = Map::new();
                obj.insert("ok".into(), Value::Bool(true));
                obj.insert("ready".into(), Value::Bool(false));
                obj.insert("reachable".into(), Value::Bool(false));
                obj.insert(
                    "bindingPath".into(),
                    Value::String(cfg.binding_path.to_string_lossy().into_owned()),
                );
                obj.insert(
                    "statePath".into(),
                    Value::String(cfg.state_path.to_string_lossy().into_owned()),
                );
                obj.insert("baseUrl".into(), Value::String(cfg.base_url.clone()));
                obj.insert(
                    "tokenConfigured".into(),
                    Value::Bool(!cfg.access_token.is_empty()),
                );
                obj.insert("error".into(), err.to_public_json());
                attach_cloud_relay_hint_if_needed(&mut obj);
                return ToolOutcome::Value(Value::Object(obj));
            }
        };

        let runtime_status = match self
            .call_onebot(cfg, "get_status", &json!({}), cfg.timeout_ms, true)
            .await
        {
            Ok(rs) => rs,
            Err(call_err) => {
                return ToolOutcome::Value(build_status_error_payload(
                    cfg,
                    &binding,
                    None,
                    &call_err.error,
                    call_err.is_connect_refused,
                    now_ms,
                ));
            }
        };

        let login_info = match self
            .call_onebot(cfg, "get_login_info", &json!({}), cfg.timeout_ms, false)
            .await
        {
            Ok(info) => info,
            Err(call_err) => {
                return ToolOutcome::Value(build_status_error_payload(
                    cfg,
                    &binding,
                    Some(runtime_status),
                    &call_err.error,
                    false,
                    now_ms,
                ));
            }
        };

        let (identity, identity_error) = match verify_login(&binding, &login_info) {
            Ok(id) => (Some(id), None),
            Err(err) => (None, Some(err.to_public_json())),
        };

        let include_group = args.get("include_group").and_then(Value::as_bool) != Some(false);
        let mut group: Option<Value> = None;
        let mut group_error: Option<Value> = None;
        if include_group && !binding.group_id.is_empty() {
            match self
                .call_onebot(
                    cfg,
                    "get_group_info",
                    &json!({ "group_id": binding.group_id, "no_cache": true }),
                    cfg.timeout_ms,
                    false,
                )
                .await
            {
                Ok(group_info) => match verify_group(&binding, &group_info) {
                    Ok(g) => group = Some(g),
                    Err(err) => group_error = Some(err.to_public_json()),
                },
                Err(call_err) => {
                    group_error = Some(call_err.error.to_public_json());
                }
            }
        }

        let online_ok = runtime_status.get("online").and_then(Value::as_bool) == Some(true);
        let good_ok = runtime_status.get("good").and_then(Value::as_bool) == Some(true);
        let ready = identity.is_some()
            && (!include_group || binding.group_id.is_empty() || group.is_some())
            && online_ok
            && good_ok;

        let machine_ingress_ready = ready
            && binding.control_plane.enabled
            && binding.control_plane.machine_ingress_enabled
            && !binding.control_plane.local_machine.is_empty()
            && !binding.control_plane.trusted_peer_qq.is_empty();

        let mut obj = Map::new();
        obj.insert("ok".into(), Value::Bool(true));
        obj.insert("ready".into(), Value::Bool(ready));
        obj.insert("reachable".into(), Value::Bool(true));
        obj.insert("baseUrl".into(), Value::String(cfg.base_url.clone()));
        obj.insert(
            "tokenConfigured".into(),
            Value::Bool(!cfg.access_token.is_empty()),
        );
        obj.insert(
            "binding".into(),
            json!({
                "bindingName": binding.binding_name,
                "expectedSelfId": binding.expected_self_id,
                "expectedNickname": binding.expected_nickname,
                "groupId": binding.group_id,
                "groupName": binding.group_name,
                "expectedMemberCount": binding.expected_member_count,
            }),
        );
        obj.insert(
            "controlPlane".into(),
            json!({
                "enabled": binding.control_plane.enabled,
                "machineIngressEnabled": binding.control_plane.machine_ingress_enabled,
                "machineIngressReady": machine_ingress_ready,
                "localMachine": binding.control_plane.local_machine,
                "trustedPeerConfigured": !binding.control_plane.trusted_peer_qq.is_empty(),
                "targetCount": binding.control_plane.targets.len(),
                "defaultTargetKey": binding.control_plane.default_target_key,
            }),
        );
        let manual_login = read_manual_login_status(
            Some(&runtime_status),
            &cfg.supervisor_runtime_path,
            now_ms,
            false,
        );
        obj.insert("runtimeStatus".into(), runtime_status);
        obj.insert("identity".into(), identity.unwrap_or(Value::Null));
        obj.insert(
            "identityError".into(),
            identity_error.unwrap_or(Value::Null),
        );
        obj.insert("group".into(), group.unwrap_or(Value::Null));
        obj.insert("groupError".into(), group_error.unwrap_or(Value::Null));
        if manual_login {
            insert_manual_login_fields(&mut obj);
        }
        attach_cloud_relay_hint_if_needed(&mut obj);
        ToolOutcome::Value(Value::Object(obj))
    }

    async fn group_file_status_inner(
        &self,
        cfg: &Config,
        args: &Value,
    ) -> Result<Value, ToolError> {
        let binding = cfg.load_binding()?;
        let file_count = positive_integer_from_value(args.get("file_count"), 100, 1, 5000);

        let (target_id, target_json, identity) = if is_js_truthy(args.get("target_key")) {
            let checked = self
                .check_configured_target(cfg, &binding, args.get("target_key"))
                .await?;
            if checked.target_kind != "group" {
                return Err(ToolError::new(
                    "GROUP_FILE_STATUS_PRIVATE_UNSUPPORTED",
                    "群文件状态只支持群聊目标，私聊没有群文件根目录",
                ));
            }
            (checked.target_id, checked.target_json, checked.login)
        } else {
            let checked = self.check_target(cfg, &binding).await?;
            let target_json = json!({
                "targetKey": "fixed-group",
                "type": "group",
                "id": binding.group_id,
                "name": checked.group_name,
                "memberCount": checked.member_count,
            });
            (binding.group_id.clone(), target_json, checked.login)
        };

        let sys_params = json!({ "group_id": target_id });
        let root_params = json!({ "group_id": target_id, "file_count": file_count });
        let (system_info, root_data) = tokio::try_join!(
            self.call_onebot_tool(
                cfg,
                "get_group_file_system_info",
                &sys_params,
                cfg.timeout_ms,
                false
            ),
            self.call_onebot_tool(
                cfg,
                "get_group_root_files",
                &root_params,
                cfg.timeout_ms,
                false
            ),
        )?;

        let files: Vec<Value> = root_data
            .get("files")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .map(summarize_group_file_for_cleanup)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let folders: Value = root_data
            .get("folders")
            .and_then(Value::as_array)
            .map(|arr| Value::Array(arr.clone()))
            .unwrap_or_else(|| Value::Array(Vec::new()));

        let sys_obj = system_info.as_object();
        Ok(json!({
            "ok": true,
            "target": target_json,
            "identity": identity,
            "requestedFileCount": file_count,
            "systemInfo": {
                "fileCount": positive_number_or_null(sys_obj.and_then(|m| m.get("file_count"))),
                "limitCount": positive_number_or_null(sys_obj.and_then(|m| m.get("limit_count"))),
                "usedSpace": positive_number_or_null(sys_obj.and_then(|m| m.get("used_space"))),
                "totalSpace": positive_number_or_null(sys_obj.and_then(|m| m.get("total_space"))),
            },
            "returnedFileCount": files.len(),
            "files": files,
            "folders": folders,
        }))
    }

    async fn check_target(
        &self,
        cfg: &Config,
        binding: &Binding,
    ) -> Result<CheckedTarget, ToolError> {
        if binding.expected_self_id.is_empty() || binding.group_id.is_empty() {
            return Err(ToolError::new(
                "BINDING_INCOMPLETE",
                "binding.json 尚未填写 expectedSelfId 和 groupId",
            ));
        }
        let runtime_status = self
            .call_onebot_tool(cfg, "get_status", &json!({}), cfg.timeout_ms, false)
            .await?;
        if runtime_status.get("online").and_then(Value::as_bool) != Some(true)
            || runtime_status.get("good").and_then(Value::as_bool) != Some(true)
        {
            return Err(ToolError::new(
                "NAPCAT_NOT_READY",
                "NapCat 当前不在线或状态异常",
            ));
        }
        let login_info = self
            .call_onebot_tool(cfg, "get_login_info", &json!({}), cfg.timeout_ms, false)
            .await?;
        let login = verify_login(binding, &login_info)?;
        let (group_name, member_count) = if binding.require_group_identity_check_before_send {
            let group_info = self
                .call_onebot_tool(
                    cfg,
                    "get_group_info",
                    &json!({ "group_id": binding.group_id, "no_cache": true }),
                    cfg.timeout_ms,
                    false,
                )
                .await?;
            let verified = verify_group(binding, &group_info)?;
            let name = verified
                .get("actualGroupName")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let count = verified
                .get("actualMemberCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            (name, count)
        } else {
            (binding.group_name.clone(), 0)
        };
        Ok(CheckedTarget {
            login,
            group_name,
            member_count,
        })
    }

    async fn check_configured_target(
        &self,
        cfg: &Config,
        binding: &Binding,
        target_key: Option<&Value>,
    ) -> Result<CheckedConfiguredTarget, ToolError> {
        if !binding.control_plane.enabled {
            return Err(ToolError::new(
                "CONTROL_PLANE_DISABLED",
                "binding 尚未启用 controlPlane",
            ));
        }
        let fallback_key = Value::String(binding.control_plane.default_target_key.clone());
        let raw_key = if is_js_truthy(target_key) {
            target_key
        } else {
            Some(&fallback_key)
        };
        let resolved_key = bounded_string_value(raw_key, "target_key", 64, true)?;
        let target = binding
            .control_plane
            .targets
            .get(&resolved_key)
            .ok_or_else(|| {
                ToolError::new(
                    "CONTROL_TARGET_NOT_FOUND",
                    format!("binding 未定义控制目标：{resolved_key}"),
                )
            })?;

        let runtime_status = self
            .call_onebot_tool(cfg, "get_status", &json!({}), cfg.timeout_ms, false)
            .await?;
        if runtime_status.get("online").and_then(Value::as_bool) != Some(true)
            || runtime_status.get("good").and_then(Value::as_bool) != Some(true)
        {
            return Err(ToolError::new(
                "NAPCAT_NOT_READY",
                "NapCat 当前不在线或状态异常",
            ));
        }
        let login_info = self
            .call_onebot_tool(cfg, "get_login_info", &json!({}), cfg.timeout_ms, false)
            .await?;
        let login = verify_login(binding, &login_info)?;

        if target.kind == "private" {
            let friends = self
                .call_onebot_tool(
                    cfg,
                    "get_friend_list",
                    &json!({ "no_cache": true }),
                    cfg.timeout_ms,
                    false,
                )
                .await?;
            let friend = friends
                .as_array()
                .and_then(|arr| {
                    arr.iter()
                        .find(|item| json_to_js_string(item.get("user_id")) == target.id)
                })
                .ok_or_else(|| {
                    ToolError::new(
                        "PRIVATE_TARGET_NOT_FRIEND",
                        format!("私聊目标不在当前账号好友列表：{resolved_key}"),
                    )
                })?;
            let friend_obj = friend.as_object();
            let resolved_name = if !target.name.is_empty() {
                target.name.clone()
            } else {
                json_to_js_string(nullish_coalesce_two(friend_obj, "remark", "nickname"))
            };
            return Ok(CheckedConfiguredTarget {
                login,
                target_kind: "private".to_string(),
                target_id: target.id.clone(),
                target_json: json!({
                    "targetKey": resolved_key,
                    "type": "private",
                    "id": target.id,
                    "name": resolved_name,
                }),
            });
        }

        let group_info = self
            .call_onebot_tool(
                cfg,
                "get_group_info",
                &json!({ "group_id": target.id, "no_cache": true }),
                cfg.timeout_ms,
                false,
            )
            .await?;
        let actual_name = json_to_js_string(group_info.get("group_name"));
        let raw_member = group_info.get("member_count");
        let actual_member_f64 = js_number_with_default(raw_member, 0.0);
        if !target.name.is_empty() && actual_name != target.name {
            return Err(ToolError::new(
                "CONTROL_GROUP_NAME_MISMATCH",
                format!("控制群名称与 binding 不一致：{resolved_key}"),
            ));
        }
        if let Some(expected_count) = target.expected_member_count {
            if expected_count > 0 && actual_member_f64 != Some(expected_count as f64) {
                return Err(ToolError::new(
                    "CONTROL_GROUP_MEMBER_COUNT_MISMATCH",
                    format!("控制群成员数与 binding 不一致：{resolved_key}"),
                ));
            }
        }
        Ok(CheckedConfiguredTarget {
            login,
            target_kind: "group".to_string(),
            target_id: target.id.clone(),
            target_json: json!({
                "targetKey": resolved_key,
                "type": "group",
                "id": target.id,
                "name": actual_name,
                "memberCount": f64_to_json_number_or_null(actual_member_f64),
                "mentionUserId": target.mention_user_id,
            }),
        })
    }

    async fn call_onebot_tool(
        &self,
        cfg: &Config,
        action: &str,
        params: &Value,
        request_timeout_ms: u64,
        reject_redirect: bool,
    ) -> Result<Value, ToolError> {
        self.call_onebot(cfg, action, params, request_timeout_ms, reject_redirect)
            .await
            .map_err(|e| e.error)
    }

    async fn call_onebot(
        &self,
        cfg: &Config,
        action: &str,
        params: &Value,
        request_timeout_ms: u64,
        reject_redirect: bool,
    ) -> Result<Value, OneBotCallError> {
        if let Err(err) = cfg.require_connection_configuration() {
            return Err(OneBotCallError {
                error: err,
                is_connect_refused: false,
            });
        }
        let has_side_effects = matches!(
            action,
            "send_group_msg" | "send_private_msg" | "upload_group_file" | "upload_private_file"
        );
        let client = if reject_redirect {
            &self.no_redirect_client
        } else {
            &self.client
        };
        let url = format!("{}/{action}", cfg.base_url);
        let body_str = serde_json::to_string(params).unwrap_or_else(|_| "{}".to_string());
        let timeout_dur = Duration::from_millis(request_timeout_ms);

        let mut req = client
            .post(&url)
            .header("Content-Type", "application/json")
            .body(body_str)
            .timeout(timeout_dur);
        if !cfg.access_token.is_empty() {
            req = req.header("Authorization", format!("Bearer {}", cfg.access_token));
        }

        let response_res = tokio::time::timeout(timeout_dur, async {
            let response = req.send().await?;
            let status = response.status();
            if reject_redirect && is_fetch_redirect_status(status.as_u16()) {
                return Ok::<(reqwest::StatusCode, Option<String>), reqwest::Error>((status, None));
            }
            let text = response.text().await?;
            Ok((status, Some(text)))
        })
        .await;

        let (status, response_text) = match response_res {
            Err(_) => {
                return Err(OneBotCallError {
                    error: ToolError::new("ONEBOT_TIMEOUT", format!("OneBot 请求 {action} 超时"))
                        .with_outcome_unknown(true),
                    is_connect_refused: false,
                });
            }
            Ok(Err(err)) => {
                if err.is_timeout() {
                    return Err(OneBotCallError {
                        error: ToolError::new(
                            "ONEBOT_TIMEOUT",
                            format!("OneBot 请求 {action} 超时"),
                        )
                        .with_outcome_unknown(true),
                        is_connect_refused: false,
                    });
                }
                let is_connect_refused = is_direct_connect_refused(&err);
                return Err(OneBotCallError {
                    error: ToolError::new(
                        "ONEBOT_NETWORK_ERROR",
                        format!("OneBot 请求 {action} 失败"),
                    )
                    .with_outcome_unknown(true),
                    is_connect_refused,
                });
            }
            Ok(Ok((_status, None))) => {
                // Redirect rejected cleanly without following Location
                return Err(OneBotCallError {
                    error: ToolError::new(
                        "ONEBOT_NETWORK_ERROR",
                        format!("OneBot 请求 {action} 失败"),
                    )
                    .with_outcome_unknown(true),
                    is_connect_refused: false,
                });
            }
            Ok(Ok((status, Some(text)))) => (status, text),
        };

        let envelope: Value = match serde_json::from_str(&response_text) {
            Ok(v) => v,
            Err(_) => {
                return Err(OneBotCallError {
                    error: ToolError::new(
                        "ONEBOT_INVALID_JSON",
                        format!("OneBot {action} 返回了无效 JSON"),
                    )
                    .with_outcome_unknown(status.is_success()),
                    is_connect_refused: false,
                });
            }
        };

        if !status.is_success() {
            let status_code = status.as_u16();
            let retcode = envelope.get("retcode").cloned().unwrap_or(Value::Null);
            return Err(OneBotCallError {
                error: ToolError::new(
                    "ONEBOT_HTTP_ERROR",
                    format!("OneBot {action} 返回 HTTP {status_code}"),
                )
                .with_outcome_unknown(has_side_effects && status_code >= 500)
                .with_details(json!({
                    "status": status_code,
                    "retcode": retcode,
                })),
                is_connect_refused: false,
            });
        }

        let status_ok = envelope.get("status").and_then(Value::as_str) == Some("ok");
        let retcode_ok = js_number_with_default(envelope.get("retcode"), 0.0) == Some(0.0);
        if !status_ok || !retcode_ok {
            let retcode = envelope.get("retcode").cloned().unwrap_or(Value::Null);
            let wording = envelope
                .get("wording")
                .filter(|v| !v.is_null())
                .cloned()
                .unwrap_or_else(|| Value::String(String::new()));
            return Err(OneBotCallError {
                error: ToolError::new("ONEBOT_ACTION_FAILED", format!("OneBot {action} 执行失败"))
                    .with_outcome_unknown(has_side_effects)
                    .with_details(json!({
                        "retcode": retcode,
                        "wording": wording,
                    })),
                is_connect_refused: false,
            });
        }

        Ok(envelope.get("data").cloned().unwrap_or(Value::Null))
    }
}

fn is_fetch_redirect_status(code: u16) -> bool {
    matches!(code, 301 | 302 | 303 | 307 | 308)
}

fn is_direct_connect_refused(err: &reqwest::Error) -> bool {
    if !err.is_connect() {
        return false;
    }
    let mut saw_refused = false;
    let mut saw_non_refused_io = false;
    let mut cur: Option<&(dyn StdError + 'static)> = Some(err);
    while let Some(e) = cur {
        if let Some(io_err) = e.downcast_ref::<std::io::Error>() {
            match io_err.kind() {
                ErrorKind::ConnectionRefused => saw_refused = true,
                ErrorKind::PermissionDenied | ErrorKind::TimedOut => saw_non_refused_io = true,
                _ => {}
            }
        }
        cur = e.source();
    }
    saw_refused && !saw_non_refused_io
}

fn build_status_error_payload(
    cfg: &Config,
    binding: &Binding,
    runtime_status: Option<Value>,
    err: &ToolError,
    is_connect_refused: bool,
    now_ms: i64,
) -> Value {
    let manual_login = read_manual_login_status(
        runtime_status.as_ref(),
        &cfg.supervisor_runtime_path,
        now_ms,
        is_connect_refused,
    );
    let mut obj = Map::new();
    obj.insert("ok".into(), Value::Bool(true));
    obj.insert("ready".into(), Value::Bool(false));
    obj.insert("reachable".into(), Value::Bool(runtime_status.is_some()));
    obj.insert("baseUrl".into(), Value::String(cfg.base_url.clone()));
    obj.insert(
        "tokenConfigured".into(),
        Value::Bool(!cfg.access_token.is_empty()),
    );
    obj.insert(
        "binding".into(),
        json!({
            "bindingName": binding.binding_name,
            "expectedSelfId": binding.expected_self_id,
            "groupId": binding.group_id,
            "groupName": binding.group_name,
        }),
    );
    obj.insert(
        "controlPlane".into(),
        json!({
            "enabled": binding.control_plane.enabled,
            "machineIngressEnabled": binding.control_plane.machine_ingress_enabled,
            "machineIngressReady": false,
            "localMachine": binding.control_plane.local_machine,
            "trustedPeerConfigured": !binding.control_plane.trusted_peer_qq.is_empty(),
            "targetCount": binding.control_plane.targets.len(),
            "defaultTargetKey": binding.control_plane.default_target_key,
        }),
    );
    if let Some(rs) = runtime_status {
        obj.insert("runtimeStatus".into(), rs);
    }
    obj.insert("error".into(), err.to_public_json());
    if manual_login {
        insert_manual_login_fields(&mut obj);
    }
    attach_cloud_relay_hint_if_needed(&mut obj);
    Value::Object(obj)
}

fn insert_manual_login_fields(obj: &mut Map<String, Value>) {
    obj.insert("manualLoginRequired".into(), Value::Bool(true));
    obj.insert(
        "offlineReason".into(),
        Value::String(OFFLINE_REASON_MANUAL_QUICK_LOGIN.to_string()),
    );
    obj.insert(
        "localRecoveryEntry".into(),
        Value::String(LOCAL_RECOVERY_ENTRY.to_string()),
    );
}

fn attach_cloud_relay_hint_if_needed(obj: &mut Map<String, Value>) {
    let probe = Value::Object(obj.clone());
    if should_attach_cloud_relay_hint_for_status(&probe) {
        obj.insert(
            "cloudRelayHint".into(),
            Value::String(CLOUD_RELAY_HINT_MESSAGE.to_string()),
        );
    }
}

fn verify_login(binding: &Binding, login_info: &Value) -> Result<Value, ToolError> {
    let obj = login_info.as_object();
    let actual_self_id = json_to_js_string(nullish_coalesce_two(obj, "user_id", "self_id"));
    let actual_nickname = json_to_js_string(obj.and_then(|m| m.get("nickname")));
    if !binding.expected_self_id.is_empty() && actual_self_id != binding.expected_self_id {
        return Err(ToolError::new(
            "SELF_ID_MISMATCH",
            "当前 NapCat 登录账号与 binding 不一致",
        )
        .with_details(json!({
            "expectedSelfId": binding.expected_self_id,
            "actualSelfId": actual_self_id,
        })));
    }
    if !binding.expected_nickname.is_empty()
        && !actual_nickname.is_empty()
        && actual_nickname != binding.expected_nickname
    {
        return Err(ToolError::new(
            "NICKNAME_MISMATCH",
            "当前 NapCat 昵称与 binding 不一致",
        )
        .with_details(json!({
            "expectedNickname": binding.expected_nickname,
            "actualNickname": actual_nickname,
        })));
    }
    Ok(json!({
        "actualSelfId": actual_self_id,
        "actualNickname": actual_nickname,
    }))
}

fn verify_group(binding: &Binding, group_info: &Value) -> Result<Value, ToolError> {
    let obj = group_info.as_object();
    let actual_group_id = json_to_js_string(obj.and_then(|m| m.get("group_id")));
    let actual_group_name = json_to_js_string(obj.and_then(|m| m.get("group_name")));
    let actual_member_f64 = js_number_with_default(obj.and_then(|m| m.get("member_count")), 0.0);

    if actual_group_id != binding.group_id {
        return Err(ToolError::new(
            "GROUP_ID_MISMATCH",
            "OneBot 返回的群号与 binding 不一致",
        ));
    }
    if actual_group_name != binding.group_name {
        return Err(
            ToolError::new("GROUP_NAME_MISMATCH", "目标群名与 binding 不一致").with_details(
                json!({
                    "expected": binding.group_name,
                    "actual": actual_group_name,
                }),
            ),
        );
    }
    if actual_member_f64 != Some(binding.expected_member_count as f64) {
        return Err(ToolError::new(
            "GROUP_MEMBER_COUNT_MISMATCH",
            "目标群成员数与 binding 不一致",
        )
        .with_details(json!({
            "expected": binding.expected_member_count,
            "actual": f64_to_json_number_or_null(actual_member_f64),
        })));
    }
    Ok(json!({
        "actualGroupId": actual_group_id,
        "actualGroupName": actual_group_name,
        "actualMemberCount": binding.expected_member_count,
    }))
}

fn read_manual_login_status(
    runtime_status: Option<&Value>,
    runtime_state_path: &Path,
    now_ms: i64,
    refused: bool,
) -> bool {
    let definitely_offline = runtime_status
        .and_then(|v| v.get("online"))
        .and_then(Value::as_bool)
        == Some(false);
    if !definitely_offline && !(runtime_status.is_none() && refused) {
        return false;
    }

    let metadata = match fs::symlink_metadata(runtime_state_path) {
        Ok(m) => m,
        Err(_) => return false,
    };
    if !metadata.file_type().is_file()
        || metadata.len() == 0
        || metadata.len() > SUPERVISOR_RUNTIME_MAX_BYTES
    {
        return false;
    }

    let raw = match fs::read_to_string(runtime_state_path) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let stripped = raw.strip_prefix('\u{FEFF}').unwrap_or(&raw);
    let snapshot: Value = match serde_json::from_str(stripped) {
        Ok(v) => v,
        Err(_) => return false,
    };

    let auto_recovery = match snapshot.get("autoOfflineRecovery") {
        Some(v) => v,
        None => return false,
    };
    if auto_recovery.get("needsManual").and_then(Value::as_bool) != Some(true) {
        return false;
    }
    let updated_at_str = match snapshot.get("updatedAt").and_then(Value::as_str) {
        Some(s) => s,
        None => return false,
    };
    let updated_at_dt = match DateTime::parse_from_rfc3339(updated_at_str) {
        Ok(dt) => dt.with_timezone(&Utc),
        Err(_) => return false,
    };
    let canonical_iso = updated_at_dt.to_rfc3339_opts(SecondsFormat::Millis, true);
    if canonical_iso != updated_at_str {
        return false;
    }
    let updated_at_ms = updated_at_dt.timestamp_millis();
    let age_ms = now_ms - updated_at_ms;
    if !(0..=SUPERVISOR_RUNTIME_MAX_AGE_MS).contains(&age_ms) {
        return false;
    }

    if !definitely_offline {
        let state_running = snapshot.get("state").and_then(Value::as_str) == Some("running");
        let login_blocked = snapshot
            .get("login")
            .and_then(|l| l.get("blocked"))
            .and_then(Value::as_bool)
            == Some(true);
        let stopped_at = match auto_recovery
            .get("manualAfterVerifiedStopAt")
            .and_then(json_safe_i64)
        {
            Some(v) if v > 0 && v <= updated_at_ms => v,
            _ => return false,
        };
        if !state_running || !login_blocked {
            return false;
        }
        let parent = match runtime_state_path.parent() {
            Some(p) => p,
            None => return false,
        };
        let barrier_path = parent.join("napcat-offline-recovery.json");
        let Some(hold) = read_offline_recovery_barrier(&barrier_path) else {
            return false;
        };
        if !hold.needs_manual || hold.manual_after_verified_stop_at != Some(stopped_at) {
            return false;
        }
    }

    true
}

struct OfflineRecoveryBarrier {
    needs_manual: bool,
    manual_after_verified_stop_at: Option<i64>,
}

fn read_offline_recovery_barrier(barrier_path: &Path) -> Option<OfflineRecoveryBarrier> {
    let before = match fs::symlink_metadata(barrier_path) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return Some(OfflineRecoveryBarrier {
                needs_manual: false,
                manual_after_verified_stop_at: None,
            });
        }
        Err(_) => return None,
    };
    let ft_before = before.file_type();
    if !ft_before.is_file()
        || ft_before.is_symlink()
        || before.len() == 0
        || before.len() > OFFLINE_RECOVERY_BARRIER_MAX_BYTES
    {
        return None;
    }
    let bytes = fs::read(barrier_path).ok()?;
    let after = fs::symlink_metadata(barrier_path).ok()?;
    let ft_after = after.file_type();
    if (bytes.len() as u64) != before.len()
        || after.len() != before.len()
        || !ft_after.is_file()
        || ft_after.is_symlink()
        || after.modified().ok() != before.modified().ok()
    {
        return None;
    }
    let text = std::str::from_utf8(&bytes).ok()?;
    let val: Value = serde_json::from_str(text).ok()?;
    load_offline_recovery_state(&val)
}

fn load_offline_recovery_state(value: &Value) -> Option<OfflineRecoveryBarrier> {
    let obj = value.as_object()?;
    if json_safe_i64(obj.get("schemaVersion")?) != Some(1) {
        return None;
    }

    let required_time_keys = [
        "offlineSince",
        "attemptAt",
        "readySince",
        "lastReadyAt",
        "noticeAt",
    ];
    for key in required_time_keys {
        let field = obj.get(key)?;
        if !is_optional_non_neg_time(field) {
            return None;
        }
    }

    let optional_time_keys = [
        "manualAfterVerifiedStopAt",
        "noticeAttemptAt",
        "noticeRetryAt",
    ];
    for key in optional_time_keys {
        if let Some(field) = obj.get(key) {
            if !is_optional_non_neg_time(field) {
                return None;
            }
        }
    }

    let root = obj.get("root")?;
    let root_ok = root.is_null()
        || root
            .as_str()
            .map(is_valid_sha256_hex)
            .unwrap_or(false);
    if !root_ok {
        return None;
    }

    let rearmed = obj.get("rearmed")?.as_bool()?;
    let needs_manual = obj.get("needsManual")?.as_bool()?;

    let manual_after_verified_stop_at = obj
        .get("manualAfterVerifiedStopAt")
        .and_then(|v| if v.is_null() { None } else { json_safe_i64(v) })
        .filter(|&v| v >= 0);

    let attempt_is_null = obj.get("attemptAt")?.is_null();
    let notice_is_null = obj.get("noticeAt")?.is_null();

    if manual_after_verified_stop_at.is_some() && !needs_manual {
        return None;
    }
    if attempt_is_null && rearmed {
        return None;
    }
    if !needs_manual && !notice_is_null && attempt_is_null {
        return None;
    }
    if rearmed && needs_manual {
        return None;
    }

    Some(OfflineRecoveryBarrier {
        needs_manual,
        manual_after_verified_stop_at,
    })
}

fn is_optional_non_neg_time(val: &Value) -> bool {
    if val.is_null() {
        return true;
    }
    matches!(json_safe_i64(val), Some(n) if n >= 0)
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn json_safe_i64(val: &Value) -> Option<i64> {
    let n = val.as_number()?;
    if let Some(i) = n.as_i64() {
        if (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&i) {
            return Some(i);
        }
    } else if let Some(u) = n.as_u64() {
        if u <= (MAX_SAFE_INTEGER as u64) {
            return Some(u as i64);
        }
    } else if let Some(f) = n.as_f64() {
        if f.is_finite()
            && f.fract() == 0.0
            && f >= (-MAX_SAFE_INTEGER as f64)
            && f <= (MAX_SAFE_INTEGER as f64)
        {
            return Some(f as i64);
        }
    }
    None
}

fn summarize_group_file_for_cleanup(file: &Value) -> Value {
    let obj = file.as_object();
    json!({
        "fileId": json_to_js_string(obj.and_then(|m| m.get("file_id"))),
        "fileName": json_to_js_string(obj.and_then(|m| m.get("file_name"))),
        "fileBytes": positive_number_or_null(nullish_coalesce_two(obj, "file_size", "size")),
        "busId": positive_number_or_null(nullish_coalesce_two(obj, "busid", "bus_id")),
        "modifyTime": positive_number_or_null(obj.and_then(|m| m.get("modify_time"))),
        "uploadTime": positive_number_or_null(obj.and_then(|m| m.get("upload_time"))),
        "uploader": json_to_js_string(obj.and_then(|m| m.get("uploader"))),
        "uploaderName": json_to_js_string(obj.and_then(|m| m.get("uploader_name"))),
    })
}

fn nullish_coalesce_two<'a>(
    obj: Option<&'a Map<String, Value>>,
    first: &str,
    second: &str,
) -> Option<&'a Value> {
    let map = obj?;
    if let Some(v) = map.get(first) {
        if !v.is_null() {
            return Some(v);
        }
    }
    map.get(second)
}

fn json_to_js_string(val: Option<&Value>) -> String {
    match val {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(other) => other.to_string(),
    }
}

fn is_js_truthy(val: Option<&Value>) -> bool {
    match val {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn js_number_f64(val: &Value) -> Option<f64> {
    match val {
        Value::Null => Some(0.0),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed.parse::<f64>().ok().filter(|f| f.is_finite())
            }
        }
        _ => None,
    }
}

fn js_number_with_default(val: Option<&Value>, default_val: f64) -> Option<f64> {
    match val {
        None | Some(Value::Null) => Some(default_val),
        Some(v) => js_number_f64(v),
    }
}

fn f64_to_json_number_or_null(val: Option<f64>) -> Value {
    match val {
        Some(f) if f.is_finite() => {
            if f.fract() == 0.0 && f >= 0.0 && f <= (MAX_SAFE_INTEGER as f64) {
                Value::Number(Number::from(f as u64))
            } else if f.fract() == 0.0
                && f >= (-MAX_SAFE_INTEGER as f64)
                && f <= (MAX_SAFE_INTEGER as f64)
            {
                Value::Number(Number::from(f as i64))
            } else {
                Number::from_f64(f)
                    .map(Value::Number)
                    .unwrap_or(Value::Null)
            }
        }
        _ => Value::Null,
    }
}

fn positive_number_or_null(val: Option<&Value>) -> Value {
    let Some(v) = val else {
        return Value::Null;
    };
    if let Value::Number(n) = v {
        if let Some(u) = n.as_u64() {
            return Value::Number(Number::from(u));
        }
        if let Some(i) = n.as_i64() {
            return if i >= 0 {
                Value::Number(Number::from(i as u64))
            } else {
                Value::Null
            };
        }
    }
    match js_number_f64(v) {
        Some(f) if f.is_finite() && f >= 0.0 => f64_to_json_number_or_null(Some(f)),
        _ => Value::Null,
    }
}

fn positive_integer_from_value(val: Option<&Value>, fallback: u64, min: u64, max: u64) -> u64 {
    let parsed = match val {
        None | Some(Value::Null) => return fallback,
        Some(v) => js_number_f64(v),
    };
    match parsed {
        Some(f) if f.is_finite() => {
            let t = f.trunc();
            if t < (min as f64) {
                min
            } else if t > (max as f64) {
                max
            } else {
                t as u64
            }
        }
        _ => fallback,
    }
}

fn bounded_string_value(
    value: Option<&Value>,
    name: &str,
    maximum: usize,
    required: bool,
) -> Result<String, ToolError> {
    let normalized = json_to_js_string(value).trim().to_string();
    if required && normalized.is_empty() {
        return Err(ToolError::new(
            "INVALID_ARGUMENT",
            format!("{name} 不能为空"),
        ));
    }
    if normalized.encode_utf16().count() > maximum {
        return Err(ToolError::new(
            "INVALID_ARGUMENT",
            format!("{name} 不能超过 {maximum} 个字符"),
        ));
    }
    Ok(normalized)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    use std::thread;

    fn temp_test_dir(prefix: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "napcat-onebot-test-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_test_config(root: &Path, base_url: String) -> Config {
        let state_dir = root.join("state");
        fs::create_dir_all(&state_dir).unwrap();
        Config {
            root_dir: root.to_path_buf(),
            index_mjs_path: root.join("src").join("index.mjs"),
            binding_path: root.join("binding.json"),
            state_path: state_dir.join("dedupe.json"),
            task_registry_path: state_dir.join("task-registry.json"),
            task_router_state_path: state_dir.join("dedupe.json"),
            control_state_path: state_dir.join("control-state.json"),
            supervisor_runtime_path: state_dir.join("supervisor-runtime.json"),
            task_router_runtime_path: state_dir.join("task-router-runtime.json"),
            task_router_log_path: state_dir.join("task-router.jsonl"),
            task_router_stop_path: state_dir.join("task-router.stop"),
            task_router_lock_path: state_dir.join("task-router.lock"),
            task_router_maintenance_path: state_dir.join("task-router.maintenance.json"),
            task_router_alert_path: state_dir.join("automation-alert.json"),
            task_router_interval_ms: 30_000,
            task_router_autostart: false,
            base_url,
            access_token: "test-token".to_string(),
            allow_empty_token: false,
            timeout_ms: 3_000,
            file_upload_timeout_ms: 120_000,
            file_download_timeout_ms: 120_000,
            relay_trusted_core_enabled: false,
            cold_idle_ms: 15_000,
            node_exe: PathBuf::from("node"),
        }
    }

    fn write_sample_binding(path: &Path) {
        let body = json!({
            "schemaVersion": 2,
            "bindingName": "unit-test-binding",
            "expectedSelfId": "100001",
            "expectedNickname": "DevBot",
            "groupId": "900001",
            "groupName": "ExampleGroup",
            "expectedMemberCount": 4,
            "controlPlane": {
                "enabled": true,
                "machineIngressEnabled": true,
                "localMachine": "development",
                "trustedPeerQq": "200002",
                "defaultTargetKey": "owner_group",
                "targets": {
                    "owner_group": {
                        "type": "group",
                        "id": "800001",
                        "name": "OwnerGroup",
                        "expectedMemberCount": 3,
                        "mentionUserId": "700001"
                    },
                    "owner_private": {
                        "type": "private",
                        "id": "700001",
                        "name": "Owner"
                    }
                }
            }
        });
        fs::write(path, serde_json::to_string_pretty(&body).unwrap()).unwrap();
    }

    struct MockHttpServer {
        base_url: String,
        stop: Arc<AtomicBool>,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl MockHttpServer {
        fn start<F>(handler: F) -> Self
        where
            F: Fn(&str, &str) -> (u16, Vec<(String, String)>, String) + Send + Sync + 'static,
        {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            listener.set_nonblocking(true).unwrap();
            let stop = Arc::new(AtomicBool::new(false));
            let stop_bg = Arc::clone(&stop);
            let handler = Arc::new(handler);
            let handle = thread::spawn(move || {
                while !stop_bg.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                            let mut req_bytes = Vec::new();
                            let mut buf = [0u8; 4096];
                            let mut header_end = None;
                            let mut content_length = 0usize;
                            while let Ok(n) = stream.read(&mut buf) {
                                if n == 0 {
                                    break;
                                }
                                req_bytes.extend_from_slice(&buf[..n]);
                                if header_end.is_none() {
                                    if let Some(pos) = req_bytes
                                        .windows(4)
                                        .position(|w| w == b"\r\n\r\n")
                                    {
                                        header_end = Some(pos + 4);
                                        let hdr_str =
                                            String::from_utf8_lossy(&req_bytes[..pos]);
                                        for line in hdr_str.lines() {
                                            if let Some((k, v)) = line.split_once(':') {
                                                if k.trim().eq_ignore_ascii_case("content-length") {
                                                    content_length =
                                                        v.trim().parse::<usize>().unwrap_or(0);
                                                }
                                            }
                                        }
                                    }
                                }
                                if let Some(he) = header_end {
                                    if req_bytes.len() >= he + content_length {
                                        break;
                                    }
                                }
                            }
                            if let Some(he) = header_end {
                                let hdr_str = String::from_utf8_lossy(&req_bytes[..he]);
                                let first_line = hdr_str.lines().next().unwrap_or("");
                                let path = first_line.split_whitespace().nth(1).unwrap_or("/");
                                let body_end = (he + content_length).min(req_bytes.len());
                                let body =
                                    String::from_utf8_lossy(&req_bytes[he..body_end]).into_owned();
                                let (status, headers, resp_body) = handler(path, &body);
                                let reason = match status {
                                    200 => "OK",
                                    307 => "Temporary Redirect",
                                    503 => "Service Unavailable",
                                    _ => "Error",
                                };
                                let mut resp = format!(
                                    "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
                                    resp_body.len()
                                );
                                for (k, v) in headers {
                                    resp.push_str(&format!("{k}: {v}\r\n"));
                                }
                                resp.push_str("\r\n");
                                resp.push_str(&resp_body);
                                let _ = stream.write_all(resp.as_bytes());
                                let _ = stream.flush();
                            }
                        }
                        Err(e) if e.kind() == ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                base_url: format!("http://127.0.0.1:{port}"),
                stop,
                handle: Some(handle),
            }
        }
    }

    impl Drop for MockHttpServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    #[tokio::test]
    async fn test_status_online_ready_and_no_cloud_hint() {
        let srv = MockHttpServer::start(|path, _| match path {
            "/get_status" => (
                200,
                vec![("Content-Type".into(), "application/json".into())],
                json!({ "status": "ok", "retcode": 0, "data": { "online": true, "good": true } })
                    .to_string(),
            ),
            "/get_login_info" => (
                200,
                vec![("Content-Type".into(), "application/json".into())],
                json!({ "status": "ok", "retcode": 0, "data": { "user_id": 100001, "nickname": "DevBot" } })
                    .to_string(),
            ),
            "/get_group_info" => (
                200,
                vec![("Content-Type".into(), "application/json".into())],
                json!({ "status": "ok", "retcode": 0, "data": { "group_id": 900001, "group_name": "ExampleGroup", "member_count": 4 } })
                    .to_string(),
            ),
            _ => (404, vec![], json!({ "status": "failed", "retcode": 1404 }).to_string()),
        });

        let dir = temp_test_dir("ready");
        let cfg = make_test_config(&dir, srv.base_url.clone());
        write_sample_binding(&cfg.binding_path);
        let client = OneBotClient::new(&cfg);

        let out = client.handle_napcat_status(&cfg, &json!({})).await;
        let ToolOutcome::Value(val) = out else {
            panic!("expected Value");
        };
        assert_eq!(val["ok"], true);
        assert_eq!(val["ready"], true);
        assert_eq!(val["reachable"], true);
        assert_eq!(val["controlPlane"]["machineIngressReady"], true);
        assert_eq!(val["identity"]["actualSelfId"], "100001");
        assert_eq!(val["group"]["actualMemberCount"], 4);
        assert!(val.get("cloudRelayHint").is_none());
        assert!(val.get("manualLoginRequired").is_none());

        // include_group: false skips group check and keeps ready = true
        let ToolOutcome::Value(no_grp) = client
            .handle_napcat_status(&cfg, &json!({ "include_group": false }))
            .await
        else {
            panic!("expected Value");
        };
        assert_eq!(no_grp["ready"], true);
        assert_eq!(no_grp["group"], Value::Null);
        assert_eq!(no_grp["groupError"], Value::Null);

        // Missing binding returns ok: true, ready: false, reachable: false + cloudRelayHint
        let missing_dir = temp_test_dir("missing-binding");
        let missing_cfg = make_test_config(&missing_dir, srv.base_url.clone());
        let ToolOutcome::Value(missing_val) = client
            .handle_napcat_status(&missing_cfg, &json!({}))
            .await
        else {
            panic!("expected Value");
        };
        assert_eq!(missing_val["ok"], true);
        assert_eq!(missing_val["ready"], false);
        assert_eq!(missing_val["reachable"], false);
        assert_eq!(missing_val["error"]["code"], "BINDING_MISSING");
        assert_eq!(missing_val["cloudRelayHint"], CLOUD_RELAY_HINT_MESSAGE);

        let _ = fs::remove_dir_all(&missing_dir);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_status_offline_attaches_manual_login_and_cloud_hint() {
        let srv = MockHttpServer::start(|path, _| match path {
            "/get_status" => (
                200,
                vec![("Content-Type".into(), "application/json".into())],
                json!({ "status": "ok", "retcode": 0, "data": { "online": false, "good": true } })
                    .to_string(),
            ),
            "/get_login_info" => (
                503,
                vec![("Content-Type".into(), "application/json".into())],
                json!({ "status": "failed", "retcode": 1 }).to_string(),
            ),
            _ => (404, vec![], "{}".to_string()),
        });

        let dir = temp_test_dir("offline-manual");
        let cfg = make_test_config(&dir, srv.base_url.clone());
        write_sample_binding(&cfg.binding_path);

        let now_ms = DateTime::parse_from_rfc3339("2026-11-24T16:55:00.000Z")
            .unwrap()
            .timestamp_millis();
        fs::write(
            &cfg.supervisor_runtime_path,
            json!({
                "updatedAt": "2026-11-24T16:53:00.000Z",
                "autoOfflineRecovery": { "needsManual": true }
            })
            .to_string(),
        )
        .unwrap();

        let client = OneBotClient::new(&cfg);
        let ToolOutcome::Value(val) = client.status_at(&cfg, &json!({}), now_ms).await else {
            panic!("expected Value");
        };
        assert_eq!(val["ok"], true);
        assert_eq!(val["ready"], false);
        assert_eq!(val["reachable"], true);
        assert_eq!(val["manualLoginRequired"], true);
        assert_eq!(val["offlineReason"], "manual_quick_login_required");
        assert_eq!(val["localRecoveryEntry"], "restart-napcat-qr-login.ps1");
        assert_eq!(val["cloudRelayHint"], CLOUD_RELAY_HINT_MESSAGE);
        assert_eq!(val["error"]["code"], "ONEBOT_HTTP_ERROR");
        assert!(val.get("identity").is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_status_connection_refused_cross_checks_barrier() {
        let unused_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = unused_listener.local_addr().unwrap().port();
        drop(unused_listener);

        let dir = temp_test_dir("refused-barrier");
        let cfg = make_test_config(&dir, format!("http://127.0.0.1:{closed_port}"));
        write_sample_binding(&cfg.binding_path);

        let now_ms = DateTime::parse_from_rfc3339("2026-11-24T16:55:00.000Z")
            .unwrap()
            .timestamp_millis();
        let stopped_at = now_ms - 1000;

        fs::write(
            &cfg.supervisor_runtime_path,
            json!({
                "state": "running",
                "updatedAt": "2026-11-24T16:55:00.000Z",
                "login": { "blocked": true },
                "autoOfflineRecovery": {
                    "needsManual": true,
                    "manualAfterVerifiedStopAt": stopped_at
                }
            })
            .to_string(),
        )
        .unwrap();

        let barrier_path = cfg
            .supervisor_runtime_path
            .parent()
            .unwrap()
            .join("napcat-offline-recovery.json");

        let client = OneBotClient::new(&cfg);

        // Without barrier file -> no manual login hint
        let ToolOutcome::Value(no_barrier) = client.status_at(&cfg, &json!({}), now_ms).await
        else {
            panic!("expected Value");
        };
        assert_eq!(no_barrier["reachable"], false);
        assert_eq!(no_barrier["error"]["code"], "ONEBOT_NETWORK_ERROR");
        assert!(no_barrier.get("manualLoginRequired").is_none());
        assert_eq!(no_barrier["cloudRelayHint"], CLOUD_RELAY_HINT_MESSAGE);

        // With mismatched barrier stoppedAt -> still no manual login hint
        let make_barrier = |ts: i64| {
            json!({
                "schemaVersion": 1,
                "root": null,
                "offlineSince": null,
                "attemptAt": null,
                "readySince": null,
                "lastReadyAt": null,
                "rearmed": false,
                "needsManual": true,
                "manualAfterVerifiedStopAt": ts,
                "noticeAt": null,
                "noticeAttemptAt": null,
                "noticeRetryAt": null
            })
        };
        fs::write(&barrier_path, make_barrier(stopped_at - 1).to_string()).unwrap();
        let ToolOutcome::Value(mismatch) = client.status_at(&cfg, &json!({}), now_ms).await else {
            panic!("expected Value");
        };
        assert!(mismatch.get("manualLoginRequired").is_none());

        // With exact matching barrier -> manualLoginRequired = true
        fs::write(&barrier_path, make_barrier(stopped_at).to_string()).unwrap();
        let ToolOutcome::Value(matched) = client.status_at(&cfg, &json!({}), now_ms).await else {
            panic!("expected Value");
        };
        assert_eq!(matched["manualLoginRequired"], true);
        assert_eq!(matched["offlineReason"], "manual_quick_login_required");
        assert_eq!(matched["localRecoveryEntry"], "restart-napcat-qr-login.ps1");

        // Barrier with UTF-8 BOM must be rejected strictly (matching napcat-offline-recovery.mjs)
        let bom_barrier = format!("\u{FEFF}{}", make_barrier(stopped_at));
        fs::write(&barrier_path, bom_barrier).unwrap();
        let ToolOutcome::Value(bom_rejected) = client.status_at(&cfg, &json!({}), now_ms).await else {
            panic!("expected Value");
        };
        assert!(bom_rejected.get("manualLoginRequired").is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_status_rejects_redirect_without_manual_login_hint() {
        let unused_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = unused_listener.local_addr().unwrap().port();
        drop(unused_listener);

        let redirect_target = format!("http://127.0.0.1:{closed_port}/get_status");
        let srv = MockHttpServer::start(move |_, _| {
            (
                307,
                vec![("Location".into(), redirect_target.clone())],
                String::new(),
            )
        });

        let dir = temp_test_dir("redirect");
        let cfg = make_test_config(&dir, srv.base_url.clone());
        write_sample_binding(&cfg.binding_path);

        let now_ms = DateTime::parse_from_rfc3339("2026-11-24T16:55:00.000Z")
            .unwrap()
            .timestamp_millis();
        let stopped_at = now_ms - 1000;
        fs::write(
            &cfg.supervisor_runtime_path,
            json!({
                "state": "running",
                "updatedAt": "2026-11-24T16:55:00.000Z",
                "login": { "blocked": true },
                "autoOfflineRecovery": { "needsManual": true, "manualAfterVerifiedStopAt": stopped_at }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            cfg.supervisor_runtime_path
                .parent()
                .unwrap()
                .join("napcat-offline-recovery.json"),
            json!({
                "schemaVersion": 1,
                "root": null,
                "offlineSince": null,
                "attemptAt": null,
                "readySince": null,
                "lastReadyAt": null,
                "rearmed": false,
                "needsManual": true,
                "manualAfterVerifiedStopAt": stopped_at,
                "noticeAt": null
            })
            .to_string(),
        )
        .unwrap();

        let client = OneBotClient::new(&cfg);
        let ToolOutcome::Value(val) = client.status_at(&cfg, &json!({}), now_ms).await else {
            panic!("expected Value");
        };
        assert_eq!(val["ready"], false);
        assert_eq!(val["reachable"], false);
        assert_eq!(val["error"]["code"], "ONEBOT_NETWORK_ERROR");
        assert!(val.get("manualLoginRequired").is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_group_file_status_fixed_configured_and_private_error() {
        let srv = MockHttpServer::start(|path, body| {
            let parsed: Value = serde_json::from_str(body).unwrap_or_else(|_| json!({}));
            let json_hdr = vec![("Content-Type".into(), "application/json".into())];
            match path {
                "/get_status" => (
                    200,
                    json_hdr,
                    json!({ "status": "ok", "retcode": 0, "data": { "online": true, "good": true } })
                        .to_string(),
                ),
                "/get_login_info" => (
                    200,
                    json_hdr,
                    json!({ "status": "ok", "retcode": 0, "data": { "user_id": 100001, "nickname": "DevBot" } })
                        .to_string(),
                ),
                "/get_friend_list" => (
                    200,
                    json_hdr,
                    json!({ "status": "ok", "retcode": 0, "data": [{ "user_id": 700001, "nickname": "Owner" }] })
                        .to_string(),
                ),
                "/get_group_info" => {
                    let gid = parsed["group_id"].as_str().unwrap_or("");
                    if gid == "800001" {
                        (
                            200,
                            json_hdr,
                            json!({ "status": "ok", "retcode": 0, "data": { "group_id": 800001, "group_name": "OwnerGroup", "member_count": 3 } })
                                .to_string(),
                        )
                    } else {
                        (
                            200,
                            json_hdr,
                            json!({ "status": "ok", "retcode": 0, "data": { "group_id": 900001, "group_name": "ExampleGroup", "member_count": 4 } })
                                .to_string(),
                        )
                    }
                }
                "/get_group_file_system_info" => (
                    200,
                    json_hdr,
                    json!({ "status": "ok", "retcode": 0, "data": { "file_count": 12, "limit_count": 1500, "used_space": 4096, "total_space": 1073741824 } })
                        .to_string(),
                ),
                "/get_group_root_files" => {
                    let gid = parsed["group_id"].as_str().unwrap_or("");
                    (
                        200,
                        json_hdr,
                        json!({
                            "status": "ok",
                            "retcode": 0,
                            "data": {
                                "files": [{
                                    "file_id": format!("fid-{gid}"),
                                    "file_name": "test.zip",
                                    "file_size": 123,
                                    "busid": 102,
                                    "modify_time": 1783000100,
                                    "uploader": 100001,
                                    "uploader_name": "DevBot"
                                }],
                                "folders": []
                            }
                        })
                        .to_string(),
                    )
                }
                _ => (404, json_hdr, json!({ "status": "failed", "retcode": 1404 }).to_string()),
            }
        });

        let dir = temp_test_dir("group-file-status");
        let cfg = make_test_config(&dir, srv.base_url.clone());
        write_sample_binding(&cfg.binding_path);
        let client = OneBotClient::new(&cfg);

        // Fixed group
        let ToolOutcome::Value(fixed) = client
            .handle_napcat_group_file_status(&cfg, &json!({ "file_count": 25 }))
            .await
        else {
            panic!("expected Value");
        };
        assert_eq!(fixed["ok"], true);
        assert_eq!(fixed["target"]["targetKey"], "fixed-group");
        assert_eq!(fixed["target"]["id"], "900001");
        assert_eq!(fixed["requestedFileCount"], 25);
        assert_eq!(fixed["systemInfo"]["fileCount"], 12);
        assert_eq!(fixed["systemInfo"]["limitCount"], 1500);
        assert_eq!(fixed["returnedFileCount"], 1);
        assert_eq!(fixed["files"][0]["fileId"], "fid-900001");
        assert_eq!(fixed["files"][0]["busId"], 102);
        assert_eq!(fixed["files"][0]["uploader"], "100001");
        assert_eq!(fixed["files"][0]["uploadTime"], Value::Null);

        // Configured group
        let ToolOutcome::Value(configured) = client
            .handle_napcat_group_file_status(&cfg, &json!({ "target_key": "owner_group" }))
            .await
        else {
            panic!("expected Value");
        };
        assert_eq!(configured["ok"], true);
        assert_eq!(configured["target"]["targetKey"], "owner_group");
        assert_eq!(configured["target"]["id"], "800001");
        assert_eq!(configured["target"]["mentionUserId"], "700001");
        assert_eq!(configured["files"][0]["fileId"], "fid-800001");

        // Configured private -> GROUP_FILE_STATUS_PRIVATE_UNSUPPORTED
        let ToolOutcome::Error(private_err) = client
            .handle_napcat_group_file_status(&cfg, &json!({ "target_key": "owner_private" }))
            .await
        else {
            panic!("expected Error");
        };
        assert_eq!(private_err.code, "GROUP_FILE_STATUS_PRIVATE_UNSUPPORTED");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_read_manual_login_status_age_and_iso_bounds() {
        let dir = temp_test_dir("manual-bounds");
        let runtime_path = dir.join("supervisor-runtime.json");
        let now_ms = DateTime::parse_from_rfc3339("2026-11-24T16:55:00.000Z")
            .unwrap()
            .timestamp_millis();
        let offline = json!({ "online": false, "good": true });

        // Exact 150_000 ms age -> accepted
        fs::write(
            &runtime_path,
            json!({
                "updatedAt": "2026-11-24T16:52:30.000Z",
                "autoOfflineRecovery": { "needsManual": true }
            })
            .to_string(),
        )
        .unwrap();
        assert!(read_manual_login_status(
            Some(&offline),
            &runtime_path,
            now_ms,
            false
        ));

        // 150_001 ms age -> rejected
        fs::write(
            &runtime_path,
            json!({
                "updatedAt": "2026-11-24T16:52:29.999Z",
                "autoOfflineRecovery": { "needsManual": true }
            })
            .to_string(),
        )
        .unwrap();
        assert!(!read_manual_login_status(
            Some(&offline),
            &runtime_path,
            now_ms,
            false
        ));

        // Future timestamp (+1 ms) -> rejected
        fs::write(
            &runtime_path,
            json!({
                "updatedAt": "2026-11-24T16:55:00.001Z",
                "autoOfflineRecovery": { "needsManual": true }
            })
            .to_string(),
        )
        .unwrap();
        assert!(!read_manual_login_status(
            Some(&offline),
            &runtime_path,
            now_ms,
            false
        ));

        // Non-canonical ISO string (missing .000) -> rejected
        fs::write(
            &runtime_path,
            json!({
                "updatedAt": "2026-11-24T16:55:00Z",
                "autoOfflineRecovery": { "needsManual": true }
            })
            .to_string(),
        )
        .unwrap();
        assert!(!read_manual_login_status(
            Some(&offline),
            &runtime_path,
            now_ms,
            false
        ));

        let _ = fs::remove_dir_all(&dir);
    }
}
