//! Durable, space-local schedules addressed exclusively to graph principals.
//!
//! A manual run commits a pending wake, even when the cadence is paused.
//! The worker claims each delivery before calling a sink. A delivered receipt
//! means provider acceptance. Agent execution can continue afterward. The same
//! rule applies to an authenticated outbound bridge's queue confirmation.
//! Neither a lost acknowledgement nor a restart retries an ambiguous send.
//!
//! Reads use ownership or `list_all_when`. Writes check ownership or
//! `manage_when` with `target_id` bound to the actual principal. Retargeting
//! checks both principals. Host policy must separately permit the six public
//! commands and the `system:plug-schedules` checkpoint.
mod cron;
mod model;
mod worker;

use async_trait::async_trait;
use model::*;
use plug_capability_api::notify::{Notification, NotificationSink};
use plug_kernel::Kernel;
use plug_model::*;
use plug_net::{PluginExtension, PluginQueryContext, PluginRequestContext};
use plug_plugin_api::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc};
use tokio::sync::watch;

pub const ID: &str = "plug.schedules";
const SYSTEM: &str = "plug-schedules";
fn uid() -> String {
    ulid::Ulid::new().to_string()
}
fn invalid(msg: &str) -> ApiError {
    ApiError::new(ErrorCode::InvalidRequest, msg)
}
fn denied() -> ApiError {
    ApiError::new(ErrorCode::Forbidden, "schedule access denied")
}
fn conflict() -> ApiError {
    ApiError::new(ErrorCode::WriteConflict, "schedule inputs changed")
}
fn principal(actor: &ActorContext) -> Option<NodeId> {
    let id: NodeId = actor
        .claims
        .get("principal_node_id")?
        .as_str()?
        .parse()
        .ok()?;
    (actor.id.as_str() == format!("node:{id}")).then_some(id)
}
async fn ontology(r: &dyn StorageReader) -> Result<Arc<OntologyDocument>, ApiError> {
    r.get_ontology_arc(r.space_meta().await?.ontology_rev)
        .await?
        .ok_or_else(|| invalid("missing ontology"))
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Settings {
    list_all_when: Option<String>,
    manage_when: Option<String>,
}
impl Settings {
    fn read(doc: &OntologyDocument) -> Result<Self, ApiError> {
        doc.plugins
            .get(&ID.into())
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map(Option::unwrap_or_default)
            .map_err(|_| invalid("invalid schedule settings"))
    }
}

#[derive(Clone)]
pub struct SchedulesPlugin {
    sink: Arc<dyn NotificationSink>,
    evaluator: Arc<dyn ExprEvaluator>,
    clock: Arc<dyn Clock>,
    bridge_enabled: bool,
}

impl SchedulesPlugin {
    pub fn new(sink: Arc<dyn NotificationSink>, evaluator: Arc<dyn ExprEvaluator>) -> Self {
        Self {
            sink,
            evaluator,
            clock: Arc::new(SystemClock),
            bridge_enabled: false,
        }
    }
    pub fn with_bridge(mut self, enabled: bool) -> Self {
        self.bridge_enabled = enabled;
        self
    }
    pub fn with_clock(mut self, clock: Arc<dyn Clock>) -> Self {
        self.clock = clock;
        self
    }
    async fn eligible(
        &self,
        reader: &dyn StorageReader,
        actor: &ActorContext,
        id: NodeId,
        now: i64,
    ) -> Result<bool, ApiError> {
        let Some(node) = reader.get_node(id).await? else {
            return Ok(false);
        };
        let doc = ontology(reader).await?;
        let Some(principal) = doc.node_types.get(&node.node_type).and_then(|ty| {
            ty.compose
                .iter()
                .find(|c| c.trait_key.as_str() == "std.principal")
        }) else {
            return Ok(false);
        };
        if principal.config["authenticatable"] != true {
            return Ok(false);
        }
        let Some(expr) = principal.config.get("active_when") else {
            return Ok(true);
        };
        let ctx = ExprEvalCtx {
            space_id: &node.space_id,
            reader,
            actor,
            now_ms: now,
            ontology: Some(&doc),
            vars: [("node".into(), json!(node))].into(),
        };
        Ok(self
            .evaluator
            .eval_bool(expr.as_str().ok_or_else(denied)?, &ctx)
            .await
            .unwrap_or(false))
    }
}

struct Access<'a> {
    ctx: ExprEvalCtx<'a>,
    settings: Settings,
    evaluator: &'a dyn ExprEvaluator,
}
impl<'a> Access<'a> {
    fn new(
        plugin: &'a SchedulesPlugin,
        space_id: &'a SpaceId,
        actor: &'a ActorContext,
        reader: &'a dyn StorageReader,
        doc: &'a OntologyDocument,
        now_ms: i64,
    ) -> Result<Self, ApiError> {
        Ok(Self {
            ctx: ExprEvalCtx {
                space_id,
                actor,
                reader,
                now_ms,
                ontology: Some(doc),
                vars: BTreeMap::new(),
            },
            settings: Settings::read(doc)?,
            evaluator: plugin.evaluator.as_ref(),
        })
    }
    fn within_scope(&self, target: NodeId) -> bool {
        self.ctx
            .actor
            .caveats
            .allowed_targets
            .as_ref()
            .is_none_or(|ids| ids.contains(&target))
    }
    fn can_read(&self, target: NodeId, all: bool) -> bool {
        self.within_scope(target) && (all || principal(self.ctx.actor) == Some(target))
    }
    async fn list_all(&self) -> bool {
        let Some(expr) = &self.settings.list_all_when else {
            return false;
        };
        self.evaluator
            .eval_bool(expr, &self.ctx)
            .await
            .unwrap_or(false)
    }
    async fn manage(&mut self, target: NodeId) -> bool {
        if !self.within_scope(target) {
            return false;
        }
        if principal(self.ctx.actor) == Some(target) {
            return true;
        }
        let Some(expr) = &self.settings.manage_when else {
            return false;
        };
        self.ctx.vars.insert("target_id".into(), json!(target));
        self.evaluator
            .eval_bool(expr, &self.ctx)
            .await
            .unwrap_or(false)
    }
}

fn schedule_id(p: &Value) -> Result<&str, ApiError> {
    p["schedule_id"]
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
        .ok_or_else(|| {
            invalid(
                "expected schedule_id of 1 to 128 letters, digits, dots, hyphens or underscores",
            )
        })
}

#[async_trait]
impl GraphPlugin for SchedulesPlugin {
    fn manifest(&self) -> GraphPluginManifest {
        GraphPluginManifest {
            plugin_id: ID.into(),
            traits: vec![],
            skills: vec![],
            default_node_types: Default::default(),
            default_edge_types: Default::default(),
            commands: [
                "schedule.create",
                "schedule.update",
                "schedule.pause",
                "schedule.resume",
                "schedule.delete",
                "schedule.run_once",
                "checkpoint",
            ]
            .into_iter()
            .map(|name| PluginCommandSpec {
                name: name.into(),
                description: format!("Schedule command {name}"),
                params_schema: json!({"type":"object"}),
            })
            .collect(),
        }
    }
    fn validate_ontology(&self, c: &OntologyCompileView<'_>) -> Result<(), ApiError> {
        let settings = Settings::read(c.ontology)?;
        for expr in [settings.list_all_when, settings.manage_when]
            .into_iter()
            .flatten()
        {
            self.evaluator.validate_expr(&expr)?;
        }
        Ok(())
    }
    async fn handle_command(
        &self,
        space: &SpaceId,
        actor: &ActorContext,
        cmd: &PluginCommand,
        r: &dyn StorageReader,
        now: i64,
    ) -> Result<PluginCommandPlan, ApiError> {
        let head = r.space_meta().await?.head_rev;
        let p = &cmd.params;
        let plugin_state_ops = if cmd.name == "checkpoint" {
            if actor != &ActorContext::system(SYSTEM) {
                return Err(denied());
            }
            if p["base"] != json!(head) {
                return Err(conflict());
            }
            let record: Record = serde_json::from_value(p["record"].clone())
                .map_err(|_| invalid("invalid schedule checkpoint"))?;
            record.save()?
        } else {
            let doc = ontology(r).await?;
            let mut access = Access::new(self, space, actor, r, &doc, now)?;
            let mut fields = p
                .as_object()
                .ok_or_else(|| invalid("expected schedule parameters"))?
                .clone();
            let create = cmd.name == "schedule.create";
            let id = if create && !fields.contains_key("schedule_id") {
                uid()
            } else {
                schedule_id(p)?.to_owned()
            };
            fields.remove("schedule_id");
            let existing = Record::get(r, &id, now).await?;
            if create {
                let def = Definition::parse(Value::Object(fields))?;
                if !access.manage(def.target_id).await {
                    return Err(denied());
                }
                if existing.is_some() {
                    return Err(ApiError::new(
                        ErrorCode::AlreadyExists,
                        "schedule ID in use",
                    ));
                }
                if !self.eligible(r, actor, def.target_id, now).await? {
                    return Err(invalid("expected an active graph principal"));
                }
                Record::new(id, def, actor, now)?.save()?
            } else {
                let mut rec = existing.ok_or_else(denied)?;
                let old = rec.schedule.def.target_id;
                if !access.manage(old).await {
                    return Err(denied());
                }
                if cmd.name != "schedule.update" && !fields.is_empty() {
                    return Err(invalid("expected only schedule_id"));
                }
                match cmd.name.as_str() {
                    "schedule.delete" => rec.delete(),
                    "schedule.run_once" => {
                        rec.advance(now)?;
                        rec.trigger(Trigger::Manual, now, now);
                        rec.save()?
                    }
                    "schedule.update" | "schedule.pause" | "schedule.resume" => {
                        let mut next = json!(rec.schedule.def);
                        next.as_object_mut().expect("definition").extend(fields);
                        if cmd.name != "schedule.update" {
                            next["paused"] = json!(cmd.name == "schedule.pause");
                        }
                        let def = Definition::parse(next)?;
                        if def.target_id != old {
                            if !access.manage(def.target_id).await {
                                return Err(denied());
                            }
                            if rec.flight.is_some() {
                                return Err(invalid("cannot retarget an in-flight delivery"));
                            }
                            rec.schedule.last_run_at_ms = None;
                        }
                        if (!def.paused || def.target_id != old)
                            && !self.eligible(r, actor, def.target_id, now).await?
                        {
                            return Err(invalid("expected an active graph principal"));
                        }
                        rec.update(def, now)?;
                        rec.save()?
                    }
                    _ => return Err(invalid("unknown schedule command")),
                }
            }
        };
        Ok(PluginCommandPlan {
            plugin_state_ops,
            intents: vec![PluginIntent {
                plugin_id: ID.into(),
                kind: cmd.name.clone(),
                target: None,
                payload: json!(head),
            }],
            ..Default::default()
        })
    }
    async fn before_commit_mutate(&self, ctx: &mut MutationPhaseCtx<'_>) -> Result<(), ApiError> {
        for intent in ctx.intents {
            if intent.payload != json!(ctx.reader.space_meta().await?.head_rev) {
                return Err(conflict());
            }
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Filter {
    target_id: Option<NodeId>,
    paused: Option<bool>,
}

#[async_trait]
impl PluginExtension for SchedulesPlugin {
    fn plugin_id(&self) -> &str {
        ID
    }
    fn start(&self, k: Arc<Kernel>, stop: watch::Receiver<bool>) {
        tokio::spawn(self.clone().run(k, stop));
    }
    async fn query(&self, c: PluginQueryContext<'_>) -> Result<Value, ApiError> {
        let now = self.clock.now_ms();
        let r = c.kernel.storage().snapshot(c.space_id).await?;
        let doc = ontology(r.as_ref()).await?;
        let mut access = Access::new(self, c.space_id, c.actor, r.as_ref(), &doc, now)?;
        let all = access.list_all().await;
        match c.name {
            "list" => {
                let filter: Filter = serde_json::from_value(c.params.clone())
                    .map_err(|_| invalid("expected target_id or paused filter"))?;
                let mut schedules = vec![];
                let mut permissions = BTreeMap::new();
                for rec in Record::scan(r.as_ref(), now).await? {
                    let def = &rec.schedule.def;
                    if filter.target_id.is_some_and(|id| id != def.target_id)
                        || filter.paused.is_some_and(|paused| paused != def.paused)
                        || !access.can_read(def.target_id, all)
                    {
                        continue;
                    }
                    let manage = match permissions.get(&def.target_id) {
                        Some(v) => *v,
                        None => {
                            let v = access.manage(def.target_id).await;
                            permissions.insert(def.target_id, v);
                            v
                        }
                    };
                    let mut row = json!(rec.schedule);
                    row["last_status"] = json!(rec.last_status());
                    row["can_manage"] = json!(manage);
                    schedules.push(row);
                }
                Ok(json!({"schedules":schedules}))
            }
            "inspect" | "runs" => {
                let rec = Record::get(r.as_ref(), schedule_id(c.params)?, now)
                    .await?
                    .ok_or_else(denied)?;
                let target = rec.schedule.def.target_id;
                if !access.can_read(target, all) {
                    return Err(denied());
                }
                if c.name == "inspect" {
                    let manage = access.manage(target).await;
                    return Ok(
                        json!({"schedule":rec.schedule,"can_manage":manage,"last_status":rec.last_status()}),
                    );
                }
                let limit = match c.params.get("limit") {
                    None => 50,
                    Some(v) => v
                        .as_u64()
                        .filter(|n| *n > 0)
                        .ok_or_else(|| invalid("expected a positive limit"))?
                        .min(HISTORY as u64) as usize,
                };
                // Retargeting preserves the audit, but does not grant the
                // new recipient visibility into the previous recipient's runs.
                let runs = rec
                    .runs
                    .iter()
                    .filter(|run| {
                        run.target_id == target || (all && access.within_scope(run.target_id))
                    })
                    .take(limit)
                    .collect::<Vec<_>>();
                Ok(json!({"runs":runs}))
            }
            _ => Err(ApiError::new(ErrorCode::NotFound, "unknown schedule query")),
        }
    }
}
