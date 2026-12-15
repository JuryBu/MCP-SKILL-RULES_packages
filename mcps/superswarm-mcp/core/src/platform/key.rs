use super::crypto;
use anyhow::{Result, anyhow, bail, ensure};
use std::fs::{self, Metadata, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

#[cfg(unix)]
use std::fs::File;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
};

#[cfg(windows)]
const KEY_FILE: &str = "master.key.dpapi";
#[cfg(windows)]
const OTHER_KEY_FILE: &str = "master.key";
#[cfg(not(windows))]
const KEY_FILE: &str = "master.key";
#[cfg(not(windows))]
const OTHER_KEY_FILE: &str = "master.key.dpapi";
#[cfg(windows)]
const MAX_KEY_FILE_LEN: usize = 16 * 1024;
#[cfg(not(windows))]
const MAX_KEY_FILE_LEN: usize = 32;

fn metadata(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(Some(info)),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => bail!("SECRET_FILE_METADATA_FAILED"),
    }
}

fn indirect(info: &Metadata) -> bool {
    #[cfg(windows)]
    {
        info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        info.file_type().is_symlink()
    }
}

pub(super) fn present(path: &Path) -> Result<bool> {
    Ok(metadata(path)?.is_some())
}

fn checked_dir(root: &Path) -> Result<Option<PathBuf>> {
    let directory = root.join("secrets");
    let Some(info) = metadata(&directory)? else {
        return Ok(None);
    };
    ensure!(info.is_dir() && !indirect(&info), "SECRET_DIRECTORY_UNSAFE");
    #[cfg(unix)]
    ensure!(
        info.permissions().mode() & 0o022 == 0,
        "SECRET_DIRECTORY_PERMISSIONS"
    );
    Ok(Some(directory))
}

fn create_dir(root: &Path) -> Result<PathBuf> {
    if let Some(directory) = checked_dir(root)? {
        return Ok(directory);
    }
    fs::create_dir_all(root).map_err(|_| anyhow!("SECRET_DIRECTORY_CREATE_FAILED"))?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(false);
    #[cfg(unix)]
    builder.mode(0o700);
    match builder.create(root.join("secrets")) {
        Ok(()) => {}
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
        Err(_) => bail!("SECRET_DIRECTORY_CREATE_FAILED"),
    }
    checked_dir(root)?.ok_or_else(|| anyhow!("SECRET_DIRECTORY_CREATE_FAILED"))
}

fn check_file(info: &Metadata, limit: usize, private: bool) -> Result<()> {
    ensure!(info.is_file() && !indirect(info), "SECRET_FILE_UNSAFE");
    ensure!(info.len() <= limit as u64, "SECRET_FILE_TOO_LARGE");
    #[cfg(unix)]
    if private {
        ensure!(
            info.permissions().mode() & 0o7777 == 0o600,
            "MASTER_KEY_PERMISSIONS"
        );
    }
    #[cfg(not(unix))]
    let _ = private;
    Ok(())
}

pub(super) fn read(path: &Path, limit: usize, private: bool) -> Result<Option<Zeroizing<Vec<u8>>>> {
    let Some(info) = metadata(path)? else {
        return Ok(None);
    };
    check_file(&info, limit, private)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    let file = options
        .open(path)
        .map_err(|_| anyhow!("SECRET_FILE_OPEN_FAILED"))?;
    let opened_info = file
        .metadata()
        .map_err(|_| anyhow!("SECRET_FILE_METADATA_FAILED"))?;
    check_file(&opened_info, limit, private)?;
    let mut bytes = Zeroizing::new(Vec::with_capacity(limit + 1));
    file.take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| anyhow!("SECRET_FILE_READ_FAILED"))?;
    ensure!(bytes.len() <= limit, "SECRET_FILE_TOO_LARGE");
    Ok(Some(bytes))
}

pub(super) fn persist(path: &Path, bytes: &[u8]) -> Result<bool> {
    let parent = path
        .parent()
        .filter(|part| !part.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut provisional = tempfile::NamedTempFile::new_in(parent)
        .map_err(|_| anyhow!("SECRET_FILE_CREATE_FAILED"))?;
    #[cfg(unix)]
    provisional
        .as_file()
        .set_permissions(fs::Permissions::from_mode(0o600))
        .map_err(|_| anyhow!("SECRET_FILE_PERMISSIONS_FAILED"))?;
    provisional
        .write_all(bytes)
        .and_then(|()| provisional.as_file().sync_all())
        .map_err(|_| anyhow!("SECRET_FILE_WRITE_FAILED"))?;
    match provisional.persist_noclobber(path) {
        Ok(_) => {
            sync_dir(parent)?;
            Ok(true)
        }
        Err(err) if err.error.kind() == ErrorKind::AlreadyExists => Ok(false),
        Err(_) => bail!("SECRET_FILE_PUBLISH_FAILED"),
    }
}

#[cfg(unix)]
fn sync_dir(directory: &Path) -> Result<()> {
    File::open(directory)
        .and_then(|opened| opened.sync_all())
        .map_err(|_| anyhow!("SECRET_DIRECTORY_SYNC_FAILED"))
}

#[cfg(not(unix))]
fn sync_dir(_directory: &Path) -> Result<()> {
    Ok(())
}

pub(super) fn has_master(root: &Path) -> Result<bool> {
    match checked_dir(root)? {
        Some(directory) => present(&directory.join(KEY_FILE)),
        None => Ok(false),
    }
}

pub(super) fn load(root: &Path) -> Result<Option<Zeroizing<[u8; 32]>>> {
    let Some(directory) = checked_dir(root)? else {
        return Ok(None);
    };
    let Some(bytes) = read(&directory.join(KEY_FILE), MAX_KEY_FILE_LEN, true)? else {
        return Ok(None);
    };
    #[cfg(windows)]
    let key = super::dpapi::unprotect(&bytes)?;
    #[cfg(not(windows))]
    let key = {
        ensure!(bytes.len() == 32, "MASTER_KEY_INVALID");
        let mut key = Zeroizing::new([0; 32]);
        key.copy_from_slice(&bytes);
        key
    };
    Ok(Some(key))
}

pub(super) fn install(root: &Path, key: &[u8; 32]) -> Result<bool> {
    let directory = create_dir(root)?;
    let path = directory.join(KEY_FILE);
    #[cfg(windows)]
    let sealed = super::dpapi::protect(key)?;
    #[cfg(windows)]
    let written = persist(&path, &sealed)?;
    #[cfg(not(windows))]
    let written = persist(&path, key)?;
    if written {
        sync_dir(root)?;
    }
    Ok(written)
}

pub(super) fn init(root: &Path) -> Result<[u8; 32]> {
    if let Some(existing) = load(root)? {
        return Ok(*existing);
    }
    if present(&root.join("state/ledger.redb"))?
        || present(&root.join("secrets/runner-credentials.enc"))?
        || present(&root.join("secrets").join(OTHER_KEY_FILE))?
    {
        return load(root)?
            .map(|existing| *existing)
            .ok_or_else(|| anyhow!("MASTER_KEY_MISSING 请先导入原主密钥"));
    }
    let generated = Zeroizing::new(crypto::random::<32>()?);
    if install(root, &generated)? {
        return Ok(*generated);
    }
    load(root)?
        .map(|existing| *existing)
        .ok_or_else(|| anyhow!("MASTER_KEY_MISSING"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_first_init_and_reopen_use_the_same_key() -> Result<()> {
        let temporary = tempfile::tempdir()?;
        let root = temporary.path();
        std::thread::scope(|scope| -> Result<()> {
            let first = scope.spawn(|| init(root).map(Zeroizing::new));
            let second = Zeroizing::new(init(root)?);
            let first = first
                .join()
                .map_err(|_| anyhow!("TEST_INIT_THREAD_FAILED"))??;
            assert!(*first == *second);
            assert!(*first == init(root)?);
            Ok(())
        })?;
        let key_path = root.join("secrets").join(KEY_FILE);
        let info = fs::metadata(&key_path)?;
        #[cfg(unix)]
        assert_eq!(info.permissions().mode() & 0o7777, 0o600);
        #[cfg(windows)]
        assert!(info.len() > 32);
        fs::write(key_path, b"damaged key fixture")?;
        assert!(init(root).is_err());
        Ok(())
    }

    #[test]
    fn missing_key_is_not_regenerated_for_existing_state() -> Result<()> {
        let temporary = tempfile::tempdir()?;
        let root = temporary.path();
        fs::create_dir(root.join("state"))?;
        fs::write(root.join("state/ledger.redb"), b"ledger fixture")?;
        assert!(
            init(root)
                .err()
                .unwrap()
                .to_string()
                .starts_with("MASTER_KEY_MISSING")
        );
        assert!(!has_master(root)?);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_world_readable_key() -> Result<()> {
        let temporary = tempfile::tempdir()?;
        let root = temporary.path();
        let _master = Zeroizing::new(init(root)?);
        fs::set_permissions(
            root.join("secrets").join(KEY_FILE),
            fs::Permissions::from_mode(0o644),
        )?;
        assert_eq!(
            init(root).err().unwrap().to_string(),
            "MASTER_KEY_PERMISSIONS"
        );
        Ok(())
    }
}
