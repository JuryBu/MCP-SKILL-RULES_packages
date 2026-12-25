use super::{ASSIGNMENT_COUNTER, App, RECORDS, Scope, Tx, off_runtime, read_one, read_range};
use crate::text;
use anyhow::{Result, anyhow, ensure};
use redb::{Database, ReadableTable};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet, btree_map::Entry},
    sync::{Arc, Mutex, MutexGuard},
};

#[derive(Default)]
pub(super) struct Lane {
    serial: Mutex<()>,
    snapshot: Mutex<Option<Arc<Snapshot>>>,
    pub(super) storage: Mutex<crate::workspace::Space>,
}

impl Lane {
    pub(super) fn snapshot(&self) -> Result<Option<Arc<Snapshot>>> {
        Ok(self
            .snapshot
            .lock()
            .map_err(|_| anyhow!("FILE_LANE_UNAVAILABLE"))?
            .clone())
    }
}

struct Reservation<'app>(&'app Lane);

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        if let Ok(mut current) = self.0.snapshot.lock() {
            *current = None;
        }
    }
}

const PROOF_PREFIXES: [&str; 2] = ["workspace_owned:", "workspace_upload:"];

struct ProofPage {
    prefix: String,
    after: String,
    through: Option<String>,
}

impl ProofPage {
    fn contains(&self, key: &str) -> bool {
        key.starts_with(self.prefix.as_str())
            && key > self.after.as_str()
            && self.through.as_deref().is_none_or(|through| key <= through)
    }
}

#[derive(Default)]
struct SnapshotState {
    originals: BTreeMap<String, Option<Vec<u8>>>,
    proof_keys: BTreeSet<String>,
    proof_pages: Vec<ProofPage>,
}

pub(super) struct Snapshot {
    pub(super) reserved: Option<String>,
    state: Mutex<SnapshotState>,
}

fn decode(original: Option<&[u8]>) -> Result<Option<Value>> {
    Ok(original.map(serde_json::from_slice).transpose()?)
}

fn is_proof(key: &str) -> bool {
    PROOF_PREFIXES.iter().any(|prefix| key.starts_with(*prefix))
}

impl Snapshot {
    fn state(&self) -> Result<MutexGuard<'_, SnapshotState>> {
        self.state
            .lock()
            .map_err(|_| anyhow!("FILE_LANE_UNAVAILABLE"))
    }

    pub(super) fn remember(
        &self,
        table: &impl ReadableTable<&'static str, &'static [u8]>,
        key: &str,
    ) -> Result<()> {
        let mut state = self.state()?;
        if let Entry::Vacant(entry) = state.originals.entry(key.to_owned()) {
            entry.insert(table.get(key)?.map(|row| row.value().to_vec()));
        }
        Ok(())
    }

    fn original(
        &self,
        key: &str,
        load: impl FnOnce() -> Result<Option<Value>>,
    ) -> Result<Option<Value>> {
        let original = self
            .state()?
            .originals
            .get(key)
            .map(|original| decode(original.as_deref()))
            .transpose()?;
        match original {
            Some(value) => Ok(value),
            None => load(),
        }
    }

    pub(super) fn get(&self, database: &Database, key: &str) -> Result<Option<Value>> {
        let reader = database.begin_read()?;
        if is_proof(key) {
            self.state()?.proof_keys.insert(key.to_owned());
        }
        self.original(key, || read_one(&reader.open_table(RECORDS)?, key))
    }

    fn watch_proof_page(
        &self,
        prefix: &str,
        after: &str,
        limit: usize,
        rows: &[(String, Value)],
    ) -> Result<()> {
        if limit != 0
            && PROOF_PREFIXES
                .iter()
                .any(|proof| prefix.starts_with(*proof) || proof.starts_with(prefix))
        {
            self.state()?.proof_pages.push(ProofPage {
                prefix: prefix.to_owned(),
                after: after.to_owned(),
                through: rows
                    .last()
                    .filter(|_| rows.len() == limit)
                    .map(|(key, _)| key.clone()),
            });
        }
        Ok(())
    }

    fn check_proofs(&self, writer: &Tx<'_>) -> Result<()> {
        let state = self.state()?;
        if state.proof_keys.is_empty() && state.proof_pages.is_empty() {
            return Ok(());
        }
        for (key, before) in &state.originals {
            if is_proof(key)
                && (state.proof_keys.contains(key)
                    || state.proof_pages.iter().any(|page| page.contains(key)))
            {
                ensure!(
                    decode(before.as_deref())? == writer.get(key)?,
                    "TASK_IO_BUSY"
                );
            }
        }
        Ok(())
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
            "dot_last_live_at",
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
        database: &Database,
        snapshot: &Snapshot,
        prefix: &str,
        after: &str,
        limit: usize,
    ) -> Result<Vec<(String, Value)>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let reader = database.begin_read()?;
        let mut changed = snapshot
            .state()?
            .originals
            .range(after.to_owned()..)
            .take_while(|(key, _)| key.starts_with(prefix))
            .filter(|(key, _)| key.as_str() != after)
            .map(|(key, value)| Ok((key.clone(), decode(value.as_deref())?)))
            .collect::<Result<BTreeMap<_, _>>>()?;
        for (key, value) in self
            .rows
            .range(after.to_owned()..)
            .take_while(|(key, _)| key.starts_with(prefix))
            .filter(|(key, _)| key.as_str() != after)
        {
            changed.insert(key.clone(), value.clone());
        }
        let base = read_range(
            &reader.open_table(RECORDS)?,
            prefix,
            after,
            limit.saturating_add(changed.len()),
        )?;
        drop(reader);
        let mut rows = base.into_iter().collect::<BTreeMap<_, _>>();
        for (key, entry) in changed {
            if let Some(value) = entry {
                rows.insert(key, value);
            } else {
                rows.remove(&key);
            }
        }
        let page: Vec<_> = rows.into_iter().take(limit).collect();
        snapshot.watch_proof_page(prefix, after, limit, &page)?;
        Ok(page)
    }

    fn publish(
        &mut self,
        snapshot: &Snapshot,
        writer: &mut Tx<'_>,
        reserved: Option<&str>,
    ) -> Result<()> {
        ensure!(
            writer.blocked.as_deref() == reserved,
            "FILE_RESERVATION_LOST"
        );
        snapshot.check_proofs(writer)?;
        writer.blocked = None;
        let mut assignments = Vec::new();
        for task in &mut self.tasks {
            let id = text(task, "id")?;
            let key = format!("task:{id}");
            let previous = snapshot.original(&key, || writer.get(&key))?;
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
                    dispatch_config(snapshot.original(&account, || writer.get(&account))?)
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
                    dispatch_config(snapshot.original(&key, || writer.get(&key))?)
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
                snapshot.original(key, || writer.get(key))? == writer.get(key)?,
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
            if task["provider"] == "dot"
                && !crate::sampling::is_sample(task)
                && (crate::phase(task) == "completed" || crate::lifecycle::has_ws_io_activity(task))
                && let (Some(slot), Some(id)) = (
                    task["slot_id"].as_str().filter(|slot| crate::ident(slot)),
                    task["id"].as_str(),
                )
            {
                let key = format!("acct:{slot}");
                if let Some(mut account) = writer.get(&key)?
                    && crate::lifecycle::doorbell::clear_pending_reprobe_for_task(&mut account, id)
                {
                    writer.put(&key, &account)?;
                }
            }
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
    pub(crate) fn workspace_read_busy(&self, id: &str) -> Result<bool> {
        Ok(self
            .files
            .snapshot()?
            .as_ref()
            .and_then(|view| view.reserved.as_deref())
            == Some(id))
    }

    pub(crate) fn storage(&self) -> &Mutex<crate::workspace::Space> {
        &self.files.storage
    }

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
            #[cfg(windows)]
            let _batch = crate::workspace::FileBatch::begin(self)?;
            let snapshot = Arc::new(Snapshot {
                reserved: id.map(str::to_owned),
                state: Mutex::default(),
            });
            {
                let barrier = self.database.begin_write()?;
                *self
                    .files
                    .snapshot
                    .lock()
                    .map_err(|_| anyhow!("FILE_LANE_UNAVAILABLE"))? = Some(Arc::clone(&snapshot));
                barrier.abort()?;
            }
            let mut staged = Tx {
                scope: Scope::Staged(&self.database, &snapshot),
                recovery: &self.recovery,
                dot_polls: &self.dot_polls,
                dot_diag: &self.dot_diag,
                workspace_reads: None,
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
                    changes.publish(&snapshot, writer, id)?;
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
                        lifecycle::doorbell::mark_alive(&mut account, now());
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
            assert!(account["dot_last_live_at"].is_u64());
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
    fn staged_pages_and_point_reads_keep_one_snapshot_across_commits() -> Result<()> {
        let (_directory, app) = test_app()?;
        let prefix = "workspace_owned:fixture:file:";
        let key = |suffix: &str| format!("{prefix}{suffix}");
        app.write(|tx| {
            for suffix in ["a", "b", "c", "e"] {
                tx.put(&key(suffix), &json!(suffix))?;
            }
            Ok(())
        })?;

        let result: Result<()> = app.file_write(None, |staged| {
            let first_page = staged.page(prefix, prefix, 2)?;
            assert_eq!(
                first_page,
                vec![(key("a"), json!("a")), (key("b"), json!("b"))]
            );
            app.write(|tx| {
                tx.put(&key("a"), &json!("updated"))?;
                tx.del(&key("b"))?;
                tx.put(&key("bb"), &json!("inserted"))?;
                tx.del(&key("e"))?;
                tx.put(&key("f"), &Value::Null)
            })?;
            assert_eq!(staged.require(&key("a"))?, "a");
            assert_eq!(staged.require(&key("e"))?, "e");
            assert_eq!(staged.get(&key("bb"))?, None);
            assert_eq!(staged.get(&key("f"))?, None);

            staged.del(&key("c"))?;
            staged.put(&key("d"), &json!("staged"))?;
            let after = first_page.last().unwrap().0.as_str();
            assert_eq!(
                staged.page(prefix, after, 2)?,
                vec![(key("d"), json!("staged")), (key("e"), json!("e"))]
            );
            assert!(staged.page(prefix, &key("e"), 1)?.is_empty());
            Err(anyhow!("TEST_ABORT"))
        });
        assert_eq!(result.unwrap_err().to_string(), "TEST_ABORT");
        Ok(())
    }

    #[test]
    fn a_blind_staged_write_conflicts_with_an_insert_after_admission() -> Result<()> {
        let (_directory, app) = test_app()?;
        let key = "workspace_seen:zzz_concurrent";
        let other = "workspace_seen:aaa_staged";
        let result = app.file_write(None, |staged| {
            app.write(|tx| tx.put(key, &Value::Null))?;
            staged.put(other, &json!(1))?;
            staged.put(key, &json!(2))
        });
        assert_eq!(result.unwrap_err().to_string(), "TASK_IO_BUSY");
        app.read(|tx| {
            assert_eq!(tx.get(key)?, Some(Value::Null));
            assert_eq!(tx.get(other)?, None);
            Ok(())
        })
    }

    #[test]
    fn changes_to_read_only_proofs_fence_publication() -> Result<()> {
        let (_directory, app) = test_app()?;
        let point = "workspace_upload:fixture:point";
        app.write(|tx| tx.put(point, &json!("initial")))?;
        let result = app.file_write(None, |staged| {
            assert_eq!(staged.require(point)?, "initial");
            app.write(|tx| tx.put(point, &json!("replaced")))?;
            staged.put("workspace_seen:target", &json!(1))
        });
        assert_eq!(result.unwrap_err().to_string(), "TASK_IO_BUSY");

        let prefix = "workspace_owned:fixture:file:";
        let middle = format!("{prefix}middle");
        app.write(|tx| tx.put(&middle, &json!("middle")))?;
        let publish = |suffix: &str| {
            app.file_write(None, |staged| {
                assert_eq!(
                    staged.page(prefix, prefix, 1)?,
                    vec![(middle.clone(), json!("middle"))]
                );
                app.write(|tx| tx.put(&format!("{prefix}{suffix}"), &json!(suffix)))?;
                staged.put("workspace_seen:target", &json!(suffix))
            })
        };
        publish("outside")?;
        assert_eq!(publish("inside").unwrap_err().to_string(), "TASK_IO_BUSY");
        let empty = "workspace_owned:fixture:dir:";
        let result = app.file_write(None, |staged| {
            assert!(staged.scan(empty)?.is_empty());
            app.write(|tx| tx.put(&format!("{empty}new"), &Value::Null))?;
            staged.put("workspace_seen:target", &json!("phantom"))
        });
        assert_eq!(result.unwrap_err().to_string(), "TASK_IO_BUSY");
        app.read(|tx| {
            assert_eq!(tx.require("workspace_seen:target")?, "outside");
            Ok(())
        })
    }

    #[test]
    fn a_file_snapshot_does_not_pin_redb_pages_between_reads() -> Result<()> {
        let (_directory, app) = test_app()?;
        let key = "test:rewritten";
        let original = json!("0".repeat(64 * 1024));
        app.write(|tx| tx.put(key, &original))?;
        let allocated_pages = || -> Result<u64> {
            let writer = app.database.begin_write()?;
            let pages = writer.stats()?.allocated_pages();
            writer.abort()?;
            Ok(pages)
        };
        app.file_write(None, |staged| {
            assert_eq!(staged.require(key)?, original);
            let before = allocated_pages()?;
            for version in 1..=40 {
                let value = json!(format!("{version:02}{}", "z".repeat(64 * 1024 - 2)));
                app.write(|tx| tx.put(key, &value))?;
            }
            let growth = allocated_pages()?.saturating_sub(before);
            assert!(growth < 256, "file stage pinned {growth} redb pages");
            assert_eq!(staged.require(key)?, original);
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
