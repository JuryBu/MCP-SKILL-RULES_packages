use super::is_redirected;
use crate::{App, Tx, ident};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const LIMIT_BYTES: u64 = 16 * 1024 * 1024;
const ROTATED_FILES: usize = 3;
const MAX_LINE_BYTES: usize = 64 * 1024;
const BATCH_SIZE: usize = 32;
static WRITER: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy)]
struct Journal {
    directory: &'static str,
    file: &'static str,
    queue: &'static str,
    focus: &'static str,
}

const COMPLETION: Journal = Journal {
    directory: "events",
    file: "task-completions.jsonl",
    queue: "notice-log:completion:",
    focus: "notice-meta:log-completion",
};
const USAGE: Journal = Journal {
    directory: "telemetry",
    file: "usage-records.jsonl",
    queue: "notice-log:usage:",
    focus: "notice-meta:log-usage",
};

const SAMPLES: Journal = Journal {
    directory: "telemetry",
    file: "speed-samples.jsonl",
    queue: "speed-log:queue:",
    focus: "speed-log:focus",
};

pub(crate) fn enqueue_sample(tx: &mut Tx<'_>, sample_id: &str, record: &Value) -> Result<()> {
    tx.put(&format!("{}{sample_id}", SAMPLES.queue), record)
}

pub(crate) fn flush_samples(app: &App) -> Result<()> {
    static SAMPLE_WRITER: Mutex<()> = Mutex::new(());
    let _guard = SAMPLE_WRITER
        .lock()
        .map_err(|_| anyhow::anyhow!("SAMPLE_LOG_WORKER_FAILED"))?;
    SAMPLES.flush(app)
}

pub(super) fn enqueue(tx: &mut Tx<'_>, task_id: &str, completion: &Value) -> Result<()> {
    tx.put(&format!("{}{task_id}", COMPLETION.queue), completion)?;
    tx.put(&format!("{}{task_id}", USAGE.queue), &Value::Null)
}

pub(super) fn flush(app: &App) -> Result<()> {
    let _guard = WRITER
        .lock()
        .map_err(|_| anyhow::anyhow!("NOTICE_LOG_WORKER_FAILED"))?;
    let completion = COMPLETION.flush(app);
    let usage = USAGE.flush(app);
    completion.and(usage)
}

impl Journal {
    fn flush(self, app: &App) -> Result<()> {
        let (pending, recovering) = app.read(|tx| {
            if let Some(value) = tx.get(self.focus)? {
                let keys = match value {
                    Value::String(key) => vec![key],
                    Value::Array(_) => serde_json::from_value::<Vec<String>>(value)?,
                    _ => anyhow::bail!("NOTICE_LOG_FOCUS_INVALID"),
                };
                ensure!(
                    (1..=BATCH_SIZE).contains(&keys.len()),
                    "NOTICE_LOG_FOCUS_INVALID"
                );
                return Ok((keys, true));
            }
            Ok((
                tx.page(self.queue, self.queue, BATCH_SIZE)?
                    .into_iter()
                    .map(|(key, _)| key)
                    .collect(),
                false,
            ))
        })?;
        if pending.is_empty() {
            return Ok(());
        }
        let entries = app.write(|tx| {
            let mut entries = Vec::with_capacity(pending.len());
            for key in &pending {
                let task_id = key
                    .strip_prefix(self.queue)
                    .filter(|task_id| ident(task_id))
                    .context("NOTICE_LOG_INDEX_INVALID")?;
                let queued = tx.require(key)?;
                let entry = if self.queue == USAGE.queue {
                    tx.require(&format!("usage:{task_id}"))?
                } else {
                    queued
                };
                entries.push(entry);
            }
            if !recovering {
                tx.put(self.focus, &json!(pending))?;
            }
            Ok(entries)
        })?;
        let path = app.root().join(self.directory).join(self.file);
        append_batch(&path, &entries, LIMIT_BYTES)?;
        app.write(|tx| {
            for key in pending {
                tx.del(&key)?;
            }
            tx.del(self.focus)
        })?;
        if recovering {
            return self.flush(app);
        }
        Ok(())
    }
}

fn io<T>(result: io::Result<T>) -> Result<T> {
    result.map_err(|_| anyhow::anyhow!("NOTICE_LOG_IO_FAILED"))
}

fn metadata(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => anyhow::bail!("NOTICE_LOG_IO_FAILED"),
    }
}

fn checked_file(path: &Path) -> Result<bool> {
    let Some(metadata) = metadata(path)? else {
        return Ok(false);
    };
    ensure!(
        metadata.is_file() && !is_redirected(&metadata),
        "NOTICE_LOG_PATH_UNSAFE"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(metadata.nlink() == 1, "NOTICE_LOG_PATH_UNSAFE");
    }
    Ok(true)
}

fn open(path: &Path) -> Result<File> {
    checked_file(path)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    io(options.open(path))
}

fn numbered(path: &Path, generation: usize) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(format!(".{generation}"));
    PathBuf::from(name)
}

fn rotate(path: &Path) -> Result<()> {
    let present = (1..=ROTATED_FILES)
        .map(|generation| checked_file(&numbered(path, generation)))
        .collect::<Result<Vec<_>>>()?;
    if present[ROTATED_FILES - 1] {
        io(fs::remove_file(numbered(path, ROTATED_FILES)))?;
    }
    for generation in (1..ROTATED_FILES).rev() {
        if present[generation - 1] {
            io(fs::rename(
                numbered(path, generation),
                numbered(path, generation + 1),
            ))?;
        }
    }
    io(fs::rename(path, numbered(path, 1)))
}

fn tail(file: &mut File) -> Result<(u64, Option<String>)> {
    let length = io(file.metadata())?.len();
    let offset = length.saturating_sub(MAX_LINE_BYTES as u64 * 2);
    let mut bytes = vec![0; (length - offset) as usize];
    io(file.seek(SeekFrom::Start(offset)))?;
    io(file.read_exact(&mut bytes))?;
    let newline = bytes.iter().rposition(|byte| *byte == b'\n');
    let Some(newline) = newline else {
        ensure!(offset == 0, "NOTICE_LOG_TAIL_INVALID");
        if length != 0 {
            io(file.set_len(0))?;
        }
        return Ok((0, None));
    };
    let written = offset + newline as u64 + 1;
    if written < length {
        io(file.set_len(written))?;
    }
    let start = bytes[..newline]
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map_or(0, |position| position + 1);
    let last = serde_json::from_slice::<Value>(&bytes[start..newline]).ok();
    Ok((
        written,
        last.as_ref()
            .and_then(|value| value["event_id"].as_str())
            .map(str::to_owned),
    ))
}

#[cfg(test)]
fn append(path: &Path, entry: &Value, limit: u64) -> Result<()> {
    append_batch(path, std::slice::from_ref(entry), limit)
}

fn append_batch(path: &Path, entries: &[Value], limit: u64) -> Result<()> {
    let parent = path.parent().context("NOTICE_LOG_PATH_UNSAFE")?;
    let directory = metadata(parent)?.context("NOTICE_LOG_PATH_UNSAFE")?;
    ensure!(
        directory.is_dir() && !is_redirected(&directory),
        "NOTICE_LOG_PATH_UNSAFE"
    );
    let mut file = open(path)?;
    let (mut written, last) = tail(&mut file)?;
    let mut line = Vec::new();
    for entry in entries {
        let event_id = entry["event_id"]
            .as_str()
            .context("NOTICE_LOG_EVENT_INVALID")?;
        let start = line.len();
        serde_json::to_writer(&mut line, entry)?;
        line.push(b'\n');
        ensure!(
            line.len() - start <= MAX_LINE_BYTES && line.len() as u64 <= limit,
            "NOTICE_LOG_EVENT_TOO_LARGE"
        );
        if Some(event_id) == last.as_deref() {
            line.clear();
        }
    }
    if !line.is_empty() {
        if written.saturating_add(line.len() as u64) > limit {
            drop(file);
            rotate(path)?;
            file = open(path)?;
            written = 0;
        }
        io(file.seek(SeekFrom::Start(written)))?;
        io(file.write_all(&line))?;
    }
    io(file.sync_all())?;
    #[cfg(unix)]
    io(io(File::open(parent))?.sync_all())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repairs_an_interrupted_append_without_duplicating_the_existing_event() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("test.jsonl");
        let entry = json!({"event_id":"entry-1","status":"completed"});
        append(&path, &entry, LIMIT_BYTES)?;
        let completed = fs::read(&path)?;
        OpenOptions::new()
            .append(true)
            .open(&path)?
            .write_all(b"{\"event_id\":")?;
        append(&path, &entry, LIMIT_BYTES)?;
        assert_eq!(fs::read(&path)?, completed);
        append(&path, &json!({"event_id":"entry-2"}), LIMIT_BYTES)?;
        assert_eq!(fs::read_to_string(&path)?.lines().count(), 2);
        Ok(())
    }

    #[test]
    fn rotates_three_previous_files_and_caps_each_file_size() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("test.jsonl");
        for index in 0..8 {
            append(&path, &json!({"event_id": index.to_string()}), 24)?;
        }
        let names = [
            path.clone(),
            numbered(&path, 1),
            numbered(&path, 2),
            numbered(&path, 3),
        ];
        assert_eq!(fs::read_dir(directory.path())?.count(), names.len());
        for (index, name) in names.iter().enumerate() {
            assert!(fs::metadata(name)?.len() <= 24);
            let payload: Value = serde_json::from_str(&fs::read_to_string(name)?)?;
            assert_eq!(payload["event_id"], (7 - index).to_string());
        }
        Ok(())
    }

    #[test]
    fn pinned_batch_restart_skips_written_prefix_and_recovers_torn_tail() -> Result<()> {
        let (_directory, app) = crate::test_app()?;
        let path = app.root().join("events/task-completions.jsonl");
        let entries = [
            json!({"event_id":"one"}),
            json!({"event_id":"two"}),
            json!({"event_id":"three"}),
        ];
        app.write(|tx| {
            let mut keys = Vec::new();
            for (position, entry) in entries.iter().enumerate() {
                let key = format!("{}task_{position}", COMPLETION.queue);
                tx.put(&key, entry)?;
                keys.push(key);
            }
            tx.put(COMPLETION.focus, &json!(keys))
        })?;
        append_batch(&path, &entries[..2], LIMIT_BYTES)?;
        OpenOptions::new()
            .append(true)
            .open(&path)?
            .write_all(b"{\"even")?;
        COMPLETION.flush(&app)?;
        let recovered = fs::read_to_string(path)?
            .lines()
            .map(serde_json::from_str)
            .collect::<serde_json::Result<Vec<Value>>>()?;
        assert_eq!(recovered, entries);
        assert!(app.read(|tx| tx.scan(COMPLETION.queue))?.is_empty());
        Ok(())
    }

    #[test]
    fn pinned_append_recovers_first_even_if_newer_work_sorts_before_it() -> Result<()> {
        let (_directory, app) = crate::test_app()?;
        let path = app.root().join("events/task-completions.jsonl");
        let first = json!({"event_id":"event-z"});
        let second = json!({"event_id":"event-a"});
        let pinned = format!("{}task_z", COMPLETION.queue);
        app.write(|tx| {
            tx.put(&pinned, &first)?;
            tx.put(COMPLETION.focus, &json!(pinned))?;
            tx.put(&format!("{}task_a", COMPLETION.queue), &second)
        })?;
        append(&path, &first, LIMIT_BYTES)?;
        COMPLETION.flush(&app)?;
        let file = fs::read_to_string(path)?;
        assert_eq!(
            file.lines().collect::<Vec<_>>(),
            [first.to_string(), second.to_string()]
        );
        assert!(app.read(|tx| tx.scan(COMPLETION.queue))?.is_empty());
        Ok(())
    }
}
