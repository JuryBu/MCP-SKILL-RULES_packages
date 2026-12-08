use std::net::{IpAddr, Ipv4Addr};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, WebPkiSupportedAlgorithms};
use rustls::{CertificateError, ClientConfig, DigitallySignedStruct, Error, SignatureScheme};
use rustls_pki_types::{CertificateDer, ServerName, UnixTime};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::net::TcpStream;
use tokio_rustls::{client::TlsStream, TlsConnector};

use super::{RelayError, RelayResult};

#[derive(Debug)]
struct LeafPinVerifier {
    expected: [u8; 32],
    mismatch: AtomicBool,
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for LeafPinVerifier {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        let actual: [u8; 32] = Sha256::digest(leaf.as_ref()).into();
        if !bool::from(actual.ct_eq(&self.expected)) {
            self.mismatch.store(true, Ordering::Relaxed);
            return Err(Error::InvalidCertificate(
                CertificateError::ApplicationVerificationFailure,
            ));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls12_signature(message, cert, signature, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(message, cert, signature, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

pub(super) fn parse_sha256_hex(value: &str) -> Option<[u8; 32]> {
    let mut digest = [0; 32];
    hex::decode_to_slice(value, &mut digest).ok()?;
    Some(digest)
}

pub(super) async fn connect_pinned(
    host: &str,
    port: u16,
    server_name: Option<&str>,
    cert_sha256: &str,
    alpn_protocols: &[String],
) -> RelayResult<TlsStream<TcpStream>> {
    let expected = parse_sha256_hex(cert_sha256)
        .ok_or_else(|| RelayError::new("CONNECTION_CONFIG_INVALID", "invalid leaf SHA-256 pin"))?;
    let sni = server_name
        .map(str::trim)
        .filter(|name| !name.is_empty() && name.parse::<IpAddr>().is_err());
    let name = match sni {
        Some(name) => ServerName::try_from(name.to_owned())
            .map_err(|_| RelayError::new("CONNECTION_CONFIG_INVALID", "invalid TLS SNI"))?,
        None => ServerName::IpAddress(IpAddr::V4(Ipv4Addr::UNSPECIFIED).into()),
    };
    if alpn_protocols
        .iter()
        .any(|protocol| protocol.is_empty() || protocol.len() > 255)
        || alpn_protocols
            .iter()
            .map(|protocol| protocol.len() + 1)
            .sum::<usize>()
            > 65_535
    {
        return Err(RelayError::new(
            "CONNECTION_CONFIG_INVALID",
            "invalid ALPN list",
        ));
    }

    let provider = rustls::crypto::ring::default_provider();
    let verifier = Arc::new(LeafPinVerifier {
        expected,
        mismatch: AtomicBool::new(false),
        algorithms: provider.signature_verification_algorithms,
    });
    let mut config = ClientConfig::builder_with_provider(Arc::new(provider))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|_| RelayError::new("CONNECTION_CONFIG_INVALID", "TLS 1.3 unavailable"))?
        .dangerous()
        .with_custom_certificate_verifier(verifier.clone())
        .with_no_client_auth();
    config.enable_sni = sni.is_some();
    config.alpn_protocols = alpn_protocols
        .iter()
        .map(|value| value.as_bytes().to_vec())
        .collect();
    config.resumption = rustls::client::Resumption::disabled();
    let socket = TcpStream::connect((host, port)).await.map_err(|error| {
        RelayError::new(
            "TCP_CONNECT_ERROR",
            format!("direct TCP connection: {:?}", error.kind()),
        )
    })?;
    socket.set_nodelay(true)?;
    TlsConnector::from(Arc::new(config))
        .connect(name, socket)
        .await
        .map_err(|error| {
            if verifier.mismatch.load(Ordering::Relaxed) {
                RelayError::new(
                    "CERT_PIN_MISMATCH",
                    "relay leaf certificate pin did not match",
                )
            } else {
                RelayError::new(
                    "TLS_CONNECT_ERROR",
                    format!("pinned TLS handshake: {:?}", error.kind()),
                )
            }
        })
}
