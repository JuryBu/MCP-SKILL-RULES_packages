use super::paths::{self, Dir, IO_ERROR};
use super::storage;
use crate::App;
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::Sha256;
use std::fs::File;
use std::io::{Read, Write};

pub(super) const UNVERIFIED: &str =
    "WORKSPACE_RECOVERY_UNVERIFIED 无法证明中断写入的归属或内容，已保留原件";
const RECEIPT_BYTES: usize = 16 * 1024;

#[derive(Deserialize, Serialize)]
struct Envelope {
    payload: String,
    mac: String,
}

pub(super) struct Receipt<T> {
    pub(super) data: T,
    pub(super) proof: serde_json::Value,
}

fn signer(app: &App, name: &str, bytes: &[u8]) -> Result<Hmac<Sha256>> {
    let mut state = Hmac::<Sha256>::new_from_slice(app.key.as_ref())
        .map_err(|_| anyhow::anyhow!(UNVERIFIED))?;
    state.update(b"superswarm/workspace-recovery/v1\0");
    state.update(name.as_bytes());
    state.update(b"\0");
    state.update(bytes);
    Ok(state)
}

pub(super) fn encode<T: Serialize>(app: &App, name: &str, data: &T) -> Result<Vec<u8>> {
    let bytes = serde_json::to_vec(data).context(UNVERIFIED)?;
    let mac = signer(app, name, &bytes)?.finalize().into_bytes();
    let encoded = serde_json::to_vec(&Envelope {
        payload: STANDARD.encode(bytes),
        mac: hex::encode(mac),
    })
    .context(UNVERIFIED)?;
    ensure!(
        encoded.len() <= RECEIPT_BYTES,
        "WORKSPACE_RECOVERY_RECORD_TOO_LARGE"
    );
    Ok(encoded)
}

pub(super) fn load<T: DeserializeOwned>(
    app: &App,
    dir: &Dir,
    name: &str,
) -> Result<Option<Receipt<T>>> {
    let Some(mut file) = paths::file_open(dir, name, false, true)? else {
        return Ok(None);
    };
    let mut raw = Vec::new();
    (&mut file)
        .take((RECEIPT_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .context(IO_ERROR)?;
    ensure!(raw.len() <= RECEIPT_BYTES, "{UNVERIFIED}");
    let envelope: Envelope = serde_json::from_slice(&raw).context(UNVERIFIED)?;
    let bytes = STANDARD.decode(envelope.payload).context(UNVERIFIED)?;
    let signature = hex::decode(envelope.mac).context(UNVERIFIED)?;
    signer(app, name, &bytes)?
        .verify_slice(&signature)
        .map_err(|_| anyhow::anyhow!(UNVERIFIED))?;
    let data = serde_json::from_slice(&bytes).context(UNVERIFIED)?;
    Ok(Some(Receipt {
        data,
        proof: paths::file_proof(&file)?,
    }))
}

pub(super) fn save(
    dir: &Dir,
    name: &str,
    bytes: &[u8],
    previous: Option<&serde_json::Value>,
) -> Result<File> {
    let mut temporary = storage::temp(dir)?;
    temporary.as_file_mut().write_all(bytes).context(IO_ERROR)?;
    temporary.as_file().sync_all().context(IO_ERROR)?;
    let path = dir.path().join(name);
    let target = if let Some(previous) = previous {
        let current = paths::file_open(dir, name, true, true)?.context(UNVERIFIED)?;
        ensure!(&paths::file_proof(&current)? == previous, "{UNVERIFIED}");
        drop(current);
        temporary
            .persist(path)
            .map_err(|_| anyhow::anyhow!(IO_ERROR))?
    } else {
        temporary
            .persist_noclobber(path)
            .map_err(|_| anyhow::anyhow!(UNVERIFIED))?
    };
    dir.sync()?;
    Ok(target)
}
