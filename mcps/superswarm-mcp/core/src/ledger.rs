use crate::{active, events, ident, notice, now, phase, platform, text};
use anyhow::{Context, Result, bail, ensure};
use redb::{Database, ReadTransaction, ReadableTable, TableDefinition, WriteTransaction};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
mod browse;
mod files;
#[path = "local/collect/usage.rs"]
pub(crate) mod usage;

const RECORDS: TableDefinition<&str, &[u8]> = TableDefinition::new("records_v1");
pub(crate) const ASSIGNMENT_COUNTER: &str = "counter:assignment_seq";

fn off_runtime<T>(work: impl FnOnce() -> T) -> T {
    if tokio::runtime::Handle::try_current().is_ok_and(|runtime| {
        matches!(
            runtime.runtime_flavor(),
            tokio::runtime::RuntimeFlavor::MultiThread
        )
    }) {
        tokio::task::block_in_place(work)
    } else {
        work()
    }
}

#[derive(Clone)]
pub struct App {
    database: Arc<Database>,
    pub(crate) recovery: crate::lifecycle::web_recovery::Signer,
    pub(crate) oauth_rate: Arc<crate::auth::RateLimiter>,
    pub(crate) workspace_reads: Arc<crate::lifecycle::ReadLedger>,
    pub(crate) dot_polls: Arc<crate::lifecycle::doorbell::PollLedger>,
    pub(crate) dot_diag: Arc<crate::lifecycle::doorbell::DotDiagnostics>,
    pub(crate) dot_wake_scan: Arc<std::sync::atomic::AtomicU64>,
    pub(crate) sample_clock: Arc<crate::sampling::timing::Clock>,
    files: Arc<files::Lane>,
    browse_upgrade: Arc<Mutex<browse::Upgrade>>,
    root: Arc<PathBuf>,
    pub config: Arc<Value>,
    pub key: Arc<[u8; 32]>,
}

enum Scope<'db> {
    Reader(&'db ReadTransaction),
    Writer(&'db WriteTransaction, Option<&'db files::Snapshot>),
    Staged(&'db Database, &'db files::Snapshot),
}

pub struct Tx<'db> {
    scope: Scope<'db>,
    pub(crate) recovery: &'db crate::lifecycle::web_recovery::Signer,
    pub(crate) dot_polls: &'db crate::lifecycle::doorbell::PollLedger,
    pub(crate) dot_diag: &'db crate::lifecycle::doorbell::DotDiagnostics,
    pub(crate) workspace_reads: Option<&'db mut dyn crate::lifecycle::ReadChanges>,
    blocked: Option<String>,
    staged: Option<files::Changes>,
    changed: bool,
}

impl App {
    pub fn open(root: &Path, config: Value) -> Result<Self> {
        ensure!(config.is_object(), "INVALID_CONFIG");
        let mut directories = fs::DirBuilder::new();
        directories.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            directories.mode(0o700);
        }
        directories.create(root)?;
        ensure!(!root.is_symlink(), "DATA_ROOT_UNSAFE");
        let root = root.canonicalize()?;
        ensure!(root.parent().is_some(), "DATA_ROOT_UNSAFE");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            ensure!(
                root.metadata()?.permissions().mode() & 0o077 == 0,
                "DATA_ROOT_PERMISSIONS"
            );
        }
        for name in ["state", "secrets", "workspaces", "events", "telemetry"] {
            let directory = root.join(name);
            directories.create(&directory)?;
            ensure!(
                directory.canonicalize()? == directory
                    && !directory.symlink_metadata()?.file_type().is_symlink(),
                "DATA_ROOT_UNSAFE"
            );
        }
        let mut builder = Database::builder();
        builder.set_cache_size(16 * 1024 * 1024);
        let file = root.join("state/ledger.redb");
        ensure!(!file.is_symlink(), "DATA_ROOT_UNSAFE");
        let key = platform::init(&root)?;
        let database = builder.create(file)?;
        let app = Self {
            database: Arc::new(database),
            recovery: crate::lifecycle::web_recovery::Signer::new(&key)?,
            oauth_rate: Arc::default(),
            workspace_reads: Arc::default(),
            dot_polls: Arc::default(),
            dot_diag: Arc::default(),
            dot_wake_scan: Arc::default(),
            sample_clock: Arc::default(),
            files: Arc::default(),
            browse_upgrade: Arc::default(),
            root: Arc::new(root),
            key: Arc::new(key),
            config: Arc::new(config),
        };
        app.write(|tx| {
            let fingerprint = crate::sha(*app.key);
            if let Some(old) = tx.get("system:key_check")? {
                ensure!(old == fingerprint, "MASTER_KEY_MISMATCH");
            } else {
                tx.put("system:key_check", &json!(fingerprint))?;
            }
            usage::rebuild(tx)?;
            app.dot_polls.init_from_tx(tx)?;
            app.dot_diag.init_from_tx(tx)
        })?;
        crate::workspace::prepare(&app)?;
        Ok(app)
    }

    pub fn root(&self) -> &Path {
        self.root.as_path()
    }

    pub fn write<T>(&self, op: impl FnOnce(&mut Tx<'_>) -> Result<T>) -> Result<T> {
        off_runtime(|| {
            let result = self.write_transaction(op)?;
            self.advance_browse_upgrade();
            Ok(result)
        })
    }

    fn write_transaction<T>(&self, op: impl FnOnce(&mut Tx<'_>) -> Result<T>) -> Result<T> {
        let writer = self.database.begin_write()?;
        let snapshot = self.files.snapshot()?;
        let mut reports = self.workspace_reads.begin_write();
        let mut transaction = Tx {
            scope: Scope::Writer(&writer, snapshot.as_deref()),
            recovery: &self.recovery,
            dot_polls: &self.dot_polls,
            dot_diag: &self.dot_diag,
            workspace_reads: Some(&mut reports),
            blocked: snapshot.as_ref().and_then(|view| view.reserved.clone()),
            staged: None,
            changed: false,
        };
        let result = op(&mut transaction)?;
        if transaction.changed {
            writer.commit()?;
        } else {
            writer.abort()?;
        }
        reports.committed();
        Ok(result)
    }

    pub fn read<T>(&self, op: impl FnOnce(&mut Tx<'_>) -> Result<T>) -> Result<T> {
        off_runtime(|| {
            let reader = self.database.begin_read()?;
            op(&mut Tx {
                scope: Scope::Reader(&reader),
                recovery: &self.recovery,
                dot_polls: &self.dot_polls,
                dot_diag: &self.dot_diag,
                workspace_reads: None,
                blocked: None,
                staged: None,
                changed: false,
            })
        })
    }

    pub fn ingress(&self) -> Result<Vec<String>> {
        self.read(|tx| {
            let urls = tx
                .get("config:ingress")?
                .unwrap_or_else(|| self.config["logical_ingress_urls"].clone());
            Ok(urls
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|item| {
                    item.as_str()
                        .map(|url| url.trim_end_matches('/').to_owned())
                })
                .collect())
        })
    }
}

fn read_one(
    table: &impl ReadableTable<&'static str, &'static [u8]>,
    key: &str,
) -> Result<Option<Value>> {
    let value = table.get(key)?;
    Ok(value
        .map(|row| serde_json::from_slice(row.value()))
        .transpose()?)
}

fn read_range(
    table: &impl ReadableTable<&'static str, &'static [u8]>,
    prefix: &str,
    after: &str,
    limit: usize,
) -> Result<Vec<(String, Value)>> {
    let mut rows = Vec::new();
    for item in table.range(after..)? {
        let (key, value) = item?;
        if !key.value().starts_with(prefix) || rows.len() >= limit {
            break;
        }
        if key.value() == after {
            continue;
        }
        rows.push((
            key.value().to_owned(),
            serde_json::from_slice(value.value())?,
        ));
    }
    Ok(rows)
}

impl Tx<'_> {
    pub fn get(&self, key: &str) -> Result<Option<Value>> {
        if let Some(value) = self.staged.as_ref().and_then(|stage| stage.rows.get(key)) {
            return Ok(value.clone());
        }
        match self.scope {
            Scope::Writer(writer, _) => read_one(&writer.open_table(RECORDS)?, key),
            Scope::Reader(reader) => read_one(&reader.open_table(RECORDS)?, key),
            Scope::Staged(database, snapshot) => snapshot.get(database, key),
        }
    }

    pub fn require(&self, key: &str) -> Result<Value> {
        self.get(key)?.context(if key.starts_with("task:") {
            "TASK_NOT_FOUND"
        } else {
            "RECORD_NOT_FOUND"
        })
    }

    pub fn put(&mut self, key: &str, value: &Value) -> Result<()> {
        if let Some(stage) = self.staged.as_mut() {
            return stage.record(key, Some(value.clone()));
        }
        ensure!(!self.reserved(key), "TASK_IO_BUSY");
        let Scope::Writer(writer, snapshot) = self.scope else {
            bail!("READ_ONLY")
        };
        let bytes = serde_json::to_vec(value)?;
        usage::update(writer, key, Some(&bytes))?;
        let mut table = writer.open_table(RECORDS)?;
        if let Some(snapshot) = snapshot {
            snapshot.remember(&table, key)?;
        }
        table.insert(key, bytes.as_slice())?;
        self.changed = true;
        Ok(())
    }

    pub fn del(&mut self, key: &str) -> Result<()> {
        if let Some(stage) = self.staged.as_mut() {
            return stage.record(key, None);
        }
        ensure!(!self.reserved(key), "TASK_IO_BUSY");
        let Scope::Writer(writer, snapshot) = self.scope else {
            bail!("READ_ONLY")
        };
        usage::update(writer, key, None)?;
        let mut table = writer.open_table(RECORDS)?;
        if let Some(snapshot) = snapshot {
            snapshot.remember(&table, key)?;
        }
        self.changed |= table.remove(key)?.is_some();
        Ok(())
    }

    pub fn scan(&self, prefix: &str) -> Result<Vec<(String, Value)>> {
        self.page(prefix, prefix, usize::MAX)
    }

    pub fn page(&self, prefix: &str, after: &str, limit: usize) -> Result<Vec<(String, Value)>> {
        match self.scope {
            Scope::Writer(writer, _) => {
                read_range(&writer.open_table(RECORDS)?, prefix, after, limit)
            }
            Scope::Reader(reader) => read_range(&reader.open_table(RECORDS)?, prefix, after, limit),
            Scope::Staged(database, snapshot) => self
                .staged
                .as_ref()
                .context("FILE_RESERVATION_LOST")?
                .page(database, snapshot, prefix, after, limit),
        }
    }

    pub fn active_tasks(&self) -> Result<Vec<Value>> {
        self.scan("active:")?
            .into_iter()
            .map(|(key, _)| self.require(&format!("task:{}", &key[7..])))
            .collect()
    }

    pub fn save_task(&mut self, input: &Value) -> Result<()> {
        let id = text(input, "id")?;
        ensure!(ident(id), "INVALID_TASK_ID");
        if let Some(stage) = self.staged.as_mut() {
            stage.tasks.push(input.clone());
            return Ok(());
        }
        ensure!(!self.file_busy(input), "TASK_IO_BUSY");
        let mut task = input.clone();
        if crate::phase(&task) != "claimed_by_model" {
            crate::lifecycle::web_recovery::revoke(&mut task);
        }
        let key = format!("task:{id}");
        let previous = self.get(&key)?;
        let sample = crate::sampling::is_sample(&task);
        if let Some(old) = &previous {
            for field in [
                "purpose",
                "sample_id",
                "sample_group_id",
                "sample_kind",
                "sample_role",
                "sample_order",
            ] {
                ensure!(task[field] == old[field], "SAMPLE_IDENTITY_IMMUTABLE");
            }
            if sample {
                ensure!(
                    task["slot_id"] == old["slot_id"] && task["model"] == old["model"],
                    "SAMPLE_IDENTITY_IMMUTABLE"
                );
            }
        }
        let mut was_active = false;
        let mut queue_changed = true;
        let cursor = if let Some(ref old) = previous {
            was_active = active(old);
            queue_changed = old["slot_id"] != task["slot_id"];
            if !was_active && active(&task) {
                bail!("TERMINAL_TASK")
            }
            if queue_changed {
                self.del(&queue_key(old)?)?;
            }
            ensure!(
                old["iteration"]["group_id"] == task["iteration"]["group_id"],
                "ITERATION_CONFLICT"
            );
            old["cursor"].as_u64().context("CORRUPT_TASK_CURSOR")?
        } else {
            let next = self
                .get("system:cursor")?
                .and_then(|num| num.as_u64())
                .unwrap_or(0)
                .checked_add(1)
                .context("LEDGER_FULL")?;
            self.put("system:cursor", &json!(next))?;
            next
        };
        task["cursor"] = json!(cursor);
        task["task_id"] = json!(id);
        let status = match phase(&task) {
            "queued" | "lease_reserved" => "queued",
            "send_permitted_unclaimed" | "claimed_by_model" => "running",
            "unknown_needs_reconcile" | "failed" => "failed",
            "completed" => "completed",
            "cancelled" => "cancelled",
            "expired" => "expired",
            _ => bail!("INVALID_TASK_PHASE"),
        };
        task["status"] = json!(status);
        if previous.is_none() && !sample {
            self.ensure_browse_task_alias(&task)?;
        }
        self.save_browse_keys(
            id,
            cursor,
            previous.is_none(),
            was_active,
            active(&task),
            sample,
        )?;
        if queue_changed {
            self.put(&queue_key(&task)?, &json!(id))?;
        }
        if active(&task) {
            self.put(&format!("active:{id}"), &Value::Null)?;
        } else if was_active || previous.is_none() {
            if let Some(reports) = self.workspace_reads.as_deref_mut() {
                reports.merge_terminal(&mut task)?;
            }
            self.del(&format!("active:{id}"))?;
            if !task["completed_at"].is_u64() {
                task["completed_at"] = json!(now());
            }
            if let Some(start) = task["claimed_at"].as_u64() {
                let duration = task["completed_at"]
                    .as_u64()
                    .unwrap_or(start)
                    .saturating_sub(start);
                task["active_agent_seconds"] = json!(duration as f64 / 1000.0);
            }
            crate::workspace::mark_terminal(self, &task)?;
            if phase(&task) == "completed" {
                crate::lifecycle::reset_stalled_on_activity(self, &task, now())?;
            } else if phase(&task) == "cancelled" && !sample && task["provider"] == "dot" {
                crate::lifecycle::doorbell::cancel_reprobe(self, &task, now())?;
            }
            if !sample {
                notice::finish(self, &task)?;
            }
        }
        if let Some(group) = task["iteration"]["group_id"].as_str() {
            ensure!(ident(group), "INVALID_ITERATION_GROUP");
            self.put(&format!("iteration:{group}:{id}"), &Value::Null)?;
        }
        self.put(&key, &task)?;
        if sample && !active(&task) && (was_active || previous.is_none()) {
            crate::sampling::finish_dot(self, &task)?;
        }
        if task["provider"] == "dot" {
            let old_phase = previous.as_ref().map(phase).unwrap_or("");
            if phase(&task) == "queued"
                && task["defer_notify"] != true
                && (queue_changed
                    || old_phase != "queued"
                    || previous
                        .as_ref()
                        .is_some_and(|old| old["message_seq"] != task["message_seq"]))
            {
                events::enqueue(self, &task, "task.available")?;
            } else if !sample
                && (old_phase != phase(&task)
                    || (phase(&task) == "claimed_by_model"
                        && previous
                            .as_ref()
                            .is_some_and(|old| old["message_seq"] != task["message_seq"])))
            {
                events::enqueue(self, &task, "task.updated")?;
            }
        }
        Ok(())
    }
}

fn queue_key(task: &Value) -> Result<String> {
    let slot = text(task, "slot_id")?;
    ensure!(ident(slot), "INVALID_SLOT");
    let cursor = task["cursor"].as_u64().context("INVALID_CURSOR")?;
    Ok(format!("queue:{slot}:{cursor:020}"))
}
