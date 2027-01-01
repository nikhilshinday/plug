//! Read-only pages, handed directly from the authenticated host to one waiting
//! reader. No transcript enters the graph, lifecycle outbox or delivery log.
use super::*;
use bridge::{HostLease, Owner};
use plug_model::{Incarnation, SpaceId};
use serde::Serialize;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::sync::oneshot;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Share {
    agent_node_id: NodeId,
    reader_node_id: NodeId,
    runtime_agent_id: RuntimeAgentId,
}

#[derive(Clone, PartialEq)]
struct Route {
    space: SpaceId,
    incarnation: Incarnation,
    owner: Owner,
    session: BridgeSessionId,
    target: BridgeTarget,
    share: Share,
}

impl Route {
    fn matches(&self, space: &SpaceId, incarnation: Incarnation, lease: &HostLease) -> bool {
        &self.space == space
            && self.incarnation == incarnation
            && self.owner == lease.owner
            && self.session == lease.session
            && self.target.provider == lease.caps.provider
            && self.target.host_id == lease.caps.host_id
            && lease.shares.contains(&self.share)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Query {
    agent_node_id: NodeId,
    expected_address: String,
    before: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Role {
    User,
    Assistant,
}

// A display hint for existing text only. This does not allow the host to
// introduce other timeline content, roles or trusted sender identities.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Presentation {
    PlugHeartbeat,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Message {
    role: Role,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    presentation: Option<Presentation>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    messages: Vec<Message>,
    before: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Reply {
    pub host_id: RuntimeHostId,
    pub provider: ProviderId,
    pub session: BridgeSessionId,
    request_id: NodeId,
    page: Option<Page>,
}

struct Pending {
    id: NodeId,
    route: Route,
    before: Option<String>,
    claimed: bool,
    tx: oneshot::Sender<Option<Page>>,
}

#[derive(Default)]
pub(super) struct Requests(Mutex<Vec<Pending>>);

impl Requests {
    pub fn poll(
        &self,
        space: &SpaceId,
        incarnation: Incarnation,
        lease: &HostLease,
    ) -> Result<Value, ApiError> {
        let mut requests = self.0.lock().map_err(|_| denied())?;
        requests.retain(|r| !r.tx.is_closed());
        let Some(r) = requests
            .iter_mut()
            .find(|r| !r.claimed && r.route.matches(space, incarnation, lease))
        else {
            return Ok(Value::Null);
        };
        r.claimed = true;
        Ok(json!({"request_id":r.id,"share":r.route.share,"before":r.before}))
    }

    pub fn complete(
        &self,
        space: &SpaceId,
        incarnation: Incarnation,
        lease: &HostLease,
        reply: Reply,
    ) -> Result<(), ApiError> {
        let mut requests = self.0.lock().map_err(|_| denied())?;
        let index = requests
            .iter()
            .position(|r| {
                r.claimed && r.id == reply.request_id && r.route.matches(space, incarnation, lease)
            })
            .ok_or_else(denied)?;
        requests
            .remove(index)
            .tx
            .send(reply.page)
            .map_err(|_| denied())
    }
}

impl AgentsPlugin {
    // Resolve from a fresh authorized snapshot both before and after the wait.
    // Never keep a database transaction open across a host round trip.
    async fn conversation_route(
        &self,
        c: &PluginQueryContext<'_>,
        q: &Query,
    ) -> Result<Route, ApiError> {
        let view = c.kernel.authorized_snapshot(c.actor, c.space_id).await?;
        let meta = view.space_meta().await?;
        let doc = view
            .get_ontology_arc(meta.ontology_rev)
            .await?
            .ok_or_else(denied)?;
        let cfg = Settings::read(&doc)?;
        let reader_node_id = serde_json::from_value(
            c.actor
                .claims
                .get("principal_node_id")
                .cloned()
                .ok_or_else(denied)?,
        )
        .map_err(|_| denied())?;
        let ctx = ExprEvalCtx {
            space_id: c.space_id,
            actor: c.actor,
            reader: &view,
            ontology: Some(&doc),
            vars: [("params".into(), c.params.clone())].into(),
            now_ms: SystemClock.now_ms(),
        };
        if !self.allowed(&cfg.conversation_when, &ctx).await
            || view
                .get_node(reader_node_id)
                .await?
                .is_none_or(|n| n.fields.get("active") == Some(&json!(false)))
        {
            return Err(denied());
        }
        let node = view.get_node(q.agent_node_id).await?.ok_or_else(denied)?;
        let Some(Address::Remote(target)) = cfg.address(&node) else {
            return Err(denied());
        };
        if q.expected_address
            != format!(
                "{}/{}",
                target.host_id.as_str(),
                target.runtime_agent_id.as_str()
            )
        {
            return Err(denied());
        }
        let share = Share {
            agent_node_id: node.id,
            reader_node_id,
            runtime_agent_id: target.runtime_agent_id.clone(),
        };
        let lease = self
            .bridges
            .live(c.space_id, meta.incarnation, Instant::now())?
            .into_iter()
            .find(|l| {
                l.caps.host_id == target.host_id
                    && l.caps.provider == target.provider
                    && l.shares.contains(&share)
            })
            .ok_or_else(denied)?;
        let raw = c.kernel.storage().snapshot(c.space_id).await?;
        if raw.space_meta().await?.head_rev != meta.head_rev {
            return Err(denied());
        }
        lifecycle::verify_owner(
            raw.as_ref(),
            &cfg,
            lease.owner.principal,
            &target.host_id,
            &target.provider,
        )
        .await?;
        Ok(Route {
            space: c.space_id.clone(),
            incarnation: meta.incarnation,
            owner: lease.owner,
            session: lease.session,
            target,
            share,
        })
    }

    pub(super) async fn conversation(&self, c: PluginQueryContext<'_>) -> Result<Value, ApiError> {
        let q: Query = serde_json::from_value(c.params.clone())
            .map_err(|_| invalid("invalid conversation request"))?;
        if q.before.as_ref().is_some_and(|s| s.len() > 128) {
            return Err(invalid("invalid cursor"));
        }
        let route = self.conversation_route(&c, &q).await?;
        let id = NodeId::new();
        let (tx, rx) = oneshot::channel();
        {
            let mut requests = self.conversations.0.lock().map_err(|_| denied())?;
            requests.retain(|r| !r.tx.is_closed());
            if requests.len() >= 64 || requests.iter().any(|r| r.route == route) {
                return Err(invalid("conversation request already pending or busy"));
            }
            requests.push(Pending {
                id,
                route: route.clone(),
                before: q.before.clone(),
                claimed: false,
                tx,
            });
        }
        let result = tokio::time::timeout(Duration::from_secs(25), rx).await;
        self.conversations
            .0
            .lock()
            .map_err(|_| denied())?
            .retain(|r| r.id != id);
        let page = result
            .ok()
            .and_then(Result::ok)
            .flatten()
            .ok_or_else(|| invalid("host could not load the conversation"))?;
        if route != self.conversation_route(&c, &q).await? {
            return Err(denied());
        }
        Ok(json!(page))
    }
}
