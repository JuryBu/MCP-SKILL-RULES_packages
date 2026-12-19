use super::{Failure, Outcome};
use std::{
    collections::{HashMap, VecDeque, hash_map::Entry},
    net::IpAddr,
    sync::Mutex,
    time::{Duration, Instant},
};

const WINDOW: Duration = Duration::from_secs(60);

#[derive(Clone, Copy)]
pub(super) enum Lane {
    Register,
    Authorize,
    Token,
    Revoke,
}

impl Lane {
    fn limits(self) -> (usize, usize) {
        match self {
            Self::Register => (12, 120),
            Self::Authorize => (30, 240),
            Self::Token => (60, 600),
            Self::Revoke => (30, 240),
        }
    }
}

#[derive(Default)]
pub(crate) struct RateLimiter {
    windows: Mutex<[Window; 4]>,
}

impl RateLimiter {
    pub(super) fn admit(&self, lane: Lane, peer: Option<IpAddr>) -> Outcome<()> {
        let mut windows = self.windows.lock().map_err(|_| Failure::ServerError)?;
        let (per_peer, overall) = lane.limits();
        windows[lane as usize]
            .admit(Instant::now(), peer, per_peer, overall)
            .then_some(())
            .ok_or(Failure::RateLimited)
    }
}

#[derive(Default)]
struct Window {
    admitted: VecDeque<(Instant, Option<IpAddr>)>,
    peers: HashMap<Option<IpAddr>, usize>,
}

impl Window {
    fn admit(
        &mut self,
        timestamp: Instant,
        peer: Option<IpAddr>,
        per_peer: usize,
        overall: usize,
    ) -> bool {
        while let Some(&(oldest, expired_peer)) = self.admitted.front() {
            if timestamp.saturating_duration_since(oldest) < WINDOW {
                break;
            }
            self.admitted.pop_front();
            if let Entry::Occupied(mut count) = self.peers.entry(expired_peer) {
                if *count.get() == 1 {
                    count.remove();
                } else {
                    *count.get_mut() -= 1;
                }
            }
        }
        if self.admitted.len() >= overall || self.peers.get(&peer).copied().unwrap_or(0) >= per_peer
        {
            return false;
        }
        self.admitted.push_back((timestamp, peer));
        *self.peers.entry(peer).or_default() += 1;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    #[test]
    fn entries_age_individually_and_denials_do_not_spend_quota() {
        let mut window = Window::default();
        let start = Instant::now();
        let address = |last| Some(Ipv4Addr::new(192, 0, 2, last).into());
        let first = address(1);
        let second = address(2);
        let third = address(3);
        let after = |seconds| start + Duration::from_secs(seconds);
        assert!(window.admit(after(0), first, 2, 3));
        assert!(window.admit(after(1), first, 2, 3));
        assert!(!window.admit(after(59), first, 2, 3));
        assert!(window.admit(after(59), second, 2, 3));
        assert!(!window.admit(after(59), third, 2, 3));
        assert!(!window.peers.contains_key(&third));
        assert!(window.admit(after(60), first, 2, 3));
        assert!(!window.admit(after(60), first, 2, 3));
        assert!(window.admit(after(61), None, 2, 3));
        assert!(window.admit(after(121), third, 2, 3));
        assert_eq!(window.admitted.len(), 1);
        assert_eq!(window.peers, HashMap::from([(third, 1)]));
    }

    #[test]
    fn every_lane_keeps_its_own_peer_and_global_limits() {
        let limiter = RateLimiter::default();
        let address =
            |index: usize| Some(Ipv6Addr::from(0x2001_0db8_u128 << 96 | index as u128).into());
        for (lane, per_peer, overall) in [
            (Lane::Register, 12, 120),
            (Lane::Authorize, 30, 240),
            (Lane::Token, 60, 600),
            (Lane::Revoke, 30, 240),
        ] {
            for _ in 0..per_peer {
                assert_eq!(limiter.admit(lane, None), Ok(()));
            }
            assert_eq!(limiter.admit(lane, None), Err(Failure::RateLimited));
            for index in 0..overall - per_peer {
                assert_eq!(limiter.admit(lane, address(index)), Ok(()));
            }
            assert_eq!(
                limiter.admit(lane, address(overall)),
                Err(Failure::RateLimited)
            );
        }
    }

    #[test]
    fn simultaneous_requests_cannot_exceed_either_limit() {
        let limiter = RateLimiter::default();
        let barrier = std::sync::Barrier::new(16);
        let burst = |lane: Lane, unique_peers: bool| {
            std::thread::scope(|scope| {
                let handles = (0..16)
                    .map(|last| {
                        let limiter = &limiter;
                        let barrier = &barrier;
                        scope.spawn(move || {
                            let peer = unique_peers.then(|| Ipv4Addr::new(192, 0, 2, last).into());
                            barrier.wait();
                            limiter.admit(lane, peer)
                        })
                    })
                    .collect::<Vec<_>>();
                let mut admitted = 0;
                for handle in handles {
                    match handle.join().expect("admission worker panicked") {
                        Ok(()) => admitted += 1,
                        Err(Failure::RateLimited) => (),
                        outcome => panic!("unexpected admission result: {outcome:?}"),
                    }
                }
                admitted
            })
        };
        assert_eq!(burst(Lane::Register, false), 12);
        for index in 0..107 {
            let address = Ipv4Addr::new(198, 51, 100, index).into();
            assert_eq!(limiter.admit(Lane::Register, Some(address)), Ok(()));
        }
        assert_eq!(burst(Lane::Register, true), 1);
    }
}
