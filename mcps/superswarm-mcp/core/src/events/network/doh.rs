use super::{
    CallbackError, NetResult, checked_addresses, connect_pinned, exchange, public_address,
    public_domain, system_addresses,
};
use axum::http::{
    HeaderMap, HeaderValue, Method,
    header::{ACCEPT, CONTENT_TYPE},
};
use std::{
    collections::{HashMap, HashSet},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
};
use url::Url;

const A: u16 = 1;
const AAAA: u16 = 28;
const CNAME: u16 = 5;
const SOA: u16 = 6;
const OPT: u16 = 41;
const RRSIG: u16 = 46;
const IN: u16 = 1;
const DNS_MIME: &str = "application/dns-message";

fn query(host: &str, kind: u16) -> Vec<u8> {
    let mut bytes = vec![0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0];
    for label in host.trim_end_matches('.').split('.') {
        bytes.push(label.len() as u8);
        bytes.extend_from_slice(label.as_bytes());
    }
    bytes.push(0);
    bytes.extend_from_slice(&kind.to_be_bytes());
    bytes.extend_from_slice(&IN.to_be_bytes());
    bytes
}

struct Packet<'wire> {
    bytes: &'wire [u8],
    offset: usize,
}

impl<'wire> Packet<'wire> {
    fn take(&mut self, length: usize) -> NetResult<&'wire [u8]> {
        let end = self.offset.saturating_add(length);
        let result = self
            .bytes
            .get(self.offset..end)
            .ok_or(CallbackError::DnsFailed)?;
        self.offset = end;
        Ok(result)
    }

    fn short(&mut self) -> NetResult<u16> {
        let pair = self.take(2)?;
        Ok(u16::from_be_bytes([pair[0], pair[1]]))
    }

    fn name(&mut self) -> NetResult<String> {
        let mut name = String::new();
        let mut cursor = self.offset;
        let mut resume = None;
        for _ in 0..256 {
            let length = *self.bytes.get(cursor).ok_or(CallbackError::DnsFailed)?;
            if length == 0 {
                self.offset = resume.unwrap_or(cursor + 1);
                return Ok(name);
            }
            if length & 0xc0 == 0xc0 {
                let low = *self.bytes.get(cursor + 1).ok_or(CallbackError::DnsFailed)?;
                let address = usize::from(u16::from_be_bytes([length & 0x3f, low]));
                if !(12..cursor).contains(&address) {
                    return Err(CallbackError::DnsFailed);
                }
                resume.get_or_insert(cursor + 2);
                cursor = address;
                continue;
            }
            if length > 63 {
                return Err(CallbackError::DnsFailed);
            }
            let end = cursor + 1 + usize::from(length);
            let label = self
                .bytes
                .get(cursor + 1..end)
                .ok_or(CallbackError::DnsFailed)?;
            if !label
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'-' | b'_'))
            {
                return Err(CallbackError::DnsFailed);
            }
            if !name.is_empty() {
                name.push('.');
            }
            name.extend(
                label
                    .iter()
                    .map(|byte| char::from(byte.to_ascii_lowercase())),
            );
            if name.len() > 253 {
                return Err(CallbackError::DnsFailed);
            }
            cursor = end;
        }
        Err(CallbackError::DnsFailed)
    }
}

fn parse_reply(bytes: &[u8], host: &str, kind: u16) -> NetResult<Vec<IpAddr>> {
    if bytes.len() > usize::from(u16::MAX) {
        return Err(CallbackError::ResponseTooLarge);
    }
    let mut packet = Packet { bytes, offset: 0 };
    let id = packet.short()?;
    let flags = packet.short()?;
    let questions = packet.short()?;
    let answers = packet.short()?;
    let authorities = packet.short()?;
    let additional = packet.short()?;
    if id != 0 || flags & 0x8000 == 0 || flags & 0x7a40 != 0 || questions != 1 {
        return Err(CallbackError::DnsFailed);
    }
    let host = host.trim_end_matches('.');
    if packet.name()? != host || packet.short()? != kind || packet.short()? != IN {
        return Err(CallbackError::DnsFailed);
    }
    if flags & 0xf != 0 {
        if kind == AAAA
            && flags & 0xf == 2
            && answers == 0
            && authorities == 0
            && additional == 0
            && packet.offset == bytes.len()
        {
            return Ok(Vec::new());
        }
        return Err(CallbackError::DnsFailed);
    }
    let mut addresses = Vec::new();
    let mut aliases = HashMap::new();
    let mut negative_authority = false;
    let answer_end = u32::from(answers);
    let authority_end = answer_end + u32::from(authorities);
    for index in 0..authority_end + u32::from(additional) {
        let owner = packet.name()?;
        let tag = packet.short()?;
        let class = packet.short()?;
        let ttl = packet.take(4)?;
        let length = usize::from(packet.short()?);
        let end = packet.offset.saturating_add(length);
        if (tag == OPT && (index < authority_end || ttl[0] != 0 || ttl[1] != 0))
            || (index < answer_end && class != IN)
            || (matches!(tag, A | AAAA) && class != IN)
        {
            return Err(CallbackError::DnsFailed);
        }
        if index >= answer_end && index < authority_end && class == IN && tag == SOA {
            packet.name()?;
            packet.name()?;
            packet.take(20)?;
            if packet.offset != end {
                return Err(CallbackError::DnsFailed);
            }
            negative_authority = true;
            continue;
        }
        let address = match (class, tag) {
            (IN, A) => {
                let octets: [u8; 4] = packet
                    .take(length)?
                    .try_into()
                    .map_err(|_| CallbackError::DnsFailed)?;
                Some(IpAddr::V4(Ipv4Addr::from(octets)))
            }
            (IN, AAAA) => {
                let octets: [u8; 16] = packet
                    .take(length)?
                    .try_into()
                    .map_err(|_| CallbackError::DnsFailed)?;
                Some(IpAddr::V6(Ipv6Addr::from(octets)))
            }
            (IN, CNAME) if index < answer_end => {
                let target = packet.name()?;
                if !public_domain(&target) {
                    return Err(CallbackError::NonPublicAddress);
                }
                if packet.offset != end || aliases.insert(owner.clone(), target).is_some() {
                    return Err(CallbackError::DnsFailed);
                }
                None
            }
            _ => {
                if index < answer_end && tag != RRSIG {
                    return Err(CallbackError::DnsFailed);
                }
                packet.take(length)?;
                None
            }
        };
        if let Some(address) = address {
            if !public_address(address) {
                return Err(CallbackError::NonPublicAddress);
            }
            if index < answer_end {
                if tag != kind {
                    return Err(CallbackError::DnsFailed);
                }
                addresses.push((owner, address));
            }
        }
    }
    if packet.offset != bytes.len() {
        return Err(CallbackError::DnsFailed);
    }
    let mut owner = host;
    let mut linked = HashSet::new();
    while let Some(target) = aliases.get(owner) {
        if !linked.insert(owner) {
            return Err(CallbackError::DnsFailed);
        }
        owner = target;
    }
    if aliases.len() != linked.len()
        || addresses.iter().any(|(name, _)| name.as_str() != owner)
        || (addresses.is_empty() && (answers != 0 || authorities != 0) && !negative_authority)
    {
        return Err(CallbackError::DnsFailed);
    }
    Ok(addresses.into_iter().map(|(_, address)| address).collect())
}

async fn resolve_type(
    endpoint: &Url,
    addresses: &[SocketAddr],
    proxy: Option<&Url>,
    host: &str,
    kind: u16,
) -> NetResult<Vec<IpAddr>> {
    let connection = connect_pinned(endpoint, addresses, proxy).await?;
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static(DNS_MIME));
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(DNS_MIME));
    let response = exchange(
        connection,
        endpoint,
        Method::POST,
        headers,
        query(host, kind),
        usize::from(u16::MAX),
    )
    .await?;
    if response.status.as_u16() != 200
        || !response
            .content_type
            .as_deref()
            .is_some_and(|content_type| {
                content_type
                    .split(';')
                    .next()
                    .is_some_and(|mime| mime.trim().eq_ignore_ascii_case(DNS_MIME))
            })
    {
        return Err(CallbackError::DnsFailed);
    }
    parse_reply(&response.body, host, kind)
}

fn complete_answers(
    ipv4: NetResult<Vec<IpAddr>>,
    ipv6: NetResult<Vec<IpAddr>>,
) -> NetResult<Vec<SocketAddr>> {
    if matches!(ipv4, Err(CallbackError::NonPublicAddress))
        || matches!(ipv6, Err(CallbackError::NonPublicAddress))
    {
        return Err(CallbackError::NonPublicAddress);
    }
    let normalize = |error| match error {
        CallbackError::ConnectionFailed => CallbackError::DnsFailed,
        other => other,
    };
    let ipv4 = ipv4.map_err(normalize)?;
    if !ipv4.is_empty() && matches!(ipv6, Err(CallbackError::Timeout)) {
        return checked_addresses(ipv4);
    }
    let ipv6 = ipv6.map_err(normalize)?;
    checked_addresses(ipv4.into_iter().chain(ipv6))
}

pub(super) async fn resolve(
    endpoint: &Url,
    proxy: Option<&Url>,
    host: &str,
    budget: std::time::Duration,
) -> NetResult<Vec<SocketAddr>> {
    let addresses = system_addresses(endpoint).await?;
    let family_budget = (budget / 2).min(std::time::Duration::from_millis(1500));
    let (ipv4, ipv6) = tokio::join!(
        resolve_type(endpoint, &addresses, proxy, host, A),
        tokio::time::timeout(
            family_budget,
            resolve_type(endpoint, &addresses, proxy, host, AAAA)
        ),
    );
    complete_answers(ipv4, ipv6.unwrap_or(Err(CallbackError::Timeout)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn response(host: &str, kind: u16, ips: &[IpAddr]) -> Vec<u8> {
        let mut bytes = query(host, kind);
        bytes[2..4].copy_from_slice(&[0x81, 0x80]);
        bytes[6..8].copy_from_slice(&u16::try_from(ips.len()).unwrap().to_be_bytes());
        for ip in ips {
            bytes.extend_from_slice(&[0xc0, 0x0c]);
            let (tag, data) = match ip {
                IpAddr::V4(ip) => (A, ip.octets().to_vec()),
                IpAddr::V6(ip) => (AAAA, ip.octets().to_vec()),
            };
            bytes.extend_from_slice(&tag.to_be_bytes());
            bytes.extend_from_slice(&IN.to_be_bytes());
            bytes.extend_from_slice(&60_u32.to_be_bytes());
            bytes.extend_from_slice(&u16::try_from(data.len()).unwrap().to_be_bytes());
            bytes.extend_from_slice(&data);
        }
        bytes
    }

    #[test]
    fn doh_rejects_mixed_answers_and_wrong_question() {
        let host = "callback.example.com";
        let ipv4 = "8.8.8.8".parse().unwrap();
        let local = "198.19.0.1".parse().unwrap();
        let mixed = response(host, A, &[ipv4, local]);
        assert_eq!(
            parse_reply(&mixed, host, A),
            Err(CallbackError::NonPublicAddress)
        );
        let valid = response(host, A, &[ipv4]);
        assert_eq!(
            parse_reply(&valid, host, AAAA),
            Err(CallbackError::DnsFailed)
        );
        assert_eq!(
            parse_reply(&valid, "other.example.com", A),
            Err(CallbackError::DnsFailed)
        );
        assert_eq!(
            parse_reply(&valid[..valid.len() - 1], host, A),
            Err(CallbackError::DnsFailed)
        );
    }

    #[test]
    fn doh_public_answers_supply_only_numeric_tunnel_targets() {
        let host = "callback.example.com";
        let ipv4: IpAddr = "8.8.8.8".parse().unwrap();
        let ipv6: IpAddr = "2606:4700:4700::1001".parse().unwrap();
        let ipv4 = parse_reply(&response(host, A, &[ipv4]), host, A).unwrap();
        let ipv6 = parse_reply(&response(host, AAAA, &[ipv6]), host, AAAA).unwrap();
        let chosen = complete_answers(Ok(ipv4), Ok(ipv6)).unwrap();
        assert_eq!(
            super::super::tunnel_authority(chosen[0]).unwrap(),
            "8.8.8.8:443"
        );
        assert_eq!(
            super::super::tunnel_authority(chosen[1]).unwrap(),
            "[2606:4700:4700::1001]:443"
        );
    }

    #[test]
    fn only_validated_ipv4_can_cover_missing_ipv6_or_temporary_failure() {
        let host = "callback.example.com";
        let ipv4 = "8.8.8.8".parse().unwrap();
        let ipv6 = "2606:4700:4700::1001".parse().unwrap();
        let public = parse_reply(&response(host, A, &[ipv4]), host, A);
        let no_ipv6 = parse_reply(&response(host, AAAA, &[]), host, AAAA);
        assert_eq!(
            complete_answers(public.clone(), no_ipv6),
            Ok(vec![SocketAddr::new(ipv4, 443)])
        );
        let no_ipv4 = parse_reply(&response(host, A, &[]), host, A);
        let public_ipv6 = parse_reply(&response(host, AAAA, &[ipv6]), host, AAAA);
        assert_eq!(
            complete_answers(no_ipv4, public_ipv6.clone()),
            Ok(vec![SocketAddr::new(ipv6, 443)])
        );
        assert_eq!(
            complete_answers(Ok(vec![]), Ok(vec![])),
            Err(CallbackError::DnsFailed)
        );
        for failure in [
            CallbackError::DnsFailed,
            CallbackError::ConnectionFailed,
            CallbackError::NonPublicAddress,
            CallbackError::ResponseTooLarge,
        ] {
            assert!(complete_answers(public.clone(), Err(failure)).is_err());
            assert!(complete_answers(Err(failure), public_ipv6.clone()).is_err());
        }
        let mut failed = response(host, AAAA, &[]);
        failed[3] |= 2;
        assert_eq!(
            complete_answers(public.clone(), Err(CallbackError::Timeout)),
            Ok(vec![SocketAddr::new(ipv4, 443)])
        );
        assert!(complete_answers(Ok(vec![]), Err(CallbackError::Timeout)).is_err());
        assert!(complete_answers(Err(CallbackError::Timeout), public_ipv6).is_err());
        assert_eq!(
            complete_answers(public.clone(), parse_reply(&failed, host, AAAA)),
            Ok(vec![SocketAddr::new(ipv4, 443)])
        );
        let mut truncated = response(host, AAAA, &[ipv6]);
        truncated[2] |= 2;
        assert_eq!(
            complete_answers(public, parse_reply(&truncated, host, AAAA)),
            Err(CallbackError::DnsFailed)
        );
        let mut malformed_authority = response(host, AAAA, &[]);
        malformed_authority[9] = 1;
        malformed_authority.extend_from_slice(&[0xc0, 0x0c, 0, 6, 0, 1, 0, 0, 0, 60, 0, 0]);
        assert_eq!(
            parse_reply(&malformed_authority, host, AAAA),
            Err(CallbackError::DnsFailed)
        );
    }

    #[test]
    fn preflight_inspects_all_records_before_selecting_an_address() {
        let host = "callback.example.com";
        let ipv4 = "8.8.8.8".parse().unwrap();
        let ipv6 = "2606:4700:4700::1001".parse().unwrap();
        let hidden = "fc00::3".parse().unwrap();
        let blocked = parse_reply(&response(host, AAAA, &[ipv6, hidden]), host, AAAA);
        assert_eq!(
            complete_answers(Ok(vec![ipv4]), blocked),
            Err(CallbackError::NonPublicAddress)
        );
        let mut extra = response(host, A, &[ipv4, hidden]);
        extra[7] = 1;
        extra[11] = 1;
        assert_eq!(
            parse_reply(&extra, host, A),
            Err(CallbackError::NonPublicAddress)
        );
        let wrong_family = response(host, AAAA, &[ipv4]);
        assert_eq!(
            parse_reply(&wrong_family, host, AAAA),
            Err(CallbackError::DnsFailed)
        );
        let mut alias_only = response(host, AAAA, &[]);
        alias_only[7] = 1;
        alias_only.extend_from_slice(&[
            0xc0, 0x0c, 0, 5, 0, 1, 0, 0, 0, 60, 0, 6, 3, b'c', b'd', b'n', 0xc0, 0x0c,
        ]);
        assert_eq!(
            parse_reply(&alias_only, host, AAAA),
            Err(CallbackError::DnsFailed)
        );
    }
}
