//! Space-scoped graph principal bindings for agent runtime providers.
mod bridge;
mod conversation;
mod lifecycle;
use async_trait::async_trait;
use bridge::{Address, Bridges};
use lifecycle::{LifecycleState, denied};
use plug_capability_api::{agents::*, notify::*};
use plug_model::{ApiError, ErrorCode, Node, NodeId, OntologyDocument};
use plug_net::{PluginExtension, PluginQueryContext, PluginRequestContext};
use plug_plugin_api::{
    ActorContext, Clock, ExprEvalCtx, ExprEvaluator, GraphPlugin, GraphPluginManifest,
    MutationPhaseCtx, OntologyCompileView, PluginCommand, PluginCommandPlan, SkillFragment,
    StorageReader, SystemClock,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};
pub const ID: &str = "plug.agents";
fn invalid(msg: &str) -> ApiError {
    ApiError::new(ErrorCode::InvalidRequest, msg)
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Settings {
    bindings: Vec<Binding>,
    directory_when: Option<String>,
    conversation_when: Option<String>,
    spawn_when: Option<String>,
    manage_when: Option<String>,
    spawn_node_type: Option<String>,
    project_edge: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    node_types: Vec<String>,
    provider: ProviderId,
    id_field: String,
    // Optional display grouping for schema-driven clients.
    #[serde(default, rename = "runtime_fields")]
    _runtime_fields: Vec<String>,
}

impl Settings {
    pub fn spawn_type(&self) -> &str {
        self.spawn_node_type.as_deref().unwrap_or("agent")
    }
    fn binding(&self, ty: &str) -> Option<&Binding> {
        self.bindings
            .iter()
            .find(|b| b.node_types.iter().any(|t| t == ty))
    }
    fn read(doc: &OntologyDocument) -> Result<Self, ApiError> {
        doc.plugins
            .get(&ID.into())
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map(Option::unwrap_or_default)
            .map_err(|_| invalid("invalid agent bindings"))
    }
    fn address(&self, node: &Node) -> Option<Address> {
        let binding = self.binding(node.node_type.as_str())?;
        Address::parse(
            binding.provider.clone(),
            node.fields.get(&binding.id_field)?.as_str()?,
        )
    }
    async fn bound_nodes(
        &self,
        r: &dyn StorageReader,
    ) -> Result<BTreeMap<NodeId, Address>, ApiError> {
        Ok(self
            .principals(r)
            .await?
            .into_iter()
            .filter_map(|n| Some((n.id, self.address(&n)?)))
            .collect())
    }
    async fn principals(&self, r: &dyn StorageReader) -> Result<Vec<Node>, ApiError> {
        let mut nodes = Vec::new();
        for ty in self.bindings.iter().flat_map(|b| &b.node_types) {
            let mut after = None;
            loop {
                let rows = r.scan_nodes(Some(&ty.as_str().into()), after, 256).await?;
                if rows.is_empty() {
                    break;
                }
                after = rows.last().map(|n| n.id);
                nodes.extend(rows);
            }
        }
        Ok(nodes)
    }
}
pub struct AgentsPlugin {
    bridges: Bridges,
    conversations: conversation::Requests,
    sink_ids: Vec<&'static str>,
    messaging: BTreeMap<ProviderId, Arc<dyn AgentMessaging>>,
    management: BTreeMap<ProviderId, Arc<dyn AgentManagement>>,
    evaluator: Option<Arc<dyn ExprEvaluator>>,
}
impl AgentsPlugin {
    pub fn new(
        messaging: Vec<Arc<dyn AgentMessaging>>,
        management: Vec<Arc<dyn AgentManagement>>,
    ) -> Self {
        Self {
            bridges: Bridges::default(),
            conversations: conversation::Requests::default(),
            sink_ids: vec!["agent"],
            messaging: messaging
                .into_iter()
                .map(|p| (p.provider_id().clone(), p))
                .collect(),
            management: management
                .into_iter()
                .map(|p| (p.provider_id().clone(), p))
                .collect(),
            evaluator: None,
        }
    }
    pub fn with_sink_alias(mut self, id: &'static str) -> Self {
        self.sink_ids.push(id);
        self
    }
    pub fn with_evaluator(mut self, evaluator: Arc<dyn ExprEvaluator>) -> Self {
        self.evaluator = Some(evaluator);
        self
    }
    async fn resolve(
        &self,
        r: &dyn StorageReader,
        id: NodeId,
    ) -> Result<Option<Address>, DeliveryError> {
        let meta = r
            .space_meta()
            .await
            .map_err(|_| DeliveryError::Unavailable)?;
        let doc = r
            .get_ontology_arc(meta.ontology_rev)
            .await
            .map_err(|_| DeliveryError::Unavailable)?
            .ok_or(DeliveryError::Unavailable)?;
        let cfg = Settings::read(&doc).map_err(|_| DeliveryError::Unavailable)?;
        Ok(r.get_node(id)
            .await
            .map_err(|_| DeliveryError::Unavailable)?
            .and_then(|n| cfg.address(&n)))
    }
    fn providers(
        &self,
        bound: &BTreeMap<NodeId, Address>,
        can_spawn: bool,
        can_manage: bool,
    ) -> Value {
        let ids: BTreeSet<_> = self
            .messaging
            .keys()
            .chain(self.management.keys())
            .chain(bound.values().filter_map(|a| match a {
                Address::Remote(t) => Some(&t.provider),
                Address::Local(..) => None,
            }))
            .collect();
        let rows = ids
            .into_iter()
            .map(|id| {
                let messaging = self.messaging.get(id);
                let management = self.management.get(id);
                let mut capabilities = management.map(|p| p.capabilities()).unwrap_or_default();
                capabilities.spawn &= can_spawn;
                capabilities.stop &= can_manage;
                capabilities.archive &= can_manage;
                let display_name = messaging
                    .map(|p| p.display_name())
                    .or_else(|| management.map(|p| p.display_name()));
                if messaging.is_none() && management.is_none() {
                    let mut caps = MessagingCaps::default();
                    caps.queue = true;
                    return json!({
                        "id":id, "display_name":id, "bridge_only":true,
                        "messaging":caps, "management":ManagementCaps::default()
                    });
                }
                json!({
                    "id": id,
                    "display_name": display_name,
                    "messaging": messaging.map(|p|p.capabilities()).unwrap_or_default(),
                    "management": capabilities
                })
            })
            .collect::<Vec<_>>();
        json!({"providers":rows})
    }
}
#[async_trait]
impl NotificationSink for AgentsPlugin {
    fn ids(&self) -> &[&str] {
        &self.sink_ids
    }
    async fn binding(
        &self,
        r: &dyn StorageReader,
        id: NodeId,
    ) -> Result<Option<bool>, DeliveryError> {
        Ok(Some(self.resolve(r, id).await?.is_some()))
    }
    async fn bridge_target(
        &self,
        r: &dyn StorageReader,
        id: NodeId,
    ) -> Result<Option<BridgeTarget>, DeliveryError> {
        Ok(match self.resolve(r, id).await? {
            Some(Address::Remote(t)) => Some(t),
            _ => None,
        })
    }
    fn heartbeat(
        &self,
        space: &plug_model::SpaceId,
        principal: NodeId,
        target: &BridgeTarget,
        session: &BridgeSessionId,
        presence: Presence,
    ) -> Result<(), DeliveryError> {
        self.bridges.renew(
            space,
            principal,
            target,
            session,
            presence,
            std::time::Instant::now(),
        )
    }
    async fn deliver(&self, req: &DeliveryRequest<'_>) -> Result<DeliveryOutcome, DeliveryError> {
        if req
            .reader
            .space_meta()
            .await
            .map_err(|_| DeliveryError::Unavailable)?
            .space_id
            != req.notification.space_id
        {
            return Err(DeliveryError::Rejected);
        }
        let Some(Address::Local(provider, id)) =
            self.resolve(req.reader, req.subscriber_id).await?
        else {
            return Ok(DeliveryOutcome::Skipped(SkipReason::RecipientUnbound));
        };
        let Some(provider) = self.messaging.get(&provider) else {
            return Ok(DeliveryOutcome::Skipped(SkipReason::ProviderMissing));
        };
        let n = req.notification;
        let mut text = format!(
            "{}\nSpace: {}\nSubscription: {}\nDelivery ID: {}",
            n.rule_label, n.space_id, n.subscription_id, n.delivery_id
        );
        if let Some(anchor) = n.anchor {
            text.push_str(&format!("\nAnchor: {anchor}"))
        }
        if let Some(reply) = &n.reply {
            text.push_str(&format!(
                "\nReply in Plug ({}): {}",
                reply.target, reply.node_id
            ))
        }
        for node in &n.node_ids {
            text.push_str(&format!("\nReference: {node}"))
        }
        text.push('\n');
        text.push_str(&n.instruction);
        let receipt = provider
            .send(&id, &OutboundMessage::queued(text, n.delivery_id.clone()))
            .await
            .map_err(|err| match err {
                AgentError::NotFound | AgentError::Unreachable => DeliveryError::Unreachable,
                AgentError::Timeout => DeliveryError::Timeout,
                AgentError::Rejected => DeliveryError::Rejected,
                _ => DeliveryError::Unavailable,
            })?;
        Ok(DeliveryOutcome::Accepted(receipt.accepted))
    }
}
#[async_trait]
impl GraphPlugin for AgentsPlugin {
    async fn handle_command(
        &self,
        space: &plug_model::SpaceId,
        actor: &ActorContext,
        cmd: &PluginCommand,
        reader: &dyn StorageReader,
        now: i64,
    ) -> Result<PluginCommandPlan, ApiError> {
        self.lifecycle_plan(space, actor, cmd, reader, now).await
    }
    async fn before_commit_mutate(&self, ctx: &mut MutationPhaseCtx<'_>) -> Result<(), ApiError> {
        lifecycle::stage(ctx).await
    }

    fn manifest(&self) -> GraphPluginManifest {
        GraphPluginManifest {
            plugin_id: ID.into(),
            traits: vec![],
            commands: lifecycle::commands(),
            default_node_types: Default::default(),
            default_edge_types: Default::default(),
            skills: vec![SkillFragment::new(
                "plug.agents/directory",
                "Find runtime agents",
                "Use plug plugin query plug.agents directory to find agents available in this space. Replies belong in the Plug thread.",
            )],
        }
    }
    fn validate_ontology(&self, c: &OntologyCompileView<'_>) -> Result<(), ApiError> {
        let cfg = Settings::read(c.ontology)?;
        let mut seen = BTreeSet::new();
        for b in &cfg.bindings {
            if b.id_field.is_empty()
                || b.node_types.is_empty()
                || b.node_types.iter().any(|t| {
                    !seen.insert(t)
                        || !c
                            .ontology
                            .node_types
                            .get(&t.as_str().into())
                            .is_some_and(|ty| {
                                ty.compose
                                    .iter()
                                    .any(|t| t.trait_key.as_str() == "std.principal")
                            })
                })
            {
                return Err(invalid(
                    "agent bindings need distinct principal types and an ID field",
                ));
            }
        }
        if let (Some(eval), Some(expr)) = (&self.evaluator, &cfg.directory_when) {
            eval.validate_expr(expr)?;
        }
        for expr in [&cfg.spawn_when, &cfg.manage_when, &cfg.conversation_when]
            .into_iter()
            .flatten()
        {
            self.evaluator
                .as_ref()
                .ok_or_else(|| invalid("agent policy requires an evaluator"))?
                .validate_expr(expr)?;
        }
        if cfg.spawn_when.is_some() {
            let ty = cfg.spawn_type();
            if !seen.iter().any(|t| t.as_str() == ty) {
                return Err(invalid("spawn type requires a principal binding"));
            }
            if let Some(edge) = &cfg.project_edge
                && !c
                    .ontology
                    .edge_types
                    .get(&edge.as_str().into())
                    .is_some_and(|e| e.from_types.iter().any(|t| t.as_str() == ty))
            {
                return Err(invalid("invalid agent project edge"));
            }
        }
        Ok(())
    }
}
#[async_trait]
impl PluginExtension for AgentsPlugin {
    fn plugin_id(&self) -> &str {
        ID
    }
    fn command_fields(
        &self,
        name: &str,
        params: &Value,
        commit: &plug_model::Commit,
    ) -> serde_json::Map<String, Value> {
        lifecycle::receipt(name, params, commit)
    }
    fn start(&self, kernel: Arc<plug_kernel::Kernel>, stop: tokio::sync::watch::Receiver<bool>) {
        if !self.management.is_empty() {
            tokio::spawn(lifecycle::run_local(self.management.clone(), kernel, stop));
        }
    }
    async fn http(&self, c: PluginRequestContext<'_>) -> Result<Value, ApiError> {
        if c.method.as_str() == "POST" {
            return self.host_request(c).await;
        }
        if c.method.as_str() != "GET" {
            return Err(ApiError::new(ErrorCode::NotFound, "unknown agent route"));
        }
        let params = if let Some(ids) = c.query.get("principal_ids") {
            json!({"principal_ids":serde_json::from_str::<Vec<NodeId>>(ids).map_err(|_|invalid("invalid principal_ids"))?})
        } else {
            json!({})
        };
        self.query(PluginQueryContext {
            space_id: c.space_id,
            actor: c.actor,
            kernel: c.kernel,
            catalog: c.catalog,
            name: c.path.trim_matches('/'),
            params: &params,
        })
        .await
    }
    async fn query(&self, c: PluginQueryContext<'_>) -> Result<Value, ApiError> {
        if c.name == "conversation" {
            return self.conversation(c).await;
        }
        let needs_raw = matches!(c.name, "hosts" | "lifecycle" | "directory");
        let (view, raw, meta) = {
            let mut attempt = 0;
            loop {
                let view = c.kernel.authorized_snapshot(c.actor, c.space_id).await?;
                let meta = view.space_meta().await?;
                if !needs_raw {
                    break (view, None, meta);
                }
                let raw = c.kernel.storage().snapshot(c.space_id).await?;
                if raw.space_meta().await?.head_rev == meta.head_rev {
                    break (view, Some(raw), meta);
                }
                attempt += 1;
                if attempt >= 4 {
                    return Err(ApiError::new(ErrorCode::WriteConflict, "directory changed"));
                }
            }
        };
        let doc = view
            .get_ontology_arc(meta.ontology_rev)
            .await?
            .ok_or_else(|| invalid("missing ontology"))?;
        let cfg = Settings::read(&doc)?;
        let ctx = ExprEvalCtx {
            space_id: c.space_id,
            actor: c.actor,
            reader: &view,
            ontology: Some(&doc),
            vars: [("params".into(), c.params.clone())].into(),
            now_ms: SystemClock.now_ms(),
        };
        match c.name {
            "providers" => Ok(self.providers(
                &cfg.bound_nodes(&view).await?,
                self.allowed(&cfg.spawn_when, &ctx).await,
                self.allowed(&cfg.manage_when, &ctx).await,
            )),
            "presence" => {
                let ids: Vec<NodeId> = serde_json::from_value(c.params["principal_ids"].clone())
                    .map_err(|_| invalid("principal_ids must be an array of local IDs"))?;
                if ids.len() > 256 {
                    return Err(invalid("at most 256 principals"));
                }
                let mut rows = Vec::new();
                let mut groups: BTreeMap<ProviderId, Vec<(NodeId, RuntimeAgentId)>> =
                    BTreeMap::new();
                for id in ids.into_iter().collect::<BTreeSet<_>>() {
                    if let Some(n) = view.get_node(id).await?
                        && doc.node_types.get(&n.node_type).is_some_and(|ty| {
                            ty.compose
                                .iter()
                                .any(|t| t.trait_key.as_str() == "std.principal")
                        })
                    {
                        match cfg.address(&n) {
                            Some(Address::Local(p, a)) => groups.entry(p).or_default().push((id, a)),
                            Some(Address::Remote(target)) => rows.push(json!({
                                "principal_id":id, "provider":target.provider, "host_id":target.host_id,
                                "presence":self.bridges.presence(c.space_id,id,&target)
                            })),
                            None => rows.push(
                                json!({"principal_id":id,"provider":null,"presence":"unbound"}),
                            ),
                        }
                    }
                }
                for (id, pairs) in groups {
                    let ids = pairs.iter().map(|(_, a)| a.clone()).collect::<Vec<_>>();
                    let mut statuses = BTreeMap::new();
                    if let Some(p) = self.messaging.get(&id) {
                        statuses.extend(p.presence(&ids).await.unwrap_or_default())
                    }
                    for (n, a) in pairs {
                        rows.push(json!({"principal_id":n,"provider":id,"presence":statuses.get(&a).unwrap_or(&Presence::Unknown)}))
                    }
                }
                Ok(json!({"presence":rows}))
            }
            "hosts" | "lifecycle" | "directory" => {
                let allow = self.allowed(&cfg.directory_when, &ctx).await;
                let can_spawn = self.allowed(&cfg.spawn_when, &ctx).await;
                let can_manage = self.allowed(&cfg.manage_when, &ctx).await;
                let privileged = allow || can_spawn || can_manage;
                let raw = raw.expect("raw snapshot captured");
                if c.name == "hosts" {
                    let mut hosts = Vec::new();
                    if privileged {
                        for l in self.bridges.live(
                            c.space_id,
                            meta.incarnation,
                            std::time::Instant::now(),
                        )? {
                            if lifecycle::verify_owner(
                                raw.as_ref(),
                                &cfg,
                                l.owner.principal,
                                &l.caps.host_id,
                                &l.caps.provider,
                            )
                            .await
                            .is_err()
                            {
                                continue;
                            }
                            let mut host = json!(l.caps);
                            host["received_at_ms"] = json!(l.received_at_ms);
                            host["expires_at_ms"] =
                                json!(l.received_at_ms + bridge::LEASE.as_millis() as i64);
                            hosts.push(host);
                        }
                    }
                    return Ok(
                        json!({"hosts":hosts,"server_time_ms":SystemClock.now_ms(),"can_spawn":can_spawn,"can_manage":can_manage,
                        "project_edge":cfg.project_edge}),
                    );
                }
                let state = if privileged {
                    LifecycleState::load(raw.as_ref(), ctx.now_ms).await?
                } else {
                    LifecycleState(Vec::new())
                };
                if c.name == "lifecycle" {
                    if !privileged {
                        return Err(denied());
                    }
                    let mut commands = Vec::new();
                    for e in state.0.iter().rev() {
                        let cmd = &e.command;
                        if c.params
                            .get("command_id")
                            .is_some_and(|id| id != &cmd.command_id)
                            || c.params
                                .get("agent_node_id")
                                .is_some_and(|id| id != &json!(cmd.agent_node_id))
                        {
                            continue;
                        }
                        if view.get_node(cmd.agent_node_id).await?.is_some() {
                            commands.push(e.summary());
                        }
                        if commands.len() == 200 {
                            break;
                        }
                    }
                    return Ok(json!({"commands":commands}));
                }
                let principals = cfg.principals(&view).await?;
                let bound: BTreeMap<_, _> = principals
                    .iter()
                    .filter_map(|n| Some((n.id, cfg.address(n)?)))
                    .collect();
                // A hidden bound principal must never be reclassified as an unbound agent.
                let occupied = if allow {
                    cfg.bound_nodes(raw.as_ref())
                        .await?
                        .into_values()
                        .collect::<BTreeSet<_>>()
                } else {
                    BTreeSet::new()
                };
                drop(raw);
                let mut runtime = BTreeMap::new();
                for (p, g) in &self.management {
                    if !allow
                        && !bound
                            .values()
                            .any(|a| matches!(a,Address::Local(id,_) if id == p))
                    {
                        continue;
                    }
                    let mut filter = AgentFilter::default();
                    filter.include_archived = true;
                    for a in g.list(&filter).await.unwrap_or_default() {
                        runtime.insert(Address::Local(p.clone(), a.id.clone()), a);
                    }
                }
                let mut rows = Vec::new();
                let row = |principal: Option<NodeId>,
                           addr: &Address,
                           info: Option<&RuntimeAgent>| {
                    let Address::Local(provider, id) = addr else {
                        let (Some(n), Address::Remote(t)) = (principal, addr) else {
                            unreachable!()
                        };
                        return json!({"principal_id":n,"provider":t.provider,"host_id":t.host_id,
                            "runtime_agent_id":t.runtime_agent_id, "name":null, "workspace_title":null,
                            "presence":self.bridges.presence(c.space_id,n,t)});
                    };
                    json!({
                        "principal_id": principal,
                        "provider": provider,
                        "runtime_agent_id": id,
                        "name": info.map(|a|&a.name),
                        "presence": info.map(|a|&a.presence).unwrap_or(&Presence::Unknown),
                        "workspace_title": info.and_then(|a|a.workspace.as_ref()?.title.as_ref())
                    })
                };
                let enrich = |mut row: Value, node: &Node| {
                    for (key, field) in [
                        ("name", "name"),
                        ("role", "role"),
                        ("runtime_provider", "provider"),
                        ("model", "model"),
                        ("active", "active"),
                    ] {
                        if let Some(value) = node.fields.get(field) {
                            row[key] = value.clone();
                        }
                    }
                    if privileged && let Some(e) = state.latest(node.id) {
                        row["lifecycle"] = e.summary();
                    }
                    row
                };
                for node in &principals {
                    let Some(addr) = bound.get(&node.id) else {
                        if privileged && let Some(e) = state.latest(node.id) {
                            rows.push(enrich(
                                json!({"principal_id":node.id,"host_id":e.command.host_id,
                                "provider":null,"runtime_agent_id":null,"presence":"unbound"}),
                                node,
                            ));
                        }
                        continue;
                    };
                    if (cfg.spawn_when.is_some() || cfg.manage_when.is_some())
                        && matches!(addr, Address::Remote(t) if t.runtime_agent_id.as_str()=="bridge")
                    {
                        continue;
                    }
                    let mut data = row(Some(node.id), addr, runtime.get(addr));
                    if can_manage
                        && let Address::Local(p, _) = addr
                        && let Some(g) = self.management.get(p)
                    {
                        data["management"] = json!(g.capabilities());
                    }
                    rows.push(enrich(data, node));
                }
                if allow {
                    for (addr, a) in &runtime {
                        if !occupied.contains(addr) {
                            rows.push(row(None, addr, Some(a)))
                        }
                    }
                }
                Ok(json!({"agents":rows}))
            }
            _ => Err(ApiError::new(ErrorCode::NotFound, "unknown agent query")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn field_name_and_node_type_both_come_from_the_space() {
        let cfg:Settings=serde_json::from_value(json!({"bindings":[{"node_types":["helper"],"provider":"demo","id_field":"runtime_handle"}]})).unwrap();
        let mut n:Node=serde_json::from_value(json!({
            "id":"helper-1","space_id":"demo","node_type":"helper","fields":{"runtime_handle":"worker-3"},
            "rev":1,"created_at_ms":0,"updated_at_ms":0,"created_by":"human"
        })).unwrap();
        let Some(Address::Local(provider, runtime)) = cfg.address(&n) else {
            panic!()
        };
        assert_eq!(provider.as_str(), "demo");
        assert_eq!(runtime.as_str(), "worker-3");
        n.node_type = "other".into();
        assert!(cfg.address(&n).is_none());
        n.node_type = "helper".into();
        n.fields.insert("runtime_handle".into(), json!("--help"));
        assert!(cfg.address(&n).is_none());
    }
}
