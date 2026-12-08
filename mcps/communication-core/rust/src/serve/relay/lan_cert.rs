use super::{RelayError, RelayResult};
use chrono::{Datelike, Duration, Utc};
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{
    ring::default_provider, verify_tls12_signature, verify_tls13_signature,
    WebPkiSupportedAlgorithms,
};
use rustls::{
    version, CertificateError, ClientConfig, DigitallySignedStruct, ServerConfig, SignatureScheme,
};
use rustls_pki_types::{CertificateDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use subtle::ConstantTimeEq;

pub(super) fn random_hex<const LENGTH: usize>() -> RelayResult<String> {
    let mut bytes = [0; LENGTH];
    SystemRandom::new().fill(&mut bytes).map_err(|_| {
        RelayError::new(
            "LAN_RANDOM_UNAVAILABLE",
            "LAN secure randomness unavailable",
        )
    })?;
    Ok(hex::encode(bytes))
}

pub(super) fn server_config(common_name: &str) -> RelayResult<(Arc<ServerConfig>, String)> {
    let rng = SystemRandom::new();
    let key_document = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng)
        .map_err(|_| cert_error())?;
    let key =
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, key_document.as_ref(), &rng)
            .map_err(|_| cert_error())?;

    let sig_algorithm = der(
        0x30,
        &[&[0x06, 8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]],
    );
    let ec_algorithm = der(
        0x30,
        &[
            &[0x06, 7, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01],
            &[0x06, 8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07],
        ],
    );
    let subject_key = der(
        0x30,
        &[
            &ec_algorithm,
            &der(0x03, &[&[0], key.public_key().as_ref()]),
        ],
    );
    let attr = der(
        0x30,
        &[
            &[0x06, 3, 0x55, 0x04, 0x03],
            &der(0x0c, &[common_name.as_bytes()]),
        ],
    );
    let name = der(0x30, &[&der(0x31, &[&attr])]);
    let now = Utc::now();
    let not_before = der_time(now - Duration::minutes(1));
    let not_after = der_time(now + Duration::days(365));
    let validity = der(0x30, &[&not_before, &not_after]);
    let mut serial = [0_u8; 12];
    rng.fill(&mut serial).map_err(|_| cert_error())?;
    serial[0] = (serial[0] & 0x3f) | 0x40;
    let serial = der(0x02, &[&serial]);
    let tbs = der(
        0x30,
        &[
            &[0xa0, 3, 0x02, 1, 2],
            &serial,
            &sig_algorithm,
            &name,
            &validity,
            &name,
            &subject_key,
        ],
    );
    let signature = key.sign(&rng, &tbs).map_err(|_| cert_error())?;
    let certificate = der(
        0x30,
        &[
            &tbs,
            &sig_algorithm,
            &der(0x03, &[&[0], signature.as_ref()]),
        ],
    );
    let fingerprint = hex::encode(Sha256::digest(&certificate));
    let server = ServerConfig::builder_with_provider(Arc::new(default_provider()))
        .with_protocol_versions(&[&version::TLS13])
        .map_err(|_| cert_error())?
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(certificate)],
            PrivatePkcs8KeyDer::from(key_document.as_ref().to_vec()).into(),
        )
        .map_err(|_| cert_error())?;
    Ok((Arc::new(server), fingerprint))
}

fn cert_error() -> RelayError {
    RelayError::new(
        "LAN_CERT_FAILED",
        "LAN TLS identity could not be initialized",
    )
}

fn der(tag: u8, fields: &[&[u8]]) -> Vec<u8> {
    let length: usize = fields.iter().map(|field| field.len()).sum();
    let mut out = Vec::with_capacity(length + 6);
    out.push(tag);
    if length < 128 {
        out.push(length as u8);
    } else {
        let bytes = length.to_be_bytes();
        let first = bytes.iter().position(|byte| *byte != 0).unwrap_or(0);
        out.push(0x80 | (bytes.len() - first) as u8);
        out.extend_from_slice(&bytes[first..]);
    }
    for field in fields {
        out.extend_from_slice(field);
    }
    out
}

fn der_time(date: chrono::DateTime<Utc>) -> Vec<u8> {
    if (1950..2050).contains(&date.year()) {
        der(0x17, &[date.format("%y%m%d%H%M%SZ").to_string().as_bytes()])
    } else {
        der(0x18, &[date.format("%Y%m%d%H%M%SZ").to_string().as_bytes()])
    }
}

#[derive(Debug)]
pub(super) struct CertificatePin {
    expected: [u8; 32],
    algorithms: WebPkiSupportedAlgorithms,
    mismatch: AtomicBool,
}

impl CertificatePin {
    pub(super) fn rejected(&self) -> bool {
        self.mismatch.load(Ordering::Relaxed)
    }
}

pub(super) fn pinned_client(
    expected_sha256: &str,
) -> RelayResult<(Arc<ClientConfig>, Arc<CertificatePin>)> {
    let mut expected = [0; 32];
    hex::decode_to_slice(expected_sha256, &mut expected)
        .map_err(|_| RelayError::new("LAN_CERT_PIN_INVALID", "Invalid LAN TLS certificate pin"))?;
    let provider = Arc::new(default_provider());
    let pin = Arc::new(CertificatePin {
        expected,
        algorithms: provider.signature_verification_algorithms,
        mismatch: AtomicBool::new(false),
    });
    let mut client = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&version::TLS13])
        .map_err(|_| cert_error())?
        .dangerous()
        .with_custom_certificate_verifier(pin.clone())
        .with_no_client_auth();
    client.resumption = rustls::client::Resumption::disabled();
    Ok((Arc::new(client), pin))
}

impl ServerCertVerifier for CertificatePin {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let digest: [u8; 32] = Sha256::digest(end_entity.as_ref()).into();
        if bool::from(self.expected.ct_eq(&digest)) {
            Ok(ServerCertVerified::assertion())
        } else {
            self.mismatch.store(true, Ordering::Relaxed);
            Err(rustls::Error::InvalidCertificate(
                CertificateError::ApplicationVerificationFailure,
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, signature, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, signature, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}
