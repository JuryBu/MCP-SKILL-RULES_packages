use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};

use chrono::{SecondsFormat, Utc};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use uuid::Uuid;

use comm_core::serve::config::{
    BoardsDeploymentConfig, DeploymentConfig, ServiceConfig,
};
use comm_core::serve::engine::auth::sha256_hex;
use comm_core::serve::engine::boards::handle_board_tool;
use comm_core::serve::engine::errors::EngineError;
use comm_core::serve::engine::inbound_relay::ingest_relay_inbound_event;
use comm_core::serve::engine::messaging::{dispatch_pending_once, handle_send_message};
use comm_core::serve::engine::relay_bridge::{
    run_board_sync_pass, BoardPushCooldownMap, M4RelayBridge,
};
use comm_core::serve::engine::{CoreEngine, RelayBridge};
use comm_core::serve::relay::{
    FallbackPolicy, FallbackRelayTransport, RelayBackend, RelayFuture, RelayInboundAttachment,
    RelayInboundEvent, RelayPeerConfig, RelayPollKind, RelayRouteIdentity, RelaySendRequest,
    RelaySendResult,
};
use comm_core::serve::store::{
    BoardFileLocalStatus, BoardFileSyncPatch, BoardFileSyncStatus, BoardOutboxStatus,
    BoardPostAppend, BoardPostDraft, BoardPostFile, BoardStatus, CoreStore, StoreIdentity,
};
use tokio_util::sync::CancellationToken;

struct BoardTestDir(PathBuf);

impl std::ops::Deref for BoardTestDir {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.0
    }
}

impl Drop for BoardTestDir {
    fn drop(&mut self) {
        let result = fs::remove_dir_all(&self.0);
        if !std::thread::panicking() {
            result.unwrap_or_else(|error| panic!("cannot remove {}: {error}", self.0.display()));
        }
    }
}

fn temp_dir(label: &str) -> BoardTestDir {
    let dir = std::env::temp_dir().join(format!(
        "comm-core-board-files-{label}-{}",
        Uuid::new_v4().simple()
    ));
    fs::create_dir(&dir).unwrap();
    BoardTestDir(dir)
}

fn build_board_engine(
    machine_id: &str,
    peer_machine: &str,
    root: &Path,
    upload_dir: &Path,
) -> Arc<CoreEngine> {
    let state_dir = root.join(format!("state-{machine_id}"));
    fs::create_dir_all(&state_dir).unwrap();
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": machine_id,
        "delivery_timeout_ms": 5000,
        "adapters": [],
        "principals": [
            {
                "id": format!("authorized-ag-{machine_id}"),
                "token": format!("tok-{machine_id}-board-sync-0123456789"),
                "identity": { "machine_id": machine_id, "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
                "caller_scope": { "machine_id": machine_id, "host": "antigravity", "surface": "desktop" },
                "allowed_targets": [],
                "allowed_target_scopes": [],
                "origin_kinds": ["agent_message"]
            }
        ],
        "targets": [],
        "conversation_routes": []
    }))
    .unwrap();
    let deployment = DeploymentConfig {
        boards: Some(BoardsDeploymentConfig {
            enabled: true,
            principal_ids: vec![format!("authorized-ag-{machine_id}")],
            allowed_upload_roots: vec![upload_dir.to_path_buf()],
            peer_machine_ids: vec![peer_machine.to_string()],
            file_bundle_peers: vec![peer_machine.to_string()],
            super_admin_identities: Vec::new(),
            auto_notify_local_members: false,
            notify_interval_ms: 15_000,
        }),
        ..DeploymentConfig::default()
    };
    CoreEngine::build(store, cfg, state_dir, Some(deployment)).unwrap()
}

struct LoopbackWire {
    local_machine: String,
    peer_engine: Weak<CoreEngine>,
    spool_dir: PathBuf,
    fail_attachments: Arc<AtomicBool>,
    tamper_attachments: Arc<AtomicBool>,
    sent_frames: Arc<Mutex<Vec<RelaySendRequest>>>,
    seq: Arc<AtomicUsize>,
}

impl LoopbackWire {
    fn new(local_machine: &str, peer_engine: &Arc<CoreEngine>, spool_dir: PathBuf) -> Arc<Self> {
        fs::create_dir_all(&spool_dir).unwrap();
        Arc::new(Self {
            local_machine: local_machine.to_string(),
            peer_engine: Arc::downgrade(peer_engine),
            spool_dir,
            fail_attachments: Arc::new(AtomicBool::new(false)),
            tamper_attachments: Arc::new(AtomicBool::new(false)),
            sent_frames: Arc::new(Mutex::new(Vec::new())),
            seq: Arc::new(AtomicUsize::new(1)),
        })
    }
}

impl RelayBridge for LoopbackWire {
    fn send_frame(
        &self,
        req: RelaySendRequest,
    ) -> BoxFuture<'static, Result<RelaySendResult, EngineError>> {
        let local_machine = self.local_machine.clone();
        let peer_engine = self.peer_engine.clone();
        let spool_dir = self.spool_dir.clone();
        let fail_att = self.fail_attachments.load(Ordering::SeqCst);
        let tamper_att = self.tamper_attachments.load(Ordering::SeqCst);
        let sent_log = Arc::clone(&self.sent_frames);
        let seq = self.seq.fetch_add(1, Ordering::SeqCst) as u64;

        Box::pin(async move {
            let peer_engine = peer_engine
                .upgrade()
                .expect("loopback peer dropped before delivery");
            sent_log.lock().unwrap().push(req.clone());
            if fail_att && !req.attachments.is_empty() {
                return Err(
                    EngineError::new("relay_transport_busy", "simulated bundle transport outage")
                        .with_known_unsent(true),
                );
            }

            let relay_id = format!("crly_test_{seq}_{}", Uuid::new_v4().simple());
            let mut inbound_atts = Vec::with_capacity(req.attachments.len());
            for (idx, att) in req.attachments.iter().enumerate() {
                let mut data = fs::read(&att.file_path).map_err(|e| {
                    EngineError::new("source_file_missing", format!("missing att: {e}"))
                        .with_known_unsent(true)
                })?;
                if tamper_att && !data.is_empty() {
                    data[0] ^= 0xFF;
                }
                let sha = sha256_hex(&data);
                let sp = spool_dir.join(format!("{}_{idx}.bin", Uuid::new_v4().simple()));
                fs::write(&sp, &data).unwrap();
                inbound_atts.push(RelayInboundAttachment {
                    original_name: att.original_name.clone(),
                    local_path: sp,
                    bytes: data.len() as u64,
                    sha256: sha,
                });
            }

            let event = RelayInboundEvent {
                seq,
                relay_id: relay_id.clone(),
                from_machine: local_machine,
                transport_mode: "cloud".to_string(),
                op: req.op.clone(),
                frame: json!({
                    "source": req.source,
                    "recipients": req.recipients,
                    "in_reply_to": req.in_reply_to,
                    "body": req.body,
                    "meta": req.meta,
                }),
                attachments: inbound_atts,
                received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            };
            let persisted = ingest_relay_inbound_event(&peer_engine, event).await;
            assert!(persisted, "loopback peer must persist valid board event");

            Ok(RelaySendResult {
                relay_id,
                transport_mode: "cloud".to_string(),
                node_id: Some("mock-node".to_string()),
                bundle_id: if req.attachments.is_empty() {
                    None
                } else {
                    Some(format!("bndl_{seq}"))
                },
            })
        })
    }

    fn query_remote_status(
        &self,
        _target_machine: &str,
        _target: &StoreIdentity,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Err(EngineError::new("unsupported", "not used in board file sync test")) })
    }

    fn query_remote_list(
        &self,
        _target_machine: &str,
        _scope: &str,
        _host: &str,
        _limit: usize,
        _cursor: Option<&str>,
        _source_override: Option<&str>,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Err(EngineError::new("unsupported", "not used in board file sync test")) })
    }

    fn query_remote_snapshot(
        &self,
        _target_machine: &str,
        _caller: &StoreIdentity,
        _target: &StoreIdentity,
        _turns: usize,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Err(EngineError::new("unsupported", "not used in board file sync test")) })
    }
}

fn setup_pair(
    root: &Path,
) -> (
    PathBuf,
    Arc<CoreEngine>,
    Arc<CoreEngine>,
    Arc<LoopbackWire>,
    Arc<LoopbackWire>,
    StoreIdentity,
    StoreIdentity,
) {
    let upload_dir = root.join("uploads");
    fs::create_dir_all(&upload_dir).unwrap();
    let dev = build_board_engine("development", "training", root, &upload_dir);
    let train = build_board_engine("training", "development", root, &upload_dir);
    let dev_to_train = LoopbackWire::new("development", &train, root.join("spool-d2t"));
    let train_to_dev = LoopbackWire::new("training", &dev, root.join("spool-t2d"));
    dev.attach_relay_bridge(dev_to_train.clone());
    train.attach_relay_bridge(train_to_dev.clone());

    let dev_caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };
    let train_caller = StoreIdentity {
        machine_id: "training".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "22222222-2222-4222-8222-222222222222".to_string(),
    };
    (upload_dir, dev, train, dev_to_train, train_to_dev, dev_caller, train_caller)
}

#[test]
fn loopback_wires_do_not_keep_either_store_or_fixture_alive() {
    let root_path = {
        let root = temp_dir("lifetime");
        let (_, dev, train, dev_wire, train_wire, _, _) = setup_pair(&root);
        drop((dev, train));
        assert!(dev_wire.peer_engine.upgrade().is_none());
        assert!(train_wire.peer_engine.upgrade().is_none());
        root.to_path_buf()
    };
    assert!(!root_path.try_exists().unwrap());
}

#[tokio::test]
async fn host_post_with_attachment_syncs_and_returns_verified_local_path() {
    let root = temp_dir("host-happy");
    let (upload_dir, dev, train, dev_wire, _train_wire, dev_caller, train_caller) =
        setup_pair(&root);
    let dev_p = dev.config.principals[0].clone();
    let train_p = train.config.principals[0].clone();

    // 1) Dev creates board with training member
    let created = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "create",
            "title": "Cross-Machine File Board",
            "members": [train_caller]
        }),
    )
    .unwrap();
    let board_id = created["board"]["board_id"].as_str().unwrap().to_string();

    // 2) Dev posts with a binary ZIP attachment
    let payload_bytes: Vec<u8> = (0..65_536u32).map(|i| ((i * 31 + 7) % 251) as u8).collect();
    let expected_sha = sha256_hex(&payload_bytes);
    let src_zip = upload_dir.join("release-pkg.zip");
    fs::write(&src_zip, &payload_bytes).unwrap();

    let posted = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "body": "uploading release archive",
            "files": [{ "path": src_zip.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    let file_obj = &posted["post"]["files"][0];
    let file_id = file_obj["file_id"].as_str().unwrap().to_string();
    assert_eq!(file_obj["local_status"], "ready");
    assert!(
        file_obj["rel_path"]
            .as_str()
            .unwrap()
            .starts_with(&format!("boards/{board_id}/files/{file_id}_")),
        "rel_path must follow canonical boards/<id>/files/<fid>_<name>: {file_obj}"
    );
    let dev_local_path = file_obj["local_path"].as_str().expect("dev post must expose local_path");
    assert_eq!(fs::read(dev_local_path).unwrap(), payload_bytes);

    // Queue row must be durably enqueued as Pending for `training`
    {
        let store = dev.lock_store();
        let q = store
            .get_board_file_sync_item(&board_id, &file_id, "training")
            .unwrap()
            .expect("board_file_sync_queue entry must exist for training");
        assert_eq!(q.status, BoardFileSyncStatus::Pending);
    }

    // 3) Run board sync pass on dev -> pushes post + attachment to training, training stages & sends board_ack(files_acked)
    let cooldown: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &cooldown).await;

    // Dev file sync queue MUST be Acked now!
    {
        let store = dev.lock_store();
        let q = store
            .get_board_file_sync_item(&board_id, &file_id, "training")
            .unwrap()
            .unwrap();
        assert_eq!(q.status, BoardFileSyncStatus::Acked, "host queue must settle to Acked after peer ack");
    }

    // 4) Training calls board(read) -> MUST return local_status="ready" AND verified absolute local_path with exact bytes!
    let read_res = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({
            "action": "read",
            "board": { "board_id": board_id },
            "after_seq": 0
        }),
    )
    .unwrap();
    let train_file = &read_res["posts"][0]["files"][0];
    assert_eq!(train_file["file_id"], file_id);
    assert_eq!(train_file["local_status"], "ready");
    assert_eq!(train_file["sha256"], expected_sha);
    let train_local_path = train_file["local_path"]
        .as_str()
        .expect("training read must return absolute local_path after sync");
    assert!(
        train_local_path.contains(&format!("state-training")),
        "local_path must point inside training state_dir: {train_local_path}"
    );
    assert_eq!(fs::read(train_local_path).unwrap(), payload_bytes);
}

#[tokio::test]
async fn bundle_failure_degrades_to_text_and_recovers_via_file_sync_only_queue() {
    let root = temp_dir("degrade-then-file-sync");
    let (upload_dir, dev, train, dev_wire, _train_wire, dev_caller, train_caller) =
        setup_pair(&root);
    let dev_p = dev.config.principals[0].clone();
    let train_p = train.config.principals[0].clone();

    let created = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "create",
            "title": "Degrade Fallback Board",
            "members": [train_caller]
        }),
    )
    .unwrap();
    let board_id = created["board"]["board_id"].as_str().unwrap().to_string();

    let payload_bytes = b"deferred-file-sync-only-payload-0123456789".to_vec();
    let src_file = upload_dir.join("deferred.bin");
    fs::write(&src_file, &payload_bytes).unwrap();

    let posted = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "body": "text must arrive immediately even if bundle fails",
            "files": [{ "path": src_file.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    let file_id = posted["post"]["files"][0]["file_id"].as_str().unwrap().to_string();

    // 1) Simulate attachment transport failure -> host must degrade to text-only immediately!
    dev_wire.fail_attachments.store(true, Ordering::SeqCst);
    let cooldown: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &cooldown).await;

    // Training MUST already have the post text, MUST report `pending_sync` (NEVER false `ready`!), and MUST NOT emit `local_path`!
    let read_before = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({
            "action": "read",
            "board": { "board_id": board_id },
            "after_seq": 0
        }),
    )
    .unwrap();
    assert_eq!(read_before["posts"].as_array().unwrap().len(), 1);
    assert_eq!(
        read_before["posts"][0]["body"],
        "text must arrive immediately even if bundle fails"
    );
    let f_before = &read_before["posts"][0]["files"][0];
    assert_eq!(
        f_before["local_status"], "pending_sync",
        "must NEVER copy sender ready status without file on disk: {f_before}"
    );
    assert!(
        f_before.get("local_path").is_none(),
        "must not emit local_path while pending_sync: {f_before}"
    );

    // 2) Transport recovers: expire retry backoff and run another sync pass -> standalone `file_sync_only` delivers attachment!
    dev_wire.fail_attachments.store(false, Ordering::SeqCst);
    {
        let mut store = dev.lock_store();
        let q = store.get_board_file_sync_item(&board_id, &file_id, "training").unwrap().unwrap();
        assert_eq!(q.status, BoardFileSyncStatus::Pending);
        store
            .patch_board_file_sync_status(
                &board_id,
                &file_id,
                "training",
                BoardFileSyncPatch {
                    expected_status: BoardFileSyncStatus::Pending,
                    status: BoardFileSyncStatus::Pending,
                    retry_count: None,
                    next_retry_at: Some(0),
                    last_error: None,
                    now_iso: &Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
                },
            )
            .unwrap();
    }

    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &cooldown).await;

    // Verify a standalone `file_sync_only: true` frame was sent
    {
        let frames = dev_wire.sent_frames.lock().unwrap();
        assert!(
            frames.iter().any(|r| r.meta.get("file_sync_only") == Some(&json!(true)) && !r.attachments.is_empty()),
            "expected standalone file_sync_only frame with attachment"
        );
    }

    // Dev queue MUST now be Acked, and training read MUST now expose ready + local_path + preserved members!
    {
        let store = dev.lock_store();
        let q = store.get_board_file_sync_item(&board_id, &file_id, "training").unwrap().unwrap();
        assert_eq!(q.status, BoardFileSyncStatus::Acked);
    }
    let read_after = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({
            "action": "read",
            "board": { "board_id": board_id },
            "after_seq": 0
        }),
    )
    .unwrap();
    let f_after = &read_after["posts"][0]["files"][0];
    assert_eq!(f_after["local_status"], "ready");
    let lp = f_after["local_path"].as_str().expect("local_path must appear after file_sync_only");
    assert_eq!(fs::read(lp).unwrap(), payload_bytes);
    // Verify `file_sync_only` did NOT wipe existing members on training mirror
    let train_members = train.lock_store().list_board_members(&board_id, true).unwrap();
    assert_eq!(train_members.len(), 2, "file_sync_only must preserve existing mirror members");
}

#[tokio::test]
async fn client_post_submit_with_attachment_authenticates_stages_and_reconciles() {
    let root = temp_dir("client-submit");
    let (upload_dir, dev, train, dev_wire, train_wire, dev_caller, train_caller) =
        setup_pair(&root);
    let dev_p = dev.config.principals[0].clone();
    let train_p = train.config.principals[0].clone();

    // 1) Dev creates board with training member and syncs initial snapshot to training
    let created = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "create",
            "title": "Bidirectional Attachment Board",
            "members": [train_caller]
        }),
    )
    .unwrap();
    let board_id = created["board"]["board_id"].as_str().unwrap().to_string();
    let dev_cd: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    let train_cd: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &dev_cd).await;

    // 2) Training (client mirror) submits a post WITH attachment!
    let client_bytes = b"training-client-uploaded-artifact-payload-xyz".to_vec();
    let src_file = upload_dir.join("train-report.txt");
    fs::write(&src_file, &client_bytes).unwrap();

    let queued = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "body": "report from training machine",
            "files": [{ "path": src_file.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    assert_eq!(queued["queued_remote_outbox"], true);
    let local_post_id = queued["local_post_id"].as_str().unwrap().to_string();

    // 3) Run sync pass on training -> sends `client_post_submit` WITH real attachment to dev!
    run_board_sync_pass(&train, train_wire.as_ref(), &["development".to_string()], &train_cd).await;

    // Wire body MUST NOT leak client's absolute `local_path`
    {
        let frames = train_wire.sent_frames.lock().unwrap();
        let submit = frames
            .iter()
            .find(|r| r.meta.get("kind") == Some(&json!("client_post_submit")))
            .expect("client_post_submit frame must be sent");
        assert_eq!(submit.attachments.len(), 1);
        assert!(!submit.body.contains("local_path"), "wire client_post_submit must strip local_path");
    }

    // Training outbox MUST be Acked by dev's control_reply AND its transient `.outbox/<lpid>` MUST be cleaned up!
    {
        let store = train.lock_store();
        let outbox = store.get_board_remote_outbox(&local_post_id).unwrap().unwrap();
        assert_eq!(outbox.status, BoardOutboxStatus::Acked);
    }
    let train_outbox_dir = root
        .join("state-training")
        .join("boards")
        .join(".outbox")
        .join(&local_post_id);
    assert!(
        !train_outbox_dir.exists(),
        "transient client .outbox dir must be cleaned up after ACK"
    );
    // Training mirror MUST NOT falsely create host `board_sync_state` for development (P2-2)!
    assert!(
        train
            .lock_store()
            .get_board_sync_state(&board_id, "development")
            .unwrap()
            .is_none(),
        "mirror client must not advance board_sync_state for host"
    );

    // Dev (host) read MUST immediately show ready + verified local_path with exact bytes!
    let dev_read = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "read",
            "board": { "board_id": board_id },
            "after_seq": 0
        }),
    )
    .unwrap();
    assert_eq!(dev_read["posts"].as_array().unwrap().len(), 1);
    let dev_f = &dev_read["posts"][0]["files"][0];
    assert_eq!(dev_f["local_status"], "ready");
    let dev_lp = dev_f["local_path"].as_str().expect("host must stage client attachment and expose local_path");
    assert_eq!(fs::read(dev_lp).unwrap(), client_bytes);

    // 4) Dev pushes canonical post back to training -> training recognizes already-staged identical SHA-256 locally as ready!
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &dev_cd).await;
    let train_read = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({
            "action": "read",
            "board": { "board_id": board_id },
            "after_seq": 0
        }),
    )
    .unwrap();
    assert_eq!(train_read["posts"].as_array().unwrap().len(), 1);
    let train_f = &train_read["posts"][0]["files"][0];
    assert_eq!(train_f["local_status"], "ready");
    let train_lp = train_f["local_path"].as_str().expect("client mirror must expose local_path after host echo");
    assert_eq!(fs::read(train_lp).unwrap(), client_bytes);
}

#[tokio::test]
async fn tampered_sha256_rejected_and_local_only_sync_machines_not_targeted() {
    let root = temp_dir("negative-security");
    let (upload_dir, dev, train, dev_wire, _train_wire, dev_caller, train_caller) =
        setup_pair(&root);
    let dev_p = dev.config.principals[0].clone();
    let train_p = train.config.principals[0].clone();

    let created = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "create",
            "title": "Security & Targeting Board",
            "members": [train_caller]
        }),
    )
    .unwrap();
    let board_id = created["board"]["board_id"].as_str().unwrap().to_string();

    // Case 1: Tampered attachment bytes on wire -> training MUST reject with Failed & zero disk residue; dev queue settles to Failed!
    let f1_path = upload_dir.join("tampered.bin");
    fs::write(&f1_path, b"original-clean-bytes").unwrap();
    let p1 = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "body": "post 1 tampered test",
            "files": [{ "path": f1_path.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    let fid1 = p1["post"]["files"][0]["file_id"].as_str().unwrap().to_string();

    dev_wire.tamper_attachments.store(true, Ordering::SeqCst);
    let cooldown: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &cooldown).await;
    dev_wire.tamper_attachments.store(false, Ordering::SeqCst);

    let r1 = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({ "action": "read", "board": { "board_id": board_id }, "after_seq": 0 }),
    )
    .unwrap();
    let tf1 = &r1["posts"][0]["files"][0];
    assert_eq!(tf1["local_status"], "failed", "tampered hash MUST become failed: {tf1}");
    assert!(tf1.get("local_path").is_none());
    let train_files_dir = root.join("state-training").join("boards").join(&board_id).join("files");
    if train_files_dir.exists() {
        assert_eq!(fs::read_dir(&train_files_dir).unwrap().count(), 0, "tampered file must leave zero disk files");
    }
    {
        let store = dev.lock_store();
        let q = store.get_board_file_sync_item(&board_id, &fid1, "training").unwrap().unwrap();
        assert_eq!(q.status, BoardFileSyncStatus::Failed);
        assert_eq!(q.last_error.as_deref(), Some("board_file_hash_conflict"));
    }

    // Case 2: `sync_machines: ["development"]` -> zero queue for training, training sees `not_targeted`
    let f2_path = upload_dir.join("local-only.txt");
    fs::write(&f2_path, b"dev-only-file").unwrap();
    let p2 = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "body": "post 2 local only",
            "sync_machines": ["development"],
            "files": [{ "path": f2_path.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    let fid2 = p2["post"]["files"][0]["file_id"].as_str().unwrap().to_string();
    {
        let store = dev.lock_store();
        assert!(
            store.get_board_file_sync_item(&board_id, &fid2, "training").unwrap().is_none(),
            "local-only sync_machines must not enqueue training file sync"
        );
    }

    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &cooldown).await;
    let r2 = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({ "action": "read", "board": { "board_id": board_id }, "after_seq": 1 }),
    )
    .unwrap();
    let tf2 = &r2["posts"][0]["files"][0];
    assert_eq!(tf2["local_status"], "not_targeted");
    assert!(tf2.get("local_path").is_none());
}

#[tokio::test]
async fn legacy_rel_path_compat_and_false_ready_without_disk_file_guard() {
    let root = temp_dir("legacy-compat");
    let upload_dir = root.join("uploads");
    fs::create_dir_all(&upload_dir).unwrap();
    let dev = build_board_engine("development", "training", &root, &upload_dir);
    let dev_p = dev.config.principals[0].clone();
    let dev_caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "33333333-3333-4333-8333-333333333333".to_string(),
    };

    let created = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "create", "title": "Legacy Compat Board" }),
    )
    .unwrap();
    let board_id = created["board"]["board_id"].as_str().unwrap().to_string();

    // Manually stage a legacy early-Rust post with `rel_path: "files/<fid>_old.bin"` (exists on disk)
    // AND a broken false-ready post with `local_status: Ready` whose file does NOT exist on disk!
    let legacy_dir = root.join("state-development").join("boards").join(&board_id).join("files");
    fs::create_dir_all(&legacy_dir).unwrap();
    let legacy_bytes = b"legacy-rust-file-content".to_vec();
    let legacy_fid = "f-11111111111111111111";
    let legacy_disk = legacy_dir.join(format!("{legacy_fid}_old.bin"));
    fs::write(&legacy_disk, &legacy_bytes).unwrap();

    let missing_fid = "f-22222222222222222222";
    let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let author = comm_core::serve::store::BoardIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: dev_caller.conversation_id.clone(),
    };
    {
        let mut store = dev.lock_store();
        store
            .append_board_post(BoardPostAppend {
                board_id: &board_id,
                host_machine_id: "development",
                post: BoardPostDraft {
                    author: &author,
                    body: "legacy and false-ready files",
                    mentions: &[],
                    files: &[
                        BoardPostFile {
                            file_id: legacy_fid.to_string(),
                            safe_name: "old.bin".to_string(),
                            bytes: legacy_bytes.len() as i64,
                            sha256: sha256_hex(&legacy_bytes),
                            rel_path: format!("files/{legacy_fid}_old.bin"),
                            local_status: BoardFileLocalStatus::Ready,
                            sync_machines: vec!["*".to_string()],
                            uploaded_at: now.clone(),
                            bundle_id: None,
                            bundle_label: None,
                        },
                        BoardPostFile {
                            file_id: missing_fid.to_string(),
                            safe_name: "ghost.zip".to_string(),
                            bytes: 4096,
                            sha256: sha256_hex(b"ghost"),
                            rel_path: format!("boards/{board_id}/files/{missing_fid}_ghost.zip"),
                            local_status: BoardFileLocalStatus::Ready,
                            sync_machines: vec!["*".to_string()],
                            uploaded_at: now.clone(),
                            bundle_id: None,
                            bundle_label: None,
                        },
                    ],
                    created_at: &now,
                    origin_client_post_id: "legacy-compat-1",
                },
            })
            .unwrap();
    }

    let read_res = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "read", "board": { "board_id": board_id }, "after_seq": 0 }),
    )
    .unwrap();
    let files = read_res["posts"][0]["files"].as_array().unwrap();
    assert_eq!(files.len(), 2);

    // Legacy `files/...` existing on disk -> MUST resolve local_path and stay `ready`
    assert_eq!(files[0]["local_status"], "ready");
    let lp0 = files[0]["local_path"].as_str().expect("legacy rel_path must resolve to local_path");
    assert_eq!(fs::read(lp0).unwrap(), legacy_bytes);

    // False `ready` missing on host disk -> MUST NOT emit local_path and MUST honestly report `failed` (host has no upstream!)
    assert_eq!(files[1]["local_status"], "failed");
    assert!(files[1].get("local_path").is_none(), "missing file must NEVER emit fake local_path");
}

#[tokio::test]
async fn client_post_submit_tampered_or_unauthorized_leaves_zero_disk_residue() {
    let root = temp_dir("client-negative");
    let (upload_dir, dev, train, dev_wire, train_wire, dev_caller, train_caller) =
        setup_pair(&root);
    let dev_p = dev.config.principals[0].clone();
    let train_p = train.config.principals[0].clone();

    let created = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "create",
            "title": "Client Negative Guard Board",
            "members": [train_caller]
        }),
    )
    .unwrap();
    let board_id = created["board"]["board_id"].as_str().unwrap().to_string();
    let dev_cd: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    let train_cd: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &dev_cd).await;

    // 1) Client submits with tampered attachment -> dev MUST reject & leave zero files on dev disk!
    let src_file = upload_dir.join("client-tampered.bin");
    fs::write(&src_file, b"clean-client-bytes").unwrap();
    let queued = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "body": "will be tampered in flight",
            "files": [{ "path": src_file.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    let lpid = queued["local_post_id"].as_str().unwrap().to_string();

    train_wire.tamper_attachments.store(true, Ordering::SeqCst);
    run_board_sync_pass(&train, train_wire.as_ref(), &["development".to_string()], &train_cd).await;
    train_wire.tamper_attachments.store(false, Ordering::SeqCst);

    // Outbox must settle to DeadLetter (rejected by host) and dev must have 0 posts & 0 files!
    {
        let store = train.lock_store();
        let outbox = store.get_board_remote_outbox(&lpid).unwrap().unwrap();
        assert_eq!(outbox.status, BoardOutboxStatus::DeadLetter);
        assert_eq!(outbox.last_error_code.as_deref(), Some("board_file_hash_conflict"));
    }
    assert_eq!(dev.lock_store().read_board_posts(&board_id, 0, 10, None).unwrap().len(), 0);
    let dev_files_dir = root.join("state-development").join("boards").join(&board_id).join("files");
    if dev_files_dir.exists() {
        assert_eq!(fs::read_dir(&dev_files_dir).unwrap().count(), 0, "tampered client submit must leave zero files on host");
    }

    // 2) Unauthorized non-member sends forged `client_post_submit` directly with valid file bytes -> MUST reject BEFORE staging!
    let forged_bytes = b"forged-non-member-bytes".to_vec();
    let forged_spool = root.join("forged.bin");
    fs::write(&forged_spool, &forged_bytes).unwrap();
    let forged_fid = "f-99999999999999999999";
    let forged_payload = json!({
        "kind": "client_post_submit",
        "board_id": board_id,
        "local_post_id": "lp-forged-1",
        "origin_client_post_id": "forged-origin-1",
        "actor": {
            "machine_id": "training",
            "host": "antigravity",
            "surface": "desktop",
            "conversation_id": "99999999-9999-4999-8999-999999999999"
        },
        "body": "unauthorized post",
        "mentions": [],
        "files": [{
            "file_id": forged_fid,
            "safe_name": "forged.bin",
            "bytes": forged_bytes.len(),
            "sha256": sha256_hex(&forged_bytes),
            "rel_path": format!("boards/{board_id}/files/{forged_fid}_forged.bin"),
            "uploaded_at": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
        }],
        "created_at": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
    });
    let ev = RelayInboundEvent {
        seq: 99,
        relay_id: "crly_forged_99".to_string(),
        from_machine: "training".to_string(),
        transport_mode: "cloud".to_string(),
        op: "board_delta".to_string(),
        frame: json!({
            "source": "antigravity/desktop/99999999-9999-4999-8999-999999999999",
            "recipients": ["core/system/dispatcher"],
            "body": forged_payload.to_string(),
            "meta": {
                "kind": "client_post_submit",
                "board_id": board_id,
                "source_identity_verified": true
            }
        }),
        attachments: vec![RelayInboundAttachment {
            original_name: format!("{board_id}__{forged_fid}"),
            local_path: forged_spool,
            bytes: forged_bytes.len() as u64,
            sha256: sha256_hex(&forged_bytes),
        }],
        received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    };
    assert!(ingest_relay_inbound_event(&dev, ev).await);
    assert_eq!(dev.lock_store().read_board_posts(&board_id, 0, 10, None).unwrap().len(), 0);
    if dev_files_dir.exists() {
        assert_eq!(fs::read_dir(&dev_files_dir).unwrap().count(), 0, "non-member submit MUST NOT stage any file before auth");
    }
}

struct RecordingPrimaryBackend {
    peer: RelayPeerConfig,
    sent: Arc<Mutex<Vec<RelaySendRequest>>>,
}

impl RelayBackend for RecordingPrimaryBackend {
    fn send<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        let sent = Arc::clone(&self.sent);
        let req_clone = request.clone();
        Box::pin(async move {
            sent.lock().unwrap().push(req_clone);
            Ok(RelaySendResult {
                relay_id: format!("crly_rec_{}", Uuid::new_v4().simple()),
                transport_mode: "cloud".to_string(),
                node_id: Some("rec-node".to_string()),
                bundle_id: if request.attachments.is_empty() {
                    None
                } else {
                    Some("bndl_rec".to_string())
                },
            })
        })
    }

    fn poll<'call>(
        &'call self,
        _kind: RelayPollKind,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Vec<RelayInboundEvent>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn acknowledge<'call>(
        &'call self,
        _event: &'call RelayInboundEvent,
    ) -> RelayFuture<'call, ()> {
        Box::pin(async { Ok(()) })
    }

    fn configured_route(&self, target_machine: &str) -> Option<RelayRouteIdentity> {
        if target_machine == self.peer.machine_id {
            Some(RelayRouteIdentity::from(&self.peer))
        } else {
            None
        }
    }

    fn bundles_enabled(&self) -> bool {
        true
    }

    fn healthy(&self) -> bool {
        true
    }

    fn diagnostics(&self) -> Value {
        json!({ "kind": "recording_primary" })
    }

    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn real_fallback_transport_allows_board_delta_storage_and_blocks_private_message_exfil() {
    let root = temp_dir("real-fallback-p01");
    let upload_dir = root.join("uploads");
    fs::create_dir_all(&upload_dir).unwrap();
    let dev = build_board_engine("development", "training", &root, &upload_dir);
    let dev_p = dev.config.principals[0].clone();
    let dev_caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };
    let train_caller = StoreIdentity {
        machine_id: "training".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "22222222-2222-4222-8222-222222222222".to_string(),
    };

    // Build REAL FallbackRelayTransport + M4RelayBridge with the exact production root policy
    let boards_dir = dev.state_dir.join("boards");
    let boards_archive_dir = dev.state_dir.join("boards-archive");
    fs::create_dir_all(&boards_dir).unwrap();
    fs::create_dir_all(&boards_archive_dir).unwrap();

    let sent_log = Arc::new(Mutex::new(Vec::new()));
    let peer_cfg = RelayPeerConfig {
        machine_id: "training".to_string(),
        peer_id: "M_training".to_string(),
        relay_key: "cloud-training".to_string(),
        group_id: String::new(),
        sender_account: String::new(),
        route_generation: 1,
        channel: "cloud".to_string(),
    };
    let primary: Arc<dyn RelayBackend> = Arc::new(RecordingPrimaryBackend {
        peer: peer_cfg,
        sent: Arc::clone(&sent_log),
    });
    let mut policy = FallbackPolicy::default();
    policy.allowed_attachment_roots = vec![
        upload_dir.clone(),
        boards_dir.clone(),
        boards_archive_dir.clone(),
    ];
    let fallback = Arc::new(FallbackRelayTransport::with_policy(primary, None, policy).unwrap());
    let bridge = M4RelayBridge::new_with_board_storage_roots(
        fallback,
        "development".to_string(),
        vec!["training".to_string()],
        vec![boards_dir.clone(), boards_archive_dir.clone()],
        CancellationToken::new(),
    );
    dev.attach_relay_bridge(Arc::clone(&bridge) as Arc<dyn RelayBridge>);

    // 1) Create board and post with attachment -> stored under `<state_dir>/boards/<bid>/files/`
    let created = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "create", "title": "Real Transport Policy Board", "members": [train_caller] }),
    )
    .unwrap();
    let board_id = created["board"]["board_id"].as_str().unwrap().to_string();
    let src_file = upload_dir.join("real-policy.zip");
    fs::write(&src_file, b"real-fallback-transport-board-bytes").unwrap();
    let posted = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "body": "testing real FallbackRelayTransport attachment whitelist",
            "files": [{ "path": src_file.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    let board_stored_path = PathBuf::from(posted["post"]["files"][0]["local_path"].as_str().unwrap());

    // 2) Run board sync pass -> REAL FallbackRelayTransport MUST allow `board_delta` with `<state_dir>/boards/...` file!
    let cd: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    run_board_sync_pass(&dev, bridge.as_ref(), &["training".to_string()], &cd).await;
    {
        let frames = sent_log.lock().unwrap();
        assert_eq!(frames.len(), 1, "real FallbackRelayTransport must send board_delta with attachment");
        assert_eq!(frames[0].op, "board_delta");
        assert_eq!(frames[0].attachments.len(), 1);
    }

    // 3) Defense-in-depth at M4RelayBridge: `op: "message"` trying to exfiltrate `<state_dir>/boards/...` MUST be blocked!
    let exfil_req = RelaySendRequest {
        target_machine: "training".to_string(),
        op: "message".to_string(),
        dedupe_key: "exfil-test-1".to_string(),
        source: "antigravity/desktop/11111111-1111-4111-8111-111111111111".to_string(),
        recipients: vec![json!("antigravity/desktop/22222222-2222-4222-8222-222222222222")],
        in_reply_to: None,
        body: "trying to steal board file".to_string(),
        meta: json!({}),
        attachments: vec![comm_core::serve::relay::RelayAttachmentRef {
            file_path: board_stored_path.clone(),
            original_name: "stolen.zip".to_string(),
        }],
    };
    let exfil_err = bridge
        .send_frame(exfil_req)
        .await
        .expect_err("non-board op must be blocked from reading board storage");
    assert_eq!(exfil_err.code, "relay_attachment_path_not_allowed");
    assert!(exfil_err.known_unsent);
    assert_eq!(
        sent_log.lock().unwrap().len(),
        1,
        "blocked exfil request must never reach primary transport"
    );

    // 4) Defense-in-depth at `handle_send_message`: REAL `attachment_refs` + REAL dispatcher execution!
    //    (a) Private message referencing board storage file MUST settle to `failed_before_send` with `relay_attachment_path_not_allowed`.
    let mut dm_p = dev_p.clone();
    dm_p.allowed_target_scopes.push(comm_core::serve::config::ScopeConfig {
        machine_id: "training".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
    });
    let dm_res = handle_send_message(
        &dev,
        &dm_p,
        &dev_caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "text": "dm exfil attempt",
            "attachment_refs": [board_stored_path.to_string_lossy().to_string()]
        }),
    )
    .await
    .unwrap();
    let dm_did = dm_res["delivery"]["delivery_id"].as_str().unwrap().to_string();
    let dm_mid = dm_res["message"]["message_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&dev).await;
    {
        let store = dev.lock_store();
        let del = store.get_delivery(&dm_did).unwrap().unwrap();
        let msg = store.get_message(&dm_mid).unwrap().unwrap();
        assert_eq!(
            del["status"], "failed_before_send",
            "DM exfil must fail before send: {del}"
        );
        assert_eq!(msg["delivery_status"], "failed_before_send");
        assert_eq!(
            del.pointer("/error/code").and_then(Value::as_str),
            Some("relay_attachment_path_not_allowed")
        );
    }
    assert_eq!(
        sent_log.lock().unwrap().len(),
        1,
        "blocked DM exfil attempt must never reach primary transport"
    );

    //    (b) Counter-proof: DM referencing a legitimate `allowed_upload_roots` file DOES reach primary transport!
    let dm_ok = handle_send_message(
        &dev,
        &dm_p,
        &dev_caller,
        &json!({
            "target": {
                "machine_id": "training",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "22222222-2222-4222-8222-222222222222"
            },
            "text": "legit upload_dir attachment",
            "attachment_refs": [src_file.to_string_lossy().to_string()]
        }),
    )
    .await
    .unwrap();
    let _ = dm_ok;
    dispatch_pending_once(&dev).await;
    assert_eq!(
        sent_log.lock().unwrap().len(),
        2,
        "legitimate upload_dir DM attachment must pass through to primary transport"
    );
}

#[tokio::test]
async fn post_before_invite_enqueues_durably_and_recovers_after_degrade() {
    let root = temp_dir("post-before-invite");
    let (upload_dir, dev, train, dev_wire, _train_wire, dev_caller, train_caller) =
        setup_pair(&root);
    let dev_p = dev.config.principals[0].clone();
    let train_p = train.config.principals[0].clone();

    // 1) Create board WITHOUT training member, then post with attachment
    let created = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "create", "title": "Post Before Invite Board" }),
    )
    .unwrap();
    let board_id = created["board"]["board_id"].as_str().unwrap().to_string();
    let payload = b"retroactive-invite-attachment-bytes".to_vec();
    let src_file = upload_dir.join("retro.bin");
    fs::write(&src_file, &payload).unwrap();

    let posted = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "body": "posted before inviting training",
            "files": [{ "path": src_file.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    let file_id = posted["post"]["files"][0]["file_id"].as_str().unwrap().to_string();
    assert!(
        dev.lock_store()
            .get_board_file_sync_item(&board_id, &file_id, "training")
            .unwrap()
            .is_none(),
        "no queue entry before training is invited"
    );

    // 2) Invite training, fail attachment transport on first push -> must durably enqueue & back off (P0-7)!
    handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "invite", "board": { "board_id": board_id }, "members": [train_caller] }),
    )
    .unwrap();
    dev_wire.fail_attachments.store(true, Ordering::SeqCst);
    let cd: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &cd).await;
    dev_wire.fail_attachments.store(false, Ordering::SeqCst);

    // Queue entry MUST now exist in Pending state with retry_count == 1 (NOT lost!)
    {
        let mut store = dev.lock_store();
        let q = store
            .get_board_file_sync_item(&board_id, &file_id, "training")
            .unwrap()
            .expect("post-before-invite file must be durably enqueued in board_file_sync_queue");
        assert_eq!(q.status, BoardFileSyncStatus::Pending);
        assert_eq!(q.retry_count, 1);
        store
            .patch_board_file_sync_status(
                &board_id,
                &file_id,
                "training",
                BoardFileSyncPatch {
                    expected_status: BoardFileSyncStatus::Pending,
                    status: BoardFileSyncStatus::Pending,
                    retry_count: None,
                    next_retry_at: Some(0),
                    last_error: None,
                    now_iso: &Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
                },
            )
            .unwrap();
    }

    // 3) Next sync pass delivers via `file_sync_only` -> training gets verified local_path & host queue Acked!
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &cd).await;
    assert_eq!(
        dev.lock_store()
            .get_board_file_sync_item(&board_id, &file_id, "training")
            .unwrap()
            .unwrap()
            .status,
        BoardFileSyncStatus::Acked
    );
    let read = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({ "action": "read", "board": { "board_id": board_id }, "after_seq": 0 }),
    )
    .unwrap();
    let tf = &read["posts"][0]["files"][0];
    assert_eq!(tf["local_status"], "ready");
    assert_eq!(fs::read(tf["local_path"].as_str().unwrap()).unwrap(), payload);
}

#[tokio::test]
async fn multi_file_bundle_splits_over_15_75mib_and_recovers_interrupted_sending() {
    let root = temp_dir("multi-file-split");
    let (upload_dir, dev, train, dev_wire, _train_wire, dev_caller, train_caller) =
        setup_pair(&root);
    let dev_p = dev.config.principals[0].clone();
    let train_p = train.config.principals[0].clone();

    let created = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "create", "title": "Large Split Bundle Board", "members": [train_caller] }),
    )
    .unwrap();
    let board_id = created["board"]["board_id"].as_str().unwrap().to_string();

    // 3 files x 6 MiB = 18 MiB (> 15.75 MiB single-bundle budget, each <= 15 MiB)
    let mut paths = Vec::new();
    for i in 0..3u8 {
        let p = upload_dir.join(format!("chunk_{i}.bin"));
        fs::write(&p, vec![0xA0u8 + i; 6 * 1024 * 1024]).unwrap();
        paths.push(json!({ "path": p.to_string_lossy().to_string() }));
    }
    let posted = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "body": "three 6MiB files",
            "files": paths
        }),
    )
    .unwrap();
    let fids: Vec<String> = posted["post"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["file_id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(fids.len(), 3);

    // Run ONE sync pass: stage 3 packs 2 files (12 MiB) into `host_push_batch`, stage 4 drains 3rd via `file_sync_only`!
    let cd: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &cd).await;
    {
        let frames = dev_wire.sent_frames.lock().unwrap();
        assert!(
            frames.iter().any(|r| r.meta.get("file_sync_only").is_none() && r.attachments.len() == 2),
            "host_push_batch must cap at 2x6MiB=12MiB under 15.75MiB budget"
        );
        assert!(
            frames.iter().any(|r| r.meta.get("file_sync_only") == Some(&json!(true)) && r.attachments.len() == 1),
            "overflow 3rd 6MiB file must flush in standalone file_sync_only frame"
        );
    }

    let read = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({ "action": "read", "board": { "board_id": board_id }, "after_seq": 0 }),
    )
    .unwrap();
    let train_files = read["posts"][0]["files"].as_array().unwrap();
    assert_eq!(train_files.len(), 3);
    for (i, tf) in train_files.iter().enumerate() {
        assert_eq!(tf["local_status"], "ready");
        let lp = tf["local_path"].as_str().unwrap();
        let bytes = fs::read(lp).unwrap();
        assert_eq!(bytes.len(), 6 * 1024 * 1024);
        assert_eq!(bytes[0], 0xA0u8 + i as u8);
    }

    // Client trying to submit 2 x 9 MiB = 18 MiB (> 15.75 MiB) must be rejected upfront with zero disk residue!
    let c1 = upload_dir.join("big_c1.bin");
    let c2 = upload_dir.join("big_c2.bin");
    fs::write(&c1, vec![1u8; 9 * 1024 * 1024]).unwrap();
    fs::write(&c2, vec![2u8; 9 * 1024 * 1024]).unwrap();
    let err = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "body": "too large total for client outbox",
            "files": [
                { "path": c1.to_string_lossy().to_string() },
                { "path": c2.to_string_lossy().to_string() }
            ]
        }),
    )
    .expect_err("client post exceeding 15.75 MiB total must fail upfront");
    assert_eq!(err.code, "relay_bundle_too_large");

    // Verify `recover_interrupted_board_sync` recovers stuck `Sending` rows to `Pending`
    let f4 = upload_dir.join("stuck.bin");
    fs::write(&f4, b"stuck-sending-file").unwrap();
    let p2 = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "body": "recover sending test",
            "files": [{ "path": f4.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    let fid4 = p2["post"]["files"][0]["file_id"].as_str().unwrap().to_string();
    {
        let mut store = dev.lock_store();
        store
            .patch_board_file_sync_status(
                &board_id,
                &fid4,
                "training",
                BoardFileSyncPatch {
                    expected_status: BoardFileSyncStatus::Pending,
                    status: BoardFileSyncStatus::Sending,
                    retry_count: None,
                    next_retry_at: Some(1),
                    last_error: None,
                    now_iso: &Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
                },
            )
            .unwrap();
        let rec = store
            .recover_interrupted_board_sync(Utc::now().timestamp_millis(), 60_000)
            .unwrap();
        assert_eq!(rec.recovered_files, 1);
        assert_eq!(
            store
                .get_board_file_sync_item(&board_id, &fid4, "training")
                .unwrap()
                .unwrap()
                .status,
            BoardFileSyncStatus::Pending
        );
    }
}

#[tokio::test]
async fn idempotency_state_version_zero_archive_forged_rel_path_and_protocol_guards() {
    let root = temp_dir("protocol-guards");
    let (upload_dir, dev, train, dev_wire, train_wire, dev_caller, train_caller) =
        setup_pair(&root);
    let dev_p = dev.config.principals[0].clone();
    let train_p = train.config.principals[0].clone();

    // 1) Board A + zero-byte file + idempotent host retry with same `client_post_id`
    let created_a = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "create", "title": "Board A", "members": [train_caller] }),
    )
    .unwrap();
    let board_a = created_a["board"]["board_id"].as_str().unwrap().to_string();
    let zero_file = upload_dir.join("empty.txt");
    fs::write(&zero_file, b"").unwrap();
    let p_a1 = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_a },
            "client_post_id": "idem-host-1",
            "body": "zero-byte idempotent post",
            "files": [{ "path": zero_file.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    let p_a2 = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_a },
            "client_post_id": "idem-host-1",
            "body": "zero-byte idempotent post",
            "files": [{ "path": zero_file.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    assert_eq!(p_a2["deduplicated"], true);
    assert_eq!(p_a1["post"]["files"][0]["file_id"], p_a2["post"]["files"][0]["file_id"]);

    // Sync Board A to training -> `state_version` MUST remain 0 on training mirror!
    let cd: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &cd).await;
    assert_eq!(
        train.lock_store().get_board(&board_a).unwrap().unwrap().state_version,
        0,
        "initial mirror sync must preserve state_version == 0 (P0-5)"
    );
    let read_a = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({ "action": "read", "board": { "board_id": board_a }, "after_seq": 0 }),
    )
    .unwrap();
    assert_eq!(read_a["posts"][0]["files"][0]["local_status"], "ready");
    assert_eq!(
        fs::read(read_a["posts"][0]["files"][0]["local_path"].as_str().unwrap()).unwrap().len(),
        0
    );

    // 2) Idempotent client outbox retry with same `client_post_id` produces identical `local_post_id`
    let cli_file = upload_dir.join("cli-idem.txt");
    fs::write(&cli_file, b"cli-idem-data").unwrap();
    let q1 = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_a },
            "client_post_id": "idem-client-1",
            "body": "client retry test",
            "files": [{ "path": cli_file.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    let q2 = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_a },
            "client_post_id": "idem-client-1",
            "body": "client retry test",
            "files": [{ "path": cli_file.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    assert_eq!(q1["local_post_id"], q2["local_post_id"]);

    // 3) Dissolve Board A (`state_version` 0 -> 1) and sync -> training mirror MUST transition to Archived!
    handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "dissolve", "board": { "board_id": board_a } }),
    )
    .unwrap();
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &cd).await;
    assert_eq!(
        train.lock_store().get_board(&board_a).unwrap().unwrap().status,
        BoardStatus::Archived,
        "dissolving state_version 0->1 must archive training mirror (P0-5)"
    );

    // 4) Forged cross-board `rel_path` + omitted `rel_path`/`uploaded_at` wire JSON (P0-6 + P1-1)
    let created_b = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "create", "title": "Board B", "members": [train_caller] }),
    )
    .unwrap();
    let board_b = created_b["board"]["board_id"].as_str().unwrap().to_string();
    let a_file = &p_a1["post"]["files"][0];
    let forged_push = RelayInboundEvent {
        seq: 201,
        relay_id: "crly_forged_rel_201".to_string(),
        from_machine: "development".to_string(),
        transport_mode: "cloud".to_string(),
        op: "board_delta".to_string(),
        frame: json!({
            "source": "core/system/development",
            "recipients": ["core/system/dispatcher"],
            "body": json!({
                "kind": "host_push_batch",
                "boards": [{
                    "board_id": board_b,
                    "host_machine_id": "development",
                    "title": "Board B",
                    "status": "active",
                    "state_version": 0,
                    "meta_version": 1,
                    "members_included": true,
                    "members": [
                        { "identity": dev_caller, "subscription_state": "active" },
                        { "identity": train_caller, "subscription_state": "active" }
                    ],
                    "posts": [{
                        "seq": 1,
                        "author": dev_caller,
                        "body": "cross-board forged rel_path and omitted fields",
                        "mentions": [],
                        "files": [
                            {
                                "file_id": a_file["file_id"],
                                "safe_name": a_file["safe_name"],
                                "bytes": a_file["bytes"],
                                "sha256": a_file["sha256"],
                                "rel_path": a_file["rel_path"],
                                "local_status": "ready",
                                "sync_machines": ["*"]
                            }
                        ],
                        "created_at": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
                        "origin_client_post_id": "forged-rel-1"
                    }]
                }]
            }).to_string(),
            "meta": { "kind": "host_push_batch", "board_id": board_b }
        }),
        attachments: Vec::new(),
        received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    };
    assert!(ingest_relay_inbound_event(&train, forged_push).await);
    let read_b = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({ "action": "read", "board": { "board_id": board_b }, "after_seq": 0 }),
    )
    .unwrap();
    let bf = &read_b["posts"][0]["files"][0];
    assert_eq!(bf["local_status"], "pending_sync", "cross-board rel_path must NEVER probe Board A's file (P0-6 + P1-1)");
    assert!(bf.get("local_path").is_none());

    // 5) Unverified `client_post_submit` (missing `meta.source_identity_verified: true`) MUST be rejected (P0-3)!
    let unverified_ev = RelayInboundEvent {
        seq: 202,
        relay_id: "crly_unverified_202".to_string(),
        from_machine: "training".to_string(),
        transport_mode: "cloud".to_string(),
        op: "board_delta".to_string(),
        frame: json!({
            "source": "core/system/training",
            "recipients": ["core/system/dispatcher"],
            "body": json!({
                "kind": "client_post_submit",
                "board_id": board_b,
                "local_post_id": "lp-spoof-202",
                "origin_client_post_id": "spoof-202",
                "actor": train_caller,
                "body": "spoofed via core/system",
                "mentions": [],
                "files": []
            }).to_string(),
            "meta": { "kind": "client_post_submit", "board_id": board_b }
        }),
        attachments: Vec::new(),
        received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    };
    assert!(ingest_relay_inbound_event(&dev, unverified_ev).await);
    assert_eq!(
        dev.lock_store().read_board_posts(&board_b, 0, 10, None).unwrap().len(),
        0,
        "client_post_submit without verified actor source must be rejected (P0-3)"
    );

    // 6) `file_sync_only` arriving before board snapshot replies with retryable `board_snapshot_pending` (P2-3)!
    let early_file_ev = RelayInboundEvent {
        seq: 203,
        relay_id: "crly_early_file_203".to_string(),
        from_machine: "development".to_string(),
        transport_mode: "cloud".to_string(),
        op: "board_delta".to_string(),
        frame: json!({
            "source": "core/system/development",
            "recipients": ["core/system/dispatcher"],
            "body": json!({
                "kind": "host_push_batch",
                "file_sync_only": true,
                "boards": [{ "board_id": "b-deadbeef12345678", "host_machine_id": "development", "members_included": false, "posts": [] }],
                "file_manifest": [{ "board_id": "b-deadbeef12345678", "seq": 1, "file_id": "f-early1234567890", "safe_name": "early.bin", "bytes": 4, "sha256": sha256_hex(b"test") }]
            }).to_string(),
            "meta": { "kind": "host_push_batch", "file_sync_only": true, "board_id": "b-deadbeef12345678" }
        }),
        attachments: Vec::new(),
        received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    };
    assert!(ingest_relay_inbound_event(&train, early_file_ev).await);
    // Verify training replied with `board_ack` containing `board_snapshot_pending`!
    {
        let train_frames = train_wire.sent_frames.lock().unwrap();
        assert!(
            train_frames
                .iter()
                .any(|f| f.op == "board_ack" && f.body.contains("board_snapshot_pending")),
            "file_sync_only before snapshot must reply with retryable board_snapshot_pending"
        );
    }

    // 7) Oversized > 15 MiB file rejected upfront before reading into memory
    let huge = upload_dir.join("huge.bin");
    fs::write(&huge, vec![0u8; 15 * 1024 * 1024 + 1]).unwrap();
    let huge_err = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_b },
            "body": "over 15MiB",
            "files": [{ "path": huge.to_string_lossy().to_string() }]
        }),
    )
    .expect_err("file > 15 MiB must be rejected");
    assert_eq!(huge_err.code, "board_file_too_large");
}

#[tokio::test]
async fn adversarial_r2_authority_poison_memberless_board_post_pending_and_outbox_cleanup() {
    let root = temp_dir("r2-adversarial");
    let (upload_dir, dev, train, dev_wire, train_wire, dev_caller, train_caller) =
        setup_pair(&root);
    let dev_p = dev.config.principals[0].clone();
    let train_p = train.config.principals[0].clone();
    let dev_cd: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    let train_cd: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());

    // Setup: dev creates board with training, posts 1 verified attachment and syncs it to training
    let created = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "create", "title": "R2 Guard Board", "members": [train_caller] }),
    )
    .unwrap();
    let board_id = created["board"]["board_id"].as_str().unwrap().to_string();
    let clean_bytes = b"authentic-dev-board-file-content".to_vec();
    let clean_src = upload_dir.join("authentic.bin");
    fs::write(&clean_src, &clean_bytes).unwrap();
    let posted = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "body": "authentic host post",
            "files": [{ "path": clean_src.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    let auth_fid = posted["post"]["files"][0]["file_id"].as_str().unwrap().to_string();
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &dev_cd).await;

    // 1) P0-A: Non-authoritative rogue peer sends `host_push_batch` trying to poison Board's existing file
    //    with a bad hash or drop a rogue file into disk -> MUST be ignored completely!
    let poison_spool = root.join("poison.bin");
    fs::write(&poison_spool, b"corrupted-rogue-bytes").unwrap();
    let rogue_push = RelayInboundEvent {
        seq: 301,
        relay_id: "crly_rogue_301".to_string(),
        from_machine: "rogue-peer".to_string(),
        transport_mode: "cloud".to_string(),
        op: "board_delta".to_string(),
        frame: json!({
            "source": "core/system/rogue-peer",
            "recipients": ["core/system/dispatcher"],
            "body": json!({
                "kind": "host_push_batch",
                "boards": [{
                    "board_id": board_id,
                    "host_machine_id": "rogue-peer",
                    "title": "Hijacked",
                    "status": "active",
                    "state_version": 99,
                    "meta_version": 99,
                    "members_included": true,
                    "members": [],
                    "posts": []
                }],
                "file_manifest": [{
                    "board_id": board_id,
                    "seq": 1,
                    "file_id": auth_fid,
                    "safe_name": "authentic.bin",
                    "bytes": 21,
                    "sha256": sha256_hex(b"wrong-hash"),
                    "attachment_name": format!("{board_id}__{auth_fid}")
                }]
            }).to_string(),
            "meta": { "kind": "host_push_batch", "board_id": board_id }
        }),
        attachments: vec![RelayInboundAttachment {
            original_name: format!("{board_id}__{auth_fid}"),
            local_path: poison_spool,
            bytes: 21,
            sha256: sha256_hex(b"corrupted-rogue-bytes"),
        }],
        received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    };
    assert!(ingest_relay_inbound_event(&train, rogue_push).await);
    let read_after_rogue = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({ "action": "read", "board": { "board_id": board_id }, "after_seq": 0 }),
    )
    .unwrap();
    assert_eq!(
        read_after_rogue["posts"][0]["files"][0]["local_status"], "ready",
        "rogue peer must NEVER poison legitimate board file status (P0-A)"
    );
    assert_eq!(
        fs::read(read_after_rogue["posts"][0]["files"][0]["local_path"].as_str().unwrap()).unwrap(),
        clean_bytes
    );

    // 2) P0-B: First-ever frame with `members_included: false` & high `meta_version` MUST NOT create memberless board!
    let ghost_bid = "b-abcdef0123456789";
    let memberless_ev = RelayInboundEvent {
        seq: 302,
        relay_id: "crly_memberless_302".to_string(),
        from_machine: "development".to_string(),
        transport_mode: "cloud".to_string(),
        op: "board_delta".to_string(),
        frame: json!({
            "source": "core/system/development",
            "recipients": ["core/system/dispatcher"],
            "body": json!({
                "kind": "host_push_batch",
                "boards": [{
                    "board_id": ghost_bid,
                    "host_machine_id": "development",
                    "title": "Ghost",
                    "status": "active",
                    "state_version": 0,
                    "meta_version": 5,
                    "members_included": false,
                    "posts": []
                }]
            }).to_string(),
            "meta": { "kind": "host_push_batch", "board_id": ghost_bid }
        }),
        attachments: Vec::new(),
        received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    };
    assert!(ingest_relay_inbound_event(&train, memberless_ev).await);
    assert!(
        train.lock_store().get_board(ghost_bid).unwrap().is_none(),
        "!members_included first frame must NOT create a memberless board (P0-B)"
    );

    // 3) P1-#4: `file_sync_only` arriving before post `seq=99` exists locally MUST reply `board_post_pending` & stage ZERO files!
    let orphan_fid = "f-33333333333333333333";
    let orphan_bytes = b"early-file-before-post".to_vec();
    let orphan_spool = root.join("orphan.bin");
    fs::write(&orphan_spool, &orphan_bytes).unwrap();
    let train_sent_before = train_wire.sent_frames.lock().unwrap().len();
    let early_file_only = RelayInboundEvent {
        seq: 303,
        relay_id: "crly_post_pending_303".to_string(),
        from_machine: "development".to_string(),
        transport_mode: "cloud".to_string(),
        op: "board_delta".to_string(),
        frame: json!({
            "source": "core/system/development",
            "recipients": ["core/system/dispatcher"],
            "body": json!({
                "kind": "host_push_batch",
                "file_sync_only": true,
                "boards": [{ "board_id": board_id, "host_machine_id": "development", "members_included": false, "posts": [] }],
                "file_manifest": [{
                    "board_id": board_id,
                    "seq": 99,
                    "file_id": orphan_fid,
                    "safe_name": "orphan.bin",
                    "bytes": orphan_bytes.len(),
                    "sha256": sha256_hex(&orphan_bytes),
                    "attachment_name": format!("{board_id}__{orphan_fid}")
                }]
            }).to_string(),
            "meta": { "kind": "host_push_batch", "file_sync_only": true, "board_id": board_id }
        }),
        attachments: vec![RelayInboundAttachment {
            original_name: format!("{board_id}__{orphan_fid}"),
            local_path: orphan_spool,
            bytes: orphan_bytes.len() as u64,
            sha256: sha256_hex(&orphan_bytes),
        }],
        received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    };
    assert!(ingest_relay_inbound_event(&train, early_file_only).await);
    {
        let frames = train_wire.sent_frames.lock().unwrap();
        let reply = &frames[train_sent_before..];
        assert!(
            reply.iter().any(|f| f.op == "board_ack" && f.body.contains("board_post_pending") && !f.body.contains("files_acked")),
            "file_sync_only before post arrives must reply board_post_pending without files_acked (P1-#4)"
        );
    }
    let train_orphan_disk = root
        .join("state-training")
        .join("boards")
        .join(&board_id)
        .join("files")
        .join(format!("{orphan_fid}_orphan.bin"));
    assert!(!train_orphan_disk.exists(), "orphan file_sync_only must not write disk before post exists");

    // 4) P1-#3: Client submits post -> Acked (`.outbox/<lp>/` removed) -> client retries same `client_post_id`
    //    -> MUST NOT leak any file or directory under `.outbox/<lp>/`!
    let retry_src = upload_dir.join("retry-ack.txt");
    fs::write(&retry_src, b"client-acked-retry-payload").unwrap();
    let q1 = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "client_post_id": "acked-retry-1",
            "body": "will be acked then retried",
            "files": [{ "path": retry_src.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    let lpid = q1["local_post_id"].as_str().unwrap().to_string();
    run_board_sync_pass(&train, train_wire.as_ref(), &["development".to_string()], &train_cd).await;
    assert_eq!(
        train.lock_store().get_board_remote_outbox(&lpid).unwrap().unwrap().status,
        BoardOutboxStatus::Acked
    );
    let outbox_dir = root.join("state-training").join("boards").join(".outbox").join(&lpid);
    assert!(!outbox_dir.exists());
    // Retry with exact same `client_post_id` AFTER Acked
    let q2 = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "client_post_id": "acked-retry-1",
            "body": "will be acked then retried",
            "files": [{ "path": retry_src.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();
    assert_eq!(q2["local_post_id"], lpid);
    assert!(!outbox_dir.exists(), "retrying after Acked must NOT leak .outbox/<lpid>/ files (P1-#3)");

    // 5) P1-#2: `board_ack` with `status: "rejected", error_code: "board_archived"` settles to `RejectedArchived` (NOT DeadLetter!)
    let q_arch = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "client_post_id": "arch-status-test",
            "body": "will be rejected_archived via error_code"
        }),
    )
    .unwrap();
    let arch_lpid = q_arch["local_post_id"].as_str().unwrap().to_string();
    let arch_ack = RelayInboundEvent {
        seq: 304,
        relay_id: "crly_arch_ack_304".to_string(),
        from_machine: "development".to_string(),
        transport_mode: "cloud".to_string(),
        op: "board_ack".to_string(),
        frame: json!({
            "source": "core/system/development",
            "recipients": ["core/system/dispatcher"],
            "body": json!({
                "kind": "board_ack",
                "acks": [{
                    "ok": false,
                    "board_id": board_id,
                    "local_post_id": arch_lpid,
                    "status": "rejected",
                    "error_code": "board_archived"
                }]
            }).to_string(),
            "meta": { "kind": "board_ack" }
        }),
        attachments: Vec::new(),
        received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    };
    assert!(ingest_relay_inbound_event(&train, arch_ack).await);
    assert_eq!(
        train.lock_store().get_board_remote_outbox(&arch_lpid).unwrap().unwrap().status,
        BoardOutboxStatus::RejectedArchived,
        "status='rejected' must NOT shadow error_code='board_archived' (P1-#2)"
    );
}

#[tokio::test]
async fn legacy_max1_polluted_active_replica_self_heals_and_preserves_real_archive_guards() {
    let root = temp_dir("legacy-max1-heal");
    let (dev_uploads, dev, train, dev_wire, _train_wire, dev_caller, train_caller) =
        setup_pair(&root);
    let dev_p = dev.config.principals[0].clone();
    let train_p = train.config.principals[0].clone();

    // 1) Host creates board (`Active, state_version=0, archive_version=0`), invites training, posts #1 & #2, syncs cleanly.
    let created = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "create", "title": "Legacy Max1 Board", "members": [train_caller] }),
    )
    .unwrap();
    let board_id = created["board"]["board_id"].as_str().unwrap().to_string();
    handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "post", "board": { "board_id": board_id }, "client_post_id": "p1", "body": "post 1" }),
    )
    .unwrap();
    handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "post", "board": { "board_id": board_id }, "client_post_id": "p2", "body": "post 2" }),
    )
    .unwrap();
    let dev_cool: Mutex<BoardPushCooldownMap> = Mutex::new(HashMap::new());
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &dev_cool).await;
    assert_eq!(train.lock_store().get_contiguous_board_seq(&board_id).unwrap(), 2);

    // 2) Reproduce exact production pollution from pre-e3f1e4d `.max(1)`:
    //    - Training replica has `(status='active', state_version=1, archive_version=0)`
    //    - Dev host `board_sync_state` has `last_acked_state_version=1` while host board is `(active, st=0, arch=0)`
    {
        let conn = rusqlite::Connection::open(train.state_dir.join("core.sqlite")).unwrap();
        conn.execute(
            "UPDATE boards SET state_version = 1 WHERE board_id = ?1",
            rusqlite::params![board_id],
        )
        .unwrap();
    }
    {
        let conn = rusqlite::Connection::open(dev.state_dir.join("core.sqlite")).unwrap();
        conn.execute(
            "UPDATE board_sync_state SET last_acked_state_version = 1 WHERE board_id = ?1 AND peer_machine_id = 'training'",
            rusqlite::params![board_id],
        )
        .unwrap();
    }
    assert_eq!(train.lock_store().get_board(&board_id).unwrap().unwrap().state_version, 1);
    assert_eq!(
        dev.lock_store()
            .get_board_sync_state(&board_id, "training")
            .unwrap()
            .unwrap()
            .last_acked_state_version,
        1
    );

    // 3) Host posts #3 (plain text) & #4 (with attachment). Runtime sync MUST self-heal both sides without manual DB edits!
    let att_src = dev_uploads.join("healed-report.txt");
    fs::write(&att_src, b"attachment after legacy max1 heal").unwrap();
    handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "post", "board": { "board_id": board_id }, "client_post_id": "p3", "body": "post 3 plain" }),
    )
    .unwrap();
    handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({
            "action": "post",
            "board": { "board_id": board_id },
            "client_post_id": "p4",
            "body": "post 4 with file",
            "files": [{ "path": att_src.to_string_lossy().to_string() }]
        }),
    )
    .unwrap();

    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &dev_cool).await;

    let train_board = train.lock_store().get_board(&board_id).unwrap().unwrap();
    assert_eq!(train_board.state_version, 0, "polluted active replica state_version must self-heal to 0");
    assert_eq!(train.lock_store().get_contiguous_board_seq(&board_id).unwrap(), 4);
    let read_train = handle_board_tool(
        &train,
        &train_p,
        &train_caller,
        &json!({ "action": "read", "board": { "board_id": board_id }, "after_seq": 2 }),
    )
    .unwrap();
    assert_eq!(read_train["posts"].as_array().unwrap().len(), 2);
    assert_eq!(read_train["posts"][1]["files"][0]["local_status"], "ready");
    assert!(read_train["posts"][1]["files"][0]["local_path"].as_str().is_some());

    let dev_sync = dev
        .lock_store()
        .get_board_sync_state(&board_id, "training")
        .unwrap()
        .unwrap();
    assert_eq!(dev_sync.last_acked_seq, 4);
    assert_eq!(
        dev_sync.last_acked_state_version, 0,
        "host board_sync_state.last_acked_state_version must self-heal from 1 to 0"
    );

    // 4) Host performs first real archive (`state_version: 0 -> 1, archive_version: 0 -> 1`):
    //    MUST propagate to training (would have been skipped if `last_acked_state_version` stayed 1!).
    handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "dissolve", "board": { "board_id": board_id } }),
    )
    .unwrap();
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &dev_cool).await;

    let archived_train = train.lock_store().get_board(&board_id).unwrap().unwrap();
    assert_eq!(archived_train.status, comm_core::serve::store::BoardStatus::Archived);
    assert_eq!(archived_train.state_version, 1);
    assert_eq!(archived_train.archive_version, 1);

    // 5) NEGATIVE GUARD: replaying a stale `(Active, state_version=0, archive_version=0)` push onto
    //    the legitimately archived `(Archived, state_version=1, archive_version=1)` replica MUST STILL BE REJECTED!
    let stale_ev = RelayInboundEvent {
        seq: 401,
        relay_id: "crly_stale_after_real_archive".to_string(),
        from_machine: "development".to_string(),
        transport_mode: "cloud".to_string(),
        op: "board_delta".to_string(),
        frame: json!({
            "source": "core/system/development",
            "recipients": ["core/system/dispatcher"],
            "body": json!({
                "kind": "host_push_batch",
                "boards": [{
                    "board_id": board_id,
                    "host_machine_id": "development",
                    "title": "Legacy Max1 Board",
                    "status": "active",
                    "state_version": 0,
                    "meta_version": 99,
                    "archive_version": 0,
                    "members_included": true,
                    "members": [
                        { "identity": dev_caller, "subscription_state": "active" },
                        { "identity": train_caller, "subscription_state": "active" }
                    ],
                    "posts": [{
                        "seq": 5,
                        "author": dev_caller,
                        "body": "stale post after archive",
                        "mentions": [],
                        "files": [],
                        "created_at": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
                        "origin_client_post_id": "stale-p5"
                    }]
                }]
            }).to_string(),
            "meta": { "kind": "host_push_batch", "board_id": board_id }
        }),
        attachments: Vec::new(),
        received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    };
    assert!(ingest_relay_inbound_event(&train, stale_ev).await);
    let still_archived = train.lock_store().get_board(&board_id).unwrap().unwrap();
    assert_eq!(still_archived.status, comm_core::serve::store::BoardStatus::Archived);
    assert_eq!(still_archived.state_version, 1);
    assert_eq!(train.lock_store().get_contiguous_board_seq(&board_id).unwrap(), 4);

    // 6) Restore board (`Active, state_version=2, archive_version=1`) and verify:
    //    `heal_legacy_max1_board_state` NEVER touches restored `(Active, st=2, arch=1)` boards,
    //    while cleanly healing genuinely polluted `(Active, st=1, arch=0)` replicas and host `last_acked_state_version=1` rows!
    handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "restore", "board": { "board_id": board_id } }),
    )
    .unwrap();
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &dev_cool).await;
    let restored_train = train.lock_store().get_board(&board_id).unwrap().unwrap();
    assert_eq!(restored_train.status, comm_core::serve::store::BoardStatus::Active);
    assert_eq!(restored_train.state_version, 2);
    assert_eq!(restored_train.archive_version, 1);

    // Create a second active board and pollute both sides, then run startup `heal_legacy_max1_board_state`
    let b2 = handle_board_tool(
        &dev,
        &dev_p,
        &dev_caller,
        &json!({ "action": "create", "title": "Startup Heal Board", "members": [train_caller] }),
    )
    .unwrap()["board"]["board_id"]
        .as_str()
        .unwrap()
        .to_string();
    run_board_sync_pass(&dev, dev_wire.as_ref(), &["training".to_string()], &dev_cool).await;
    {
        let conn = rusqlite::Connection::open(train.state_dir.join("core.sqlite")).unwrap();
        conn.execute("UPDATE boards SET state_version = 1 WHERE board_id = ?1", rusqlite::params![b2]).unwrap();
    }
    {
        let conn = rusqlite::Connection::open(dev.state_dir.join("core.sqlite")).unwrap();
        conn.execute(
            "UPDATE board_sync_state SET last_acked_state_version = 1 WHERE board_id = ?1 AND peer_machine_id = 'training'",
            rusqlite::params![b2],
        )
        .unwrap();
    }
    let (train_healed_rep, train_healed_sync) =
        train.lock_store().heal_legacy_max1_board_state("training").unwrap();
    let (dev_healed_rep, dev_healed_sync) =
        dev.lock_store().heal_legacy_max1_board_state("development").unwrap();
    assert_eq!((train_healed_rep, train_healed_sync), (1, 0));
    assert_eq!((dev_healed_rep, dev_healed_sync), (0, 1));
    assert_eq!(train.lock_store().get_board(&b2).unwrap().unwrap().state_version, 0);
    assert_eq!(
        dev.lock_store().get_board_sync_state(&b2, "training").unwrap().unwrap().last_acked_state_version,
        0
    );
    assert_eq!(train.lock_store().get_board(&board_id).unwrap().unwrap().state_version, 2);
}
