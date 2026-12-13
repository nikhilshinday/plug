use super::*;
use plug_model::SpaceId;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

/// Legacy, unqualified IDs belong exclusively to the local adapter. A slash is
/// outside the identifier alphabet, so malformed qualified IDs cannot fall back.
#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub(super) enum Address {
    Local(ProviderId, RuntimeAgentId),
    Remote(BridgeTarget),
}

impl Address {
    pub(super) fn parse(provider: ProviderId, raw: &str) -> Option<Self> {
        Some(match raw.split_once('/') {
            None => Self::Local(provider, RuntimeAgentId::new(raw).ok()?),
            Some((host, agent)) => Self::Remote(BridgeTarget {
                provider,
                host_id: RuntimeHostId::new(host).ok()?,
                runtime_agent_id: RuntimeAgentId::new(agent).ok()?,
            }),
        })
    }
}

const LEASE: Duration = Duration::from_secs(30);

struct Lease {
    principal: NodeId,
    session: BridgeSessionId,
    presence: Presence,
    until: Instant,
}

/// Ephemeral liveness only. Durable delivery ownership lives in the subscription
/// checkpoint, so a server restart cannot cause a second handoff.
#[derive(Default)]
pub(super) struct Bridges(Mutex<BTreeMap<(SpaceId, BridgeTarget), Lease>>);

impl Bridges {
    pub(super) fn renew(
        &self,
        space: &SpaceId,
        principal: NodeId,
        target: &BridgeTarget,
        session: &BridgeSessionId,
        presence: Presence,
        now: Instant,
    ) -> Result<(), DeliveryError> {
        let mut leases = self.0.lock().map_err(|_| DeliveryError::Unavailable)?;
        leases.retain(|_, l| l.until > now);
        let key = (space.clone(), target.clone());
        if leases
            .get(&key)
            .is_some_and(|l| l.session != *session || l.principal != principal)
        {
            return Err(DeliveryError::Rejected);
        }
        leases.insert(
            key,
            Lease {
                principal,
                session: session.clone(),
                presence,
                until: now + LEASE,
            },
        );
        Ok(())
    }

    pub(super) fn presence(
        &self,
        space: &SpaceId,
        principal: NodeId,
        target: &BridgeTarget,
    ) -> Presence {
        self.0
            .lock()
            .ok()
            .and_then(|leases| {
                leases
                    .get(&(space.clone(), target.clone()))
                    .filter(|l| l.principal == principal && l.until > Instant::now())
                    .map(|l| l.presence.clone())
            })
            .unwrap_or(Presence::Offline)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn host_namespaces_and_exclusive_lease_are_space_scoped() {
        let addr = |id: &str| Address::parse(ProviderId::new("demo").unwrap(), id);
        for invalid in ["/a", "h/", "h/a/b", "--host/a", "h/--arg", "h/a b"] {
            assert!(addr(invalid).is_none());
        }
        let Address::Remote(a) = addr("forge/agent").unwrap() else {
            panic!()
        };
        let Address::Remote(b) = addr("laptop/agent").unwrap() else {
            panic!()
        };
        assert_ne!(a, b);
        let owner = NodeId::parse("actor-1").unwrap();
        let other = NodeId::parse("actor-2").unwrap();
        let leases = Bridges::default();
        let space = SpaceId::parse("a-space").unwrap();
        let space2 = SpaceId::parse("b-space").unwrap();
        let first = BridgeSessionId::new("one").unwrap();
        let second = BridgeSessionId::new("two").unwrap();
        let now = Instant::now();
        let beat = |s, n, t, u, at| leases.renew(s, n, t, u, Presence::Idle, at);
        assert!(beat(&space, owner, &a, &first, now).is_ok());
        assert!(beat(&space, owner, &a, &second, now).is_err());
        assert!(beat(&space, other, &a, &first, now).is_err());
        assert_eq!(leases.presence(&space, other, &a), Presence::Offline);
        assert_eq!(leases.presence(&space, owner, &b), Presence::Offline);
        assert!(beat(&space2, owner, &a, &second, now).is_ok());
        assert!(beat(&space, other, &b, &second, now).is_ok());
        assert!(beat(&space, owner, &a, &second, now + LEASE).is_ok());
        assert!(beat(&space, owner, &a, &first, now + LEASE).is_err());
    }
}
