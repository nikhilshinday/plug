//! An outbound bridge polls as one subscriber. Claims share the subscription
//! checkpoint with the worker, so two polls cannot both win the same delivery.
use super::*;
use plug_capability_api::agents::{BridgeSessionId, BridgeTarget, Presence};
use plug_net::PluginRequestContext;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct BridgeDelivery {
    target: BridgeTarget,
    claimed_by: Option<BridgeSessionId>,
    queued: bool,
}

impl BridgeDelivery {
    pub(super) fn status(&self) -> &'static str {
        if self.queued {
            "queued_in_sink"
        } else if self.claimed_by.is_some() {
            "bridge_indeterminate"
        } else {
            "bridge_pending"
        }
    }

    pub(super) fn new(target: BridgeTarget) -> Self {
        Self {
            target,
            claimed_by: None,
            queued: false,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Poll {
    sink: String,
    target: BridgeTarget,
    session: BridgeSessionId,
    presence: Presence,
    queued: Option<String>,
}

impl SubscriptionsPlugin {
    pub(super) async fn bridge_poll(&self, c: PluginRequestContext<'_>) -> Result<Value, ApiError> {
        let poll: Poll =
            serde_json::from_slice(&c.body).map_err(|_| invalid("invalid bridge poll"))?;
        let own = principal(c.actor).ok_or_else(denied)?;
        if c.actor.authentication_plugin.as_str() != "builtin.api_key" {
            return Err(denied());
        }
        let credential = c
            .actor
            .claims
            .get("credential_ref")
            .and_then(Value::as_str)
            .ok_or_else(denied)?;
        let now = SystemClock.now_ms();
        let sink = self.sinks.get(&poll.sink).ok_or_else(denied)?;
        let view = c.kernel.authorized_snapshot(c.actor, c.space_id).await?;
        let meta = view.space_meta().await?;
        let target = sink
            .bridge_target(&view, own)
            .await
            .map_err(|_| denied())?
            .ok_or_else(denied)?;
        if target != poll.target {
            return Err(denied());
        }
        // A receipt attests to an earlier claim. It cannot acquire or refresh
        // a presence lease, even when replayed after a daemon restart.
        if poll.queued.is_none() {
            sink.heartbeat(
                c.space_id,
                own,
                &target,
                &poll.session,
                poll.presence.clone(),
            )
            .map_err(|_| denied())?;
        }
        let raw = c.kernel.storage().snapshot(c.space_id).await?;
        if raw.space_meta().await?.head_rev != meta.head_rev {
            return Err(conflict());
        }
        let mut state = State::load(raw.as_ref(), now).await?;
        let empty = json!({"delivery":null});
        if poll.queued.is_none()
            && !matches!(
                poll.presence,
                Presence::Idle | Presence::Working | Presence::Starting
            )
        {
            return Ok(empty);
        }
        if !poll
            .queued
            .as_ref()
            .is_some_and(|id| state.batches.contains_key(id))
        {
            let request = plug_capability_api::notify::BridgePoll {
                snapshot: raw.as_ref(),
                view: &view,
                subscriber: own,
                credential,
                sink: sink.as_ref(),
                target: &target,
                session: &poll.session,
                queued: poll.queued.as_deref(),
                now_ms: now,
            };
            for source in &self.bridge_sources {
                if let Some(claim) = source.prepare(&request).await? {
                    drop(raw);
                    drop(view);
                    c.kernel
                        .invoke_plugin_command(
                            &claim.actor,
                            c.space_id,
                            claim.checkpoint,
                            None,
                            false,
                        )
                        .await?;
                    return Ok(json!({"delivery":claim.notification}));
                }
            }
        }
        drop(view);
        let eligible = |b: &Batch| {
            b.subscriber == own
                && b.credential == credential
                && b.finalized
                && b.expires > now
                && self.same_sink(&poll.sink, &b.sink)
                && b.bridge.as_ref().is_some_and(|r| r.target == target)
        };
        if let Some(id) = &poll.queued {
            let Some(b) = state.batches.get_mut(id).filter(|b| b.expires > now) else {
                // An acknowledged or expired batch has no receipt left to update.
                return Ok(empty);
            };
            if !eligible(b) {
                return Err(denied());
            }
            let delivery = b.bridge.as_mut().ok_or_else(denied)?;
            if delivery.claimed_by.as_ref() != Some(&poll.session) {
                return Err(denied());
            }
            if !delivery.queued {
                delivery.queued = true;
                let batch = b.clone();
                drop(raw);
                state.receipt(&batch, now, "queued_in_sink");
                self.checkpoint(c.kernel, c.space_id, meta.head_rev, &state)
                    .await?;
            }
            return Ok(empty);
        }
        let mut pending = state
            .batches
            .values()
            .filter(|b| eligible(b) && b.bridge.as_ref().is_some_and(|r| r.claimed_by.is_none()))
            .collect::<Vec<_>>();
        if pending.is_empty() {
            return Ok(empty);
        }
        pending.sort_by_key(|b| b.inbox_seq);
        let doc = ontology(raw.as_ref()).await?;
        let cfg = Settings::read(&doc)?;
        let identity = identity::identities(raw.as_ref(), &doc, c.space_id, now)
            .await?
            .into_iter()
            .find(|i| i.id == own && i.credential == credential)
            .ok_or_else(denied)?;
        drop(raw);
        for b in pending {
            // Recheck the caller's current permissions, including any narrower
            // ceiling carried by the subscription, before exposing references.
            let sub = state
                .subscriptions
                .get(&b.request.subscription_id)
                .filter(|d| d.def.rule.route.is_none());
            let rule = if b.implied {
                cfg.implied
                    .iter()
                    .find(|i| i.rule.id == b.request.subscription_id)
                    .map(|i| &i.rule)
            } else {
                state
                    .subscriptions
                    .get(&b.request.subscription_id)
                    .map(|d| &d.def.rule)
            };
            if !rule.is_some_and(|r| self.same_sink(&b.sink, &r.sink)) {
                continue;
            }
            let Some(actor) = identity.narrowed(sub) else {
                continue;
            };
            if plug_kernel::auth::enforce_actor_caveats(&actor, c.space_id, now).is_err() {
                continue;
            }
            let reader = c.kernel.authorized_snapshot(&actor, c.space_id).await?;
            if reader.space_meta().await?.head_rev != meta.head_rev {
                return Err(conflict());
            }
            if reader.get_node(own).await?.is_none()
                || !b.visible(&reader).await?
                || !b.still_routed(&reader, &actor, &cfg, &state, now).await?
            {
                continue;
            }
            drop(reader);
            let batch = b.clone();
            let id = &batch.request.delivery_id;
            // Persist before handing off. A lost response or a crash after the
            // local enqueue is indeterminate, never a reason to send twice.
            state
                .batches
                .get_mut(id)
                .and_then(|b| b.bridge.as_mut())
                .ok_or_else(conflict)?
                .claimed_by = Some(poll.session);
            state.receipt(&batch, now, "bridge_indeterminate");
            self.checkpoint(c.kernel, c.space_id, meta.head_rev, &state)
                .await?;
            return Ok(json!({"delivery":batch.request}));
        }
        Ok(empty)
    }
}
