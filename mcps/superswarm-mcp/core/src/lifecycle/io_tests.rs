use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{cell::Cell, fs};

mod reissue;
mod web_reissue;

const TASK_ID: &str = "io_test";
const TASK_KEY: &str = "task:io_test";

fn seed(app: &App, provider: &str, at: u64, workspace: Value) -> Result<Value> {
    let account = json!({"principal_id":"slot","queue":"queue","enabled":true,"provider":provider});
    let gemini = provider == "gemini_web";
    app.write(|tx| {
        tx.put("acct:slot", &account)?;
        tx.save_task(&json!({
            "id": TASK_ID, "slot_id": "slot", "queue": "queue",
            "provider": provider, "mode": "task", "revision": 0, "message_seq": 0,
            "internal_phase": if gemini { "send_permitted_unclaimed" } else { "queued" },
            "lease_generation": u64::from(gemini), "claim_token_hint": "hint",
            "created_at": at, "available_at": at, "manifest": [], "inbox_manifest": [],
            "workspace": workspace,
        }))
    })?;
    Ok(account)
}

fn send(
    app: &App,
    account: &Value,
    tool: &str,
    lease: &str,
    mut args: Value,
    clock: impl Fn() -> u64,
) -> Result<Value> {
    args["task_id"] = json!(TASK_ID);
    args["lease_token"] = json!(lease);
    call_with_clock(app, account, tool, &args, 0, clock)
}

fn claim(app: &App, account: &Value, at: u64, seconds: u64) -> Result<String> {
    let answer = send(
        app,
        account,
        "claim_task",
        "",
        json!({"claim_token_hint":"hint","lease_seconds":seconds}),
        || at,
    )?;
    Ok(text(&answer, "lease_token")?.to_owned())
}

fn state(app: &App) -> Result<Value> {
    app.read(|tx| tx.require(TASK_KEY))
}

fn chunk(file: &str, path: &str, offset: u64, bytes: &[u8]) -> Value {
    json!({"file_id":file,"rel_path":path,"offset":offset,"chunk_sha256":sha(bytes),
        "data_base64":STANDARD.encode(bytes)})
}

fn artifact(file: &str, path: &str, bytes: &[u8]) -> Value {
    json!({"file_id":file,"rel_path":path,"file_sha256":sha(bytes),"total_bytes":bytes.len()})
}

fn rejected(result: Result<Value>, code: &str) {
    let error = result.expect_err("expected rejection").to_string();
    assert!(error.starts_with(code), "expected {code}, got {error}");
}

#[test]
fn rev94_upload_and_completion_survive_the_old_deadline() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let start = now();
    let account = seed(&app, "gemini_web", start, Value::Null)?;
    let lease = claim(&app, &account, start, 1800)?;
    let payload = vec![42_u8; 55 * 1024];
    for (index, part) in payload.chunks(8192).take(6).enumerate() {
        send(
            &app,
            &account,
            "workspace_write_chunk",
            &lease,
            chunk("upload", "result.bin", (index * 8192) as u64, part),
            || start + 100,
        )?;
    }
    app.write(|tx| {
        let mut task = tx.require(TASK_KEY)?;
        task["revision"] = json!(92);
        tx.save_task(&task)
    })?;
    let old_deadline = start + 1_800_000;
    send(
        &app,
        &account,
        "workspace_write_chunk",
        &lease,
        chunk("upload", "result.bin", 6 * 8192, &payload[6 * 8192..]),
        || old_deadline - 60_000,
    )?;
    maintain_with_clock(&app, || old_deadline)?;
    let live = state(&app)?;
    assert_eq!(live["revision"], 93);
    assert_eq!(phase(&live), "claimed_by_model");
    assert_eq!(live["lease_expires_at"], old_deadline + 240_000);
    assert_eq!(live["ws_io"]["left_ms"], 1_560_000);
    assert_eq!(last_activity_at(&live), Some(old_deadline - 60_000));
    assert!(live["last_heartbeat_at"].is_null());
    assert!(live["acknowledged_steer_seq"].is_null());
    send(
        &app,
        &account,
        "workspace_commit_artifact",
        &lease,
        artifact("upload", "result.bin", &payload),
        || old_deadline + 1,
    )?;
    assert_eq!(state(&app)?["revision"], 94);
    let answer = send(
        &app,
        &account,
        "complete_task",
        &lease,
        json!({"result":"done"}),
        || old_deadline + 2,
    )?;
    assert_eq!(answer["task"]["status"], "completed");
    assert_eq!(answer["manifest"][0]["total_bytes"], payload.len());
    assert!(answer["task"].get("ws_io").is_none());
    Ok(())
}

#[test]
fn fixed_admission_deadline_fences_replay_empty_and_late_new_bytes() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let start = now();
    let account = seed(&app, "dot", start, Value::Null)?;
    let lease = claim(&app, &account, start, 30)?;
    let original_deadline = start + 30_000;
    let early_chunk = chunk("upload", "result.bin", 4, b"tail");
    send(
        &app,
        &account,
        "workspace_write_chunk",
        &lease,
        early_chunk.clone(),
        || start + 14_999,
    )?;
    let before = state(&app)?;
    assert_eq!(before["lease_expires_at"], original_deadline);
    for payload in [early_chunk, chunk("empty", "empty.bin", 0, b"")] {
        let tick = Cell::new(0);
        rejected(
            send(
                &app,
                &account,
                "workspace_write_chunk",
                &lease,
                payload,
                || {
                    let step = tick.get();
                    tick.set(step + 1);
                    if step == 0 {
                        original_deadline - 1
                    } else {
                        original_deadline
                    }
                },
            ),
            "LEASE_EXPIRED",
        );
        assert_eq!(state(&app)?, before);
    }
    let extended = original_deadline + 29_999;
    let fill_hole = chunk("upload", "result.bin", 0, b"head");
    let tick = Cell::new(0);
    rejected(
        send(
            &app,
            &account,
            "workspace_write_chunk",
            &lease,
            fill_hole.clone(),
            || {
                let step = tick.get();
                tick.set(step + 1);
                if step == 0 {
                    original_deadline - 1
                } else {
                    extended
                }
            },
        ),
        "LEASE_EXPIRED",
    );
    assert_eq!(state(&app)?, before);
    rejected(
        send(
            &app,
            &account,
            "workspace_write_chunk",
            &lease,
            fill_hole.clone(),
            || original_deadline,
        ),
        "LEASE_EXPIRED",
    );
    let tick = Cell::new(0);
    send(
        &app,
        &account,
        "workspace_write_chunk",
        &lease,
        fill_hole,
        || {
            let step = tick.get();
            tick.set(step + 1);
            if step == 0 {
                original_deadline - 1
            } else {
                original_deadline + 1
            }
        },
    )?;
    let after = state(&app)?;
    assert_eq!(after["lease_expires_at"], extended);
    assert_eq!(after["ws_io"]["left_ms"], 1);
    assert_eq!(after["ws_io"]["last_at"], original_deadline + 1);
    assert_eq!(
        after["revision"].as_u64(),
        before["revision"].as_u64().map(|revision| revision + 1)
    );
    Ok(())
}

#[test]
fn only_explicit_progress_and_heartbeat_restore_upload_credit() -> Result<()> {
    let (directory, app) = crate::test_app()?;
    let start = now();
    let account = seed(&app, "dot", start, Value::Null)?;
    let lease = claim(&app, &account, start, 30)?;
    for (index, expected) in [(0, 15_000), (1, 0)] {
        let at = start + (index + 1) * 15_000;
        send(
            &app,
            &account,
            "workspace_write_chunk",
            &lease,
            chunk("upload", "result.bin", index, b"x"),
            || at,
        )?;
        let recorded = state(&app)?;
        assert_eq!(recorded["lease_expires_at"], at + 30_000);
        assert_eq!(recorded["ws_io"]["left_ms"], expected);
    }
    let config = (*app.config).clone();
    drop(app);
    let app = App::open(directory.path(), config)?;
    assert_eq!(state(&app)?["ws_io"]["left_ms"], 0);
    let progress_at = start + 31_000;
    send(
        &app,
        &account,
        "report_progress",
        &lease,
        json!({"summary":"alive","lease_seconds":240}),
        || progress_at,
    )?;
    let deadline = progress_at + 240_000;
    let renewed = state(&app)?;
    assert_eq!(renewed["ws_io"]["window_ms"], 240_000);
    assert_eq!(renewed["ws_io"]["left_ms"], 240_000);
    assert_eq!(renewed["lease_expires_at"], deadline);
    send(
        &app,
        &account,
        "workspace_write_chunk",
        &lease,
        chunk("upload", "result.bin", 2, b"y"),
        || deadline - 1,
    )?;
    let writing = state(&app)?;
    assert_eq!(writing["lease_expires_at"], deadline + 239_999);
    assert_eq!(writing["ws_io"]["left_ms"], 1);
    assert_eq!(writing["last_heartbeat_at"], progress_at);
    assert_eq!(writing["progress"], renewed["progress"]);
    maintain_with_clock(&app, || deadline)?;
    assert_eq!(phase(&state(&app)?), "claimed_by_model");
    send(
        &app,
        &account,
        "heartbeat_task",
        &lease,
        json!({"lease_seconds":7200}),
        || deadline + 10,
    )?;
    let live = state(&app)?;
    assert_eq!(live["ws_io"]["window_ms"], 300_000);
    assert_eq!(live["ws_io"]["left_ms"], 1_800_000);
    assert_eq!(live["ws_io"]["last_at"], deadline - 1);
    assert_eq!(live["lease_expires_at"], deadline + 10 + 7_200_000);
    maintain_with_clock(&app, || deadline + 10 + 7_200_000)?;
    assert_eq!(state(&app)?["error"]["code"], "LEASE_EXPIRED");
    Ok(())
}

#[test]
fn signed_first_chunk_recovery_only_counts_once_and_empty_artifact_cannot_renew() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let start = now();
    let account = seed(&app, "dot", start, Value::Null)?;
    let lease = claim(&app, &account, start, 30)?;
    let payload = chunk("recover", "result.bin", 0, b"data");
    let rolled_back = app.file_write(Some(TASK_ID), |tx| -> Result<Value> {
        let mut task = tx.require(TASK_KEY)?;
        workspace::write_with_effect(
            &app,
            tx,
            &mut task,
            "workspace_write_chunk",
            &payload,
            &|_| Ok(()),
        )?;
        bail!("TEST_ROLLBACK")
    });
    rejected(rolled_back, "TEST_ROLLBACK");
    let original_deadline = start + 30_000;
    assert_eq!(state(&app)?["ws_io"]["left_ms"], 30_000);
    send(
        &app,
        &account,
        "workspace_write_chunk",
        &lease,
        payload.clone(),
        || original_deadline - 1,
    )?;
    let deadline = original_deadline + 29_999;
    let recovered = state(&app)?;
    assert_eq!(recovered["lease_expires_at"], deadline);
    assert_eq!(recovered["ws_io"]["left_ms"], 1);
    send(
        &app,
        &account,
        "workspace_write_chunk",
        &lease,
        payload,
        || deadline - 3,
    )?;
    send(
        &app,
        &account,
        "workspace_write_chunk",
        &lease,
        chunk("empty", "empty.bin", 0, b""),
        || deadline - 2,
    )?;
    assert_eq!(state(&app)?["ws_io"], recovered["ws_io"]);
    let empty = artifact("empty", "empty.bin", b"");
    send(
        &app,
        &account,
        "workspace_commit_artifact",
        &lease,
        empty.clone(),
        || deadline - 2,
    )?;
    let sealed = state(&app)?;
    assert_eq!(sealed["lease_expires_at"], deadline);
    assert_eq!(sealed["ws_io"]["left_ms"], 1);
    assert_eq!(sealed["ws_io"]["last_at"], deadline - 2);
    send(
        &app,
        &account,
        "workspace_commit_artifact",
        &lease,
        empty,
        || deadline - 1,
    )?;
    assert_eq!(state(&app)?["ws_io"], sealed["ws_io"]);
    Ok(())
}

#[test]
fn external_publication_keeps_its_receipt_if_sync_crosses_the_fixed_cutoff() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let directory = tempfile::tempdir()?;
    let start = now();
    let account = seed(
        &app,
        "dot",
        start,
        json!({"root_path":directory.path(),"access":"rw"}),
    )?;
    let lease = claim(&app, &account, start, 90)?;
    let mut piece = chunk("external", "new.txt", 0, b"new");
    piece["target_root"] = json!("workspace");
    send(
        &app,
        &account,
        "workspace_write_chunk",
        &lease,
        piece,
        || start + 1,
    )?;
    let deadline = start + 90_000;
    let fixed_extension = deadline + 89_999;
    let mut commit = artifact("external", "new.txt", b"new");
    commit["target_root"] = json!("workspace");
    let tick = Cell::new(0);
    let receipt = send(
        &app,
        &account,
        "workspace_commit_artifact",
        &lease,
        commit,
        || {
            let step = tick.get();
            tick.set(step + 1);
            match step {
                0 => deadline - 1,
                1 | 2 => deadline + 1,
                _ => fixed_extension + 1,
            }
        },
    )?;
    assert_eq!(fs::read(directory.path().join("new.txt"))?, b"new");
    let published = state(&app)?;
    assert_eq!(published["manifest"][0], receipt);
    assert_eq!(published["lease_expires_at"], fixed_extension);
    assert_eq!(published["ws_io"]["left_ms"], 1);
    maintain_with_clock(&app, || fixed_extension)?;
    assert_eq!(phase(&state(&app)?), "expired");
    Ok(())
}

#[test]
fn valid_reads_update_activity_but_empty_reads_lists_and_failures_do_not() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let directory = tempfile::tempdir()?;
    fs::write(directory.path().join("data.bin"), b"ab")?;
    image::RgbImage::from_pixel(2, 2, image::Rgb([3, 7, 41]))
        .save(directory.path().join("sample.png"))?;
    let start = now();
    let account = seed(
        &app,
        "dot",
        start,
        json!({"root_path":directory.path(),"access":"ro"}),
    )?;
    let lease = claim(&app, &account, start, 30)?;
    let at = start + 25_000;
    let request =
        |offset| json!({"root":"workspace","rel_path":"data.bin","offset":offset,"length":2});
    for instant in [at, at + 1] {
        let answer = send(
            &app,
            &account,
            "workspace_read_chunk",
            &lease,
            request(0),
            || instant,
        )?;
        assert_eq!(answer["length"], 2);
        assert_eq!(last_activity_at(&state(&app)?), Some(at));
    }
    send(
        &app,
        &account,
        "workspace_read_image",
        &lease,
        json!({"root":"workspace","rel_path":"sample.png"}),
        || at + 2,
    )?;
    let valid = state(&app)?;
    assert_eq!(last_activity_at(&valid), Some(at));
    assert_eq!(valid["lease_expires_at"], start + 30_000);
    assert_eq!(valid["ws_io"]["left_ms"], 30_000);
    assert_eq!(
        send(
            &app,
            &account,
            "workspace_read_chunk",
            &lease,
            request(2),
            || at + 3
        )?["length"],
        0
    );
    send(
        &app,
        &account,
        "workspace_list",
        &lease,
        json!({"root":"workspace"}),
        || at + 4,
    )?;
    let before_failure = state(&app)?;
    assert_eq!(before_failure["ws_io"], valid["ws_io"]);
    rejected(
        send(
            &app,
            &account,
            "workspace_read_chunk",
            &lease,
            request(3),
            || at + 5,
        ),
        "WORKSPACE_RANGE_INVALID",
    );
    let tick = Cell::new(0);
    rejected(
        send(
            &app,
            &account,
            "workspace_read_chunk",
            &lease,
            request(0),
            || {
                let step = tick.get();
                tick.set(step + 1);
                if step == 0 { at + 6 } else { start + 30_000 }
            },
        ),
        "LEASE_EXPIRED",
    );
    assert_eq!(state(&app)?, before_failure);
    Ok(())
}

#[test]
fn dot_reclaim_rejects_staged_parts_even_if_the_legacy_row_has_no_generation() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let start = now();
    let account = seed(&app, "dot", start, Value::Null)?;
    let original = claim(&app, &account, start, 90)?;
    for file in ["known", "legacy", "migrates"] {
        send(
            &app,
            &account,
            "workspace_write_chunk",
            &original,
            chunk(file, "target.bin", 0, b"a"),
            || start + 1,
        )?;
    }
    app.write(|tx| {
        for file in ["legacy", "migrates"] {
            let key = format!("workspace_upload:{TASK_ID}:{file}");
            let mut upload = tx.require(&key)?;
            upload.as_object_mut().unwrap().remove("lease_generation");
            tx.put(&key, &upload)?;
        }
        Ok(())
    })?;
    send(
        &app,
        &account,
        "workspace_write_chunk",
        &original,
        chunk("migrates", "target.bin", 1, b"b"),
        || start + 2,
    )?;
    let migrated = app.read(|tx| tx.require("workspace_upload:io_test:migrates"))?;
    assert_eq!(migrated["lease_generation"], 1);
    send(
        &app,
        &account,
        "release_task",
        &original,
        json!({"retry":true,"error":{"code":"TEST_RETRY"}}),
        || start + 3,
    )?;
    let queued = state(&app)?;
    assert_eq!(phase(&queued), "queued");
    assert!(queued.get("ws_io").is_none());
    let at = queued["available_at"].as_u64().unwrap().max(start + 4);
    let renewed = claim(&app, &account, at, 90)?;
    assert_eq!(state(&app)?["ws_io"]["gen"], 2);
    let before = state(&app)?;
    for (file, code) in [
        ("known", "CHUNK_CONFLICT"),
        ("legacy", "WORKSPACE_RECOVERY_UNVERIFIED"),
    ] {
        for (offset, bytes) in [(0, b"a"), (1, b"b")] {
            rejected(
                send(
                    &app,
                    &account,
                    "workspace_write_chunk",
                    &renewed,
                    chunk(file, "target.bin", offset, bytes),
                    || at + 1,
                ),
                code,
            );
        }
    }
    rejected(
        send(
            &app,
            &account,
            "workspace_write_chunk",
            &original,
            chunk("fresh", "target.bin", 0, b"a"),
            || at + 1,
        ),
        "LEASE_INVALID",
    );
    assert_eq!(state(&app)?, before);
    send(
        &app,
        &account,
        "workspace_write_chunk",
        &renewed,
        chunk("fresh", "target.bin", 0, b"a"),
        || at + 2,
    )?;
    Ok(())
}

#[test]
fn explicit_heartbeat_upgrades_legacy_budget_but_uploads_cannot_recharge_invalid_state()
-> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let start = now();
    let account = seed(&app, "dot", start, Value::Null)?;
    let lease = claim(&app, &account, start, 30)?;
    app.write(|tx| {
        let mut task = tx.require(TASK_KEY)?;
        task.as_object_mut().unwrap().remove("ws_io");
        tx.save_task(&task)
    })?;
    send(
        &app,
        &account,
        "heartbeat_task",
        &lease,
        json!({"lease_seconds":240}),
        || start + 1,
    )?;
    let recorded = state(&app)?;
    assert_eq!(recorded["ws_io"]["left_ms"], 240_000);
    assert_eq!(recorded["ws_io"]["window_ms"], 240_000);
    for (index, bad) in [
        Value::Null,
        json!({"gen":2,"last_at":start+300_000,"window_ms":120_000,"left_ms":600_000}),
        json!({"gen":1,"last_at":"bad","window_ms":120_000,"left_ms":600_000}),
    ]
    .into_iter()
    .enumerate()
    {
        app.write(|tx| {
            let mut task = tx.require(TASK_KEY)?;
            task["ws_io"] = bad.clone();
            tx.save_task(&task)
        })?;
        let deadline = recorded["lease_expires_at"].as_u64().unwrap();
        send(
            &app,
            &account,
            "workspace_write_chunk",
            &lease,
            chunk("upload", "result.bin", index as u64, b"x"),
            || deadline - 1,
        )?;
        let current = state(&app)?;
        assert_eq!(current["lease_expires_at"], deadline);
        assert_eq!(current["ws_io"], bad);
        assert_eq!(last_activity_at(&current), Some(start + 1));
    }
    Ok(())
}

#[test]
fn external_only_exposes_explicit_gemini_parallelism_markers() {
    let mut task = json!({});
    assert!(external(&task).get("gemini_parallelism").is_none());
    task["gemini_parallelism"] = Value::Null;
    assert!(external(&task).get("gemini_parallelism").is_none());
    let marker = json!({"kind":"auto","max":10});
    task["gemini_parallelism"] = marker.clone();
    assert_eq!(external(&task)["gemini_parallelism"], marker);
}
