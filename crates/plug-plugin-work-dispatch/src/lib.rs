//! Ontology-driven, per-space dispatch of ready graph work. Commit hooks
//! only wake a worker. All irreversible handoffs follow a durable claim.
//!
//! Use `status`, `ready` and `history` for inspection. In a preview, `load`
//! counts active items and outstanding reservations. `planned` counts earlier
//! eligible items in this sweep. The effective limit is the lower configured
//! cap. Manager routes select one active recipient in breadth-first order.
//!
//! Claims are at most once. After an interrupted handoff, check the receiver
//! before issuing `dispatch.reset_cooldown`. An ordinary `dispatch.evaluate`
//! preserves deduplication. The recipient decides whether to act on the offer.
mod config;
mod evaluate;
mod state;
#[cfg(test)]
mod tests;
mod worker;

use async_trait::async_trait;
use config::{DispatchRule, Settings};
use plug_capability_api::notify::{Notification, NotificationSink};
use plug_kernel::Kernel;
use plug_model::*;
use plug_net::{PluginExtension, PluginQueryContext};
use plug_plugin_api::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use state::{Attempt, Record, State, Status};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};
use tokio::sync::{Notify, watch};

pub const ID: &str = "plug.work_dispatch";
const SYSTEM: &str = "plug-work-dispatch";

fn invalid(msg: &str) -> ApiError {
    ApiError::new(ErrorCode::InvalidRequest, msg)
}
fn denied() -> ApiError {
    ApiError::new(ErrorCode::Forbidden, "dispatch access denied")
}
fn conflict() -> ApiError {
    ApiError::new(ErrorCode::WriteConflict, "dispatch inputs changed")
}

async fn ontology(
    r: &dyn StorageReader,
    meta: &SpaceMeta,
) -> Result<Arc<OntologyDocument>, ApiError> {
    r.get_ontology_arc(meta.ontology_rev)
        .await?
        .ok_or_else(|| invalid("missing ontology"))
}

#[derive(Clone)]
pub struct WorkDispatchPlugin {
    wake: Arc<Notify>,
    sink: Arc<dyn NotificationSink>,
    evaluator: Arc<dyn ExprEvaluator>,
    bridge_enabled: bool,
}

impl WorkDispatchPlugin {
    pub fn new(sink: Arc<dyn NotificationSink>, evaluator: Arc<dyn ExprEvaluator>) -> Self {
        Self {
            wake: Default::default(),
            sink,
            evaluator,
            bridge_enabled: false,
        }
    }

    /// Enable remote reservations only when the host registers this bridge source.
    pub fn with_bridge(mut self) -> Self {
        self.bridge_enabled = true;
        self
    }

    async fn authorize(&self, expr: Option<&str>, ctx: ExprEvalCtx<'_>) -> Result<(), ApiError> {
        // The controls and audit span the entire space.
        if ctx.actor.caveats.allowed_targets.is_some() {
            return Err(denied());
        }
        plug_kernel::auth::enforce_actor_caveats(ctx.actor, ctx.space_id, ctx.now_ms)?;
        if self
            .evaluator
            .eval_bool(expr.ok_or_else(denied)?, &ctx)
            .await
            .unwrap_or(false)
        {
            Ok(())
        } else {
            Err(denied())
        }
    }
}

#[async_trait]
impl HookPlugin for WorkDispatchPlugin {
    fn id(&self) -> &str {
        ID
    }
    async fn on_after_commit(&self, _: &SpaceId, _: &CommittedEntry) -> Result<(), ApiError> {
        self.wake.notify_one();
        Ok(())
    }
}

#[async_trait]
impl GraphPlugin for WorkDispatchPlugin {
    fn manifest(&self) -> GraphPluginManifest {
        GraphPluginManifest {
            plugin_id: ID.into(),
            skills: vec![],
            traits: vec![],
            default_node_types: Default::default(),
            default_edge_types: Default::default(),
            commands: [
                ("dispatch.pause", "Pause delivery in this space"),
                ("dispatch.resume", "Resume delivery and sweep ready work"),
                ("dispatch.evaluate", "Request an immediate readiness sweep"),
                ("dispatch.reset_cooldown", "Reset deduplication for one work item"),
                ("checkpoint", "Internal conditional dispatch checkpoint"),
            ]
            .into_iter()
            .map(|(name, description)| PluginCommandSpec {
                name: name.into(),
                description: description.into(),
                params_schema: match name {
                    "checkpoint" => json!({"type":"object"}),
                    "dispatch.reset_cooldown" => json!({"type":"object","required":["work_node_id"],
                        "properties":{"work_node_id":{"type":"string"}},"additionalProperties":false}),
                    _ => json!({"type":"object","additionalProperties":false}),
                },
            })
            .collect(),
        }
    }

    fn validate_ontology(&self, ctx: &OntologyCompileView<'_>) -> Result<(), ApiError> {
        Settings::read(ctx.ontology)?.validate(ctx.ontology, self.evaluator.as_ref())
    }

    async fn handle_command(
        &self,
        space: &SpaceId,
        actor: &ActorContext,
        cmd: &PluginCommand,
        r: &dyn StorageReader,
        now: i64,
    ) -> Result<PluginCommandPlan, ApiError> {
        let meta = r.space_meta().await?;
        let params = &cmd.params;
        let next = if cmd.name == "checkpoint" {
            if actor != &ActorContext::system(SYSTEM) {
                return Err(denied());
            }
            if params["base"] != json!(meta.head_rev)
                || params["incarnation"] != json!(meta.incarnation)
            {
                return Err(conflict());
            }
            let mut state: State = serde_json::from_value(params["state"].clone())
                .map_err(|_| invalid("invalid checkpoint"))?;
            // Our own state-only revision needs no subsequent sweep. Never
            // advance past a concurrent graph update when recording a receipt.
            if state.cursor_rev == meta.head_rev {
                state.cursor_rev = meta.head_rev.next();
            }
            state
        } else {
            let doc = ontology(r, &meta).await?;
            let cfg = Settings::read(&doc)?;
            self.authorize(
                cfg.manage_when.as_deref(),
                ExprEvalCtx {
                    space_id: space,
                    actor,
                    now_ms: now,
                    reader: r,
                    ontology: Some(&doc),
                    vars: [("command".into(), json!(cmd))].into(),
                },
            )
            .await?;
            let mut state = State::load(r, now).await?;
            if cmd.name == "dispatch.reset_cooldown" {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Reset {
                    work_node_id: NodeId,
                }
                let reset: Reset = serde_json::from_value(params.clone())
                    .map_err(|_| invalid("expected work_node_id"))?;
                if state.attempts.values().any(|a| {
                    a.work_node_id == reset.work_node_id && a.last_status == Status::Dispatching
                }) {
                    return Err(invalid("handoff in flight"));
                }
                state
                    .attempts
                    .retain(|_, a| a.work_node_id != reset.work_node_id);
            } else {
                if params != &json!({}) {
                    return Err(invalid("expected empty parameters"));
                }
                match cmd.name.as_str() {
                    "dispatch.pause" => state.paused = true,
                    "dispatch.resume" => state.paused = false,
                    "dispatch.evaluate" => {}
                    _ => return Err(invalid("unknown dispatch command")),
                }
            }
            state.next_wake_ms = Some(now);
            state
        };
        Ok(PluginCommandPlan {
            plugin_state_ops: vec![PluginStateOp::Set {
                plugin_id: ID.into(),
                key: b"state".to_vec(),
                value: serde_json::to_vec(&next).map_err(|_| invalid("invalid dispatch state"))?,
                expires_at_ms: None,
            }],
            intents: vec![PluginIntent {
                plugin_id: ID.into(),
                target: None,
                kind: cmd.name.clone(),
                payload: json!([meta.incarnation, meta.head_rev]),
            }],
            ..Default::default()
        })
    }

    async fn before_commit_mutate(&self, ctx: &mut MutationPhaseCtx<'_>) -> Result<(), ApiError> {
        for intent in ctx.intents {
            let meta = ctx.reader.space_meta().await?;
            if intent.payload != json!([meta.incarnation, meta.head_rev]) {
                return Err(conflict());
            }
        }
        Ok(())
    }
}

#[async_trait]
impl PluginExtension for WorkDispatchPlugin {
    fn plugin_id(&self) -> &str {
        ID
    }
    fn start(&self, kernel: Arc<Kernel>, stop: watch::Receiver<bool>) {
        tokio::spawn(self.clone().run(kernel, stop));
    }

    async fn query(&self, c: PluginQueryContext<'_>) -> Result<Value, ApiError> {
        let now = SystemClock.now_ms();
        let r = c.kernel.storage().snapshot(c.space_id).await?;
        let meta = r.space_meta().await?;
        let doc = ontology(r.as_ref(), &meta).await?;
        let cfg = Settings::read(&doc)?;
        if c.actor
            .caveats
            .allowed_actions
            .as_ref()
            .is_some_and(|actions| !actions.iter().any(|action| action.as_str() == "read_node"))
        {
            return Err(denied());
        }
        self.authorize(
            cfg.inspect_when.as_deref(),
            ExprEvalCtx {
                space_id: c.space_id,
                actor: c.actor,
                reader: r.as_ref(),
                now_ms: now,
                ontology: Some(&doc),
                vars: [("query".into(), json!(c.name))].into(),
            },
        )
        .await?;
        let mut state = State::load(r.as_ref(), now).await?;
        match c.name {
            "status" => Ok(json!({"enabled":cfg.enabled,"paused":state.paused,
                "cursor_rev":state.cursor_rev,"rule_count":cfg.rules.len()})),
            "ready" => {
                let items = self.plan(r.as_ref(), &doc, &cfg, &mut state, now).await?;
                Ok(json!({"items":items}))
            }
            "history" => {
                let limit = c
                    .params
                    .get("limit")
                    .map(|n| n.as_u64().ok_or_else(|| invalid("invalid history limit")))
                    .transpose()?
                    .unwrap_or(50)
                    .min(state::HISTORY_LIMIT as u64) as usize;
                Ok(json!({"history":state.history.iter().take(limit).collect::<Vec<_>>()}))
            }
            _ => Err(ApiError::new(ErrorCode::NotFound, "unknown dispatch query")),
        }
    }
}
