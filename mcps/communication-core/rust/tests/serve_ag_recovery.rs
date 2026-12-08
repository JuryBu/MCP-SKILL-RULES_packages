//! End-to-end tests for Antigravity fine-grained error classification (preserving Plan 14
//! 4-value `code` contract), zero-extra-message proactive config refresh (using ONLY real LS
//! `GetCascadeTrajectorySteps` fields — rejecting fictional `stepEndOffset` with HTTP 400!),
//! backward-walking `gen_metadata` recovery, cross-path dedupe, circuit breaker & 10+ lock guardian.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use chrono::{Duration as ChronoDuration, SecondsFormat, Utc};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use comm_core::serve::config::AntigravityRecoveryConfig;
use comm_core::serve::engine::ag_recovery::{
    maybe_resolve_proactive_cascade_config, probe_cascade_config_from_gen_meta,
    run_post_send_plan_model_recovery, tick_idle_antigravity_recovery_across_endpoints,
    tick_idle_antigravity_recovery_on_endpoint, AgRecoveryState, GenMetaConfigResult,
};
use comm_core::serve::hosts::antigravity::{
    classify_error_step, evaluate_execution_failure, is_recovery_client_message_id,
    is_root_live_conversation_summary, user_input_step_has_valid_config, AntigravityLsClient,
    ErrorRetryability, ResolvedLsEndpoint, AUTO_RECOVERY_SUFFIX,
};

fn iso(dt: chrono::DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[test]
fn error_classifier_preserves_4value_contract_and_splits_detail_codes_accurately() {
    // 1) 400 Location not supported -> code="api_error" (4-value parity), detail_code="location_not_supported", Never
    let loc = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "metadata": { "createdAt": "2026-12-08T18:00:00.000Z" },
        "errorMessage": {
            "shouldShowUser": true,
            "error": {
                "errorCode": 400,
                "errorId": "err-loc-1",
                "userErrorMessage": "Agent execution terminated due to error.",
                "shortError": "FAILED_PRECONDITION (code 400): User location is not supported for the API use.",
                "details": "{\"error\":{\"code\":400,\"status\":\"FAILED_PRECONDITION\"}}"
            }
        }
    });
    let c_loc = classify_error_step(&loc).unwrap();
    assert_eq!(c_loc.code, "api_error");
    assert_eq!(c_loc.detail_code, "location_not_supported");
    assert_eq!(c_loc.retryability, ErrorRetryability::Never);

    // 2) 400 INVALID_ARGUMENT (transient) vs fatal 400 (`API key not valid`, `Prompt is too long`)
    let inv = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "metadata": { "createdAt": "2026-12-08T18:00:00.000Z" },
        "errorMessage": {
            "shouldShowUser": true,
            "error": {
                "errorCode": 400,
                "errorId": "err-inv-1",
                "userErrorMessage": "Agent execution terminated due to error.",
                "shortError": "INVALID_ARGUMENT (code 400): Request contains an invalid argument."
            }
        }
    });
    let c_inv = classify_error_step(&inv).unwrap();
    assert_eq!(c_inv.code, "api_error");
    assert_eq!(c_inv.detail_code, "invalid_argument");
    assert_eq!(c_inv.retryability, ErrorRetryability::TransientLimited);

    let bad_key = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": {
            "errorCode": 400,
            "shortError": "INVALID_ARGUMENT (code 400): API key not valid. Please pass a valid API key."
        } }
    });
    let c_key = classify_error_step(&bad_key).unwrap();
    assert_eq!(c_key.code, "api_error");
    assert_eq!(c_key.detail_code, "auth_forbidden");
    assert_eq!(c_key.retryability, ErrorRetryability::Never);

    let too_long = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": {
            "errorCode": 400,
            "shortError": "INVALID_ARGUMENT (code 400): Prompt is too long; exceeds the maximum number of tokens."
        } }
    });
    let c_long = classify_error_step(&too_long).unwrap();
    assert_eq!(c_long.detail_code, "fatal_request_error");
    assert_eq!(c_long.retryability, ErrorRetryability::Never);

    // 3) 404 transient vs 404 model removed (`models/... is not found` -> Never!)
    let nf = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": {
            "errorCode": 404,
            "shortError": "NOT_FOUND (code 404): Requested entity was not found."
        } }
    });
    assert_eq!(classify_error_step(&nf).unwrap().detail_code, "not_found");
    assert_eq!(classify_error_step(&nf).unwrap().retryability, ErrorRetryability::TransientLimited);

    let model_gone = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": {
            "errorCode": 404,
            "shortError": "NOT_FOUND (code 404): models/gemini-deprecated-1 is not found for API version v1beta"
        } }
    });
    assert_eq!(classify_error_step(&model_gone).unwrap().detail_code, "fatal_request_error");
    assert_eq!(classify_error_step(&model_gone).unwrap().retryability, ErrorRetryability::Never);

    // 4) fullError MUST still be scanned even when generic userErrorMessage is non-empty!
    let full_only_loc = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": {
            "errorCode": 400,
            "userErrorMessage": "Agent execution terminated due to error.",
            "fullError": "HTTP 400: FAILED_PRECONDITION: User location is not supported for the API use."
        } }
    });
    assert_eq!(classify_error_step(&full_only_loc).unwrap().detail_code, "location_not_supported");
    assert_eq!(classify_error_step(&full_only_loc).unwrap().retryability, ErrorRetryability::Never);

    // 5) Local parse EOF MUST NOT be misclassified as network_transient, while HTTPS stream EOF IS!
    let parse_eof = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": { "shortError": "failed to parse json config: unexpected EOF" } }
    });
    assert_eq!(classify_error_step(&parse_eof).unwrap().retryability, ErrorRetryability::Never);

    let net_eof = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": { "shortError": "Post https://host/v1internal:streamGenerateContent: EOF" } }
    });
    assert_eq!(classify_error_step(&net_eof).unwrap().code, "api_error");
    assert_eq!(classify_error_step(&net_eof).unwrap().detail_code, "network_transient");
    assert_eq!(classify_error_step(&net_eof).unwrap().retryability, ErrorRetryability::TransientLimited);

    // 6) Non-plan-model construct executor failure -> code="executor_error", Never
    let broken_exec = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": {
            "errorCode": 2,
            "shortError": "failed to construct executor: parse members.json: invalid character"
        } }
    });
    let c_broken = classify_error_step(&broken_exec).unwrap();
    assert_eq!(c_broken.code, "executor_error");
    assert_eq!(c_broken.detail_code, "executor_construct_error");
    assert_eq!(c_broken.retryability, ErrorRetryability::Never);

    // 7) evaluate_execution_failure preserves 4-value `code` AND exposes `detail_code` & `retryable`
    let eval = evaluate_execution_failure(&[loc], Some("CASCADE_RUN_STATUS_IDLE"), None).unwrap();
    assert_eq!(eval.code, "api_error");
    assert_eq!(eval.detail_code.as_deref(), Some("location_not_supported"));
    assert_eq!(eval.retryable, Some(false));

    // Helpers
    assert!(is_recovery_client_message_id("abc:plan-model-recovery"));
    assert!(is_recovery_client_message_id(&format!("guardian-123{AUTO_RECOVERY_SUFFIX}")));
    assert!(!is_recovery_client_message_id("normal-delivery-id"));
    assert!(!is_root_live_conversation_summary("sub-1", &json!({
        "summary": "Sub",
        "stepCount": 20,
        "lastUserInputStepIndex": 1,
        "trajectoryMetadata": { "parentConversationId": "root-1", "nestingDepth": 1 }
    })));
    assert!(!is_root_live_conversation_summary("sub-2", &json!({
        "summary": "SubMismatchRoot",
        "stepCount": 20,
        "lastUserInputStepIndex": 1,
        "trajectoryMetadata": { "rootConversationId": "different-root" }
    })));
    assert!(!user_input_step_has_valid_config(&json!({
        "type": "CORTEX_STEP_TYPE_USER_INPUT",
        "status": "CORTEX_STEP_STATUS_CLEARED",
        "userInput": { "userConfig": { "plannerConfig": { "planModel": "MODEL_PLACEHOLDER_M535" } } }
    })));
}

#[derive(Default)]
struct MockLsData {
    summaries: HashMap<String, Value>,
    steps_by_cid: HashMap<String, Vec<Value>>,
    gen_meta_by_cid: HashMap<String, Vec<Value>>,
    /// Simulate 4 MiB ResponseTooLarge when `generatorMetadataOffset < threshold` for a cid
    gen_meta_too_large_below: HashMap<String, usize>,
    /// Simulate HTTP 500 on gen_meta for transient probe error test
    gen_meta_fail_500: AtomicBool,
    sent_messages: Vec<Value>,
    all_traj_hits: AtomicUsize,
    steps_hits: AtomicUsize,
    gen_meta_hits: AtomicUsize,
    unknown_field_400_hits: AtomicUsize,
    mutate_race_cid: Option<String>,
    race_triggered: AtomicBool,
}

async fn spawn_strict_mock_ls(data: Arc<Mutex<MockLsData>>) -> (u16, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let data_c = Arc::clone(&data);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 65536];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let first_line = raw.lines().next().unwrap_or("");
                let path = first_line.split_whitespace().nth(1).unwrap_or("");
                let body_str = raw.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("{}");
                let req_json: Value = serde_json::from_str(body_str).unwrap_or_else(|_| json!({}));

                let (status_line, body_bytes): (&str, Vec<u8>) = {
                    let mut st = data_c.lock().unwrap();
                    if path.ends_with("/GetAllCascadeTrajectories") {
                        st.all_traj_hits.fetch_add(1, Ordering::SeqCst);
                        ("HTTP/1.1 200 OK", json!({ "trajectorySummaries": st.summaries }).to_string().into_bytes())
                    } else if path.ends_with("/GetCascadeTrajectorySteps") {
                        st.steps_hits.fetch_add(1, Ordering::SeqCst);
                        // STRICT REAL PROTOBUF GUARD: reject unknown fields like `stepEndOffset` with HTTP 400!
                        let has_unknown = req_json
                            .as_object()
                            .is_some_and(|obj| {
                                obj.keys().any(|k| {
                                    !matches!(
                                        k.as_str(),
                                        "cascadeId" | "stepOffset" | "verbosity" | "trajectoryVerbosity" | "disableRehydration"
                                    )
                                })
                            });
                        if has_unknown {
                            st.unknown_field_400_hits.fetch_add(1, Ordering::SeqCst);
                            ("HTTP/1.1 400 Bad Request", b"{\"code\":\"invalid_argument\",\"message\":\"unknown field\"}".to_vec())
                        } else {
                            let cid = req_json["cascadeId"].as_str().unwrap_or("");
                            let off = req_json["stepOffset"].as_u64().unwrap_or(0) as usize;
                            let all = st.steps_by_cid.get(cid).cloned().unwrap_or_default();
                            let sliced = if off >= all.len() { vec![] } else { all[off..].to_vec() };
                            ("HTTP/1.1 200 OK", json!({ "steps": sliced }).to_string().into_bytes())
                        }
                    } else if path.ends_with("/GetCascadeTrajectoryGeneratorMetadata") {
                        st.gen_meta_hits.fetch_add(1, Ordering::SeqCst);
                        if st.gen_meta_fail_500.load(Ordering::SeqCst) {
                            ("HTTP/1.1 500 Internal Server Error", b"{}".to_vec())
                        } else {
                            let cid = req_json["cascadeId"].as_str().unwrap_or("");
                            if st.mutate_race_cid.as_deref() == Some(cid)
                                && !st.race_triggered.swap(true, Ordering::SeqCst)
                            {
                                if let Some(s) = st.summaries.get_mut(cid) {
                                    s["status"] = json!("CASCADE_RUN_STATUS_RUNNING");
                                }
                            }
                            let off = req_json["generatorMetadataOffset"].as_u64().unwrap_or(0) as usize;
                            let too_large_thresh = st.gen_meta_too_large_below.get(cid).copied().unwrap_or(0);
                            if off < too_large_thresh {
                                // Emit >4 MiB payload to trigger real `AntigravityLsError::ResponseTooLarge`!
                                let huge = vec![b'x'; 4 * 1024 * 1024 + 128];
                                ("HTTP/1.1 200 OK", huge)
                            } else {
                                let all = st.gen_meta_by_cid.get(cid).cloned().unwrap_or_default();
                                let sliced = if off >= all.len() { vec![] } else { all[off..].to_vec() };
                                ("HTTP/1.1 200 OK", json!({ "generatorMetadata": sliced }).to_string().into_bytes())
                            }
                        }
                    } else if path.ends_with("/SendUserCascadeMessage") {
                        st.sent_messages.push(req_json);
                        ("HTTP/1.1 200 OK", b"{}".to_vec())
                    } else {
                        ("HTTP/1.1 200 OK", b"{}".to_vec())
                    }
                };

                let header = format!(
                    "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body_bytes.len()
                );
                let _ = sock.write_all(header.as_bytes()).await;
                let _ = sock.write_all(&body_bytes).await;
            });
        }
    });
    (port, handle)
}

fn mock_endpoint(port: u16) -> ResolvedLsEndpoint {
    ResolvedLsEndpoint {
        pid: 1234,
        csrf: "test-csrf-token".to_string(),
        ports: vec![port],
        known_http_port: Some(port),
        known_https_port: None,
        host_pid: None,
        host_ports: vec![],
    }
}

fn make_gen_meta(model: &str) -> Vec<Value> {
    vec![
        json!({
            "plannerConfig": { "planModel": model, "declarativeMixinConfig": { "enabled": true } },
            "chatModel": { "model": model },
            "stepIndices": [1, 2]
        }),
        json!({
            "plannerConfig": { "planModel": model },
            "chatModel": { "model": "MODEL_FLASH_COMPACT" },
            "stepIndices": [3]
        }),
    ]
}

#[tokio::test]
async fn proactive_refresh_uses_real_proto_fields_and_invalidates_on_compaction() {
    let now = Utc::now();
    let data = Arc::new(Mutex::new(MockLsData::default()));
    {
        let mut st = data.lock().unwrap();
        // Conv A: starts healthy with userConfig
        st.steps_by_cid.insert(
            "conv-a".into(),
            vec![
                json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
                json!({
                    "type": "CORTEX_STEP_TYPE_USER_INPUT",
                    "status": "CORTEX_STEP_STATUS_DONE",
                    "userInput": { "userConfig": { "plannerConfig": { "planModel": "MODEL_PLACEHOLDER_M535" } } }
                }),
            ],
        );
        st.gen_meta_by_cid.insert("conv-a".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));

        // Conv B: lastUserInputStepIndex is 50 steps ago with NO checkpoint in tail -> MUST NOT guess/override!
        let mut long_no_cp = Vec::new();
        long_no_cp.push(json!({
            "type": "CORTEX_STEP_TYPE_USER_INPUT",
            "status": "CORTEX_STEP_STATUS_DONE",
            "userInput": { "userConfig": { "plannerConfig": { "planModel": "MODEL_PLACEHOLDER_M535" } } }
        }));
        for _ in 0..45 {
            long_no_cp.push(json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }));
        }
        st.steps_by_cid.insert("conv-b-old-ui-no-cp".into(), long_no_cp);
        st.gen_meta_by_cid.insert("conv-b-old-ui-no-cp".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));
    }

    let (port, server) = spawn_strict_mock_ls(Arc::clone(&data)).await;
    let ag = AntigravityLsClient::new(PathBuf::from("dummy.exe"), None, 5_000);
    let ep = mock_endpoint(port);
    let cfg = AntigravityRecoveryConfig::default();
    let state = AgRecoveryState::new_at(now);

    // 1) Conv A healthy -> returns None, zero unknown fields, cached on same (idx, stepCount)
    let sum_a1 = json!({ "stepCount": 2, "lastUserInputStepIndex": 1 });
    assert!(maybe_resolve_proactive_cascade_config(&cfg, &state, &ag, &ep, "conv-a", &sum_a1, now).await.is_none());
    let hits1 = data.lock().unwrap().steps_hits.load(Ordering::SeqCst);
    assert!(maybe_resolve_proactive_cascade_config(&cfg, &state, &ag, &ep, "conv-a", &sum_a1, now + ChronoDuration::seconds(30)).await.is_none());
    assert_eq!(data.lock().unwrap().steps_hits.load(Ordering::SeqCst), hits1, "same stepCount must hit cache");

    // 2) Compaction happens on Conv A (same lastUserInputStepIndex=1 marked CLEARED + CHECKPOINT added -> stepCount=3)!
    {
        let mut st = data.lock().unwrap();
        let steps = st.steps_by_cid.get_mut("conv-a").unwrap();
        steps[1]["status"] = json!("CORTEX_STEP_STATUS_CLEARED");
        steps.push(json!({ "type": "CORTEX_STEP_TYPE_CHECKPOINT", "status": "CORTEX_STEP_STATUS_DONE" }));
    }
    let sum_a2 = json!({ "stepCount": 3, "lastUserInputStepIndex": 1 });
    let recovered = maybe_resolve_proactive_cascade_config(&cfg, &state, &ag, &ep, "conv-a", &sum_a2, now + ChronoDuration::seconds(40))
        .await
        .expect("compaction advancing stepCount MUST invalidate cache and recover original cascadeConfig");
    assert_eq!(recovered["plannerConfig"]["planModel"], "MODEL_PLACEHOLDER_M535");

    // 3) Conv B (old USER_INPUT >32 steps ago, NO tail checkpoint) -> conservative None, 0 gen_meta calls!
    let gm_before = data.lock().unwrap().gen_meta_hits.load(Ordering::SeqCst);
    let sum_b = json!({ "stepCount": 46, "lastUserInputStepIndex": 0 });
    assert!(maybe_resolve_proactive_cascade_config(&cfg, &state, &ag, &ep, "conv-b-old-ui-no-cp", &sum_b, now).await.is_none());
    assert_eq!(data.lock().unwrap().gen_meta_hits.load(Ordering::SeqCst), gm_before);

    // Confirm zero unknown-field HTTP 400s occurred!
    assert_eq!(data.lock().unwrap().unknown_field_400_hits.load(Ordering::SeqCst), 0);
    server.abort();
}

#[tokio::test]
async fn gen_meta_binary_search_walks_backward_past_trailing_compact_entries() {
    let data = Arc::new(Mutex::new(MockLsData::default()));
    {
        let mut st = data.lock().unwrap();
        // Build 60 generator metadata entries:
        // 0..39 -> triggers 4 MiB ResponseTooLarge
        // 40..47 -> valid MODEL_PLACEHOLDER_M535
        // 48..59 -> trailing MODEL_FLASH_COMPACT mismatches (12 compaction entries!)
        let mut entries = Vec::new();
        for i in 0..60u64 {
            if i < 48 {
                entries.push(json!({
                    "plannerConfig": { "planModel": "MODEL_PLACEHOLDER_M535", "declarativeMixinConfig": { "enabled": true } },
                    "chatModel": { "model": "MODEL_PLACEHOLDER_M535" },
                    "stepIndices": [i * 2]
                }));
            } else {
                entries.push(json!({
                    "plannerConfig": { "planModel": "MODEL_PLACEHOLDER_M535" },
                    "chatModel": { "model": "MODEL_FLASH_COMPACT" },
                    "stepIndices": [i * 2]
                }));
            }
        }
        st.gen_meta_by_cid.insert("conv-big".into(), entries);
        st.gen_meta_too_large_below.insert("conv-big".into(), 40);
    }

    let (port, server) = spawn_strict_mock_ls(Arc::clone(&data)).await;
    let ag = AntigravityLsClient::new(PathBuf::from("dummy.exe"), None, 5_000);
    let ep = mock_endpoint(port);

    // prev_step_count = 130 -> binary search lands around 50+ (all compact!) -> MUST walk backward to 40..47 and find M535!
    let res = probe_cascade_config_from_gen_meta(&ag, &ep, "conv-big", 130).await;
    match res {
        GenMetaConfigResult::Found(cfg) => {
            assert_eq!(cfg["plannerConfig"]["planModel"], "MODEL_PLACEHOLDER_M535");
        }
        other => panic!("expected Found(M535) via backward walk past compact entries, got {other:?}"),
    }

    server.abort();
}

#[tokio::test]
async fn idle_guardian_locks_grace_wakeup_cross_path_dedupe_and_circuit_breaker() {
    let now = Utc::now();
    let started_at = now - ChronoDuration::minutes(5);
    let data = Arc::new(Mutex::new(MockLsData::default()));

    let mk_root = |cid: &str, title: &str, step_count: u64, lmt: chrono::DateTime<Utc>, term: &str| {
        json!({
            "summary": title,
            "stepCount": step_count,
            "status": "CASCADE_RUN_STATUS_IDLE",
            "lastModifiedTime": iso(lmt),
            "lastUserInputStepIndex": 1,
            "latestExecutorTerminationReason": term,
            "trajectoryMetadata": { "rootConversationId": cid }
        })
    };
    let mk_steps = |err_step: Value| {
        vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-1" } }),
            json!({ "type": "CORTEX_STEP_TYPE_CHECKPOINT", "status": "CORTEX_STEP_STATUS_DONE" }),
            err_step,
        ]
    };
    let mk_err = |code_num: i64, eid: Option<&str>, short: &str, show: bool, at: chrono::DateTime<Utc>| {
        let mut eobj = json!({ "errorCode": code_num, "shortError": short });
        if let Some(id) = eid {
            eobj["errorId"] = json!(id);
        }
        json!({
            "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
            "status": "CORTEX_STEP_STATUS_DONE",
            "metadata": { "createdAt": iso(at) },
            "errorMessage": { "shouldShowUser": show, "error": eobj }
        })
    };

    {
        let mut st = data.lock().unwrap();
        // === 3 POSITIVE CASES ===
        // P1: classic [404 NOT_FOUND] -> [plan_model_not_specified] escalation pair (different detail_code -> MUST rescue!)
        st.summaries.insert("conv-p1-pair".into(), mk_root("conv-p1-pair", "主对话P1", 5, now - ChronoDuration::seconds(45), "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL"));
        st.steps_by_cid.insert("conv-p1-pair".into(), vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-1" } }),
            json!({ "type": "CORTEX_STEP_TYPE_CHECKPOINT", "status": "CORTEX_STEP_STATUS_DONE" }),
            mk_err(404, Some("eid-p1-404"), "NOT_FOUND (code 404): Requested entity was not found.", true, now - ChronoDuration::seconds(340)),
            mk_err(2, Some("eid-p1-pm"), "failed to construct executor: plan model not specified; you must specify a valid model", true, now - ChronoDuration::seconds(45)),
        ]);
        st.gen_meta_by_cid.insert("conv-p1-pair".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));

        // P2: 404 NOT_FOUND confirmed termination stuck for 200s
        st.summaries.insert("conv-p2-404".into(), mk_root("conv-p2-404", "主对话P2", 4, now - ChronoDuration::seconds(200), "EXECUTOR_TERMINATION_REASON_ERROR"));
        st.steps_by_cid.insert("conv-p2-404".into(), mk_steps(mk_err(404, Some("eid-404-1"), "NOT_FOUND (code 404): Requested entity was not found.", true, now - ChronoDuration::seconds(200))));
        st.gen_meta_by_cid.insert("conv-p2-404".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));

        // P3: 400 INVALID_ARGUMENT confirmed termination stuck for 210s
        st.summaries.insert("conv-p3-400inv".into(), mk_root("conv-p3-400inv", "主对话P3", 4, now - ChronoDuration::seconds(210), "EXECUTOR_TERMINATION_REASON_ERROR"));
        st.steps_by_cid.insert("conv-p3-400inv".into(), mk_steps(mk_err(400, Some("eid-400inv-1"), "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, now - ChronoDuration::seconds(210))));
        st.gen_meta_by_cid.insert("conv-p3-400inv".into(), make_gen_meta("MODEL_PLACEHOLDER_M528"));

        // === NEGATIVE CASES (ALL ZERO WAKEUPS AT `now`) ===
        // N1: 400 Location (送中)
        st.summaries.insert("conv-n1-loc".into(), mk_root("conv-n1-loc", "送中", 4, now - ChronoDuration::seconds(240), "EXECUTOR_TERMINATION_REASON_ERROR"));
        st.steps_by_cid.insert("conv-n1-loc".into(), mk_steps(mk_err(400, Some("eid-loc"), "FAILED_PRECONDITION (code 400): User location is not supported for the API use.", true, now - ChronoDuration::seconds(240))));
        st.gen_meta_by_cid.insert("conv-n1-loc".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));

        // N2: 400 API key not valid (fatal auth)
        st.summaries.insert("conv-n2-apikey".into(), mk_root("conv-n2-apikey", "坏Key", 4, now - ChronoDuration::seconds(240), "EXECUTOR_TERMINATION_REASON_ERROR"));
        st.steps_by_cid.insert("conv-n2-apikey".into(), mk_steps(mk_err(400, Some("eid-key"), "INVALID_ARGUMENT (code 400): API key not valid.", true, now - ChronoDuration::seconds(240))));
        st.gen_meta_by_cid.insert("conv-n2-apikey".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));

        // N3: 404 model removed
        st.summaries.insert("conv-n3-model404".into(), mk_root("conv-n3-model404", "模型下线", 4, now - ChronoDuration::seconds(240), "EXECUTOR_TERMINATION_REASON_ERROR"));
        st.steps_by_cid.insert("conv-n3-model404".into(), mk_steps(mk_err(404, Some("eid-m404"), "NOT_FOUND (code 404): models/gemini-old is not found", true, now - ChronoDuration::seconds(240))));
        st.gen_meta_by_cid.insert("conv-n3-model404".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));

        // N4: Consecutive bare plan_model errors (bare-error anti-self-loop guard!)
        st.summaries.insert("conv-n4-bareloop".into(), mk_root("conv-n4-bareloop", "裸错连撞", 5, now - ChronoDuration::seconds(60), "EXECUTOR_TERMINATION_REASON_ERROR"));
        st.steps_by_cid.insert("conv-n4-bareloop".into(), vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-1" } }),
            json!({ "type": "CORTEX_STEP_TYPE_CHECKPOINT", "status": "CORTEX_STEP_STATUS_DONE" }),
            mk_err(2, Some("eid-bl-1"), "failed to construct executor: plan model not specified", true, now - ChronoDuration::seconds(120)),
            mk_err(2, Some("eid-bl-2"), "failed to construct executor: plan model not specified", true, now - ChronoDuration::seconds(60)),
        ]);
        st.gen_meta_by_cid.insert("conv-n4-bareloop".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));

        // N5: Pre-boot old plan_model error (>10m before started_at!)
        st.summaries.insert("conv-n5-preboot".into(), mk_root("conv-n5-preboot", "重启前旧错", 4, started_at - ChronoDuration::minutes(12), "EXECUTOR_TERMINATION_REASON_ERROR"));
        st.steps_by_cid.insert("conv-n5-preboot".into(), mk_steps(mk_err(2, Some("eid-preboot"), "failed to construct executor: plan model not specified", true, started_at - ChronoDuration::minutes(12))));
        st.gen_meta_by_cid.insert("conv-n5-preboot".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));

        // N6: Too fresh now (only 5s old < 20s grace) -> MUST be skipped at `now`, THEN RESCUED at `now + 30s`!
        st.summaries.insert("conv-n6-fresh-then-rescue".into(), mk_root("conv-n6-fresh-then-rescue", "宽限后救活", 4, now - ChronoDuration::seconds(5), "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL"));
        st.steps_by_cid.insert("conv-n6-fresh-then-rescue".into(), mk_steps(mk_err(2, Some("eid-fresh-1"), "failed to construct executor: plan model not specified", true, now - ChronoDuration::seconds(5))));
        st.gen_meta_by_cid.insert("conv-n6-fresh-then-rescue".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));

        // N7: User canceled, subagent, shouldShowUser=false, race-to-RUNNING
        st.summaries.insert("conv-n7-cancel".into(), mk_root("conv-n7-cancel", "手停", 4, now - ChronoDuration::seconds(60), "EXECUTOR_TERMINATION_REASON_USER_CANCELED"));
        st.steps_by_cid.insert("conv-n7-cancel".into(), mk_steps(mk_err(2, Some("eid-c"), "plan model not specified", true, now - ChronoDuration::seconds(60))));
        st.gen_meta_by_cid.insert("conv-n7-cancel".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));

        st.summaries.insert("conv-n8-sub".into(), json!({
            "summary": "子代理", "stepCount": 4, "status": "CASCADE_RUN_STATUS_IDLE",
            "lastModifiedTime": iso(now - ChronoDuration::seconds(60)), "lastUserInputStepIndex": 1,
            "trajectoryMetadata": { "parentConversationId": "root", "nestingDepth": 1 }
        }));
        st.steps_by_cid.insert("conv-n8-sub".into(), mk_steps(mk_err(2, Some("eid-s"), "plan model not specified", true, now - ChronoDuration::seconds(60))));
        st.gen_meta_by_cid.insert("conv-n8-sub".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));

        st.summaries.insert("conv-n9-noshow".into(), mk_root("conv-n9-noshow", "内重试", 4, now - ChronoDuration::seconds(60), "EXECUTOR_TERMINATION_REASON_ERROR"));
        st.steps_by_cid.insert("conv-n9-noshow".into(), mk_steps(mk_err(2, Some("eid-ns"), "plan model not specified", false, now - ChronoDuration::seconds(60))));
        st.gen_meta_by_cid.insert("conv-n9-noshow".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));

        st.summaries.insert("conv-n10-race".into(), mk_root("conv-n10-race", "竞态", 4, now - ChronoDuration::seconds(60), "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL"));
        st.steps_by_cid.insert("conv-n10-race".into(), mk_steps(mk_err(2, Some("eid-r"), "plan model not specified", true, now - ChronoDuration::seconds(60))));
        st.gen_meta_by_cid.insert("conv-n10-race".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));
        st.mutate_race_cid = Some("conv-n10-race".into());
    }

    let (port, server) = spawn_strict_mock_ls(Arc::clone(&data)).await;
    let ag = AntigravityLsClient::new(PathBuf::from("dummy.exe"), None, 5_000);
    let ep = mock_endpoint(port);
    let cfg = AntigravityRecoveryConfig::default();
    let state = AgRecoveryState::new_at(started_at);

    // Tick 1 at `now`: wakes ONLY P1, P2, P3
    assert_eq!(tick_idle_antigravity_recovery_on_endpoint(&cfg, &state, &ag, &ep, now).await, 3);

    // Tick 2 at `now + 30s`: `conv-n6-fresh-then-rescue` (now 35s > 20s grace) MUST now wake!
    let t_plus_30 = now + ChronoDuration::seconds(30);
    assert_eq!(tick_idle_antigravity_recovery_on_endpoint(&cfg, &state, &ag, &ep, t_plus_30).await, 1);

    // Cross-path dedupe WITHOUT errorId + probe-before-claim resilience:
    let no_eid_at = t_plus_30 - ChronoDuration::seconds(40);
    {
        let mut st = data.lock().unwrap();
        st.summaries.insert("conv-crosspath".into(), mk_root("conv-crosspath", "跨路径无ID", 4, no_eid_at, "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL"));
        st.steps_by_cid.insert("conv-crosspath".into(), mk_steps(mk_err(2, None, "failed to construct executor: plan model not specified", true, no_eid_at)));
        st.gen_meta_by_cid.insert("conv-crosspath".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));
        // Force transient HTTP 500 on gen_meta first!
        st.gen_meta_fail_500.store(true, Ordering::SeqCst);
    }
    // 600ms post-send path hits 500 -> returns false and MUST NOT burn dedupe/cooldown!
    assert!(!run_post_send_plan_model_recovery(&cfg, &state, &ag, &ep, "conv-crosspath", "del-1", 3, t_plus_30).await);
    // Restore gen_meta -> 600ms path succeeds NOW!
    data.lock().unwrap().gen_meta_fail_500.store(false, Ordering::SeqCst);
    assert!(run_post_send_plan_model_recovery(&cfg, &state, &ag, &ep, "conv-crosspath", "del-1", 3, t_plus_30).await);
    // Advance past 5m cooldown (`+6m`): 30s guardian MUST recognize unified `step:3:<occ>` fingerprint and NOT duplicate!
    let t_plus_6m = t_plus_30 + ChronoDuration::minutes(6);
    assert_eq!(tick_idle_antigravity_recovery_on_endpoint(&cfg, &state, &ag, &ep, t_plus_6m).await, 0);

    // Circuit breaker test (strictly monotonic clock!): 1st recovery already happened at t_plus_30;
    // once real progress occurs at step 4 (>= baseline 4), 2nd distinct error at +6m succeeds,
    // and 3rd distinct error at +12m MUST be blocked by 2/30m circuit breaker!
    let err2_at = t_plus_6m - ChronoDuration::seconds(30);
    {
        let mut st = data.lock().unwrap();
        st.summaries.insert("conv-crosspath".into(), mk_root("conv-crosspath", "跨路径无ID", 6, err2_at, "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL"));
        st.steps_by_cid.insert("conv-crosspath".into(), vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-2" } }),
            json!({ "type": "CORTEX_STEP_TYPE_CHECKPOINT", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_CHECKPOINT", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            mk_err(2, Some("eid-cb-2"), "failed to construct executor: plan model not specified", true, err2_at),
        ]);
    }
    assert_eq!(tick_idle_antigravity_recovery_on_endpoint(&cfg, &state, &ag, &ep, t_plus_6m).await, 1);

    let t_plus_12m = t_plus_6m + ChronoDuration::minutes(6);
    let err3_at = t_plus_12m - ChronoDuration::seconds(30);
    {
        let mut st = data.lock().unwrap();
        st.summaries.insert("conv-crosspath".into(), mk_root("conv-crosspath", "跨路径无ID", 8, err3_at, "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL"));
        st.steps_by_cid.insert("conv-crosspath".into(), vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-3" } }),
            json!({ "type": "CORTEX_STEP_TYPE_CHECKPOINT", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_CHECKPOINT", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_CHECKPOINT", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_CHECKPOINT", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            mk_err(2, Some("eid-cb-3"), "failed to construct executor: plan model not specified", true, err3_at),
        ]);
    }
    assert_eq!(
        tick_idle_antigravity_recovery_on_endpoint(&cfg, &state, &ag, &ep, t_plus_12m).await,
        0,
        "3rd recovery within 30m sliding window MUST be blocked by circuit breaker"
    );

    // Permanent bare-error baseline test (dedicated conv, strictly monotonic clock past 30m sliding window!):
    // Even 35m after recovery #1 (when sliding window has completely expired!), if NO real progress
    // occurred since baseline (step 4), a fresh bare error step MUST still be blocked permanently!
    let t_bare_0 = t_plus_12m;
    let bare_err1_at = t_bare_0 - ChronoDuration::seconds(35);
    {
        let mut st = data.lock().unwrap();
        st.summaries.insert("conv-bare-35m".into(), mk_root("conv-bare-35m", "永久基线防环", 4, bare_err1_at, "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL"));
        st.steps_by_cid.insert("conv-bare-35m".into(), mk_steps(mk_err(2, Some("eid-bare-1"), "failed to construct executor: plan model not specified", true, bare_err1_at)));
        st.gen_meta_by_cid.insert("conv-bare-35m".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));
    }
    assert_eq!(tick_idle_antigravity_recovery_on_endpoint(&cfg, &state, &ag, &ep, t_bare_0).await, 1);

    let t_bare_35m = t_bare_0 + ChronoDuration::minutes(35);
    let bare_err2_at = t_bare_35m - ChronoDuration::seconds(30);
    {
        let mut st = data.lock().unwrap();
        st.summaries.insert("conv-bare-35m".into(), mk_root("conv-bare-35m", "永久基线防环", 5, bare_err2_at, "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL"));
        st.steps_by_cid.insert("conv-bare-35m".into(), vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-1" } }),
            json!({ "type": "CORTEX_STEP_TYPE_CHECKPOINT", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_CHECKPOINT", "status": "CORTEX_STEP_STATUS_DONE" }),
            mk_err(2, Some("eid-bare-35m"), "failed to construct executor: plan model not specified", true, bare_err2_at),
        ]);
    }
    assert_eq!(
        tick_idle_antigravity_recovery_on_endpoint(&cfg, &state, &ag, &ep, t_bare_35m).await,
        0,
        "permanent baseline breaker MUST stop 30m+ bare-error infinite loop with zero progress!"
    );

    // Multi-endpoint cross-window race test: Window 1 sees IDLE + error, Window 2 sees RUNNING -> MUST NOT touch!
    let data_win2 = Arc::new(Mutex::new(MockLsData::default()));
    {
        let mut st1 = data.lock().unwrap();
        st1.summaries.insert("conv-multiwin".into(), mk_root("conv-multiwin", "多窗竞态", 4, now - ChronoDuration::seconds(45), "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL"));
        st1.steps_by_cid.insert("conv-multiwin".into(), mk_steps(mk_err(2, Some("eid-mw-1"), "failed to construct executor: plan model not specified", true, now - ChronoDuration::seconds(45))));
        st1.gen_meta_by_cid.insert("conv-multiwin".into(), make_gen_meta("MODEL_PLACEHOLDER_M535"));

        let mut st2 = data_win2.lock().unwrap();
        let mut running_sum = mk_root("conv-multiwin", "多窗竞态", 5, now, "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL");
        running_sum["status"] = json!("CASCADE_RUN_STATUS_RUNNING");
        st2.summaries.insert("conv-multiwin".into(), running_sum);
    }
    let (port2, server2) = spawn_strict_mock_ls(Arc::clone(&data_win2)).await;
    let ep2 = mock_endpoint(port2);
    assert_eq!(
        tick_idle_antigravity_recovery_across_endpoints(&cfg, &state, &ag, &[ep.clone(), ep2], now, None).await,
        0,
        "conversation RUNNING on any LS window MUST NEVER be woken via another window's stale IDLE snapshot"
    );
    server2.abort();

    assert_eq!(data.lock().unwrap().unknown_field_400_hits.load(Ordering::SeqCst), 0);
    server.abort();
}
