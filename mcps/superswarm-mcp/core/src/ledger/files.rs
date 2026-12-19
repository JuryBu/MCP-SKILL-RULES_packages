use super::{ASSIGNMENT_COUNTER, App, RECORDS, Scope, Tx, off_runtime, read_one, read_range};
use crate::text;
use anyhow::{Result, anyhow, ensure};
use redb::ReadTransaction;
use serde_json::Value;
use std::{collections::BTreeMap, sync::Mutex};

#[derive(Default)]
pub(super) struct Lane {
    serial: Mutex<()>,
    task: Mutex<Option<String>>,
}

impl Lane {
    pub(super) fn blocked(&self) -> Result<Option<String>> {
        Ok(self
            .task
            .lock()
            .map_err(|_| anyhow!("FILE_LANE_UNAVAILABLE"))?
            .clone())
    }
}

struct Reservation<'app>(&'app Lane);

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        if let Ok(mut current) = self.0.task.lock() {
            *current = None;
        }
    }
}

#[derive(Default)]
pub(super) struct Changes {
    pub(super) rows: BTreeMap<String, Option<Value>>,
    pub(super) tasks: Vec<Value>,
    stride_passes: BTreeMap<String, Option<u64>>,
}

fn dispatch_config(mut account: Option<Value>) -> Option<Value> {
    if let Some(fields) = account.as_mut().and_then(Value::as_object_mut) {
        for field in [
            "last_assigned_seq",
            "consecutive_unclaimed",
            "unclaimed_reset_seq",
            "unclaimed_reset_at",
            "unclaimed_reset_generation",
        ] {
            fields.remove(field);
        }
    }
    account
}

impl Changes {
    pub(super) fn record(&mut self, key: &str, value: Option<Value>) -> Result<()> {
        ensure!(
            key.starts_with("workspace_")
                || key.starts_with("idem:local:")
                || key == "counter:local_task_name",
            "INVALID_FILE_CHANGE"
        );
        self.rows.insert(key.to_owned(), value);
        Ok(())
    }

    pub(super) fn page(
        &self,
        reader: &ReadTransaction,
        prefix: &str,
        after: &str,
        limit: usize,
    ) -> Result<Vec<(String, Value)>> {
        let table = reader.open_table(RECORDS)?;
        let changed = self
            .rows
            .range(after.to_owned()..)
            .take_while(|(key, _)| key.starts_with(prefix));
        let mut rows = read_range(
            &table,
            prefix,
            after,
            limit.saturating_add(changed.clone().count()),
        )?
        .into_iter()
        .collect::<BTreeMap<_, _>>();
        for (key, entry) in changed {
            if key == after {
                continue;
            }
            if let Some(value) = entry {
                rows.insert(key.clone(), value.clone());
            } else {
                rows.remove(key);
            }
        }
        Ok(rows.into_iter().take(limit).collect())
    }

    fn publish(
        &mut self,
        reader: &ReadTransaction,
        writer: &mut Tx<'_>,
        reserved: Option<&str>,
    ) -> Result<()> {
        let original = reader.open_table(RECORDS)?;
        ensure!(
            writer.blocked.as_deref() == reserved,
            "FILE_RESERVATION_LOST"
        );
        writer.blocked = None;
        let mut assignments = Vec::new();
        for task in &mut self.tasks {
            let id = text(task, "id")?;
            let key = format!("task:{id}");
            let previous = read_one(&original, &key)?;
            if previous
                .as_ref()
                .is_some_and(|old| old["message_seq"] != task["message_seq"])
            {
                ensure!(
                    !crate::lifecycle::lease_elapsed(task, crate::now()),
                    "LEASE_EXPIRED"
                );
            }
            ensure!(
                previous == writer.get(&key)? && (previous.is_none() || Some(id) == reserved),
                "TASK_IO_BUSY"
            );
            if previous.is_none() {
                let account = format!("acct:{}", text(task, "slot_id")?);
                ensure!(
                    dispatch_config(read_one(&original, &account)?)
                        == dispatch_config(writer.get(&account)?),
                    "ACCOUNT_CHANGED"
                );
                if !crate::sampling::is_sample(task) && task["assigned_seq"].is_u64() {
                    assignments.push(task);
                }
            }
        }
        if !assignments.is_empty() {
            assignments.sort_unstable_by_key(|task| task["assigned_seq"].as_u64());
            let mut sequence = writer
                .get(ASSIGNMENT_COUNTER)?
                .and_then(|value| value.as_u64())
                .unwrap_or_default();
            for task in assignments {
                sequence = sequence
                    .checked_add(1)
                    .ok_or_else(|| anyhow!("LEDGER_FULL"))?;
                let key = format!("acct:{}", text(task, "slot_id")?);
                let mut account = writer.require(&key)?;
                task["assigned_seq"] = Value::from(sequence);
                account["last_assigned_seq"] = Value::from(sequence);
                writer.put(&key, &account)?;
            }
            writer.put(ASSIGNMENT_COUNTER, &Value::from(sequence))?;
            for (slot, pass) in &self.stride_passes {
                let key = format!("acct:{slot}");
                ensure!(
                    dispatch_config(read_one(&original, &key)?)
                        == dispatch_config(writer.get(&key)?),
                    "ACCOUNT_CHANGED"
                );
                if let Some(pass) = pass {
                    writer.record_stride(slot, *pass)?;
                }
            }
        }
        for (key, value) in &self.rows {
            if key.starts_with("workspace_owned:") && key.contains(":inbox:task:") {
                continue;
            }
            ensure!(
                read_one(&original, &key)? == writer.get(&key)?,
                "TASK_IO_BUSY"
            );
            if let Some(content) = value {
                writer.put(&key, &content)?;
            } else {
                writer.del(&key)?;
            }
        }
        for task in &self.tasks {
            writer.save_task(task)?;
        }
        Ok(())
    }
}

impl Tx<'_> {
    pub(crate) fn watch_stride(&mut self, slot: &str) {
        if let Some(changes) = self.staged.as_mut() {
            changes.stride_passes.entry(slot.to_owned()).or_default();
        }
    }

    pub(crate) fn record_stride(&mut self, slot: &str, pass: u64) -> Result<()> {
        if let Some(changes) = self.staged.as_mut() {
            changes.stride_passes.insert(slot.to_owned(), Some(pass));
            return Ok(());
        }
        let key = format!("acct:{slot}");
        let mut account = self.require(&key)?;
        account["stride_pass"] = Value::from(pass);
        self.put(&key, &account)
    }

    pub(crate) fn file_busy(&self, task: &Value) -> bool {
        self.blocked.as_deref().is_some_and(|id| task["id"] == id)
    }

    pub(super) fn reserved(&self, key: &str) -> bool {
        self.blocked
            .as_deref()
            .is_some_and(|id| key.strip_prefix("task:") == Some(id))
    }
}

impl App {
    pub(crate) fn try_assignment_lane(&self) -> Option<std::sync::MutexGuard<'_, ()>> {
        self.files.serial.try_lock().ok()
    }

    pub(crate) fn sample_admission<T>(
        &self,
        op: impl FnOnce(&mut Tx<'_>) -> Result<T>,
    ) -> Result<T> {
        let _lane = self
            .files
            .serial
            .lock()
            .map_err(|_| anyhow!("FILE_LANE_UNAVAILABLE"))?;
        self.write(op)
    }

    pub(crate) fn file_write<T>(
        &self,
        id: Option<&str>,
        op: impl FnOnce(&mut Tx<'_>) -> Result<T>,
    ) -> Result<T> {
        off_runtime(|| {
            let _lane = self
                .files
                .serial
                .lock()
                .map_err(|_| anyhow!("FILE_LANE_UNAVAILABLE"))?;
            let _reservation = Reservation(&self.files);
            if let Some(id) = id {
                let barrier = self.database.begin_write()?;
                *self
                    .files
                    .task
                    .lock()
                    .map_err(|_| anyhow!("FILE_LANE_UNAVAILABLE"))? = Some(id.to_owned());
                barrier.abort()?;
            }
            let reader = self.database.begin_read()?;
            let mut staged = Tx {
                scope: Scope::Reader(&reader),
                blocked: None,
                staged: Some(Changes::default()),
                changed: false,
            };
            let result = match op(&mut staged) {
                Ok(value) => value,
                Err(error) => {
                    if let Some(changes) = &staged.staged {
                        crate::workspace::undo_inputs(self, &changes.rows);
                    }
                    return Err(error);
                }
            };
            let mut changes = staged
                .staged
                .take()
                .ok_or_else(|| anyhow!("FILE_RESERVATION_LOST"))?;
            if !changes.rows.is_empty() || !changes.tasks.is_empty() {
                let mut prepared = false;
                let result = self.write(|writer| {
                    changes.publish(&reader, writer, id)?;
                    prepared = true;
                    Ok(())
                });
                if result.is_err() && !prepared {
                    crate::workspace::undo_inputs(self, &changes.rows);
                }
                result?;
            }
            Ok(result)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{lifecycle, now, sha, test_app};
    use serde_json::json;
    use std::{sync::mpsc, thread, time::Duration};

    #[test]
    fn delayed_file_write_allows_unrelated_heartbeat_but_fences_same_task() -> Result<()> {
        let (_directory, app) = test_app()?;
        let account = json!({"principal_id":"slot","queue":"queue","enabled":true});
        app.write(|tx|{
            tx.put("acct:slot",&account)?;
            for id in ["uploading","peer"]{
                tx.save_task(&json!({"id":id,"slot_id":"slot","queue":"queue","revision":1,
                    "internal_phase":"claimed_by_model","lease_expires_at":now()+60000,"lease_hash":sha(b"example")}))?;
            }
            Ok(())
        })?;
        let (entered, ready) = mpsc::channel();
        let (release, wait) = mpsc::channel();
        let worker = app.clone();
        let join = thread::spawn(move || {
            worker.file_write(Some("uploading"), |tx| {
                let mut task = tx.require("task:uploading")?;
                task["revision"] = json!(2);
                tx.put("workspace_seen:uploading", &json!(100))?;
                entered.send(())?;
                wait.recv_timeout(Duration::from_secs(5))?;
                tx.save_task(&task)
            })
        });
        ready.recv_timeout(Duration::from_secs(5))?;
        let beat = |id: &str| {
            lifecycle::call(
                &app,
                &account,
                "heartbeat_task",
                &json!({"task_id":id,"lease_token":"example"}),
                64,
            )
        };
        assert_eq!(beat("peer")?["task"]["revision"], 2);
        assert_eq!(beat("uploading").unwrap_err().to_string(), "TASK_IO_BUSY");
        assert!(app.read(|tx| tx.get("workspace_seen:uploading"))?.is_none());
        release.send(())?;
        join.join().map_err(|_| anyhow!("THREAD_ERROR"))??;
        assert_eq!(app.read(|tx| tx.require("workspace_seen:uploading"))?, 100);
        assert_eq!(beat("uploading")?["task"]["revision"], 3);
        Ok(())
    }

    #[test]
    fn publish_respects_claim_reset_and_rejects_a_changed_cooldown() -> Result<()> {
        let (_directory, app) = test_app()?;
        app.write(|tx| {
            tx.put(
                "acct:slot",
                &json!({"principal_id":"slot","enabled":true,"queue":"queue","provider":"dot"}),
            )
        })?;
        let submit = |id: &str, cooldown: bool| {
            app.file_write(None, |staged| {
                staged.save_task(&json!({
                    "id":id,"slot_id":"slot","provider":"dot","queue":"queue",
                    "internal_phase":"queued","revision":1,"assigned_seq":1
                }))?;
                app.write(|tx| {
                    let mut account = tx.require("acct:slot")?;
                    if cooldown {
                        account["cooldown_until"] = json!(now() + 60_000);
                    } else {
                        tx.put(ASSIGNMENT_COUNTER, &json!(8))?;
                        account["last_assigned_seq"] = json!(8);
                        lifecycle::reset_unclaimed(&mut account, now());
                    }
                    tx.put("acct:slot", &account)
                })
            })
        };
        submit("accepted", false)?;
        assert_eq!(
            submit("blocked", true).unwrap_err().to_string(),
            "ACCOUNT_CHANGED"
        );
        app.read(|tx| {
            assert_eq!(tx.require("task:accepted")?["assigned_seq"], 9);
            assert!(tx.get("task:blocked")?.is_none());
            let account = tx.require("acct:slot")?;
            assert_eq!(account["last_assigned_seq"], 9);
            assert_eq!(account["unclaimed_reset_seq"], 8);
            assert_eq!(tx.require(ASSIGNMENT_COUNTER)?, 9);
            Ok(())
        })
    }

    #[test]
    fn a_changed_stride_reference_aborts_the_entire_staged_assignment() -> Result<()> {
        let (_directory, app) = test_app()?;
        app.write(|tx| {
            tx.put(
                "acct:anchor",
                &json!({"enabled":true, "stride_pass":10_000}),
            )?;
            tx.put("acct:join", &json!({"enabled":true}))
        })?;
        let result = app.file_write(None, |staged| {
            staged.watch_stride("anchor");
            staged.record_stride("join", 20_000)?;
            staged.save_task(&json!({
                "id":"pending","slot_id":"join","provider":"dot","queue":"queue",
                "internal_phase":"queued","revision":1,"assigned_seq":1
            }))?;
            app.write(|tx| {
                tx.put(
                    "acct:anchor",
                    &json!({"enabled":false, "stride_pass":10_000}),
                )
            })
        });
        assert_eq!(result.unwrap_err().to_string(), "ACCOUNT_CHANGED");
        app.read(|tx| {
            assert!(tx.get("task:pending")?.is_none());
            assert!(tx.require("acct:join")?["stride_pass"].is_null());
            assert!(tx.require("acct:join")?["last_assigned_seq"].is_null());
            Ok(())
        })
    }

    #[test]
    fn failed_file_write_never_leaks_changes_or_holds_the_task() -> Result<()> {
        let (_directory, app) = test_app()?;
        let result: Result<()> = app.file_write(Some("target"), |tx| {
            tx.put("workspace_seen:target", &json!(123))?;
            assert_eq!(tx.get("workspace_seen:target")?, Some(json!(123)));
            assert_eq!(tx.scan("workspace_seen:")?.len(), 1);
            Err(anyhow!("TEST_ABORT"))
        });
        assert!(result.is_err());
        app.write(|tx| {
            assert!(!tx.file_busy(&json!({"id":"target"})));
            assert!(tx.get("workspace_seen:target")?.is_none());
            Ok(())
        })
    }
}
