use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use der::asn1::Ia5String;
use der::pem::LineEnding;
use der::{Encode, EncodePem};
use p256::ecdsa::{DerSignature, SigningKey};
use p256::pkcs8::{EncodePrivateKey, SecretDocument};
use rand_core::{OsRng, RngCore};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider};
use rustls::{DigitallySignedStruct, Error as RustlsError, SignatureScheme};
use rustls_pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, PrivateSec1KeyDer, ServerName, UnixTime};
use spki::SubjectPublicKeyInfoOwned;
use x509_cert::builder::{Builder, CertificateBuilder, Profile};
use x509_cert::ext::pkix::name::GeneralName;
use x509_cert::ext::pkix::{ExtendedKeyUsage, SubjectAltName};
use x509_cert::name::Name;
use x509_cert::serial_number::SerialNumber;
use x509_cert::time::{Time, Validity};

use crate::crypto::{ct_eq, sha256_hex};

// RFC 5280 id-kp-serverAuth (1.3.6.1.5.5.7.3.1)
const OID_SERVER_AUTH: der::oid::ObjectIdentifier =
    der::oid::ObjectIdentifier::new_unwrap("1.3.6.1.5.5.7.3.1");

#[derive(Clone, Debug)]
pub struct LoadedCert {
    pub cert_der: Vec<u8>,
    pub key_der: Vec<u8>,
    pub key_is_sec1: bool,
    pub cert_sha256: String,
    pub cert_path: PathBuf,
    pub key_path: PathBuf,
}

pub fn ensure_certificate(
    data_dir: &Path,
    node_id: &str,
    san_hosts: &[String],
) -> Result<LoadedCert, String> {
    fs::create_dir_all(data_dir)
        .map_err(|e| format!("failed to create data_dir '{}': {e}", data_dir.display()))?;

    let cert_path = data_dir.join("cert.pem");
    let key_path = data_dir.join("key.pem");

    if cert_path.exists() && key_path.exists() {
        return load_existing_certificate(&cert_path, &key_path);
    }

    generate_and_save_certificate(&cert_path, &key_path, node_id, san_hosts)
}

fn load_existing_certificate(cert_path: &Path, key_path: &Path) -> Result<LoadedCert, String> {
    let cert_pem = fs::read_to_string(cert_path)
        .map_err(|e| format!("failed to read '{}': {e}", cert_path.display()))?;
    let key_pem = fs::read_to_string(key_path)
        .map_err(|e| format!("failed to read '{}': {e}", key_path.display()))?;

    let (cert_label, cert_der) = der::pem::decode_vec(cert_pem.as_bytes())
        .map_err(|e| format!("invalid PEM in '{}': {e}", cert_path.display()))?;
    if cert_label != "CERTIFICATE" {
        return Err(format!(
            "unexpected PEM label '{cert_label}' in '{}'",
            cert_path.display()
        ));
    }

    let (key_label, key_der) = der::pem::decode_vec(key_pem.as_bytes())
        .map_err(|e| format!("invalid PEM in '{}': {e}", key_path.display()))?;
    let key_is_sec1 = match key_label {
        "PRIVATE KEY" => false,
        "EC PRIVATE KEY" => true,
        other => {
            return Err(format!(
                "unsupported private key PEM label '{other}' in '{}'",
                key_path.display()
            ))
        }
    };

    let cert_sha256 = sha256_hex(&cert_der);
    Ok(LoadedCert {
        cert_der,
        key_der,
        key_is_sec1,
        cert_sha256,
        cert_path: cert_path.to_path_buf(),
        key_path: key_path.to_path_buf(),
    })
}

fn generate_and_save_certificate(
    cert_path: &Path,
    key_path: &Path,
    node_id: &str,
    san_hosts: &[String],
) -> Result<LoadedCert, String> {
    let signing_key = SigningKey::random(&mut OsRng);
    let secret_key = p256::SecretKey::from(&signing_key);

    let pkcs8_doc: SecretDocument = secret_key
        .to_pkcs8_der()
        .map_err(|e| format!("failed to encode PKCS#8 DER: {e}"))?;
    let key_der = pkcs8_doc.as_bytes().to_vec();
    let key_pem = secret_key
        .to_pkcs8_pem(LineEnding::LF)
        .map_err(|e| format!("failed to encode PKCS#8 PEM: {e}"))?;

    let spki = SubjectPublicKeyInfoOwned::from_key(*signing_key.verifying_key())
        .map_err(|e| format!("failed to encode SPKI: {e}"))?;

    let mut serial_bytes = [0u8; 16];
    OsRng.fill_bytes(&mut serial_bytes);
    serial_bytes[0] &= 0x7f;
    serial_bytes[0] |= 0x01;
    let serial = SerialNumber::new(&serial_bytes)
        .map_err(|e| format!("failed to build serial number: {e}"))?;

    let now = SystemTime::now();
    let not_before = Time::try_from(now.checked_sub(Duration::from_secs(300)).unwrap_or(now))
        .map_err(|e| format!("failed to build not_before: {e}"))?;
    let not_after = Time::try_from(now + Duration::from_secs(3650 * 86_400))
        .map_err(|e| format!("failed to build not_after: {e}"))?;
    let validity = Validity {
        not_before,
        not_after,
    };

    let clean_cn: String = node_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '-'
            }
        })
        .take(48)
        .collect();
    let cn = if clean_cn.is_empty() {
        "cat-relay-node".to_string()
    } else {
        format!("cat-relay-{clean_cn}")
    };
    let subject = Name::from_str(&format!("CN={cn},O=CatRelay"))
        .map_err(|e| format!("failed to parse X.509 subject: {e}"))?;

    let profile = Profile::Leaf {
        issuer: subject.clone(),
        enable_key_agreement: true,
        enable_key_encipherment: false,
    };

    let mut builder = CertificateBuilder::new(profile, serial, validity, subject, spki, &signing_key)
        .map_err(|e| format!("failed to create CertificateBuilder: {e}"))?;

    let mut general_names = Vec::new();
    for host in san_hosts {
        let h = host.trim();
        if h.is_empty() {
            continue;
        }
        if let Ok(ip) = h.parse::<IpAddr>() {
            general_names.push(GeneralName::from(ip));
        } else if let Ok(dns) = Ia5String::new(h) {
            general_names.push(GeneralName::DnsName(dns));
        }
    }
    if !general_names.is_empty() {
        builder
            .add_extension(&SubjectAltName(general_names))
            .map_err(|e| format!("failed to add SubjectAltName: {e}"))?;
    }
    builder
        .add_extension(&ExtendedKeyUsage(vec![OID_SERVER_AUTH]))
        .map_err(|e| format!("failed to add ExtendedKeyUsage: {e}"))?;

    let cert = builder
        .build::<DerSignature>()
        .map_err(|e| format!("failed to sign self-signed cert: {e}"))?;

    let cert_der = cert
        .to_der()
        .map_err(|e| format!("failed to encode cert DER: {e}"))?;
    let cert_pem = cert
        .to_pem(LineEnding::LF)
        .map_err(|e| format!("failed to encode cert PEM: {e}"))?;

    atomic_write(cert_path, cert_pem.as_bytes())?;
    atomic_write(key_path, key_pem.as_bytes())?;
    set_private_key_permissions(key_path);

    let cert_sha256 = sha256_hex(&cert_der);
    Ok(LoadedCert {
        cert_der,
        key_der,
        key_is_sec1: false,
        cert_sha256,
        cert_path: cert_path.to_path_buf(),
        key_path: key_path.to_path_buf(),
    })
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("pem.tmp");
    fs::write(&tmp, bytes)
        .map_err(|e| format!("failed to write '{}': {e}", tmp.display()))?;
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path)
        .map_err(|e| format!("failed to move '{}' -> '{}': {e}", tmp.display(), path.display()))
}

#[cfg(unix)]
fn set_private_key_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn set_private_key_permissions(_path: &Path) {}

pub fn build_tls_server_config(cert: &LoadedCert) -> Result<Arc<rustls::ServerConfig>, String> {
    let provider = Arc::new(rustls_rustcrypto::provider());
    let cert_chain = vec![CertificateDer::from(cert.cert_der.clone())];
    let key = if cert.key_is_sec1 {
        PrivateKeyDer::Sec1(PrivateSec1KeyDer::from(cert.key_der.clone()))
    } else {
        PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(cert.key_der.clone()))
    };

    let cfg = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("rustls protocol version config error: {e}"))?
        .with_no_client_auth()
        .with_single_cert(cert_chain, key)
        .map_err(|e| format!("rustls server cert/key error: {e}"))?;

    Ok(Arc::new(cfg))
}

#[derive(Debug)]
struct PinnedCertVerifier {
    expected_sha256: String,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for PinnedCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        let actual = sha256_hex(end_entity.as_ref());
        if ct_eq(actual.as_bytes(), self.expected_sha256.as_bytes()) {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(RustlsError::General(format!(
                "CERT_PIN_MISMATCH: expected {}, got {}",
                self.expected_sha256, actual
            )))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

pub fn build_pinned_tls_client_config(
    expected_cert_sha256: &str,
) -> Result<Arc<rustls::ClientConfig>, String> {
    let expected = expected_cert_sha256.trim().to_ascii_lowercase();
    if expected.len() != 64 || !expected.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("invalid expected cert_sha256 '{expected_cert_sha256}'"));
    }

    let provider = Arc::new(rustls_rustcrypto::provider());
    let verifier = Arc::new(PinnedCertVerifier {
        expected_sha256: expected,
        provider: Arc::clone(&provider),
    });

    let cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("rustls client protocol config error: {e}"))?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();

    Ok(Arc::new(cfg))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_reloads_and_builds_tls_configs() {
        let dir = std::env::temp_dir().join(format!(
            "cat-relay-cert-test-{}",
            crate::crypto::random_hex(6)
        ));
        let hosts = vec![
            "127.0.0.1".to_string(),
            "localhost".to_string(),
            "203.0.113.10".to_string(),
        ];

        let cert1 = ensure_certificate(&dir, "test-node", &hosts).unwrap();
        assert_eq!(cert1.cert_sha256.len(), 64);
        assert!(cert1.cert_path.exists());
        assert!(cert1.key_path.exists());

        let cert2 = ensure_certificate(&dir, "test-node", &hosts).unwrap();
        assert_eq!(cert1.cert_sha256, cert2.cert_sha256);

        let _srv = build_tls_server_config(&cert1).unwrap();
        let _cli = build_pinned_tls_client_config(&cert1.cert_sha256).unwrap();

        let _ = fs::remove_dir_all(&dir);
    }
}
