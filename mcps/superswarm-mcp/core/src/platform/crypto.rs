use anyhow::{Result, anyhow, ensure};
use argon2::{Algorithm, Argon2, Block, Params, Version};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chacha20poly1305::{KeyInit, XChaCha20Poly1305, aead::AeadInPlace};
use rand::{RngCore, rngs::OsRng};
use zeroize::{Zeroize, Zeroizing};

const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;
const SALT_LEN: usize = 16;
const SEALED_PREFIX: &str = "v1.";
const SEALED_AAD: &[u8] = b"superswarm/secret/v1";
const BUNDLE_MAGIC: &[u8] = b"SWARMKEY\x01";
const BUNDLE_HEADER_LEN: usize = BUNDLE_MAGIC.len() + SALT_LEN;
pub(super) const BUNDLE_LEN: usize = BUNDLE_HEADER_LEN + NONCE_LEN + 32 + TAG_LEN;
const MAX_SECRET_LEN: usize = 1024 * 1024;

pub(super) fn random<const SIZE: usize>() -> Result<[u8; SIZE]> {
    let mut output = Zeroizing::new([0; SIZE]);
    OsRng
        .try_fill_bytes(output.as_mut())
        .map_err(|_| anyhow!("SECRET_RANDOM_FAILED"))?;
    Ok(*output)
}

fn encrypt(key: &[u8; 32], aad: &[u8], bytes: &[u8]) -> Result<Vec<u8>> {
    let nonce = random::<NONCE_LEN>()?;
    let mut output = Zeroizing::new(Vec::with_capacity(NONCE_LEN + bytes.len() + TAG_LEN));
    output.extend_from_slice(&nonce);
    output.extend_from_slice(bytes);
    let tag = XChaCha20Poly1305::new(key.into())
        .encrypt_in_place_detached((&nonce).into(), aad, &mut output[NONCE_LEN..])
        .map_err(|_| anyhow!("SECRET_SEAL_FAILED"))?;
    output.extend_from_slice(&tag);
    Ok(std::mem::take(&mut *output))
}

fn decrypt(key: &[u8; 32], aad: &[u8], raw: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    ensure!(raw.len() >= NONCE_LEN + TAG_LEN, "SECRET_BLOB_INVALID");
    let nonce: &[u8; NONCE_LEN] = raw[..NONCE_LEN]
        .try_into()
        .map_err(|_| anyhow!("SECRET_BLOB_INVALID"))?;
    let tag_start = raw.len() - TAG_LEN;
    let tag: &[u8; TAG_LEN] = raw[tag_start..]
        .try_into()
        .map_err(|_| anyhow!("SECRET_BLOB_INVALID"))?;
    let mut plaintext = Zeroizing::new(raw[NONCE_LEN..tag_start].to_vec());
    XChaCha20Poly1305::new(key.into())
        .decrypt_in_place_detached(nonce.into(), aad, plaintext.as_mut_slice(), tag.into())
        .map_err(|_| anyhow!("SECRET_AUTH_FAILED"))?;
    Ok(plaintext)
}

pub(super) fn seal(key: &[u8; 32], bytes: &[u8]) -> Result<String> {
    ensure!(bytes.len() <= MAX_SECRET_LEN, "SECRET_TOO_LARGE");
    let encrypted = encrypt(key, SEALED_AAD, bytes)?;
    Ok(format!(
        "{SEALED_PREFIX}{}",
        URL_SAFE_NO_PAD.encode(encrypted)
    ))
}

pub(super) fn open(key: &[u8; 32], blob: &str) -> Result<Vec<u8>> {
    let encoded = blob
        .strip_prefix(SEALED_PREFIX)
        .ok_or_else(|| anyhow!("SECRET_BLOB_INVALID"))?;
    let max_encoded_len = ((MAX_SECRET_LEN + NONCE_LEN + TAG_LEN) * 4).div_ceil(3);
    ensure!(encoded.len() <= max_encoded_len, "SECRET_TOO_LARGE");
    let raw = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| anyhow!("SECRET_BLOB_INVALID"))?;
    ensure!(
        raw.len() <= MAX_SECRET_LEN + NONCE_LEN + TAG_LEN,
        "SECRET_TOO_LARGE"
    );
    let mut plaintext = decrypt(key, SEALED_AAD, &raw)?;
    Ok(std::mem::take(&mut *plaintext))
}

fn derive(passphrase: &[u8], salt: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
    let params =
        Params::new(64 * 1024, 3, 4, Some(32)).map_err(|_| anyhow!("SECRET_BUNDLE_KDF_FAILED"))?;
    let mut blocks = Vec::new();
    blocks
        .try_reserve_exact(params.block_count())
        .map_err(|_| anyhow!("SECRET_BUNDLE_KDF_MEMORY_FAILED"))?;
    blocks.resize_with(params.block_count(), Block::default);
    let mut derived = Zeroizing::new([0; 32]);
    let result = Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into_with_memory(passphrase, salt, derived.as_mut(), blocks.as_mut_slice());
    for block in &mut blocks {
        block.as_mut().zeroize();
    }
    result.map_err(|_| anyhow!("SECRET_BUNDLE_KDF_FAILED"))?;
    Ok(derived)
}

pub(super) fn export(master: &[u8; 32], passphrase: &[u8]) -> Result<Vec<u8>> {
    let salt = random::<SALT_LEN>()?;
    let derived = derive(passphrase, &salt)?;
    let mut bundle = Vec::with_capacity(BUNDLE_LEN);
    bundle.extend_from_slice(BUNDLE_MAGIC);
    bundle.extend_from_slice(&salt);
    let encrypted = encrypt(&derived, &bundle, master)?;
    bundle.extend_from_slice(&encrypted);
    Ok(bundle)
}

pub(super) fn validate_bundle(bundle: &[u8]) -> Result<()> {
    ensure!(
        bundle.len() == BUNDLE_LEN && bundle.starts_with(BUNDLE_MAGIC),
        "SECRET_BUNDLE_INVALID"
    );
    Ok(())
}

pub(super) fn import(bundle: &[u8], passphrase: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
    validate_bundle(bundle)?;
    let (header, encrypted) = bundle.split_at(BUNDLE_HEADER_LEN);
    let derived = derive(passphrase, &header[BUNDLE_MAGIC.len()..])?;
    let plain =
        decrypt(&derived, header, encrypted).map_err(|_| anyhow!("SECRET_BUNDLE_AUTH_FAILED"))?;
    let mut master = Zeroizing::new([0; 32]);
    master.copy_from_slice(&plain);
    Ok(master)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::key;

    #[test]
    fn sealed_values_are_randomized_and_authenticated() -> Result<()> {
        let master = Zeroizing::new(random::<32>()?);
        let plaintext = b"synthetic sealed value";
        let first = seal(&master, plaintext)?;
        assert!(first != seal(&master, plaintext)?);
        assert!(open(&master, &first)? == plaintext);
        let mut raw = URL_SAFE_NO_PAD.decode(first.strip_prefix(SEALED_PREFIX).unwrap())?;
        raw[NONCE_LEN] ^= 1;
        let modified = format!("{SEALED_PREFIX}{}", URL_SAFE_NO_PAD.encode(raw));
        assert_eq!(
            open(&master, &modified).unwrap_err().to_string(),
            "SECRET_AUTH_FAILED"
        );
        assert!(open(&master, "v2.invalid").is_err());
        assert!(open(&master, "v1.AA").is_err());
        Ok(())
    }

    #[test]
    fn migration_authenticates_and_reseals_without_replacing_a_key() -> Result<()> {
        let source = tempfile::tempdir()?;
        let target = tempfile::tempdir()?;
        let master = Zeroizing::new(key::init(source.path())?);
        let passphrase = b"test fixture: migration";
        let bundle = export(&master, passphrase)?;
        assert_eq!(bundle.len(), BUNDLE_LEN);
        assert!(validate_bundle(&bundle[..bundle.len() - 1]).is_err());
        assert_eq!(
            import(&bundle, b"test fixture: different")
                .err()
                .unwrap()
                .to_string(),
            "SECRET_BUNDLE_AUTH_FAILED"
        );
        let migrated = import(&bundle, passphrase)?;
        assert!(key::install(target.path(), &migrated)?);
        assert!(!key::install(
            target.path(),
            &Zeroizing::new(random::<32>()?)
        )?);
        let saved = Zeroizing::new(key::init(target.path())?);
        assert!(*saved == *master);
        Ok(())
    }
}
