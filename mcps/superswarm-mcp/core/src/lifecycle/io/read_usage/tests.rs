use super::{BYTES_IN, BYTES_OUT, TOKEN_FLOOR};
use crate::{App, lifecycle::call_with_clock, now, sha};
use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};
use std::sync::{Arc, Barrier, mpsc};
use std::{cell::Cell, fs, thread, time::Duration};

const TASK: &str = "task:read_usage";
const USAGE: &str = "usage:read_usage";
const OLD_TOKEN: &str = "initial-read-lease";
const NEW_TOKEN: &str = "rotated-read-lease";
const TIMEOUT: Duration = Duration::from_secs(5);

struct Fixture {
    _data: tempfile::TempDir,
    _workspace: tempfile::TempDir,
    app: App,
    account: Value,
    start: u64,
}

impl Fixture {
    fn new() -> Result<Self> {
        let (data, app) = crate::test_app()?;
        let workspace = tempfile::tempdir()?;
        fs::write(workspace.path().join("document.txt"), "猫咪")?;
        image::RgbImage::from_pixel(2, 2, image::Rgb([3, 7, 41]))
            .save(workspace.path().join("preview.png"))?;
        let start = now();
        let account = json!({"principal_id":"read_slot","queue":"read_queue","enabled":true,"provider":"dot"});
        app.write(|tx| {
            tx.put("acct:read_slot", &account)?;
            tx.save_task(&json!({
                "id":"read_usage","slot_id":"read_slot","queue":"read_queue","provider":"dot",
                "revision":5,"internal_phase":"claimed_by_model","lease_generation":1,
                "lease_hash":sha(OLD_TOKEN),"claimed_at":start,"lease_expires_at":start + 90_000,
                "workspace":{"root_path":workspace.path(),"access":"ro"},
                "manifest":[],"inbox_manifest":[], "gateway_visible_bytes_in":13,
                "gateway_visible_bytes_out":29, "gateway_visible_tokens_floor":2,
            }))
        })?;
        Ok(Self {
            _data: data,
            _workspace: workspace,
            app,
            account,
            start,
        })
    }

    fn call(&self, tool: &str, args: &Value, size: u64, elapsed: u64) -> Result<Value> {
        call_with_clock(&self.app, &self.account, tool, args, size, || {
            self.start + elapsed
        })
    }

    fn task(&self) -> Result<Value> {
        self.app.read(|tx| tx.require(TASK))
    }

    fn usage(&self) -> Result<Value> {
        self.app.read(|tx| tx.require(USAGE))
    }

    fn expire(&self) -> Result<()> {
        self.app.write(|tx| {
            let mut task = tx.require(TASK)?;
            expire(&mut task, self.start + 90_000);
            tx.save_task(&task)
        })
    }

    fn assert_usage(&self, calls: &[(u64, Value)]) -> Result<()> {
        let (mut input, mut output, mut frames) = (13_u64, 29_u64, 2_u64);
        for (size, answer) in calls {
            let bytes = serde_json::to_vec(answer)?.len() as u64;
            input += size;
            output += bytes;
            frames += u64::from(*size != 0) + u64::from(bytes != 0);
        }
        let usage = self.usage()?;
        let task = self.task()?;
        for record in [usage, task] {
            assert_eq!(record[BYTES_IN], input);
            assert_eq!(record[BYTES_OUT], output);
            assert_eq!(record[TOKEN_FLOOR], frames);
        }
        Ok(())
    }
}

fn chunk(token: &str, offset: u64) -> Value {
    json!({"task_id":"read_usage","lease_token":token,"root":"workspace",
        "rel_path":"document.txt","offset":offset,"length":6,"encoding":"utf8"})
}

fn list(token: &str) -> Value {
    json!({"task_id":"read_usage","lease_token":token,"root":"workspace"})
}

fn expire(task: &mut Value, at: u64) {
    task["internal_phase"] = json!("expired");
    task["completed_at"] = json!(at);
    task["revision"] = json!(task["revision"].as_u64().unwrap() + 1);
}

#[test]
fn list_does_not_open_a_write_transaction() -> Result<()> {
    let fixture = Fixture::new()?;
    let original = fixture.task()?;
    let app = fixture.app.clone();
    let (entered, ready) = mpsc::channel();
    let (release, wait) = mpsc::channel();
    let writer = thread::spawn(move || {
        app.write(|tx| {
            tx.put("test:unrelated", &json!(true))?;
            entered.send(())?;
            wait.recv_timeout(TIMEOUT)?;
            Ok(())
        })
    });
    ready.recv_timeout(TIMEOUT)?;
    let answer = fixture.call("workspace_list", &list(OLD_TOKEN), 41, 1);
    release.send(())?;
    writer
        .join()
        .map_err(|_| anyhow!("TEST_WRITER_PANICKED"))??;
    let answer = answer?;
    assert_eq!(answer["entries"].as_array().unwrap().len(), 2);
    assert_eq!(fixture.task()?, original);
    fixture.expire()?;
    fixture.assert_usage(&[(41, answer)])
}

#[test]
fn workspace_reads_still_respect_the_same_task_file_reservation() -> Result<()> {
    let fixture = Fixture::new()?;
    let app = fixture.app.clone();
    let (entered, ready) = mpsc::channel();
    let (release, wait) = mpsc::channel();
    let writer = thread::spawn(move || {
        app.file_write(Some("read_usage"), |_| {
            entered.send(())?;
            wait.recv_timeout(TIMEOUT)?;
            Ok(())
        })
    });
    ready.recv_timeout(TIMEOUT)?;
    let listed = fixture.call("workspace_list", &list(OLD_TOKEN), 1000, 1);
    let read = fixture.call("workspace_read_chunk", &chunk(OLD_TOKEN, 0), 1001, 1);
    release.send(())?;
    writer
        .join()
        .map_err(|_| anyhow!("TEST_WRITER_PANICKED"))??;
    assert_eq!(listed.unwrap_err().to_string(), "TASK_IO_BUSY");
    assert_eq!(read.unwrap_err().to_string(), "TASK_IO_BUSY");
    let valid = fixture.call("workspace_read_chunk", &chunk(OLD_TOKEN, 0), 17, 2)?;
    fixture.expire()?;
    fixture.assert_usage(&[(17, valid)])
}

#[test]
fn simultaneous_reads_share_one_activity_checkpoint_without_losing_traffic() -> Result<()> {
    const READERS: usize = 4;
    let fixture = Fixture::new()?;
    let barrier = Arc::new(Barrier::new(READERS));
    let mut readers = Vec::new();
    for index in 0..READERS {
        let app = fixture.app.clone();
        let account = fixture.account.clone();
        let at = fixture.start + 1;
        let barrier = barrier.clone();
        readers.push(thread::spawn(move || {
            let size = 14 + index as u64;
            barrier.wait();
            let answer = call_with_clock(
                &app,
                &account,
                "workspace_read_chunk",
                &chunk(OLD_TOKEN, 0),
                size,
                || at,
            )?;
            Ok::<_, anyhow::Error>((size, answer))
        }));
    }
    let mut calls = Vec::new();
    for reader in readers {
        calls.push(
            reader
                .join()
                .map_err(|_| anyhow!("TEST_READER_PANICKED"))??,
        );
    }
    assert_eq!(fixture.task()?["revision"], 6);
    fixture.expire()?;
    fixture.assert_usage(&calls)
}

#[test]
fn chunks_and_images_keep_exact_usage_and_only_checkpoint_activity_every_30_seconds() -> Result<()>
{
    let fixture = Fixture::new()?;
    let first = fixture.call("workspace_read_chunk", &chunk(OLD_TOKEN, 0), 71, 1)?;
    assert_eq!(first["data"], "猫咪");
    let checkpoint = fixture.task()?;
    assert_eq!(checkpoint["revision"], 6);
    assert_eq!(checkpoint["ws_io"]["last_at"], fixture.start + 1);
    assert_eq!(checkpoint[BYTES_IN], 13);
    let image = fixture.call(
        "workspace_read_image",
        &json!({"task_id":"read_usage","lease_token":OLD_TOKEN,"root":"workspace",
            "rel_path":"preview.png"}),
        61,
        2,
    )?;
    assert_eq!(image["_image"]["type"], "image");
    let empty = fixture.call("workspace_read_chunk", &chunk(OLD_TOKEN, 6), 0, 30_001)?;
    assert_eq!(empty["length"], 0);
    assert!(
        fixture
            .call("workspace_read_chunk", &chunk(OLD_TOKEN, 7), 777, 30_001)
            .is_err()
    );
    assert_eq!(fixture.task()?, checkpoint);
    let later = fixture.call("workspace_read_chunk", &chunk(OLD_TOKEN, 0), 72, 30_001)?;
    let current = fixture.task()?;
    assert_eq!(current["revision"], 7);
    assert_eq!(current["ws_io"]["last_at"], fixture.start + 30_001);
    assert_eq!(current["ws_io"]["left_ms"], checkpoint["ws_io"]["left_ms"]);
    assert_eq!(current["lease_expires_at"], checkpoint["lease_expires_at"]);
    let args = json!({"task_id":"read_usage","lease_token":OLD_TOKEN,"result":"done"});
    let completion = fixture.call("complete_task", &args, 61, 30_003)?;
    assert_eq!(completion["task"]["status"], "completed");
    assert_eq!(
        fixture.call("complete_task", &args, 61, 30_004)?,
        completion
    );
    fixture.assert_usage(&[
        (71, first),
        (61, image),
        (0, empty),
        (72, later),
        (61, completion),
    ])
}

#[test]
fn rotation_rejects_an_old_in_flight_read_but_preserves_previously_accepted_traffic() -> Result<()>
{
    let fixture = Fixture::new()?;
    let first = fixture.call("workspace_read_chunk", &chunk(OLD_TOKEN, 0), 71, 1)?;
    let next = fixture.call("workspace_read_chunk", &chunk(OLD_TOKEN, 0), 17, 2)?;
    let rotated = Cell::new(false);
    let old = call_with_clock(
        &fixture.app,
        &fixture.account,
        "workspace_read_chunk",
        &chunk(OLD_TOKEN, 0),
        1000,
        || {
            if !rotated.replace(true) {
                fixture
                    .app
                    .write(|tx| {
                        let mut task = tx.require(TASK)?;
                        task["lease_generation"] = json!(2);
                        task["lease_hash"] = json!(sha(NEW_TOKEN));
                        crate::lifecycle::io::grant(
                            &mut task,
                            fixture.start,
                            fixture.start + 90_000,
                        );
                        tx.save_task(&task)
                    })
                    .expect("rotate lease while the old read holds its first snapshot");
            }
            fixture.start + 3
        },
    );
    assert_eq!(old.unwrap_err().to_string(), "LEASE_INVALID");
    let new = fixture.call("workspace_list", &list(NEW_TOKEN), 23, 4)?;
    fixture.expire()?;
    let terminal = fixture.task()?;
    assert_eq!(terminal["ws_io"]["gen"], 2);
    assert!(terminal["ws_io"]["last_at"].is_null());
    fixture.assert_usage(&[(71, first), (17, next), (23, new)])
}

#[test]
fn a_concurrent_read_is_kept_after_terminal_rollback_and_rejected_after_commit() -> Result<()> {
    for rollback in [true, false] {
        let fixture = Fixture::new()?;
        let first = fixture.call("workspace_read_chunk", &chunk(OLD_TOKEN, 0), 14, 1)?;
        let app = fixture.app.clone();
        let end = fixture.start + 90_000;
        let (staged, staged_notice) = mpsc::channel();
        let (release, wait) = mpsc::channel();
        let writer = thread::spawn(move || {
            app.write(|tx| {
                let mut task = tx.require(TASK)?;
                expire(&mut task, end);
                tx.save_task(&task)?;
                assert_eq!(tx.require(USAGE)?[BYTES_IN], 27);
                staged.send(())?;
                wait.recv_timeout(TIMEOUT)?;
                if rollback {
                    bail!("TEST_ROLLBACK");
                }
                Ok(())
            })
        });
        staged_notice.recv_timeout(TIMEOUT)?;
        let app = fixture.app.clone();
        let account = fixture.account.clone();
        let at = fixture.start + 2;
        let (started, started_notice) = mpsc::channel();
        let reader = thread::spawn(move || {
            let first_clock = Cell::new(true);
            call_with_clock(
                &app,
                &account,
                "workspace_read_chunk",
                &chunk(OLD_TOKEN, 0),
                37,
                || {
                    if first_clock.replace(false) {
                        started.send(()).expect("read reached its initial snapshot");
                    }
                    at
                },
            )
        });
        started_notice.recv_timeout(TIMEOUT)?;
        release.send(())?;
        let terminal = writer.join().map_err(|_| anyhow!("TEST_WRITER_PANICKED"))?;
        let read = reader.join().map_err(|_| anyhow!("TEST_READER_PANICKED"))?;
        if rollback {
            assert_eq!(terminal.unwrap_err().to_string(), "TEST_ROLLBACK");
            assert!(fixture.app.read(|tx| tx.get(USAGE))?.is_none());
            fixture.expire()?;
            assert_eq!(fixture.task()?["ws_io"]["last_at"], at);
            fixture.assert_usage(&[(14, first), (37, read?)])?;
        } else {
            terminal?;
            assert_eq!(read.unwrap_err().to_string(), "LEASE_EXPIRED");
            fixture.assert_usage(&[(14, first)])?;
        }
        let reports = &fixture.app.workspace_reads;
        assert!(!reports.lock().contains_key("read_usage"));
    }
    Ok(())
}
