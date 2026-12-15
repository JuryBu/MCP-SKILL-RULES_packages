use super::paths::{self, Dir, IO_ERROR};
use super::storage;
use crate::{App, Tx, now, sha, text};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::fs::File;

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

pub(crate) fn cache_created(app: &App, name: &str, file: &File, bytes: &[u8]) -> Result<()> {
    ensure!(valid_name(name), "RESULT_CACHE_UNAVAILABLE");
    let dir = directory(app)?;
    let record = json!({"name":name,"parent":dir.proof()?,"proof":paths::file_proof(file)?,
        "sha256":sha(bytes),"size":bytes.len(),"created_at":now()});
    app.write(|tx| tx.put(&format!("workspace_cache:{name}"), &record))
}

pub(super) fn expire(app: &App, tx: &mut Tx<'_>) -> Result<()> {
    let lifetime = app.config["workspace_ttl_hours"]
        .as_u64()
        .unwrap_or(168)
        .saturating_mul(3600000);
    let dir = directory(app)?;
    let proof = dir.proof()?;
    let timestamp = now();
    let mut cursor = "workspace_cache:".to_owned();
    loop {
        let rows = tx.page("workspace_cache:", &cursor, 32)?;
        if rows.is_empty() {
            break;
        }
        for (key, record) in rows {
            cursor = key.clone();
            if record["created_at"]
                .as_u64()
                .is_none_or(|at| at.saturating_add(lifetime) > timestamp)
            {
                continue;
            }
            let name = text(&record, "name")?;
            if !valid_name(name)
                || key != format!("workspace_cache:{name}")
                || record["parent"] != proof
            {
                continue;
            }
            let mut file = match paths::file_open(&dir, name, false, true) {
                Ok(Some(file)) => file,
                Ok(None) => {
                    tx.del(&key)?;
                    continue;
                }
                Err(_) => continue,
            };
            if paths::file_proof(&file)? != record["proof"]
                || file.metadata()?.len() != record["size"].as_u64().unwrap_or(u64::MAX)
            {
                continue;
            }
            let Ok((_, digest)) = storage::digest(&mut file, storage::FILE_BYTES, None) else {
                continue;
            };
            if record["sha256"] != digest {
                continue;
            }
            drop(file);
            if paths::remove_owned(&dir, name, &record["proof"]).is_ok() {
                tx.del(&key)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    #[test]
    fn expire_only_unchanged_owned_cache_files() -> Result<()> {
        let root = tempfile::tempdir()?;
        let app = App::open(root.path(), json!({"workspace_ttl_hours":0}))?;
        let folder = root.path().join("events");
        for name in ["reply_test.json", "result_test.txt", "result_changed.txt"] {
            let mut file = File::create_new(folder.join(name))?;
            file.write_all(b"data")?;
            cache_created(&app, name, &file, b"data")?;
        }
        fs::write(folder.join("result_changed.txt"), b"edit")?;
        fs::write(folder.join("reply_unknown.json"), b"kept")?;
        crate::workspace::sweep(&app)?;
        assert!(!folder.join("reply_test.json").exists());
        assert!(!folder.join("result_test.txt").exists());
        assert_eq!(fs::read(folder.join("result_changed.txt"))?, b"edit");
        assert_eq!(fs::read(folder.join("reply_unknown.json"))?, b"kept");
        Ok(())
    }
}
