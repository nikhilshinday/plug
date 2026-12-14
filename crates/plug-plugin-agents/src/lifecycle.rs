//! Durable per-space outbox. A claim is committed before handing work to a
//! runtime. A lost reply must never cause another spawn.
use super::*;
mod dispatch;
mod host;
use bridge::Owner;
use dispatch::checkpoint_plan;
pub(super) use dispatch::run_local;
use host::supports;
pub(super) use host::verify_owner;
use plug_model::graph::JsonMap;
use plug_model::{Commit, Endpoint, EndpointInput, Incarnation, NodeRef, Op, Revision, SpaceId};
use plug_plugin_api::{PluginCommandSpec, PluginIntent, PluginStateOp};
use serde::Serialize;
use std::time::Instant;

const SYSTEM: &str = "plug-agents";
const PREFIX: &str = "lifecycle/";
const RETENTION: i64 = 7 * 86_400_000;
const MAX_PENDING_AGE: i64 = 5 * 60_000;
const SPAWN: &str = "agent.spawn";
const STOP: &str = "agent.stop";
const ARCHIVE: &str = "agent.archive";

pub(super) fn denied() -> ApiError {
    ApiError::new(ErrorCode::Forbidden, "agent operation not permitted")
}
fn conflict() -> ApiError {
    ApiError::new(ErrorCode::WriteConflict, "agent state changed")
}

pub(super) fn commands() -> Vec<PluginCommandSpec> {
    let spawn = json!({
        "type":"object", "required":["spec"], "additionalProperties":false,
        "properties":{
            "agent_node_id":{"type":"string"}, "host_id":{"type":"string"},
            "spec":{
                "type":"object", "additionalProperties":false,
                "required":["name","role","workspace_id","runtime_provider","model","initial_prompt"],
                "properties":{
                    "name":{"type":"string"}, "role":{"type":"string"},
                    "workspace_id":{"type":"string"}, "runtime_provider":{"type":"string"},
                    "model":{"type":"string"}, "thinking_option_id":{"type":["string","null"]},
                    "features":{"type":"array","items":{"type":"string"}},
                    "initial_prompt":{"type":"string"}, "project_id":{"type":["string","null"]},
                    "metadata":{"type":"object"}
                }
            }
        }
    });
    let manage = json!({
        "type":"object", "required":["agent_node_id"], "additionalProperties":false,
        "properties":{"agent_node_id":{"type":"string"},"expected_address":{"type":"string"}}
    });
    [
        (SPAWN, "Spawn an agent on an eligible host", spawn),
        (STOP, "Interrupt a bound agent", manage.clone()),
        (ARCHIVE, "Archive a bound agent", manage),
    ]
    .into_iter()
    .map(|(name, description, params_schema)| PluginCommandSpec {
        name: name.into(),
        description: description.into(),
        params_schema,
    })
    .collect()
}

// One command per commit. This identifier is stable across idempotency replays,
// including a replay after the command has already been claimed or completed.
fn command_id(incarnation: Incarnation, revision: Revision) -> String {
    format!("{incarnation}-{:020}", revision.0)
}
pub(super) fn receipt(name: &str, params: &Value, commit: &Commit) -> JsonMap {
    if !matches!(name, SPAWN | STOP | ARCHIVE) {
        return JsonMap::new();
    }
    let agent = commit
        .results
        .first()
        .and_then(|op| op.node_id)
        .map(|id| json!(id))
        .unwrap_or_else(|| params["agent_node_id"].clone());
    JsonMap::from_iter([
        (
            "command_id".into(),
            json!(command_id(commit.incarnation, commit.revision)),
        ),
        ("agent_node_id".into(), agent),
        ("status".into(), json!(LifecycleStatus::Pending)),
    ])
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Spawn {
    agent_node_id: Option<NodeId>,
    host_id: Option<RuntimeHostId>,
    spec: SpawnAgentSpec,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manage {
    agent_node_id: NodeId,
    // Optional compare-and-set for clients confirming an address seen earlier.
    expected_address: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Route {
    provider: ProviderId,
    id_field: String,
    owner: Option<Owner>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Entry {
    pub command: LifecycleCommand,
    route: Route,
    claimed_by: Option<BridgeSessionId>,
    result: Option<LifecycleCommandResult>,
}
impl Entry {
    pub fn summary(&self) -> Value {
        let c = &self.command;
        json!({"command_id":c.command_id,"kind":c.kind,"agent_node_id":c.agent_node_id,
            "host_id":c.host_id,"runtime_agent_id":c.runtime_agent_id,
            "status":c.status,"created_at_ms":c.created_at_ms,
            "requested_by":c.requested_by,"result":self.result})
    }

    fn expires(&self) -> i64 {
        self.command.created_at_ms.saturating_add(MAX_PENDING_AGE)
    }

    // Dispatch uses a narrow index. Idle local workers and host polls never
    // need to deserialize the space's command history (or other hosts' prompts).
    fn stage(&self, ops: &mut Vec<PluginStateOp>, now: i64) -> Result<(), ApiError> {
        let c = &self.command;
        let key = format!(
            "{}{}",
            queue_prefix(c.host_id.as_ref(), self.route.owner.as_ref()),
            c.command_id
        )
        .into_bytes();
        let pending = c.status == LifecycleStatus::Pending;
        ops.push(if pending {
            PluginStateOp::Set {
                plugin_id: ID.into(),
                key,
                value: c.command_id.as_bytes().to_vec(),
                expires_at_ms: Some(self.expires()),
            }
        } else {
            PluginStateOp::Delete {
                plugin_id: ID.into(),
                key,
            }
        });
        ops.push(PluginStateOp::Set {
            plugin_id: ID.into(),
            key: format!("{PREFIX}{}", c.command_id).into_bytes(),
            value: serde_json::to_vec(self).map_err(|_| invalid("invalid agent command"))?,
            expires_at_ms: match c.status {
                LifecycleStatus::Pending => Some(self.expires() + RETENTION),
                LifecycleStatus::Claimed => None,
                _ => Some(now + RETENTION),
            },
        });
        Ok(())
    }

    fn fail(&mut self, error: &str, at: i64) {
        self.command.status = LifecycleStatus::Failed;
        self.command.spec = None;
        self.result = Some(LifecycleCommandResult {
            status: CompletionStatus::Failed,
            runtime_agent_id: None,
            host_id: self.command.host_id.clone(),
            error: Some(error.into()),
            completed_at_ms: at,
        });
    }

    async fn target(&self, r: &dyn StorageReader, cfg: &Settings) -> Result<Node, ApiError> {
        let c = &self.command;
        let node = r.get_node(c.agent_node_id).await?.ok_or_else(conflict)?;
        let binding = cfg.binding(node.node_type.as_str()).ok_or_else(conflict)?;
        if binding.provider != self.route.provider || binding.id_field != self.route.id_field {
            return Err(conflict());
        }
        let address = node.fields.get(&binding.id_field);
        if let Some(id) = &c.runtime_agent_id {
            if c.status == LifecycleStatus::Pending
                && node.fields.get("active") == Some(&json!(false))
            {
                return Err(conflict());
            }
            if address != Some(&json!(qualified(c.host_id.as_ref(), id))) {
                return Err(conflict());
            }
        } else if let Some(spec) = &c.spec
            && (address.is_some()
                || node.fields.get("active") != Some(&json!(true))
                || spawn_fields(spec)
                    .iter()
                    .any(|(k, v)| node.fields.get(k) != Some(v)))
        {
            return Err(conflict());
        }
        if let Some(project) = c.spec.as_ref().and_then(|s| s.project_id) {
            let edge = cfg.project_edge.as_deref().ok_or_else(conflict)?.into();
            if !r
                .has_edge(node.id, &edge, &Endpoint::Local(project))
                .await?
            {
                return Err(conflict());
            }
        }
        Ok(node)
    }
}

fn queue_prefix(host: Option<&RuntimeHostId>, owner: Option<&Owner>) -> String {
    match (host, owner) {
        (Some(h), Some(o)) => format!(
            "queue/remote/{}/{}/{}/",
            h.as_str(),
            o.principal,
            o.credential
        ),
        _ => "queue/local/".to_owned(),
    }
}

async fn next_pending(
    r: &dyn StorageReader,
    now: i64,
    host: Option<&RuntimeHostId>,
    owner: Option<&Owner>,
) -> Result<Option<Entry>, ApiError> {
    let prefix = queue_prefix(host, owner);
    let rows = r
        .scan_plugin_state(&ID.into(), prefix.as_bytes(), now, 1)
        .await?;
    let Some((_, bytes)) = rows.first() else {
        return Ok(None);
    };
    let id = std::str::from_utf8(bytes).map_err(|_| invalid("invalid queue index"))?;
    let entry = dispatch::lookup(r, id, now).await?;
    if entry.command.status != LifecycleStatus::Pending
        || entry.command.host_id.as_ref() != host
        || entry.route.owner.as_ref() != owner
    {
        return Err(denied());
    }
    Ok(Some(entry))
}

fn qualified(host: Option<&RuntimeHostId>, id: &RuntimeAgentId) -> String {
    match host {
        Some(host) => format!("{}/{}", host.as_str(), id.as_str()),
        None => id.as_str().into(),
    }
}

pub(super) struct LifecycleState(pub Vec<Entry>);
impl LifecycleState {
    pub async fn load(r: &dyn StorageReader, now: i64) -> Result<Self, ApiError> {
        let rows = r
            .scan_plugin_state(&ID.into(), PREFIX.as_bytes(), now, i64::MAX as usize)
            .await?;
        let mut entries = Vec::new();
        for (_, data) in rows {
            let mut entry: Entry =
                serde_json::from_slice(&data).map_err(|_| invalid("invalid lifecycle state"))?;
            // Expiring the queue index prevents any future handoff, even when
            // the host never reconnects. Reflect that outcome without a write.
            if entry.command.status == LifecycleStatus::Pending && entry.expires() <= now {
                entry.fail(
                    "Expired before the host claimed the command",
                    entry.expires(),
                );
            }
            entries.push(entry);
        }
        Ok(Self(entries))
    }
    pub fn latest(&self, id: NodeId) -> Option<&Entry> {
        self.0.iter().rev().find(|e| e.command.agent_node_id == id)
    }
}

fn spawn_fields(spec: &SpawnAgentSpec) -> JsonMap {
    JsonMap::from_iter([
        ("name".into(), json!(spec.name)),
        ("role".into(), json!(spec.role)),
        ("provider".into(), json!(spec.runtime_provider)),
        ("model".into(), json!(spec.model)),
        ("active".into(), json!(true)),
    ])
}

// The head check binds graph reads, authorization, pending-command exclusion
// and the private state transition to the same snapshot inside the sequencer.
fn plan(head: Revision) -> PluginCommandPlan {
    PluginCommandPlan {
        intents: vec![PluginIntent {
            plugin_id: ID.into(),
            kind: "check".into(),
            target: None,
            payload: json!(head),
        }],
        ..Default::default()
    }
}
pub(super) async fn stage(ctx: &mut MutationPhaseCtx<'_>) -> Result<(), ApiError> {
    for intent in ctx.intents {
        if intent.kind == "check" {
            if intent.payload != json!(ctx.reader.space_meta().await?.head_rev) {
                return Err(conflict());
            }
        } else if intent.kind == SPAWN {
            let (route, request): (Route, Spawn) = serde_json::from_value(intent.payload.clone())
                .map_err(|_| invalid("invalid spawn intent"))?;
            // The ID allocator runs after command lowering. Use the real staged
            // node, including custom space-specific allocation schemes.
            let node = ctx
                .nodes
                .values()
                .next()
                .filter(|n| {
                    ctx.nodes.len() == 1 && request.agent_node_id.is_none_or(|id| id == n.id)
                })
                .ok_or_else(conflict)?;
            let meta = ctx.reader.space_meta().await?;
            let entry = Entry {
                command: LifecycleCommand {
                    command_id: command_id(meta.incarnation, meta.head_rev.next()),
                    host_id: request.host_id,
                    agent_node_id: node.id,
                    kind: LifecycleCommandKind::Spawn,
                    requested_by: ctx.actor.id.clone(),
                    created_at_ms: ctx.now_ms,
                    status: LifecycleStatus::Pending,
                    spec: Some(request.spec),
                    runtime_agent_id: None,
                },
                route,
                claimed_by: None,
                result: None,
            };
            entry.stage(ctx.plugin_state_ops, ctx.now_ms)?;
        }
    }
    Ok(())
}

impl AgentsPlugin {
    pub(super) async fn allowed(&self, expr: &Option<String>, ctx: &ExprEvalCtx<'_>) -> bool {
        if let (Some(expr), Some(eval)) = (expr, &self.evaluator) {
            eval.eval_bool(expr, ctx).await.unwrap_or(false)
        } else {
            false
        }
    }

    pub(super) async fn lifecycle_plan(
        &self,
        space: &SpaceId,
        actor: &ActorContext,
        cmd: &PluginCommand,
        r: &dyn StorageReader,
        now: i64,
    ) -> Result<PluginCommandPlan, ApiError> {
        let meta = r.space_meta().await?;
        let doc = r
            .get_ontology_arc(meta.ontology_rev)
            .await?
            .ok_or_else(|| invalid("missing ontology"))?;
        let cfg = Settings::read(&doc)?;
        if cmd.name == "checkpoint" {
            if *actor != ActorContext::system(SYSTEM) {
                return Err(denied());
            }
            return checkpoint_plan(r, &cfg, meta.head_rev, &cmd.params).await;
        }
        let expr = match cmd.name.as_str() {
            SPAWN => &cfg.spawn_when,
            STOP | ARCHIVE => &cfg.manage_when,
            _ => return Err(invalid("unknown agent command")),
        };
        let ctx = ExprEvalCtx {
            actor,
            space_id: space,
            reader: r,
            now_ms: now,
            ontology: Some(&doc),
            vars: [("params".into(), cmd.params.clone())].into(),
        };
        if !self.allowed(expr, &ctx).await {
            return Err(denied());
        }
        let mut plan = plan(meta.head_rev);
        let mut request = None;
        let (target, host_id, ty, runtime_agent_id, kind) = if cmd.name == SPAWN {
            let spawn: Spawn = serde_json::from_value(cmd.params.clone())
                .map_err(|_| invalid("invalid spawn parameters"))?;
            let spec = &spawn.spec;
            if [&spec.name, &spec.role, &spec.workspace_id, &spec.model]
                .iter()
                .any(|s| s.trim().is_empty() || s.len() > 256 || s.chars().any(char::is_control))
                || spec.initial_prompt.trim().is_empty()
                || spec.initial_prompt.len() > 65536
                || spec.initial_prompt.contains('\0')
                || cmd.params.to_string().len() > 100_000
            {
                return Err(invalid("invalid agent identity or prompt"));
            }
            let pair = (
                spawn.agent_node_id,
                spawn.host_id.clone(),
                cfg.spawn_type().to_owned(),
                None,
                LifecycleCommandKind::Spawn,
            );
            request = Some(spawn);
            pair
        } else {
            let Manage {
                agent_node_id: id,
                expected_address,
            } = serde_json::from_value(cmd.params.clone())
                .map_err(|_| invalid("agent_node_id required"))?;
            if actor
                .caveats
                .allowed_targets
                .as_ref()
                .is_some_and(|ids| !ids.contains(&id))
            {
                return Err(denied());
            }
            let node = r.get_node(id).await?.ok_or_else(denied)?;
            if node.fields.get("active") == Some(&json!(false)) {
                return Err(invalid("agent is inactive"));
            }
            let (host, runtime) =
                match cfg.address(&node).ok_or_else(|| invalid("unbound agent"))? {
                    Address::Remote(t) if t.runtime_agent_id.as_str() == "bridge" => {
                        return Err(denied());
                    }
                    Address::Remote(t) => (Some(t.host_id), t.runtime_agent_id),
                    Address::Local(_, id) => (None, id),
                };
            if expected_address.is_some_and(|a| a != qualified(host.as_ref(), &runtime)) {
                return Err(conflict());
            }
            let kind = if cmd.name == STOP {
                LifecycleCommandKind::Stop
            } else {
                LifecycleCommandKind::Archive
            };
            (
                Some(id),
                host,
                node.node_type.to_string(),
                Some(runtime),
                kind,
            )
        };
        let binding = cfg.binding(&ty).ok_or_else(denied)?;
        let owner = if let Some(host) = &host_id {
            let lease = self
                .bridges
                .live(space, meta.incarnation, Instant::now())?
                .into_iter()
                .find(|l| &l.caps.host_id == host && l.caps.provider == binding.provider)
                .ok_or_else(|| invalid("agent host is offline"))?;
            verify_owner(r, &cfg, lease.owner.principal, host, &binding.provider).await?;
            if !supports(&lease.caps, kind, request.as_ref().map(|s| &s.spec)) {
                return Err(invalid(
                    "operation or selection not advertised by this host",
                ));
            }
            Some(lease.owner)
        } else {
            let caps = self
                .management
                .get(&binding.provider)
                .ok_or_else(|| invalid("local provider unavailable"))?
                .capabilities();
            if !match kind {
                LifecycleCommandKind::Spawn => caps.spawn,
                LifecycleCommandKind::Stop => caps.stop,
                LifecycleCommandKind::Archive => caps.archive,
            } {
                return Err(invalid("unsupported local operation"));
            }
            None
        };
        if let Some(id) = target
            && LifecycleState::load(r, now)
                .await?
                .latest(id)
                .is_some_and(|e| e.result.is_none())
        {
            return Err(invalid("agent already has an in-flight operation"));
        }
        let route = Route {
            owner,
            provider: binding.provider.clone(),
            id_field: binding.id_field.clone(),
        };
        if let Some(spawn) = request {
            let fields = spawn_fields(&spawn.spec);
            if fields.contains_key(&binding.id_field) {
                return Err(invalid("invalid agent binding field"));
            }
            let from = if let Some(id) = target {
                let node = r.get_node(id).await?.ok_or_else(denied)?;
                if node.node_type.as_str() != ty
                    || node.fields.contains_key(&binding.id_field)
                    || node
                        .fields
                        .get("role")
                        .is_some_and(|role| role != &spawn.spec.role)
                    || node.fields.get("active") == Some(&json!(false))
                {
                    return Err(invalid("expected an unbound agent of the requested role"));
                }
                plan.changeset.ops.push(Op::PatchNode {
                    target: NodeRef::Id(id),
                    fields,
                });
                NodeRef::Id(id)
            } else {
                plan.changeset.ops.push(Op::CreateNode {
                    temp_key: Some("$agent".into()),
                    node_type: ty.as_str().into(),
                    fields,
                });
                NodeRef::temp_key("$agent")?
            };
            if let Some(project) = spawn.spec.project_id {
                let edge = cfg
                    .project_edge
                    .as_deref()
                    .ok_or_else(|| invalid("project assignment unavailable"))?
                    .into();
                let exists = if let Some(id) = target {
                    r.has_edge(id, &edge, &Endpoint::Local(project)).await?
                } else {
                    false
                };
                if !exists {
                    plan.changeset.ops.push(Op::LinkEdge {
                        from,
                        kind: edge,
                        to: EndpointInput::Local(NodeRef::Id(project)),
                        props: Default::default(),
                    });
                }
            }
            plan.intents.push(PluginIntent {
                plugin_id: ID.into(),
                kind: SPAWN.into(),
                target,
                payload: json!((route, spawn)),
            });
        } else {
            let entry = Entry {
                command: LifecycleCommand {
                    command_id: command_id(meta.incarnation, meta.head_rev.next()),
                    host_id,
                    agent_node_id: target.ok_or_else(denied)?,
                    kind,
                    requested_by: actor.id.clone(),
                    created_at_ms: now,
                    status: LifecycleStatus::Pending,
                    spec: None,
                    runtime_agent_id,
                },
                route,
                claimed_by: None,
                result: None,
            };
            entry.stage(&mut plan.plugin_state_ops, now)?;
        }
        Ok(plan)
    }
}
