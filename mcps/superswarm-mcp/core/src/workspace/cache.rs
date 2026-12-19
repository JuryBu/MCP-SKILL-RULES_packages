use super::paths::{self, Dir, IO_ERROR};
use super::storage;
use crate::{App, now, sha};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::fs::File;
use std::io;
use std::time::SystemTime;

const CACHE_PREFIX: &str = "workspace_cache:";
const TIME_PREFIX: &str = "workspace_cache_time_v1:";
const PAGE_SIZE: usize = 32;

fn cache_key(name: &str) -> String {
    format!("{CACHE_PREFIX}{name}")
}

fn time_key(created_at: u64, name: &str) -> String {
    format!("{TIME_PREFIX}{created_at:020}:{name}")
}

fn time_entry(key: &str) -> Option<(u64, &str)> {
    let (stamp, name) = key.strip_prefix(TIME_PREFIX)?.split_once(':')?;
    if stamp.len() != 20 || !stamp.bytes().all(|byte| byte.is_ascii_digit()) || name.is_empty() {
        return None;
    }
    Some((stamp.parse().ok()?, name))
}

fn directory(app: &App) -> Result<Dir> {
    Dir::absolute(app.root())?
        .child("events", false)?
        .context(IO_ERROR)
}

fn valid_name(name: &str) -> bool {
    (name.starts_with("result_") && name.ends_with(".txt")
        || name.starts_with("reply_") && name.ends_with(".json"))
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

fn lifetime(app: &App) -> u64 {
    app.config["workspace_ttl_hours"]
        .as_u64()
        .unwrap_or(168)
        .saturating_mul(3_600_000)
}

pub(crate) fn cache_created(app: &App, name: &str, file: &File, bytes: &[u8]) -> Result<()> {
    ensure!(valid_name(name), "RESULT_CACHE_UNAVAILABLE");
    let dir = directory(app)?;
    let created_at = now();
    let record = json!({"name":name,"parent":dir.proof()?,"proof":paths::file_proof(file)?,
        "sha256":sha(bytes),"size":bytes.len(),"created_at":created_at});
    let key = cache_key(name);
    app.write(|tx| {
        if let Some(previous) = tx.get(&key)?
            && let Some(previous_at) = previous["created_at"].as_u64()
            && previous_at != created_at
        {
            tx.del(&time_key(previous_at, name))?;
        }
        tx.put(&key, &record)?;
        tx.put(&time_key(created_at, name), &Value::Null)
    })
}

pub(super) fn prepare(app: &App) -> Result<()> {
    let mut cursor = CACHE_PREFIX.to_owned();
    loop {
        let missing = app.read(|tx| {
            let rows = tx.page(CACHE_PREFIX, &cursor, PAGE_SIZE)?;
            let mut missing = Vec::new();
            for (key, record) in &rows {
                if let Some(created_at) = record["created_at"].as_u64() {
                    let index = time_key(created_at, &key[CACHE_PREFIX.len()..]);
                    if tx.get(&index)?.is_none() {
                        missing.push((key.clone(), created_at, index));
                    }
                }
            }
            Ok(rows.into_iter().last().map(|(key, _)| (key, missing)))
        })?;
        let Some((last, missing)) = missing else {
            return Ok(());
        };
        cursor = last;
        if !missing.is_empty() {
            app.write(|tx| {
                for (key, created_at, index) in &missing {
                    if tx
                        .get(key)?
                        .is_some_and(|record| record["created_at"].as_u64() == Some(*created_at))
                        && tx.get(index)?.is_none()
                    {
                        tx.put(index, &Value::Null)?;
                    }
                }
                Ok(())
            })?;
        }
    }
}

struct Candidate {
    index: String,
    record: Option<Value>,
}

fn due_page(app: &App, cursor: &str, lifetime: u64, timestamp: u64) -> Result<Vec<Candidate>> {
    let is_future = |created_at: u64| created_at.saturating_add(lifetime) > timestamp;
    app.read(|tx| {
        let first = tx.page(TIME_PREFIX, cursor, 1)?;
        if first.first().is_none_or(|(index, _)| {
            time_entry(index).is_some_and(|(created_at, _)| is_future(created_at))
        }) {
            return Ok(Vec::new());
        }
        let mut candidates = Vec::new();
        for (index, _) in tx.page(TIME_PREFIX, cursor, PAGE_SIZE)? {
            let record = if let Some((created_at, name)) = time_entry(&index) {
                if is_future(created_at) {
                    break;
                }
                tx.get(&cache_key(name))?
                    .filter(|record| record["created_at"].as_u64() == Some(created_at))
            } else {
                None
            };
            candidates.push(Candidate { index, record });
        }
        Ok(candidates)
    })
}

#[derive(PartialEq, Eq)]
struct FileStamp {
    size: u64,
    modified: SystemTime,
    #[cfg(unix)]
    changed: (i64, i64),
}

impl FileStamp {
    fn read(file: &File) -> io::Result<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        let metadata = file.metadata()?;
        Ok(Self {
            size: metadata.len(),
            modified: metadata.modified()?,
            #[cfg(unix)]
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        })
    }
}

struct Verified {
    file: File,
    stamp: FileStamp,
}

fn open_candidate(dir: &Dir, name: &str) -> Result<Option<File>> {
    match paths::file_open(dir, name, true, true) {
        Err(error)
            if error.to_string().starts_with("WORKSPACE_OUT_OF_BOUNDS")
                || error
                    .downcast_ref::<io::Error>()
                    .is_some_and(|cause| cause.kind() == io::ErrorKind::NotFound) =>
        {
            Ok(None)
        }
        result => result,
    }
}

fn inspect(dir: &Dir, name: &str, record: &Value) -> Result<Option<Verified>> {
    if dir.proof()? != record["parent"] {
        return Ok(None);
    }
    let Some(size) = record["size"]
        .as_u64()
        .filter(|size| *size <= storage::FILE_BYTES)
    else {
        return Ok(None);
    };
    let Some(mut file) = open_candidate(dir, name)? else {
        return Ok(None);
    };
    let stamp = FileStamp::read(&file)?;
    if stamp.size != size || paths::file_proof(&file)? != record["proof"] {
        return Ok(None);
    }
    let (read, digest) = storage::digest(&mut file, storage::FILE_BYTES, None)?;
    if read != size || record["sha256"] != digest || stamp != FileStamp::read(&file)? {
        return Ok(None);
    }
    Ok(Some(Verified { file, stamp }))
}

fn remove_verified(dir: &Dir, name: &str, record: &Value, verified: &Verified) -> Result<()> {
    if dir.proof()? == record["parent"]
        && let Some(current) = open_candidate(dir, name)?
        && paths::file_proof(&current)? == record["proof"]
        && FileStamp::read(&current)? == verified.stamp
        && FileStamp::read(&verified.file)? == verified.stamp
    {
        paths::remove_owned(dir, name, &record["proof"])?;
    }
    Ok(())
}

fn retire(app: &App, candidate: &Candidate, verified: Option<(&Dir, &Verified)>) -> Result<()> {
    app.write(|tx| {
        if tx.get(&candidate.index)?.is_none() {
            return Ok(());
        }
        if let Some((created_at, name)) = time_entry(&candidate.index) {
            let key = cache_key(name);
            if let Some(record) = tx
                .get(&key)?
                .filter(|record| record["created_at"].as_u64() == Some(created_at))
            {
                if candidate.record.as_ref() != Some(&record)
                    || created_at.saturating_add(lifetime(app)) > now()
                {
                    return Ok(());
                }
                if let Some((dir, verified)) = verified
                    && remove_verified(dir, name, &record, verified).is_err()
                {
                    return Ok(());
                }
                tx.del(&key)?;
            }
        }
        tx.del(&candidate.index)
    })
}

pub(super) fn sweep(app: &App) -> Result<()> {
    sweep_at(app, now())
}

fn sweep_at(app: &App, timestamp: u64) -> Result<()> {
    let lifetime = lifetime(app);
    let mut cursor = TIME_PREFIX.to_owned();
    let mut dir = None;
    loop {
        let candidates = due_page(app, &cursor, lifetime, timestamp)?;
        if candidates.is_empty() {
            return Ok(());
        }
        for candidate in candidates {
            cursor.clone_from(&candidate.index);
            let verified = if let (Some((_, name)), Some(record)) =
                (time_entry(&candidate.index), candidate.record.as_ref())
                && valid_name(name)
                && record["name"] == name
            {
                if dir.is_none() {
                    dir = Some(directory(app)?);
                }
                let dir = dir.as_ref().context(IO_ERROR)?;
                let Ok(verified) = inspect(dir, name, record) else {
                    continue;
                };
                verified.map(|file| (dir, file))
            } else {
                None
            };
            retire(
                app,
                &candidate,
                verified.as_ref().map(|(dir, file)| (*dir, file)),
            )?;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    fn create(app: &App, name: &str) -> Result<()> {
        let mut file = File::create_new(app.root().join("events").join(name))?;
        file.write_all(b"data")?;
        cache_created(app, name, &file, b"data")
    }

    fn legacy_create(app: &App, name: &str, created_at: u64, bytes: &[u8]) -> Result<Value> {
        let dir = directory(app)?;
        let mut file = File::create_new(dir.path().join(name))?;
        file.write_all(bytes)?;
        let record = json!({"name":name,"parent":dir.proof()?,"proof":paths::file_proof(&file)?,
            "sha256":sha(bytes),"size":bytes.len(),"created_at":created_at});
        app.write(|tx| tx.put(&cache_key(name), &record))?;
        Ok(record)
    }

    #[test]
    fn sweep_only_unchanged_owned_cache_files() -> Result<()> {
        let root = tempfile::tempdir()?;
        let app = App::open(root.path(), json!({"workspace_ttl_hours":0}))?;
        let folder = root.path().join("events");
        for name in [
            "reply_test.json",
            "result_test.txt",
            "result_changed.txt",
            "result_missing.txt",
            "result_linked.txt",
        ] {
            create(&app, name)?;
        }
        fs::write(folder.join("result_changed.txt"), b"edit")?;
        fs::remove_file(folder.join("result_missing.txt"))?;
        fs::hard_link(folder.join("result_linked.txt"), folder.join("alias.txt"))?;
        fs::write(folder.join("reply_unknown.json"), b"kept")?;
        sweep(&app)?;
        assert!(!folder.join("reply_test.json").exists());
        assert!(!folder.join("result_test.txt").exists());
        assert_eq!(fs::read(folder.join("result_changed.txt"))?, b"edit");
        assert_eq!(fs::read(folder.join("result_linked.txt"))?, b"data");
        assert_eq!(fs::read(folder.join("alias.txt"))?, b"data");
        assert_eq!(fs::read(folder.join("reply_unknown.json"))?, b"kept");
        app.read(|tx| {
            assert!(tx.scan(CACHE_PREFIX)?.is_empty());
            assert!(tx.scan(TIME_PREFIX)?.is_empty());
            Ok(())
        })
    }

    #[test]
    fn newer_legacy_row_is_indexed_after_rollback() -> Result<()> {
        let root = tempfile::tempdir()?;
        let config = json!({"workspace_ttl_hours":0});
        let name = "result_legacy.txt";
        let key = cache_key(name);
        let app = App::open(root.path(), config.clone())?;
        let legacy = legacy_create(&app, name, 10, b"old")?;
        assert!(app.read(|tx| tx.get(&time_key(10, name)))?.is_none());
        drop(app);

        let app = App::open(root.path(), config.clone())?;
        prepare(&app)?;
        assert_eq!(app.read(|tx| tx.get(&key))?, Some(legacy.clone()));
        assert_eq!(
            app.read(|tx| tx.get(&time_key(10, name)))?,
            Some(Value::Null)
        );
        paths::remove_owned(&directory(&app)?, name, &legacy["proof"])?;
        app.write(|tx| tx.del(&key))?;
        let replacement = legacy_create(&app, name, 20, b"new")?;
        assert!(app.read(|tx| tx.get(&time_key(20, name)))?.is_none());
        drop(app);

        let app = App::open(root.path(), config)?;
        prepare(&app)?;
        sweep_at(&app, 10)?;
        assert!(app.read(|tx| tx.get(&time_key(10, name)))?.is_none());
        assert_eq!(
            app.read(|tx| tx.get(&time_key(20, name)))?,
            Some(Value::Null)
        );
        assert_eq!(app.read(|tx| tx.get(&key))?, Some(replacement));
        let path = root.path().join("events").join(name);
        assert_eq!(fs::read(&path)?, b"new");
        sweep_at(&app, 20)?;
        assert!(!path.exists());
        assert!(app.read(|tx| tx.get(&key))?.is_none());
        Ok(())
    }

    #[test]
    fn due_pages_stop_at_the_current_ttl_boundary() -> Result<()> {
        let root = tempfile::tempdir()?;
        let app = App::open(root.path(), json!({"workspace_ttl_hours":1}))?;
        let future = "result_future.txt";
        let primary = legacy_create(&app, future, 9, b"future")?;
        app.write(|tx| {
            for position in 0..=PAGE_SIZE {
                tx.put(
                    &time_key(8, &format!("result_{position}.txt")),
                    &Value::Null,
                )?;
            }
            Ok(())
        })?;
        prepare(&app)?;
        fs::rename(root.path().join("events"), root.path().join("held_events"))?;
        sweep_at(&app, 3_600_007)?;
        assert_eq!(app.read(|tx| tx.scan(TIME_PREFIX))?.len(), PAGE_SIZE + 2);
        sweep_at(&app, 3_600_008)?;
        assert_eq!(
            app.read(|tx| tx.scan(TIME_PREFIX))?,
            vec![(time_key(9, future), Value::Null)]
        );
        assert_eq!(app.read(|tx| tx.get(&cache_key(future)))?, Some(primary));
        Ok(())
    }

    #[test]
    fn retire_preserves_updated_ledger_row_at_the_same_timestamp() -> Result<()> {
        let root = tempfile::tempdir()?;
        let app = App::open(root.path(), json!({}))?;
        let name = "result_updated.txt";
        let key = cache_key(name);
        let original = legacy_create(&app, name, 10, b"data")?;
        prepare(&app)?;
        let candidates = due_page(&app, TIME_PREFIX, 0, 10)?;
        let candidate = &candidates[0];
        let dir = directory(&app)?;
        let verified = inspect(&dir, name, &original)?.unwrap();
        let mut replacement = original;
        replacement["sha256"] = json!(sha(b"updated"));
        app.write(|tx| tx.put(&key, &replacement))?;
        retire(&app, candidate, Some((&dir, &verified)))?;
        assert_eq!(fs::read(dir.path().join(name))?, b"data");
        assert_eq!(app.read(|tx| tx.get(&key))?, Some(replacement));
        assert_eq!(app.read(|tx| tx.get(&candidate.index))?, Some(Value::Null));
        Ok(())
    }

    #[test]
    fn retire_keeps_replacement_file_if_path_changes_after_hashing() -> Result<()> {
        let root = tempfile::tempdir()?;
        let app = App::open(root.path(), json!({}))?;
        let name = "result_replaced.txt";
        let record = legacy_create(&app, name, 10, b"data")?;
        prepare(&app)?;
        let candidates = due_page(&app, TIME_PREFIX, 0, 10)?;
        let candidate = &candidates[0];
        let dir = directory(&app)?;
        let verified = inspect(&dir, name, &record)?.unwrap();
        let path = dir.path().join(name);
        let backup = dir.path().join("original.txt");
        fs::rename(&path, &backup)?;
        fs::write(&path, b"data")?;
        retire(&app, candidate, Some((&dir, &verified)))?;
        assert_eq!(fs::read(&path)?, b"data");
        assert_eq!(fs::read(&backup)?, b"data");
        assert!(app.read(|tx| tx.get(&cache_key(name)))?.is_none());
        assert!(app.read(|tx| tx.get(&candidate.index))?.is_none());
        Ok(())
    }
}
