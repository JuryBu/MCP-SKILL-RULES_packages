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

    // 5b) Stream reading unexpected EOF (real LS format without URL, including multiline and
    //     cross-field `application/json` in `details`) MUST be network_transient, while local
    //     parse / bare file-body EOF MUST stay Never!
    let stream_eof = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": {
            "shortError": "API error (attempt 4): stream reading error: unexpected EOF",
            "details": "content-type: application/json"
        } }
    });
    let c_seof = classify_error_step(&stream_eof).unwrap();
    assert_eq!(c_seof.code, "api_error");
    assert_eq!(c_seof.detail_code, "network_transient");
    assert_eq!(c_seof.retryability, ErrorRetryability::TransientLimited);

    let multiline_stream_eof = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": {
            "fullError": "API error:\nstream reading error:\nunexpected EOF"
        } }
    });
    assert_eq!(classify_error_step(&multiline_stream_eof).unwrap().detail_code, "network_transient");
    assert_eq!(classify_error_step(&multiline_stream_eof).unwrap().retryability, ErrorRetryability::TransientLimited);

    let rev_resp_body_eof = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": {
            "shortError": "unexpected EOF while reading response body"
        } }
    });
    assert_eq!(classify_error_step(&rev_resp_body_eof).unwrap().detail_code, "network_transient");
    assert_eq!(classify_error_step(&rev_resp_body_eof).unwrap().retryability, ErrorRetryability::TransientLimited);

    let parse_stream_eof = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": { "shortError": "stream reading error: failed to parse protobuf: unexpected EOF" } }
    });
    assert_eq!(classify_error_step(&parse_stream_eof).unwrap().retryability, ErrorRetryability::Never);

    let bare_file_body_eof = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": { "shortError": "error reading body of file config.ini: unexpected EOF" } }
    });
    assert_eq!(classify_error_step(&bare_file_body_eof).unwrap().retryability, ErrorRetryability::Never);

    let rev_parse_url_eof = json!({
        "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
        "errorMessage": { "shouldShowUser": true, "error": { "shortError": "unexpected EOF while parsing json from https://example.com/a.json" } }
    });
    assert_eq!(classify_error_step(&rev_parse_url_eof).unwrap().retryability, ErrorRetryability::Never);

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

#[tokio::test]
async fn transient_400_uses_60s_grace_targeted_hint_single_second_downsized_retry_and_hard_locks_at_2() {
    let now = Utc::now();
    let started_at = now - ChronoDuration::minutes(10);
    let data = Arc::new(Mutex::new(MockLsData::default()));

    let mk_root = |cid: &str, step_count: u64, lmt: chrono::DateTime<Utc>| {
        json!({
            "summary": "idle guardian transient recovery scenario",
            "stepCount": step_count,
            "status": "CASCADE_RUN_STATUS_IDLE",
            "lastModifiedTime": iso(lmt),
            "lastUserInputStepIndex": 1,
            "latestExecutorTerminationReason": "EXECUTOR_TERMINATION_REASON_ERROR",
            "trajectoryMetadata": { "rootConversationId": cid }
        })
    };
    let mk_err = |code_num: i64, eid: &str, short: &str, show: bool, at: chrono::DateTime<Utc>| {
        json!({
            "type": "CORTEX_STEP_TYPE_ERROR_MESSAGE",
            "status": "CORTEX_STEP_STATUS_DONE",
            "metadata": { "createdAt": iso(at) },
            "errorMessage": {
                "shouldShowUser": show,
                "error": { "errorCode": code_num, "errorId": eid, "shortError": short }
            }
        })
    };

    let cfg = AntigravityRecoveryConfig::default();
    assert_eq!(cfg.transient_grace_secs, 60);
    assert_eq!(cfg.poll_interval_ms, 15_000);
    let state = AgRecoveryState::new_at(started_at);

    // 1) Initial 400 INVALID_ARGUMENT only 45s old (< 60s grace window for user intervention):
    //    MUST NOT interrupt!
    let err1_at = now - ChronoDuration::seconds(45);
    {
        let mut st = data.lock().unwrap();
        st.summaries.insert("conv-400-chain".into(), mk_root("conv-400-chain", 4, err1_at));
        st.steps_by_cid.insert("conv-400-chain".into(), vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-origin" } }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(400, "eid-err-1", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, err1_at),
        ]);
        st.gen_meta_by_cid.insert("conv-400-chain".into(), make_gen_meta("MODEL_PLACEHOLDER_M528"));

        // Realistic LS internal retry sequence: attempt 1..3 (shouldShowUser=false) BEFORE terminal
        // attempt 4 (shouldShowUser=true). Internal retries MUST NOT trigger Lock 7c(2) false kill!
        let eof_at = now - ChronoDuration::seconds(65);
        st.summaries.insert("conv-stream-eof".into(), mk_root("conv-stream-eof", 10, eof_at));
        st.steps_by_cid.insert("conv-stream-eof".into(), vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-eof" } }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(0, "eid-eof-a1", "API error (attempt 1): stream reading error: unexpected EOF", false, eof_at - ChronoDuration::seconds(18)),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(0, "eid-eof-a2", "API error (attempt 2): stream reading error: unexpected EOF", false, eof_at - ChronoDuration::seconds(12)),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(0, "eid-eof-a3", "API error (attempt 3): stream reading error: unexpected EOF", false, eof_at - ChronoDuration::seconds(6)),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(0, "eid-eof-term", "API error (attempt 4): stream reading error: unexpected EOF", true, eof_at),
        ]);
        st.gen_meta_by_cid.insert("conv-stream-eof".into(), make_gen_meta("MODEL_PLACEHOLDER_M528"));

        // Negative: internal LS retry `unexpected EOF` with `shouldShowUser=false` -> MUST NOT rescue!
        st.summaries.insert("conv-stream-eof-hidden".into(), mk_root("conv-stream-eof-hidden", 4, eof_at));
        st.steps_by_cid.insert("conv-stream-eof-hidden".into(), vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-eof-h" } }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(0, "eid-eof-hid", "API error (attempt 2): stream reading error: unexpected EOF", false, eof_at),
        ]);
        st.gen_meta_by_cid.insert("conv-stream-eof-hidden".into(), make_gen_meta("MODEL_PLACEHOLDER_M528"));

        // Negative: bare duplicate visible 400 with a hidden EOF sandwiched in between MUST STILL
        // be blocked by consecutive same-class visible bare-error guard!
        st.summaries.insert("conv-bare-400-hidden-mid".into(), mk_root("conv-bare-400-hidden-mid", 8, eof_at));
        st.steps_by_cid.insert("conv-bare-400-hidden-mid".into(), vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-bare" } }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(400, "eid-bare-1", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, eof_at - ChronoDuration::seconds(20)),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(0, "eid-bare-mid-eof", "API error (attempt 1): stream reading error: unexpected EOF", false, eof_at - ChronoDuration::seconds(10)),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(400, "eid-bare-2", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, eof_at),
        ]);
        st.gen_meta_by_cid.insert("conv-bare-400-hidden-mid".into(), make_gen_meta("MODEL_PLACEHOLDER_M528"));
    }

    let (port, server) = spawn_strict_mock_ls(Arc::clone(&data)).await;
    let ag = AntigravityLsClient::new(PathBuf::from("dummy.exe"), None, 5_000);
    let ep = mock_endpoint(port);

    // At `now`: ONLY `conv-stream-eof` wakes (attempt 1..3 hidden retries didn't kill it;
    // conv-400-chain is 45s < 60s; hidden EOF and bare-400-hidden-mid are blocked)
    assert_eq!(tick_idle_antigravity_recovery_on_endpoint(&cfg, &state, &ag, &ep, now).await, 1);
    {
        let st = data.lock().unwrap();
        assert_eq!(st.sent_messages.len(), 1);
        assert_eq!(st.sent_messages[0]["cascadeId"], "conv-stream-eof");
    }

    // 2) At `now + 20s` (err1 is now 65s >= 60s): `conv-400-chain` wakes with targeted 400 split-prompt!
    let t_rec1 = now + ChronoDuration::seconds(20);
    assert_eq!(tick_idle_antigravity_recovery_on_endpoint(&cfg, &state, &ag, &ep, t_rec1).await, 1);
    {
        let st = data.lock().unwrap();
        let rec1_msg = st.sent_messages.iter().find(|m| m["cascadeId"] == "conv-400-chain").unwrap();
        let text = rec1_msg["items"][0]["text"].as_str().unwrap();
        assert!(text.contains("400 INVALID_ARGUMENT") && text.contains("落盘"), "expected targeted 400 hint, got: {text}");
        assert!(rec1_msg["clientMessageId"].as_str().unwrap().starts_with("guardian-tr-"));
    }

    // 3) Replicate sequence: err1 -> recovery #1 -> hidden EOF -> terminal 400
    let eof_mid_at = t_rec1 + ChronoDuration::seconds(12);
    let err2_at = t_rec1 + ChronoDuration::seconds(25);
    {
        let mut st = data.lock().unwrap();
        st.summaries.insert("conv-400-chain".into(), mk_root("conv-400-chain", 9, err2_at));
        let steps = st.steps_by_cid.get_mut("conv-400-chain").unwrap();
        steps.push(json!({
            "type": "CORTEX_STEP_TYPE_USER_INPUT",
            "status": "CORTEX_STEP_STATUS_DONE",
            "metadata": { "createdAt": iso(t_rec1) },
            "userInput": { "clientMessageId": format!("guardian-tr-eid-err-1{AUTO_RECOVERY_SUFFIX}") }
        }));
        steps.push(json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }));
        steps.push(mk_err(0, "eid-mid-eof", "API error (attempt 1): stream reading error: unexpected EOF", false, eof_mid_at));
        steps.push(json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }));
        steps.push(mk_err(400, "eid-err-2", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, err2_at));
    }

    // At `t_rec1 + 85s` (err2 is 60s old, but only 85s since rec1 < 90s second-attempt cooldown):
    // MUST wait without marking snapshot permanently checked!
    let t_too_soon = t_rec1 + ChronoDuration::seconds(85);
    assert_eq!(tick_idle_antigravity_recovery_on_endpoint(&cfg, &state, &ag, &ep, t_too_soon).await, 0);

    // At `t_rec1 + 95s` (>= 90s cooldown and >= 60s error grace): MUST fire the ONE final downsized retry!
    let t_rec2 = t_rec1 + ChronoDuration::seconds(95);
    assert_eq!(tick_idle_antigravity_recovery_on_endpoint(&cfg, &state, &ag, &ep, t_rec2).await, 1);
    {
        let st = data.lock().unwrap();
        let chain_msgs: Vec<&Value> = st.sent_messages.iter().filter(|m| m["cascadeId"] == "conv-400-chain").collect();
        assert_eq!(chain_msgs.len(), 2);
        let text2 = chain_msgs[1]["items"][0]["text"].as_str().unwrap();
        assert!(
            text2.contains("二次降载恢复通知") && text2.contains("单拍仅执行 1 个短工具调用"),
            "expected final downsized retry prompt, got: {text2}"
        );
    }

    // 4) If 2nd recovery ALSO hits 400 with zero progress: MUST hard-lock FOREVER — even past 35m window AND after restart!
    let err3_at = t_rec2 + ChronoDuration::seconds(20);
    {
        let mut st = data.lock().unwrap();
        st.summaries.insert("conv-400-chain".into(), mk_root("conv-400-chain", 12, err3_at));
        let steps = st.steps_by_cid.get_mut("conv-400-chain").unwrap();
        steps.push(json!({
            "type": "CORTEX_STEP_TYPE_USER_INPUT",
            "status": "CORTEX_STEP_STATUS_DONE",
            "metadata": { "createdAt": iso(t_rec2) },
            "userInput": { "clientMessageId": format!("guardian-tr-eid-err-2{AUTO_RECOVERY_SUFFIX}") }
        }));
        steps.push(json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }));
        steps.push(mk_err(400, "eid-err-3", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, err3_at));
    }
    let t_after_35m = t_rec2 + ChronoDuration::minutes(35);
    // Keep error timestamp fresh enough for max_age check (so we truly prove baseline + trajectory lock, not age expiry!)
    {
        let mut st = data.lock().unwrap();
        let fresh_err3 = t_after_35m - ChronoDuration::seconds(90);
        st.summaries.insert("conv-400-chain".into(), mk_root("conv-400-chain", 12, fresh_err3));
        st.steps_by_cid.get_mut("conv-400-chain").unwrap()[11]["metadata"]["createdAt"] = json!(iso(fresh_err3));
    }
    assert_eq!(
        tick_idle_antigravity_recovery_on_endpoint(&cfg, &state, &ag, &ep, t_after_35m).await,
        0,
        "3rd zero-progress transient attempt MUST be permanently blocked even after 30m window expires!"
    );
    // Verify hard-locked snapshot is cached (zero repeated GetCascadeTrajectorySteps polling!)
    let hits_before = data.lock().unwrap().steps_hits.load(Ordering::SeqCst);
    assert_eq!(
        tick_idle_antigravity_recovery_on_endpoint(&cfg, &state, &ag, &ep, t_after_35m + ChronoDuration::seconds(20)).await,
        0
    );
    assert_eq!(
        data.lock().unwrap().steps_hits.load(Ordering::SeqCst),
        hits_before,
        "locked snapshot MUST stay cached without redundant GetCascadeTrajectorySteps polls"
    );

    // Cross-restart test: fresh empty AgRecoveryState MUST still block 3rd attempt via trajectory count == 2!
    let restarted_state = AgRecoveryState::new_at(t_after_35m - ChronoDuration::seconds(10));
    assert_eq!(
        tick_idle_antigravity_recovery_on_endpoint(&cfg, &restarted_state, &ag, &ep, t_after_35m).await,
        0,
        "fresh state after process restart MUST STILL block 3rd zero-progress attempt via trajectory!"
    );

    // 5) Truncated >24-step zero-progress tail after restart: 1st recovery rolled out of 24-step window,
    //    only 2nd recovery visible with zero real progress in all 24 steps -> MUST fail-closed (0 rescues)!
    let t_trunc = t_after_35m + ChronoDuration::minutes(3);
    let trunc_err_at = t_trunc - ChronoDuration::seconds(95);
    {
        let mut st = data.lock().unwrap();
        let mut big_steps: Vec<Value> = vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-tr" } }),
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "status": "CORTEX_STEP_STATUS_DONE",
                "metadata": { "createdAt": iso(trunc_err_at - ChronoDuration::seconds(240)) },
                "userInput": { "clientMessageId": format!("guardian-tr-old1{AUTO_RECOVERY_SUFFIX}") }
            }),
        ];
        // Push 12 internal error steps + 2nd recovery UI + 12 more error steps so total > 28 and 1st UI rolls out of tail(24)
        for k in 0..12 {
            big_steps.push(mk_err(0, &format!("eid-pad-a-{k}"), "API error (attempt 1): stream reading error: unexpected EOF", false, trunc_err_at - ChronoDuration::seconds(180)));
        }
        big_steps.push(json!({
            "type": "CORTEX_STEP_TYPE_USER_INPUT",
            "status": "CORTEX_STEP_STATUS_DONE",
            "metadata": { "createdAt": iso(trunc_err_at - ChronoDuration::seconds(120)) },
            "userInput": { "clientMessageId": format!("guardian-tr-old2{AUTO_RECOVERY_SUFFIX}") }
        }));
        for k in 0..11 {
            big_steps.push(mk_err(0, &format!("eid-pad-b-{k}"), "API error (attempt 1): stream reading error: unexpected EOF", false, trunc_err_at - ChronoDuration::seconds(30)));
        }
        big_steps.push(mk_err(400, "eid-trunc-final", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, trunc_err_at));
        let sc = big_steps.len() as u64;
        st.summaries.insert("conv-trunc-24".into(), mk_root("conv-trunc-24", sc, trunc_err_at));
        st.steps_by_cid.insert("conv-trunc-24".into(), big_steps);
        st.gen_meta_by_cid.insert("conv-trunc-24".into(), make_gen_meta("MODEL_PLACEHOLDER_M528"));
    }
    let fresh_trunc = AgRecoveryState::new_at(t_trunc - ChronoDuration::seconds(15));
    assert_eq!(
        tick_idle_antigravity_recovery_on_endpoint(&cfg, &fresh_trunc, &ag, &ep, t_trunc).await,
        0,
        "truncated >24-step zero-progress tail with prior recovery MUST fail-closed across restart!"
    );

    // 6) Cross-restart cooldown tests for 2nd attempt:
    //    6a) with timestamp: 1 recovery UI 50s ago -> waits until >= 90s;
    //    6b) missing timestamp on recovery UI: conservatively elevates grace to 90s instead of 60s!
    let t_rst = t_trunc + ChronoDuration::minutes(5);
    let r_ui_at = t_rst - ChronoDuration::seconds(50);
    {
        let mut st = data.lock().unwrap();
        let err_after_rec = r_ui_at + ChronoDuration::seconds(5);
        st.summaries.insert("conv-rst-cd".into(), mk_root("conv-rst-cd", 7, err_after_rec));
        st.steps_by_cid.insert("conv-rst-cd".into(), vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-r" } }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(400, "eid-rst-1", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, r_ui_at - ChronoDuration::seconds(70)),
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "status": "CORTEX_STEP_STATUS_DONE",
                "metadata": { "createdAt": iso(r_ui_at) },
                "userInput": { "clientMessageId": format!("guardian-tr-eid-rst-1{AUTO_RECOVERY_SUFFIX}") }
            }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(400, "eid-rst-2", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, err_after_rec),
        ]);
        st.gen_meta_by_cid.insert("conv-rst-cd".into(), make_gen_meta("MODEL_PLACEHOLDER_M528"));

        // 6b) Missing metadata timestamp on recovery UI -> err is 70s old at t_rst+25s, must STILL wait until 90s!
        st.summaries.insert("conv-rst-nots".into(), mk_root("conv-rst-nots", 7, err_after_rec));
        st.steps_by_cid.insert("conv-rst-nots".into(), vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-r2" } }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(400, "eid-nots-1", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, r_ui_at - ChronoDuration::seconds(70)),
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "status": "CORTEX_STEP_STATUS_DONE",
                "userInput": { "clientMessageId": format!("guardian-tr-eid-nots-1{AUTO_RECOVERY_SUFFIX}") }
            }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(400, "eid-nots-2", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, err_after_rec),
        ]);
        st.gen_meta_by_cid.insert("conv-rst-nots".into(), make_gen_meta("MODEL_PLACEHOLDER_M528"));
    }
    let fresh_after_restart = AgRecoveryState::new_at(t_rst - ChronoDuration::seconds(30));
    // At t_rst + 25s: err_after_rec is 70s old (>= 60s grace), BUT r_ui_at is 75s (< 90s) AND
    // conv-rst-nots has elevated 90s conservative grace -> BOTH must wait!
    assert_eq!(
        tick_idle_antigravity_recovery_on_endpoint(&cfg, &fresh_after_restart, &ag, &ep, t_rst + ChronoDuration::seconds(25)).await,
        0,
        "both timestamped and timestamp-less cross-restart 2nd attempts MUST honor >=90s wait"
    );
    // At t_rst + 45s: r_ui_at is 95s old and err_after_rec is 90s old -> BOTH fire their final 2nd retry!
    assert_eq!(
        tick_idle_antigravity_recovery_on_endpoint(&cfg, &fresh_after_restart, &ag, &ep, t_rst + ChronoDuration::seconds(45)).await,
        2
    );

    // 7) Cross-class matrix: `run_post_send_plan_model_recovery` (PlanModel) -> zero-progress 400:
    //    MUST NOT shortcut to 90s or use "second transient" wording; waits full 300s cooldown,
    //    sends targeted 400 prompt, and still shares the hard 2-attempt ceiling!
    let t_pm = t_rst + ChronoDuration::minutes(10);
    {
        let mut st = data.lock().unwrap();
        // Pad 3 prior steps so `prev_step_count = 3` sits strictly above `make_gen_meta`'s `stepIndices: [1, 2]`
        st.summaries.insert("conv-pm-to-400".into(), json!({
            "summary": "cross class test",
            "stepCount": 5,
            "status": "CASCADE_RUN_STATUS_IDLE",
            "lastModifiedTime": iso(t_pm),
            "lastUserInputStepIndex": 3,
            "latestExecutorTerminationReason": "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL",
            "trajectoryMetadata": { "rootConversationId": "conv-pm-to-400" }
        }));
        st.steps_by_cid.insert("conv-pm-to-400".into(), vec![
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-pm-0" } }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-pm-1" } }),
            mk_err(0, "eid-pm-1", "plan model not specified", true, t_pm),
        ]);
        st.gen_meta_by_cid.insert("conv-pm-to-400".into(), make_gen_meta("MODEL_PLACEHOLDER_M528"));
    }
    let pm_state = AgRecoveryState::new_at(t_pm - ChronoDuration::minutes(2));
    assert!(
        run_post_send_plan_model_recovery(&cfg, &pm_state, &ag, &ep, "conv-pm-to-400", "deliv-pm-1", 3, t_pm).await
    );
    // Append post-send recovery UI + zero-progress 400 error
    let pm_err400_at = t_pm + ChronoDuration::seconds(20);
    {
        let mut st = data.lock().unwrap();
        st.summaries.insert("conv-pm-to-400".into(), mk_root("conv-pm-to-400", 8, pm_err400_at));
        let steps = st.steps_by_cid.get_mut("conv-pm-to-400").unwrap();
        steps.push(json!({
            "type": "CORTEX_STEP_TYPE_USER_INPUT",
            "status": "CORTEX_STEP_STATUS_DONE",
            "metadata": { "createdAt": iso(t_pm) },
            "userInput": { "clientMessageId": "deliv-pm-1:plan-model-recovery" }
        }));
        steps.push(json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }));
        steps.push(mk_err(400, "eid-pm-400", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, pm_err400_at));
    }
    // At t_pm + 95s: MUST NOT shortcut to 90s because prior recovery was PlanModel!
    assert_eq!(
        tick_idle_antigravity_recovery_on_endpoint(&cfg, &pm_state, &ag, &ep, t_pm + ChronoDuration::seconds(95)).await,
        0,
        "PlanModel -> Transient MUST NOT shortcut to 90s second-transient cooldown"
    );
    // At t_pm + 305s: full 300s cooldown elapsed -> sends targeted 400 prompt (NOT "二次降载")
    assert_eq!(
        tick_idle_antigravity_recovery_on_endpoint(&cfg, &pm_state, &ag, &ep, t_pm + ChronoDuration::seconds(305)).await,
        1
    );
    {
        let st = data.lock().unwrap();
        let pm_msgs: Vec<&Value> = st.sent_messages.iter().filter(|m| m["cascadeId"] == "conv-pm-to-400").collect();
        assert_eq!(pm_msgs.len(), 2);
        let text_400 = pm_msgs[1]["items"][0]["text"].as_str().unwrap();
        assert!(
            text_400.contains("400 INVALID_ARGUMENT") && !text_400.contains("二次降载"),
            "PlanModel -> 400 should use targeted 400 hint rather than second-transient wording, got: {text_400}"
        );
    }
    // 3rd zero-progress error after PlanModel + 400 MUST stay hard-locked even past 35m!
    let t_pm_3rd = t_pm + ChronoDuration::minutes(42);
    let pm_err3_at = t_pm_3rd - ChronoDuration::seconds(90);
    {
        let mut st = data.lock().unwrap();
        st.summaries.insert("conv-pm-to-400".into(), mk_root("conv-pm-to-400", 11, pm_err3_at));
        let steps = st.steps_by_cid.get_mut("conv-pm-to-400").unwrap();
        steps.push(json!({
            "type": "CORTEX_STEP_TYPE_USER_INPUT",
            "status": "CORTEX_STEP_STATUS_DONE",
            "metadata": { "createdAt": iso(t_pm + ChronoDuration::seconds(305)) },
            "userInput": { "clientMessageId": format!("guardian-tr-eid-pm-400{AUTO_RECOVERY_SUFFIX}") }
        }));
        steps.push(json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }));
        steps.push(mk_err(400, "eid-pm-400-2", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, pm_err3_at));
    }
    assert_eq!(
        tick_idle_antigravity_recovery_on_endpoint(&cfg, &pm_state, &ag, &ep, t_pm_3rd).await,
        0,
        "PlanModel -> 400 shares the hard 2-attempt zero-progress ceiling and MUST block 3rd attempt"
    );

    // 8) Post-recovery double bare visible 400 (`[400(true), rec_ui_1, 400(true), 400(true)]`):
    //    MUST be blocked by post-recovery bare-error slice check!
    let t_dup_post = t_pm_3rd + ChronoDuration::minutes(5);
    let dup_post_at = t_dup_post - ChronoDuration::seconds(95);
    {
        let mut st = data.lock().unwrap();
        st.summaries.insert("conv-post-rec-bare-dup".into(), mk_root("conv-post-rec-bare-dup", 9, dup_post_at));
        st.steps_by_cid.insert("conv-post-rec-bare-dup".into(), vec![
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE" }),
            json!({ "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE", "userInput": { "clientMessageId": "u-dup-post" } }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(400, "eid-dp-1", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, dup_post_at - ChronoDuration::seconds(180)),
            json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "status": "CORTEX_STEP_STATUS_DONE",
                "metadata": { "createdAt": iso(dup_post_at - ChronoDuration::seconds(110)) },
                "userInput": { "clientMessageId": format!("guardian-tr-eid-dp-1{AUTO_RECOVERY_SUFFIX}") }
            }),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(400, "eid-dp-2a", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, dup_post_at - ChronoDuration::seconds(30)),
            json!({ "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_ERROR" }),
            mk_err(400, "eid-dp-2b", "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", true, dup_post_at),
        ]);
        st.gen_meta_by_cid.insert("conv-post-rec-bare-dup".into(), make_gen_meta("MODEL_PLACEHOLDER_M528"));
    }
    let fresh_dp = AgRecoveryState::new_at(t_dup_post - ChronoDuration::minutes(2));
    assert_eq!(
        tick_idle_antigravity_recovery_on_endpoint(&cfg, &fresh_dp, &ag, &ep, t_dup_post).await,
        0,
        "two consecutive bare visible 400 errors AFTER rec_ui_1 MUST still be blocked"
    );

    server.abort();
}
