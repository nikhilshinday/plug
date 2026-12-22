use super::*;
use plug_model::{Incarnation, SpaceId};
use serde::Serialize;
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

pub(super) const LEASE: Duration = Duration::from_secs(30);

struct Lease {
    principal: NodeId,
    session: BridgeSessionId,
    presence: Presence,
    until: Instant,
}

/// Ephemeral liveness only. Durable delivery ownership lives in the subscription
/// checkpoint, so a server restart cannot cause a second handoff.
#[derive(Default)]
pub(super) struct Bridges {
    presence: Mutex<BTreeMap<(SpaceId, BridgeTarget), Lease>>,
    hosts: Mutex<BTreeMap<(SpaceId, Incarnation, RuntimeHostId), HostLease>>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Owner {
    pub principal: NodeId,
    pub credential: String,
}

#[derive(Clone)]
pub(super) struct HostLease {
    pub caps: HostCapabilities,
    pub shares: Vec<conversation::Share>,
    pub owner: Owner,
    pub session: BridgeSessionId,
    pub received_at_ms: i64,
    until: Instant,
}

impl HostLease {
    pub fn new(
        caps: HostCapabilities,
        owner: Owner,
        session: BridgeSessionId,
        now: Instant,
    ) -> Self {
        Self {
            caps,
            shares: Vec::new(),
            owner,
            session,
            received_at_ms: SystemClock.now_ms(),
            until: now + LEASE,
        }
    }
}

impl Bridges {
    pub fn advertise(
        &self,
        space: &SpaceId,
        incarnation: Incarnation,
        lease: HostLease,
        now: Instant,
    ) -> Result<(), ApiError> {
        let mut hosts = self.hosts.lock().map_err(|_| denied())?;
        hosts.retain(|_, l| l.until > now);
        let key = (space.clone(), incarnation, lease.caps.host_id.clone());
        if hosts.get(&key).is_some_and(|prior| {
            prior.owner != lease.owner
                || prior.session != lease.session
                || prior.caps.provider != lease.caps.provider
        }) {
            return Err(denied());
        }
        hosts.insert(key, lease);
        Ok(())
    }

    pub fn live(
        &self,
        space: &SpaceId,
        incarnation: Incarnation,
        now: Instant,
    ) -> Result<Vec<HostLease>, ApiError> {
        let mut hosts = self.hosts.lock().map_err(|_| denied())?;
        hosts.retain(|_, l| l.until > now);
        Ok(hosts
            .iter()
            .filter(|((s, i, _), _)| s == space && *i == incarnation)
            .map(|(_, l)| l.clone())
            .collect())
    }
}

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
        let mut leases = self
            .presence
            .lock()
            .map_err(|_| DeliveryError::Unavailable)?;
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
        self.presence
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
    fn capabilities_are_exclusive_and_expire_by_server_time() {
        let leases = Bridges::default();
        let space = SpaceId::parse("test").unwrap();
        let incarnation = Incarnation::new();
        let now = Instant::now();
        let advertise = |session: &str, at| {
            let owner = Owner {
                principal: NodeId::parse("control").unwrap(),
                credential: "c".into(),
            };
            let caps: HostCapabilities = serde_json::from_value(json!({
                "host_id":"north","provider":"demo","display_name":"North","workspaces":[],"providers":[],
                "allowed_roles":[],"supports_spawn":false,"supports_stop":true,"supports_archive":false,
                "observed_at_ms":i64::MAX
            })).unwrap();
            leases.advertise(
                &space,
                incarnation,
                HostLease::new(caps, owner, BridgeSessionId::new(session).unwrap(), at),
                at,
            )
        };
        advertise("one", now).unwrap();
        assert!(advertise("two", now).is_err());
        assert_eq!(leases.live(&space, incarnation, now).unwrap().len(), 1);
        assert!(
            leases
                .live(&space, Incarnation::new(), now)
                .unwrap()
                .is_empty()
        );
        assert!(
            leases
                .live(&space, incarnation, now + LEASE)
                .unwrap()
                .is_empty()
        );
        advertise("two", now + LEASE).unwrap();
    }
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
