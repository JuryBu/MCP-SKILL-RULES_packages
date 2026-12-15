mod crypto;
#[cfg(windows)]
mod dpapi;
#[cfg(windows)]
mod job;
mod key;

use crate::App;
use anyhow::{Result, anyhow, bail, ensure};
use std::io::{self, IsTerminal, Read};
use std::path::Path;
use zeroize::Zeroizing;

const MAX_PASSPHRASE: usize = 4096;

pub fn init(root: &Path) -> Result<[u8; 32]> {
    key::init(root)
}

pub fn seal(app: &App, bytes: &[u8]) -> Result<String> {
    crypto::seal(app.key.as_ref(), bytes)
}

pub fn open_secret(app: &App, blob: &str) -> Result<Vec<u8>> {
    crypto::open(app.key.as_ref(), blob)
}

pub fn read_control_key(root: &Path, blob: &str) -> Result<String> {
    let master = key::load(root)?.ok_or_else(|| anyhow!("MASTER_KEY_MISSING"))?;
    match String::from_utf8(crypto::open(&master, blob)?) {
        Ok(value) if !value.is_empty() => Ok(value),
        Ok(_) => bail!("CONTROL_KEY_INVALID"),
        Err(error) => {
            let _invalid = Zeroizing::new(error.into_bytes());
            bail!("CONTROL_KEY_INVALID");
        }
    }
}

pub fn cli(root: &Path, args: &[String]) -> Result<i32> {
    let Some((command, tail)) = args.split_first() else {
        bail!("PLATFORM_COMMAND_REQUIRED");
    };
    match command.as_str() {
        "run-in-job" => {
            let [separator, program, rest @ ..] = tail else {
                bail!("RUN_IN_JOB_USAGE");
            };
            ensure!(separator == "--" && !program.is_empty(), "RUN_IN_JOB_USAGE");
            run_in_job(program, rest)
        }
        "secret-export" => {
            let destination = bundle_path(tail)?;
            ensure!(!key::present(destination)?, "SECRET_BUNDLE_EXISTS");
            let master = key::load(root)?.ok_or_else(|| anyhow!("MASTER_KEY_MISSING"))?;
            let passphrase = stdin_passphrase()?;
            let bundle = crypto::export(&master, &passphrase)?;
            ensure!(key::persist(destination, &bundle)?, "SECRET_BUNDLE_EXISTS");
            Ok(0)
        }
        "secret-import" => {
            let source = bundle_path(tail)?;
            ensure!(!key::has_master(root)?, "MASTER_KEY_EXISTS");
            let bundle = key::read(source, crypto::BUNDLE_LEN, false)?
                .ok_or_else(|| anyhow!("SECRET_BUNDLE_MISSING"))?;
            crypto::validate_bundle(&bundle)?;
            let passphrase = stdin_passphrase()?;
            let master = crypto::import(&bundle, &passphrase)?;
            ensure!(key::install(root, &master)?, "MASTER_KEY_EXISTS");
            Ok(0)
        }
        _ => bail!("PLATFORM_COMMAND_UNKNOWN"),
    }
}

fn bundle_path(args: &[String]) -> Result<&Path> {
    let [file] = args else {
        bail!("SECRET_BUNDLE_USAGE 请只指定一个封装文件路径，口令从标准输入读取");
    };
    ensure!(
        !file.is_empty() && !file.starts_with("--"),
        "SECRET_BUNDLE_USAGE"
    );
    Ok(Path::new(file))
}

fn stdin_passphrase() -> Result<Zeroizing<Vec<u8>>> {
    let stdin = io::stdin();
    ensure!(
        !stdin.is_terminal(),
        "SECRET_PASSPHRASE_STDIN_REQUIRED 请从关闭回显的安全来源通过标准输入提供口令"
    );
    read_passphrase(stdin.lock())
}

fn read_passphrase(reader: impl Read) -> Result<Zeroizing<Vec<u8>>> {
    let mut passphrase = Zeroizing::new(Vec::with_capacity(MAX_PASSPHRASE + 3));
    reader
        .take((MAX_PASSPHRASE + 3) as u64)
        .read_to_end(&mut passphrase)
        .map_err(|_| anyhow!("SECRET_PASSPHRASE_READ_FAILED"))?;
    if passphrase.last() == Some(&b'\n') {
        passphrase.pop();
        if passphrase.last() == Some(&b'\r') {
            passphrase.pop();
        }
    }
    ensure!(
        (16..=MAX_PASSPHRASE).contains(&passphrase.len())
            && !passphrase
                .iter()
                .any(|&byte| matches!(byte, 0 | b'\r' | b'\n')),
        "SECRET_PASSPHRASE_INVALID 请输入一行至少十六字节的口令"
    );
    Ok(passphrase)
}

#[cfg(windows)]
fn run_in_job(program: &str, args: &[String]) -> Result<i32> {
    job::run(program, args)
}

#[cfg(not(windows))]
fn run_in_job(_program: &str, _args: &[String]) -> Result<i32> {
    bail!("RUN_IN_JOB_UNSUPPORTED")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_key_reads_without_creating_state() -> Result<()> {
        let temporary = tempfile::tempdir()?;
        let root = temporary.path();
        assert_eq!(
            read_control_key(root, "unused").err().unwrap().to_string(),
            "MASTER_KEY_MISSING"
        );
        assert!(!root.join("secrets").exists());
        let master = Zeroizing::new(init(root)?);
        let blob = crypto::seal(&master, b"synthetic control key")?;
        assert!(read_control_key(root, &blob)? == "synthetic control key");
        let non_utf8 = crypto::seal(&master, &[0xff])?;
        assert!(read_control_key(root, &non_utf8).is_err());
        assert!(!root.join("state").exists());
        Ok(())
    }

    #[test]
    fn control_key_opens_a_sealed_value_while_the_app_holds_the_ledger() -> Result<()> {
        let (_temporary, app) = crate::test_app()?;
        let blob = seal(&app, b"synthetic control key")?;
        assert!(read_control_key(app.root(), &blob)? == "synthetic control key");
        Ok(())
    }

    #[test]
    fn accepts_one_passphrase_line_without_trimming_spaces() -> Result<()> {
        let example = b"  portable fixture  ";
        let mut input = example.to_vec();
        input.extend_from_slice(b"\r\n");
        assert!(read_passphrase(input.as_slice())?.as_slice() == example);
        assert!(read_passphrase(b"short\n".as_slice()).is_err());
        input.extend_from_slice(b"second line\n");
        assert!(read_passphrase(input.as_slice()).is_err());
        Ok(())
    }

    #[test]
    fn rejects_job_shell_form_and_extra_migration_arguments() -> Result<()> {
        let root = tempfile::tempdir()?;
        let args = ["run-in-job", "command"].map(str::to_owned);
        assert_eq!(
            cli(root.path(), &args).unwrap_err().to_string(),
            "RUN_IN_JOB_USAGE"
        );
        let args = ["secret-export", "bundle", "--passphrase"].map(str::to_owned);
        assert!(cli(root.path(), &args).is_err());
        assert!(!root.path().join("secrets").exists());
        Ok(())
    }
}
