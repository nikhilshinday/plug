//! Authenticated host advertisement, single-use handoff and receipt replay.
use super::dispatch::{claim, complete, lookup};
use super::*;
use bridge::HostLease;

pub(super) fn supports(
    caps: &HostCapabilities,
    kind: LifecycleCommandKind,
    spec: Option<&SpawnAgentSpec>,
) -> bool {
    match kind {
        LifecycleCommandKind::Spawn => spec.is_some_and(|s| caps.allows_spawn(s)),
        LifecycleCommandKind::Stop => caps.supports_stop,
        LifecycleCommandKind::Archive => caps.supports_archive,
    }
}

// Only a dedicated control principal may represent a host. Ordinary agent
// credentials, even from that same host, can never read another agent's prompt.
pub(crate) async fn verify_owner(
    r: &dyn StorageReader,
    cfg: &Settings,
    id: NodeId,
    host: &RuntimeHostId,
    provider: &ProviderId,
) -> Result<(), ApiError> {
    let node = r.get_node(id).await?.ok_or_else(denied)?;
    if node.fields.get("active") != Some(&json!(true))
        || !matches!(cfg.address(&node),
        Some(Address::Remote(t)) if &t.host_id == host && &t.provider == provider && t.runtime_agent_id.as_str() == "bridge")
    {
        return Err(denied());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Advertisement {
    session: BridgeSessionId,
    capabilities: HostCapabilities,
    #[serde(default)]
    conversation_shares: Vec<conversation::Share>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Poll {
    host_id: RuntimeHostId,
    provider: ProviderId,
    session: BridgeSessionId,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Complete {
    session: BridgeSessionId,
    result: LifecycleCommandResult,
}

impl AgentsPlugin {
    pub(crate) async fn host_request(
        &self,
        c: PluginRequestContext<'_>,
    ) -> Result<Value, ApiError> {
        let name = c.path.trim_matches('/');
        if c.actor.authentication_plugin.as_str() != "builtin.api_key" {
            return Err(denied());
        }
        let owner = Owner {
            principal: serde_json::from_value(
                c.actor
                    .claims
                    .get("principal_node_id")
                    .cloned()
                    .ok_or_else(denied)?,
            )
            .map_err(|_| denied())?,
            credential: c
                .actor
                .claims
                .get("credential_ref")
                .and_then(Value::as_str)
                .ok_or_else(denied)?
                .to_owned(),
        };
        let view = c.kernel.authorized_snapshot(c.actor, c.space_id).await?;
        let meta = view.space_meta().await?;
        let doc = view
            .get_ontology_arc(meta.ontology_rev)
            .await?
            .ok_or_else(denied)?;
        let cfg = Settings::read(&doc)?;
        let now = SystemClock.now_ms();
        if name == "bridge/capabilities" {
            if c.body.len() > 262144 {
                return Err(invalid("host advertisement too large"));
            }
            let Advertisement {
                session,
                capabilities: caps,
                conversation_shares,
            } = serde_json::from_slice(&c.body)
                .map_err(|_| invalid("invalid host advertisement"))?;
            verify_owner(&view, &cfg, owner.principal, &caps.host_id, &caps.provider).await?;
            let instant = Instant::now();
            let mut lease = HostLease::new(caps, owner, session, instant);
            lease.shares = conversation_shares;
            self.bridges
                .advertise(c.space_id, meta.incarnation, lease.clone(), instant)?;
            let mut result = json!({"registered":true,"received_at_ms":now});
            if !lease.shares.is_empty() {
                result["conversation"] =
                    self.conversations
                        .poll(c.space_id, meta.incarnation, &lease)?;
            }
            return Ok(result);
        }
        if name == "bridge/conversation" {
            if c.body.len() > 524288 {
                return Err(invalid("conversation page too large"));
            }
            let reply: conversation::Reply = serde_json::from_slice(&c.body)
                .map_err(|_| invalid("invalid conversation page"))?;
            verify_owner(
                &view,
                &cfg,
                owner.principal,
                &reply.host_id,
                &reply.provider,
            )
            .await?;
            let lease = self
                .bridges
                .live(c.space_id, meta.incarnation, Instant::now())?
                .into_iter()
                .find(|l| {
                    l.owner == owner
                        && l.session == reply.session
                        && l.caps.host_id == reply.host_id
                        && l.caps.provider == reply.provider
                })
                .ok_or_else(denied)?;
            self.conversations
                .complete(c.space_id, meta.incarnation, &lease, reply)?;
            return Ok(json!({"received":true}));
        }
        if name == "bridge/commands/poll" {
            let poll: Poll =
                serde_json::from_slice(&c.body).map_err(|_| invalid("invalid command poll"))?;
            for attempt in 0..4 {
                let view = c.kernel.authorized_snapshot(c.actor, c.space_id).await?;
                let meta = view.space_meta().await?;
                let raw = c.kernel.storage().snapshot(c.space_id).await?;
                if raw.space_meta().await?.head_rev != meta.head_rev {
                    if attempt < 3 {
                        continue;
                    }
                    return Err(conflict());
                }
                let doc = view
                    .get_ontology_arc(meta.ontology_rev)
                    .await?
                    .ok_or_else(denied)?;
                let cfg = Settings::read(&doc)?;
                let now = SystemClock.now_ms();
                verify_owner(&view, &cfg, owner.principal, &poll.host_id, &poll.provider).await?;
                let lease = self
                    .bridges
                    .live(c.space_id, meta.incarnation, Instant::now())?
                    .into_iter()
                    .find(|l| {
                        l.caps.host_id == poll.host_id
                            && l.caps.provider == poll.provider
                            && l.owner == owner
                            && l.session == poll.session
                    })
                    .ok_or_else(denied)?;
                let entry =
                    next_pending(raw.as_ref(), now, Some(&poll.host_id), Some(&owner)).await?;
                drop(raw);
                drop(view);
                let mut commands = Vec::new();
                if let Some(e) = entry {
                    let available = e.route.provider == poll.provider
                        && supports(&lease.caps, e.command.kind, e.command.spec.as_ref());
                    match claim(
                        c.kernel,
                        c.space_id,
                        &e.command.command_id,
                        Some(poll.session.clone()),
                        available,
                        meta.head_rev,
                    )
                    .await
                    {
                        Ok(true) => commands.push(LifecycleCommand {
                            status: LifecycleStatus::Claimed,
                            ..e.command
                        }),
                        Ok(false) => {}
                        Err(err) if err.code == ErrorCode::WriteConflict && attempt < 3 => continue,
                        Err(err) => return Err(err),
                    }
                }
                return Ok(json!({"commands":commands}));
            }
            return Err(conflict());
        }
        let (view, raw, cfg) = {
            let mut attempt = 0;
            loop {
                let view = c.kernel.authorized_snapshot(c.actor, c.space_id).await?;
                let meta = view.space_meta().await?;
                let raw = c.kernel.storage().snapshot(c.space_id).await?;
                if raw.space_meta().await?.head_rev == meta.head_rev {
                    let doc = view
                        .get_ontology_arc(meta.ontology_rev)
                        .await?
                        .ok_or_else(denied)?;
                    let cfg = Settings::read(&doc)?;
                    break (view, raw, cfg);
                }
                attempt += 1;
                if attempt >= 4 {
                    return Err(conflict());
                }
            }
        };
        let id = name
            .strip_prefix("bridge/commands/")
            .and_then(|s| s.strip_suffix("/complete"))
            .ok_or_else(|| ApiError::new(ErrorCode::NotFound, "unknown agent route"))?;
        let Complete { session, result } =
            serde_json::from_slice(&c.body).map_err(|_| invalid("invalid completion"))?;
        let e = lookup(raw.as_ref(), id, now).await?;
        let host = result.host_id.as_ref().ok_or_else(denied)?;
        if e.command.host_id != result.host_id
            || e.route.owner.as_ref() != Some(&owner)
            || e.claimed_by.as_ref() != Some(&session)
        {
            return Err(denied());
        }
        verify_owner(&view, &cfg, owner.principal, host, &e.route.provider).await?;
        drop(raw);
        drop(view);
        if let Some(prior) = &e.result {
            if prior != &result {
                return Err(conflict());
            }
        } else {
            complete(c.kernel, c.space_id, id, &result, Some(session)).await?;
        }
        Ok(json!({"command_id":id,"status":result.status}))
    }
}
