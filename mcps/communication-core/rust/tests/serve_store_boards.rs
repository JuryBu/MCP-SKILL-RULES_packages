use comm_core::serve::store::{
    BoardArchive, BoardArchiveReason, BoardCreate, BoardCursor, BoardDelete, BoardDeliveryMode,
    BoardFileLocalStatus, BoardFileOpCompletion, BoardFileOpKind, BoardFileOpStatus,
    BoardFileSyncPatch, BoardFileSyncStatus, BoardFileSyncTarget, BoardFilterMode, BoardIdentity,
    BoardMemberPreferencesPatch, BoardMemberUpsert, BoardNotificationEnqueue,
    BoardNotificationKind, BoardNotificationPatch, BoardNotificationStatus, BoardOutboxEnqueue,
    BoardOutboxKind, BoardOutboxPatch, BoardOutboxStatus, BoardPostAppend, BoardPostDraft,
    BoardPostFile, BoardPostFilePatch, BoardPostFileWork, BoardPostReplay, BoardRemoteMember,
    BoardRemoteSnapshot, BoardRemoteTombstone, BoardSettings, BoardSettingsPatch,
    BoardStagedFileOp, BoardStatus, BoardSubscriptionState, BoardSyncAdvance, CoreStore,
    StoreError,
};
use rusqlite::{params, Connection};
use std::path::{Path, PathBuf};

const NOW: &str = "2026-12-08T12:00:00.000Z";
const LATER: &str = "2026-12-08T12:01:00.000Z";
const NOW_MS: i64 = 1_796_731_200_000;

fn identity(machine: &str, conversation: &str) -> BoardIdentity {
    BoardIdentity {
        machine_id: machine.into(),
        host: "codex".into(),
        surface: "desktop".into(),
        conversation_id: conversation.into(),
    }
}

fn create<'a>(board: &'a str, creator: &'a BoardIdentity) -> BoardCreate<'a> {
    BoardCreate {
        board_id: board,
        host_machine_id: &creator.machine_id,
        title: "  工程互助  ",
        settings: BoardSettings::default(),
        creator,
        now_iso: NOW,
    }
}

fn draft<'a>(author: &'a BoardIdentity, origin: &'a str, body: &'a str) -> BoardPostDraft<'a> {
    BoardPostDraft {
        author,
        origin_client_post_id: origin,
        body,
        mentions: &[],
        files: &[],
        created_at: NOW,
    }
}

fn append<'a>(board: &'a str, host: &'a str, post: BoardPostDraft<'a>) -> BoardPostAppend<'a> {
    BoardPostAppend {
        board_id: board,
        host_machine_id: host,
        post,
    }
}

#[test]
fn fresh_board_writes_identity_members_posts_versions_and_cursors() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let owner = identity("development", "owner");
    let peer = identity("training", "peer");
    let outsider = identity("training", "outsider");
    let mut bad_create = create("spare", &owner);
    bad_create.host_machine_id = "training";
    assert!(matches!(
        store.create_board(bad_create),
        Err(StoreError::Conflict("board_host_mismatch"))
    ));
    let board = store.create_board(create("work", &owner)).unwrap();
    assert_eq!(board.title, "工程互助");
    assert_eq!(
        (board.state_version, board.meta_version, board.board_seq),
        (0, 1, 0)
    );
    assert_eq!(
        board.creator_key,
        r#"["development","codex","desktop","owner"]"#
    );
    assert_eq!(
        store
            .get_board_member("work", &board.creator_key)
            .unwrap()
            .unwrap()
            .identity,
        owner
    );
    assert!(matches!(
        store.create_board(create("work", &owner)),
        Err(StoreError::Conflict("board_already_exists"))
    ));

    let mut member = BoardMemberUpsert {
        board_id: "work",
        host_machine_id: "development",
        identity: &peer,
        subscription_state: BoardSubscriptionState::Active,
        delivery_mode: BoardDeliveryMode::Poll,
        filter_mode: BoardFilterMode::All,
        filter_targets: &[],
        now_iso: NOW,
    };
    assert!(store.upsert_board_member(member.clone()).unwrap().changed);
    assert!(!store.upsert_board_member(member.clone()).unwrap().changed);
    let filters = vec![owner.key().unwrap(), owner.key().unwrap()];
    let patched = store
        .patch_board_member_preferences(
            "work",
            &peer,
            BoardMemberPreferencesPatch {
                delivery_mode: Some(BoardDeliveryMode::Event),
                filter_mode: Some(BoardFilterMode::Only),
                filter_targets: Some(filters),
            },
        )
        .unwrap();
    assert_eq!(patched.filter_targets, vec![owner.key().unwrap()]);
    let settings = store
        .patch_board_settings(
            "work",
            "development",
            BoardSettingsPatch {
                auto_archive_days: Some(64),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(
        (
            settings.meta_version,
            settings.settings.auto_archive_days,
            settings.settings.default_poll_interval_sec
        ),
        (3, 64, 90)
    );
    assert!(matches!(
        store.append_board_post(append("work", "training", draft(&peer, "post", "first"))),
        Err(StoreError::Conflict("board_host_mismatch"))
    ));
    assert!(matches!(
        store.append_board_post(append(
            "work",
            "development",
            draft(&outsider, "post", "first")
        )),
        Err(StoreError::Invalid("board_member_not_found"))
    ));
    let mentions = vec![board.creator_key.clone(), board.creator_key.clone()];
    let mut first = draft(&peer, "post", "first");
    first.mentions = &mentions;
    let first_result = store
        .append_board_post(append("work", "development", first))
        .unwrap();
    assert_eq!(first_result.post.seq, 1);
    assert_eq!(first_result.post.mentions, vec![board.creator_key.clone()]);
    assert!(!first_result.deduplicated);
    first.created_at = LATER;
    let retry = store
        .append_board_post(append("work", "development", first))
        .unwrap();
    assert!(retry.deduplicated);
    assert_eq!(retry.post, first_result.post);
    first.body = "changed";
    assert!(matches!(
        store.append_board_post(append("work", "development", first)),
        Err(StoreError::Conflict("board_post_conflict"))
    ));
    assert_eq!(
        store.get_board("work").unwrap().unwrap().last_active_at,
        NOW
    );
    let second = store
        .append_board_post(append(
            "work",
            "development",
            draft(&owner, "post", "second"),
        ))
        .unwrap();
    assert_eq!(second.post.seq, 2);
    let posts = store
        .read_board_posts("work", 0, 20, Some(&[peer.key().unwrap()]))
        .unwrap();
    assert_eq!(posts, vec![first_result.post]);
    assert!(store
        .read_board_posts("work", 0, 20, Some(&[]))
        .unwrap()
        .is_empty());

    store
        .advance_board_member_cursor("work", &peer, BoardCursor::Read, 1)
        .unwrap();
    assert_eq!(
        store
            .advance_board_member_cursor("work", &peer, BoardCursor::Read, 0)
            .unwrap()
            .unwrap()
            .last_read_seq,
        1
    );
    store
        .advance_board_member_cursor("work", &peer, BoardCursor::Notified, 2)
        .unwrap();
    let page = store
        .list_boards_for_member(&peer, Some(BoardStatus::Active), 5, 0)
        .unwrap();
    assert_eq!(
        (page.total, page.next_offset, page.items[0].unread_count),
        (1, None, 1)
    );
    assert_eq!(
        store
            .list_boards_for_member(&outsider, None, 1, 0)
            .unwrap()
            .total,
        0
    );
    member.subscription_state = BoardSubscriptionState::Unsubscribed;
    let unsubscribed = store.upsert_board_member(member).unwrap().member;
    assert_eq!(unsubscribed.delivery_mode, BoardDeliveryMode::Event);
    assert_eq!(
        (unsubscribed.last_read_seq, unsubscribed.last_notified_seq),
        (1, 2)
    );
    assert_eq!(store.get_board("work").unwrap().unwrap().meta_version, 4);
    assert_eq!(store.list_board_members("work", true).unwrap().len(), 1);
    assert!(matches!(
        store.append_board_post(append("work", "development", draft(&peer, "new", "again"))),
        Err(StoreError::Conflict("board_member_not_active"))
    ));
}

#[test]
fn remote_board_posts_reject_host_and_origin_conflicts_and_fill_holes() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let owner = identity("development", "owner");
    let author = identity("training", "historical");
    store.create_board(create("replay", &owner)).unwrap();
    let mut replay = BoardPostReplay {
        board_id: "replay",
        host_machine_id: "training",
        seq: 3,
        incoming_state_version: 0,
        post: draft(&author, "three", "third"),
    };
    assert!(matches!(
        store.apply_remote_board_post(replay),
        Err(StoreError::Conflict("board_host_mismatch"))
    ));
    replay.host_machine_id = "development";
    assert!(store.apply_remote_board_post(replay).unwrap().applied);
    let repeat = store.apply_remote_board_post(replay).unwrap();
    assert!(repeat.deduplicated);
    assert!(!repeat.applied);
    assert_eq!(store.get_board_post("replay", 3).unwrap(), repeat.post);
    assert_eq!(store.get_board("replay").unwrap().unwrap().board_seq, 0);
    assert_eq!(store.get_contiguous_board_seq("replay").unwrap(), 0);
    assert!(matches!(
        store.apply_remote_board_post(BoardPostReplay { seq: 1, ..replay }),
        Err(StoreError::Conflict("board_post_conflict"))
    ));
    assert!(matches!(
        store.apply_remote_board_post(BoardPostReplay {
            post: draft(&owner, "three", "other author"),
            ..replay
        }),
        Err(StoreError::Conflict("board_post_conflict"))
    ));
    for (seq, origin) in [(1, "one"), (2, "two")] {
        assert!(
            store
                .apply_remote_board_post(BoardPostReplay {
                    seq,
                    post: draft(&author, origin, "body"),
                    ..replay
                })
                .unwrap()
                .applied
        );
    }
    assert_eq!(store.get_board("replay").unwrap().unwrap().board_seq, 3);
    assert_eq!(store.get_contiguous_board_seq("replay").unwrap(), 3);
    assert_eq!(
        store.read_board_posts("replay", 1, 1, None).unwrap()[0].seq,
        2
    );
}

struct DiskFixture(PathBuf);

impl DiskFixture {
    fn new() -> Self {
        let dir =
            std::env::temp_dir().join(format!("comm-core-serve-boards-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn db_path(&self) -> PathBuf {
        self.0.join("fixture.sqlite")
    }
}

impl Drop for DiskFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn seed_js_shape(path: &Path) {
    drop(CoreStore::open(path).unwrap());
    let mut conn = Connection::open(path).unwrap();
    conn.pragma_update(None, "foreign_keys", true).unwrap();
    let tx = conn.transaction().unwrap();
    let key = r#"["training","antigravity","desktop","既存"]"#;
    let author = r#"{"machine_id":"training","host":"antigravity","surface":"desktop","conversation_id":"既存"}"#;
    tx.execute(
        "INSERT INTO boards (board_id, host_machine_id, title, status, settings_json, board_seq, creator_key, created_at, last_active_at)
         VALUES ('existing', 'training', '已有板', 'active', ?1, 1, ?2, ?3, ?3)",
        params![r#"{"default_file_sync_machines":["*"],"auto_archive_days":31,"default_poll_interval_sec":90}"#, key, NOW],
    ).unwrap();
    tx.execute(
        "INSERT INTO board_members (board_id, member_key, machine_id, host, surface, conversation_id, joined_at)
         VALUES ('existing', ?1, 'training', 'antigravity', 'desktop', '既存', ?2)",
        params![key, NOW],
    ).unwrap();
    tx.execute(
        "INSERT INTO board_posts (board_id, seq, author_key, author_json, body, created_at, origin_client_post_id)
         VALUES ('existing', 1, ?1, ?2, '旧帖', ?3, 'old-origin')", params![key, author, NOW],
    ).unwrap();
    tx.commit().unwrap();
}

#[test]
fn opens_existing_fixture_with_js_shaped_rows_and_reopens_rust_writes() {
    let fixture = DiskFixture::new();
    let path = fixture.db_path();
    seed_js_shape(&path);
    let mut store = CoreStore::open(&path).unwrap();
    let board = store.get_board("existing").unwrap().unwrap();
    assert_eq!(board.title, "已有板");
    let member = store
        .get_board_member("existing", &board.creator_key)
        .unwrap()
        .unwrap();
    assert_eq!(member.identity.key().unwrap(), board.creator_key);
    let shape = serde_json::to_value(&member).unwrap();
    assert_eq!(shape["machine_id"], "training");
    assert_eq!(shape["identity"]["conversation_id"], "既存");
    assert_eq!(shape["subscription_state"], "active");
    assert_eq!(
        store.get_board_post("existing", 1).unwrap().unwrap().author,
        member.identity
    );
    let result = store
        .append_board_post(append(
            "existing",
            "training",
            draft(&member.identity, "new-origin", "新帖"),
        ))
        .unwrap();
    assert_eq!(result.post.seq, 2);
    drop(store);
    let reopened = CoreStore::open(&path).unwrap();
    assert_eq!(
        reopened.read_board_posts("existing", 1, 10, None).unwrap(),
        vec![result.post]
    );
    let raw = Connection::open(&path).unwrap();
    let values: (String, String) = raw.query_row(
        "SELECT author_json, mentions_json FROM board_posts WHERE board_id = 'existing' AND seq = 2", [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&values.0).unwrap(),
        shape["identity"]
    );
    assert_eq!(values.1, "[]");
}

fn attachment() -> BoardPostFile {
    BoardPostFile {
        file_id: "attachment".into(),
        safe_name: "说明.txt".into(),
        bytes: 10,
        sha256: "4".repeat(64),
        rel_path: "attachment/说明.txt".into(),
        local_status: BoardFileLocalStatus::Ready,
        sync_machines: vec!["training".into()],
        uploaded_at: NOW.into(),
        bundle_id: None,
        bundle_label: None,
    }
}

#[test]
fn append_keeps_post_file_op_and_sync_queue_atomic_and_deduplicates_after_local_file_change() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let owner = identity("development", "owner");
    store.create_board(create("files", &owner)).unwrap();
    let files = [attachment()];
    let post = BoardPostDraft {
        files: &files,
        ..draft(&owner, "attachment-post", "")
    };
    let staged = [BoardStagedFileOp {
        op_id: "first-op",
        staging_name: "file.tmp",
        file_id: "attachment",
    }];
    let bad_targets = [BoardFileSyncTarget::File {
        file_id: "missing",
        peer_machine_id: "training",
        status: BoardFileSyncStatus::Pending,
    }];
    let failure = store.append_board_post_with_files(
        append("files", "development", post),
        BoardPostFileWork {
            staged_ops: &staged,
            sync_targets: &bad_targets,
        },
    );
    assert!(matches!(
        failure,
        Err(StoreError::Invalid("board_file_not_in_post"))
    ));
    assert!(store.get_board_post("files", 1).unwrap().is_none());
    assert!(store.get_board_file_op("first-op").unwrap().is_none());
    assert_eq!(store.get_board("files").unwrap().unwrap().board_seq, 0);
    let targets = [BoardFileSyncTarget::AllFiles {
        peer_machine_id: "training",
    }];
    let work = BoardPostFileWork {
        staged_ops: &staged,
        sync_targets: &targets,
    };
    let result = store
        .append_board_post_with_files(append("files", "development", post), work)
        .unwrap();
    assert_eq!(result.post.seq, 1);
    assert_eq!(result.file_op_ids, ["first-op"]);
    let file_op = store.get_board_file_op("first-op").unwrap().unwrap();
    assert_eq!(file_op.op_kind, BoardFileOpKind::StageFile);
    assert_eq!(
        file_op.expected_sha256.as_deref(),
        Some(files[0].sha256.as_str())
    );
    assert_eq!(
        store
            .get_board_post_by_file_id("files", "attachment")
            .unwrap()
            .unwrap()
            .seq,
        1
    );
    assert_eq!(
        store
            .list_due_board_file_sync_items("training", NOW_MS, 10)
            .unwrap()[0]
            .seq,
        1
    );

    let sending = store
        .patch_board_file_sync_status(
            "files",
            "attachment",
            "training",
            BoardFileSyncPatch {
                expected_status: BoardFileSyncStatus::Pending,
                status: BoardFileSyncStatus::Sending,
                retry_count: Some(1),
                next_retry_at: Some(NOW_MS + 30),
                last_error: None,
                now_iso: NOW,
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(sending.status, BoardFileSyncStatus::Sending);
    assert!(store
        .list_due_board_file_sync_items("training", NOW_MS, 10)
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .recover_interrupted_board_sync(NOW_MS, 100)
            .unwrap()
            .recovered_files,
        0
    );
    assert_eq!(
        store
            .recover_interrupted_board_sync(NOW_MS + 30, 100)
            .unwrap()
            .recovered_files,
        1
    );
    let recovered = store
        .get_board_file_sync_item("files", "attachment", "training")
        .unwrap()
        .unwrap();
    assert_eq!(
        (recovered.status, recovered.retry_count),
        (BoardFileSyncStatus::Pending, 1)
    );

    let patched = store
        .patch_board_post_file(
            "files",
            1,
            "attachment",
            BoardPostFilePatch {
                local_status: Some(BoardFileLocalStatus::PendingSync),
                rel_path: Some("replica/说明.txt".into()),
            },
        )
        .unwrap()
        .unwrap();
    let retry = store
        .append_board_post_with_files(append("files", "development", post), work)
        .unwrap();
    assert!(retry.deduplicated);
    assert_eq!(retry.post, patched);
    assert!(retry.file_op_ids.is_empty());
    assert!(!store
        .complete_board_file_op("first-op", 1, BoardFileOpCompletion::Done, NOW)
        .unwrap());
    assert!(store
        .complete_board_file_op("first-op", 0, BoardFileOpCompletion::Done, LATER)
        .unwrap());
    assert!(!store
        .complete_board_file_op("first-op", 0, BoardFileOpCompletion::Superseded, LATER)
        .unwrap());
    assert_eq!(
        store.get_board_file_op("first-op").unwrap().unwrap().status,
        BoardFileOpStatus::Done
    );
}

fn outbox<'a>(board: &'a str, id: &'a str, author: &'a BoardIdentity) -> BoardOutboxEnqueue<'a> {
    BoardOutboxEnqueue {
        local_post_id: id,
        dedupe_key: id,
        board_id: board,
        host_machine_id: "development",
        author,
        op_kind: BoardOutboxKind::ClientControlRequest,
        payload_json: r#"{"action":"subscribe"}"#,
        now_iso: NOW,
    }
}

#[test]
fn archive_restore_delete_are_versioned_and_then_prevent_resurrection() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let owner = identity("development", "owner");
    let peer = identity("training", "peer");
    let board = store.create_board(create("life", &owner)).unwrap();
    let archived = BoardArchive {
        board_id: "life",
        host_machine_id: "development",
        reason: BoardArchiveReason::ManualDissolve,
        actor_key: &board.creator_key,
        now_iso: NOW,
        enqueue_notifications: true,
    };
    store
        .upsert_board_member(BoardMemberUpsert {
            board_id: "life",
            host_machine_id: "development",
            identity: &peer,
            subscription_state: BoardSubscriptionState::Active,
            delivery_mode: BoardDeliveryMode::Poll,
            filter_mode: BoardFilterMode::All,
            filter_targets: &[],
            now_iso: NOW,
        })
        .unwrap();
    store
        .append_board_post(append(
            "life",
            "development",
            draft(&owner, "first", "original"),
        ))
        .unwrap();
    let sync = store
        .advance_board_sync_state(
            "life",
            "other",
            BoardSyncAdvance {
                acked_seq: 1,
                acked_meta_version: 2,
                synced_at: Some(NOW),
                ..Default::default()
            },
        )
        .unwrap();
    let repeated = store
        .advance_board_sync_state(
            "life",
            "other",
            BoardSyncAdvance {
                acked_meta_version: 1,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(sync, repeated);
    store
        .enqueue_board_remote_outbox(outbox("life", "queue", &peer))
        .unwrap();
    let first = store.archive_board(archived).unwrap();
    assert_eq!(
        (first.board.state_version, first.board.archive_version),
        (1, 1)
    );
    assert_eq!(
        store
            .get_board_file_op(&first.file_op_id)
            .unwrap()
            .unwrap()
            .op_kind,
        BoardFileOpKind::MoveToArchive
    );
    let due = store.list_due_board_notifications(NOW_MS, 10).unwrap();
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].member, owner);
    assert_eq!(due[0].kind, BoardNotificationKind::Dissolved);
    let restored = store
        .restore_board("life", "development", &board.creator_key, LATER)
        .unwrap();
    assert_eq!(
        (
            restored.board.state_version,
            restored.board.archive_version,
            restored.cancelled_notifications
        ),
        (2, 1, 1)
    );
    assert_eq!(
        store
            .get_board_notification(&due[0].dedupe_key)
            .unwrap()
            .unwrap()
            .status,
        BoardNotificationStatus::Cancelled
    );
    let stale = store
        .apply_remote_board_post(BoardPostReplay {
            board_id: "life",
            host_machine_id: "development",
            seq: 2,
            incoming_state_version: 1,
            post: draft(&owner, "stale", "late replay"),
        })
        .unwrap();
    assert_eq!(stale.code, Some("stale_state_version"));
    assert_eq!(
        store.archive_board(archived).unwrap().board.state_version,
        3
    );
    let delete = BoardDelete {
        board_id: "life",
        host_machine_id: "development",
        expected_archive_version: 2,
        expected_state_version: Some(3),
        actor_key: &board.creator_key,
        peer_machines: &[],
        now_iso: LATER,
    };
    assert!(matches!(
        store.delete_archived_board(BoardDelete {
            expected_archive_version: 1,
            ..delete
        }),
        Err(StoreError::Conflict("board_version_mismatch"))
    ));
    assert!(store.get_board_tombstone("life").unwrap().is_none());
    let deleted = store.delete_archived_board(delete).unwrap();
    assert_eq!(deleted.tombstone.final_state_version, 4);
    assert_eq!(deleted.cancelled_notifications, 1);
    assert_eq!(
        store
            .get_board_file_op(&deleted.file_op_id)
            .unwrap()
            .unwrap()
            .op_kind,
        BoardFileOpKind::PurgeArchivedDir
    );
    assert!(store.get_board("life").unwrap().is_none());
    assert!(store.get_board_post("life", 1).unwrap().is_none());
    assert!(store.list_board_members("life", false).unwrap().is_empty());
    assert!(store
        .get_board_sync_state("life", "other")
        .unwrap()
        .is_none());
    assert_eq!(
        store
            .get_board_remote_outbox("queue")
            .unwrap()
            .unwrap()
            .status,
        BoardOutboxStatus::RejectedDeleted
    );
    assert_eq!(
        store
            .list_pending_board_tombstone_syncs("other", NOW_MS, 10)
            .unwrap()
            .len(),
        1
    );
    assert!(store
        .list_pending_board_tombstone_syncs("development", NOW_MS, 10)
        .unwrap()
        .is_empty());
    assert!(!store
        .ack_board_tombstone_sync("life", "training", 3)
        .unwrap());
    assert!(store
        .backoff_board_tombstone_sync("life", "training", NOW_MS + 1)
        .unwrap());
    assert!(store
        .list_pending_board_tombstone_syncs("training", NOW_MS, 10)
        .unwrap()
        .is_empty());
    assert!(store
        .ack_board_tombstone_sync("life", "training", 4)
        .unwrap());
    assert!(!store
        .ack_board_tombstone_sync("life", "training", 4)
        .unwrap());
    assert!(matches!(
        store.create_board(create("life", &owner)),
        Err(StoreError::Conflict("board_deleted_tombstone"))
    ));
}

#[test]
fn remote_snapshot_preserves_local_preferences_and_tombstone_replay_is_monotonic() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let owner = identity("development", "owner");
    let peer = identity("training", "member");
    let roster = [BoardRemoteMember {
        identity: &peer,
        subscription_state: BoardSubscriptionState::Active,
        delivery_mode: BoardDeliveryMode::Poll,
        filter_mode: BoardFilterMode::All,
        filter_targets: &[],
        joined_at: None,
    }];
    let owner_key = owner.key().unwrap();
    let base = BoardRemoteSnapshot {
        board_id: "replica",
        host_machine_id: "development",
        title: "Remote snapshot",
        status: BoardStatus::Active,
        state_version: 0,
        meta_version: 1,
        archive_version: 0,
        archive_reason: None,
        settings: BoardSettings::default(),
        creator_key: Some(&owner_key),
        created_at: NOW,
        last_active_at: NOW,
        archived_at: None,
        dissolved_by_key: None,
        members: &roster,
        now_iso: NOW,
    };
    assert!(matches!(
        store.apply_remote_board_snapshot("training", base.clone()),
        Err(StoreError::Conflict("board_host_mismatch"))
    ));
    assert!(
        store
            .apply_remote_board_snapshot("development", base.clone())
            .unwrap()
            .created
    );
    store
        .patch_board_member_preferences(
            "replica",
            &peer,
            BoardMemberPreferencesPatch {
                delivery_mode: Some(BoardDeliveryMode::Event),
                ..Default::default()
            },
        )
        .unwrap();
    store
        .advance_board_member_cursor("replica", &peer, BoardCursor::Read, 12)
        .unwrap();
    let mut archive = BoardRemoteSnapshot {
        state_version: 1,
        meta_version: 2,
        archive_version: 1,
        status: BoardStatus::Archived,
        archive_reason: Some(BoardArchiveReason::ManualDissolve),
        archived_at: Some(LATER),
        dissolved_by_key: Some(&owner_key),
        ..base.clone()
    };
    let result = store
        .apply_remote_board_snapshot("development", archive.clone())
        .unwrap();
    assert!(result.state_changed && result.meta_changed);
    assert!(result.file_op_id.is_some());
    assert!(
        !store
            .apply_remote_board_snapshot("development", archive.clone())
            .unwrap()
            .applied
    );
    let stale = store
        .apply_remote_board_snapshot(
            "development",
            BoardRemoteSnapshot {
                meta_version: 3,
                ..base.clone()
            },
        )
        .unwrap();
    assert_eq!(stale.code, Some("stale_state_version"));
    let updated_roster = [BoardRemoteMember {
        subscription_state: BoardSubscriptionState::Unsubscribed,
        ..roster[0]
    }];
    archive.meta_version = 3;
    archive.members = &updated_roster;
    store
        .apply_remote_board_snapshot("development", archive)
        .unwrap();
    let member = store
        .get_board_member("replica", &peer.key().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(
        member.subscription_state,
        BoardSubscriptionState::Unsubscribed
    );
    assert_eq!(
        (member.delivery_mode, member.last_read_seq),
        (BoardDeliveryMode::Event, 12)
    );

    let tomb = BoardRemoteTombstone {
        board_id: "replica",
        host_machine_id: "development",
        final_state_version: 2,
        deleted_by_key: None,
        deleted_at: LATER,
        now_iso: LATER,
    };
    assert!(matches!(
        store.apply_remote_board_tombstone("training", tomb),
        Err(StoreError::Conflict("board_host_mismatch"))
    ));
    let first = store
        .apply_remote_board_tombstone("development", tomb)
        .unwrap();
    assert_eq!(first.tombstone.deleted_by_key, "system:unknown");
    assert!(first.applied && first.file_op_id.is_some());
    let advanced = store
        .apply_remote_board_tombstone(
            "development",
            BoardRemoteTombstone {
                final_state_version: 3,
                deleted_by_key: Some(&owner_key),
                ..tomb
            },
        )
        .unwrap();
    assert!(!advanced.applied && advanced.file_op_id.is_none());
    assert_eq!(
        (
            advanced.tombstone.final_state_version,
            advanced.tombstone.deleted_by_key.as_str()
        ),
        (3, "system:unknown")
    );
    assert_eq!(
        store
            .apply_remote_board_tombstone("development", tomb)
            .unwrap()
            .tombstone,
        advanced.tombstone
    );
    assert_eq!(
        store
            .apply_remote_board_snapshot("development", base)
            .unwrap()
            .code,
        Some("board_deleted_tombstone")
    );
    assert_eq!(
        store
            .list_pending_board_file_ops(Some("replica"), 10)
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn repeat_safe_outbox_claim_and_conditional_notification_update() {
    let fixture = DiskFixture::new();
    let path = fixture.db_path();
    let mut store = CoreStore::open(&path).unwrap();
    let mut other = CoreStore::open(&path).unwrap();
    let owner = identity("development", "owner");
    let peer = identity("training", "author");
    store.create_board(create("outbox", &owner)).unwrap();
    let input = outbox("outbox", "one", &peer);
    let queued = store.enqueue_board_remote_outbox(input).unwrap();
    assert_eq!(
        other
            .enqueue_board_remote_outbox(BoardOutboxEnqueue {
                local_post_id: "another",
                ..input
            })
            .unwrap(),
        queued
    );
    assert!(matches!(
        other.enqueue_board_remote_outbox(BoardOutboxEnqueue {
            payload_json: "{ }",
            ..input
        }),
        Err(StoreError::Conflict("dedupe_conflict"))
    ));
    assert!(other
        .claim_board_remote_outbox("one", "training", NOW_MS, LATER)
        .unwrap()
        .is_none());
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        let attempt = scope.spawn(|| {
            barrier.wait();
            other
                .claim_board_remote_outbox("one", "development", NOW_MS, LATER)
                .unwrap()
        });
        barrier.wait();
        let first = store
            .claim_board_remote_outbox("one", "development", NOW_MS, LATER)
            .unwrap();
        let second = attempt.join().unwrap();
        assert_ne!(first.is_some(), second.is_some());
        assert_eq!(
            first.or(second).unwrap().status,
            BoardOutboxStatus::Dispatching
        );
    });
    assert!(store
        .list_due_board_remote_outbox("development", NOW_MS, 10)
        .unwrap()
        .is_empty());
    assert_eq!(
        other
            .recover_interrupted_board_sync(NOW_MS + 1, 0)
            .unwrap()
            .recovered_outbox,
        1
    );
    assert_eq!(
        store
            .get_board_remote_outbox("one")
            .unwrap()
            .unwrap()
            .status,
        BoardOutboxStatus::Unknown
    );
    assert!(store
        .claim_board_remote_outbox("one", "development", NOW_MS, LATER)
        .unwrap()
        .is_none());
    let claim = store
        .claim_board_remote_outbox("one", "development", NOW_MS + 1, NOW)
        .unwrap()
        .unwrap();
    let patch = BoardOutboxPatch {
        expected_status: BoardOutboxStatus::Dispatching,
        expected_updated_at: LATER,
        status: BoardOutboxStatus::Sent,
        retry_count: None,
        next_retry_at: None,
        last_error_code: Some(None),
        now_iso: LATER,
    };
    assert!(store
        .patch_board_outbox_status("one", patch)
        .unwrap()
        .is_none());
    assert_eq!(
        store
            .patch_board_outbox_status(
                "one",
                BoardOutboxPatch {
                    expected_updated_at: &claim.updated_at,
                    ..patch
                }
            )
            .unwrap()
            .unwrap()
            .status,
        BoardOutboxStatus::Sent
    );
    assert!(other
        .claim_board_remote_outbox("one", "development", NOW_MS + 1, LATER)
        .unwrap()
        .is_none());

    let payload = serde_json::json!({"seq": 1});
    let notification = BoardNotificationEnqueue {
        dedupe_key: "notice",
        board_id: "outbox",
        member: &owner,
        kind: BoardNotificationKind::EventPost,
        state_version: 0,
        payload: &payload,
        now_iso: NOW,
    };
    assert!(
        store
            .enqueue_board_notification(notification)
            .unwrap()
            .enqueued
    );
    assert!(
        !other
            .enqueue_board_notification(notification)
            .unwrap()
            .enqueued
    );
    let mark = BoardNotificationPatch {
        expected_status: BoardNotificationStatus::Pending,
        status: BoardNotificationStatus::Sent,
        retry_count: None,
        next_retry_at: None,
        now_iso: LATER,
    };
    assert!(store
        .patch_board_notification_status("notice", mark)
        .unwrap()
        .is_some());
    assert!(other
        .patch_board_notification_status("notice", mark)
        .unwrap()
        .is_none());
}

#[test]
fn outer_transaction_can_roll_back_more_than_one_board_primitive() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let owner = identity("development", "owner");
    let result = store.transaction(|store| {
        store.create_board(create("scoped", &owner))?;
        store.append_board_post(append(
            "scoped",
            "development",
            draft(&owner, "origin", "text"),
        ))?;
        assert_eq!(
            store.list_boards_for_member(&owner, None, 10, 0)?.items[0]
                .board
                .board_seq,
            1
        );
        Err::<(), _>(StoreError::Conflict("fixture_rollback"))
    });
    assert!(matches!(
        result,
        Err(StoreError::Conflict("fixture_rollback"))
    ));
    assert!(store.get_board("scoped").unwrap().is_none());
    assert!(store.get_board_post("scoped", 1).unwrap().is_none());
}

#[test]
fn concurrent_board_appends_serialize_the_sequence_and_dedupe() {
    let fixture = DiskFixture::new();
    let path = fixture.db_path();
    let mut store = CoreStore::open(&path).unwrap();
    let mut other = CoreStore::open(&path).unwrap();
    let owner = identity("development", "owner");
    store.create_board(create("concurrent", &owner)).unwrap();
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        let attempt = scope.spawn(|| {
            barrier.wait();
            other
                .append_board_post(append(
                    "concurrent",
                    "development",
                    draft(&owner, "same-origin", "same body"),
                ))
                .unwrap()
        });
        barrier.wait();
        let first = store
            .append_board_post(append(
                "concurrent",
                "development",
                draft(&owner, "same-origin", "same body"),
            ))
            .unwrap();
        let second = attempt.join().unwrap();
        assert_ne!(first.deduplicated, second.deduplicated);
        assert_eq!(first.post, second.post);
        assert_eq!(first.post.seq, 1);
    });
    let next = other
        .append_board_post(append(
            "concurrent",
            "development",
            draft(&owner, "next-origin", "next body"),
        ))
        .unwrap();
    assert_eq!(next.post.seq, 2);
    assert_eq!(store.get_contiguous_board_seq("concurrent").unwrap(), 2);
}

#[test]
#[ignore = "requires Node.js with node:sqlite"]
fn node_board_store_and_rust_read_and_write_the_same_fixture() {
    let fixture = DiskFixture::new();
    let path = fixture.db_path();
    drop(CoreStore::open(&path).unwrap());
    node_board_fixture(
        &fixture,
        r#"
        const actor = { machine_id: "development", host: "codex", surface: "desktop", conversation_id: "node" };
        boardStore.createBoard({board_id:"interop", host_machine_id:"development", title:"Node board", creator:actor, nowIso:now});
        const result = boardStore.appendPost({boardId:"interop", author:actor, body:"from Node", originClientPostId:"node", nowIso:now});
        assert.equal(result.post.seq, 1);
    "#,
    );
    let mut store = CoreStore::open(&path).unwrap();
    let old = store.get_board_post("interop", 1).unwrap().unwrap();
    assert_eq!(old.body, "from Node");
    let duplicate = store
        .append_board_post(append(
            "interop",
            "development",
            draft(&old.author, "node", "from Node"),
        ))
        .unwrap();
    assert!(duplicate.deduplicated);
    assert_eq!(duplicate.post, old);
    let new = store
        .append_board_post(append(
            "interop",
            "development",
            draft(&old.author, "rust", "from Rust"),
        ))
        .unwrap();
    assert_eq!(new.post.seq, 2);
    store
        .advance_board_member_cursor("interop", &old.author, BoardCursor::Read, 2)
        .unwrap();
    drop(store);
    node_board_fixture(
        &fixture,
        r#"
        assert.equal(boardStore.getBoard("interop").board_seq, 2);
        const [post] = boardStore.readPosts({boardId:"interop", seq:2});
        assert.equal(post.body, "from Rust");
        assert.equal(post.origin_client_post_id, "rust");
        const member = boardStore.getMember("interop", post.author_key);
        assert.equal(member.last_read_seq, 2);
        assert.deepEqual(member.identity, post.author);
    "#,
    );
}

fn node_board_fixture(fixture: &DiskFixture, statements: &str) {
    let source = [
        r#"
            import assert from "node:assert/strict";
            import { DatabaseSync } from "node:sqlite";
            import { BoardStore } from "./src/board-store.mjs";
            const [dbPath, privateRoot] = process.argv.slice(1);
            const database = new DatabaseSync(dbPath);
            const boardStore = new BoardStore({database, privateRoot});
            const now = "2026-12-08T12:00:00.000Z";
        "#,
        statements,
        "database.close();",
    ]
    .join("\n");
    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let output = std::process::Command::new("node")
        .args(["--input-type=module", "-e", &source])
        .arg(fixture.db_path())
        .arg(&fixture.0)
        .env("NODE_DISABLE_COMPILE_CACHE", "1")
        .current_dir(repository)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "Node board fixture failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}
