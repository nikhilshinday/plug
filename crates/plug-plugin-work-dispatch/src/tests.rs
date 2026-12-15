use super::*;
use plug_capability_api::notify::{
    Acceptance, DeliveryError, DeliveryOutcome, DeliveryRequest, SkipReason,
};
use plug_kernel::{AllowAllAuthorization, InMemoryStorageDriver};
use plug_std_cel::CelEvaluator;
use plug_std_work_lease::WorkLeasePlugin;
use std::sync::Mutex;

#[derive(Default)]
struct Collector {
    received: Mutex<Vec<(NodeId, Notification)>>,
    outcome: Mutex<Option<Result<DeliveryOutcome, DeliveryError>>>,
}

#[async_trait]
impl NotificationSink for Collector {
    fn ids(&self) -> &[&str] {
        &["demo"]
    }
    async fn deliver(&self, req: &DeliveryRequest<'_>) -> Result<DeliveryOutcome, DeliveryError> {
        self.received
            .lock()
            .unwrap()
            .push((req.subscriber_id, req.notification.clone()));
        self.outcome
            .lock()
            .unwrap()
            .unwrap_or(Ok(DeliveryOutcome::Accepted(Acceptance::Queued)))
    }
}

fn document() -> OntologyDocument {
    serde_json::from_value(json!({
        "format":"plug.ontology/2","version":1,
        "node_types":{
            "ticket":{"display_name":"Ticket","compose":[{"trait":"std.claimable","config":{}}]},
            "team":{"display_name":"Team"},
            "person":{"display_name":"Person"},
            "check":{"display_name":"Check"}
        },
        "edge_types":{
            "belongs_to":{"from_types":["ticket"],"to_types":["team"]},
            "lead":{"from_types":["team"],"to_types":["person"]},
            "depends_on":{"from_types":["ticket"],"to_types":["check"]}
        },
        "plugins":{(ID):{
            "enabled":true,"inspect_when":"actor.id == 'system:owner'","manage_when":"actor.id == 'system:owner'",
            "rules":[{
                "id":"triage","label":"Triage ticket","work_node_types":["ticket"],
                "ready_when":"node.fields.phase == 'new' && !work_lease_active(node.id,now_ms) && ancestors(node.id,['depends_on'],1).all(n, node_get(n).fields.passed)",
                "trigger_node_types":["check","person"], "trigger_edges":["depends_on"],
                "project_route":{"along":["belongs_to"],"max_depth":2},
                "manager_route":{"recipient_edges":["lead"],"levels":1,"manager_active_when":"node.fields.on_call"},
                "concurrency":{"max_active_per_project":2,"active_work_when":"node.fields.phase == 'busy'"},
                "cooldown_ms":60000,"sink":"demo",
                "spawn_policy":{"create_agent":true,"default_role":"responder","default_provider":"local","default_model":"small","max_workers_per_project":2},
                "instruction":"{rule_id} {work_id} {work_title} {project_id} {dispatch_id} {default_role} {default_provider} {default_model} {max_workers}"
            }]
        }}
    })).unwrap()
}

fn owner() -> ActorContext {
    ActorContext::system("owner")
}
fn edge(from: NodeId, kind: &str, to: NodeId) -> Value {
    json!({"op":"link_edge","from":from,"kind":kind,"to":{"kind":"local","value":to}})
}

struct Fixture {
    kernel: Kernel,
    space: SpaceId,
    plugin: WorkDispatchPlugin,
    sink: Arc<Collector>,
    clock: Arc<SimClock>,
    team: NodeId,
    lead: NodeId,
}

impl Fixture {
    async fn new() -> Self {
        let clock = Arc::new(SimClock::new(SystemClock.now_ms()));
        let sink = Arc::new(Collector::default());
        let plugin = WorkDispatchPlugin::new(sink.clone(), Arc::new(CelEvaluator));
        let kernel = Kernel::with_clock_and_config(
            Arc::new(InMemoryStorageDriver::new()),
            clock.clone(),
            Default::default(),
            vec![],
            vec![Arc::new(AllowAllAuthorization)],
            vec![Arc::new(WorkLeasePlugin), Arc::new(plugin.clone())],
            vec![Arc::new(plugin.clone())],
        );
        let space = SpaceId::parse("example").unwrap();
        kernel
            .create_space(&owner(), space.clone(), document(), None)
            .await
            .unwrap();
        let mut f = Self {
            kernel,
            space,
            plugin,
            sink,
            clock,
            team: NodeId::new(),
            lead: NodeId::new(),
        };
        f.team = f.node("team", json!({})).await;
        f.lead = f.node("person", json!({"on_call":true})).await;
        f.tx(json!([edge(f.team, "lead", f.lead)])).await;
        f
    }

    async fn tx(&self, ops: Value) -> Commit {
        self.kernel
            .apply_tx(
                &owner(),
                &self.space,
                serde_json::from_value(json!({"ops":ops})).unwrap(),
                None,
                false,
            )
            .await
            .unwrap()
    }
    async fn node(&self, ty: &str, fields: Value) -> NodeId {
        self.tx(json!([{"op":"create_node","node_type":ty,"fields":fields}]))
            .await
            .results[0]
            .node_id
            .unwrap()
    }
    async fn ticket(&self, phase: &str) -> NodeId {
        let id = self
            .node(
                "ticket",
                json!({"title":"literal {max_workers}", "phase":phase}),
            )
            .await;
        self.tx(json!([edge(id, "belongs_to", self.team)])).await;
        id
    }
    async fn patch(&self, id: NodeId, fields: Value) {
        self.tx(json!([{"op":"patch_node","target":id,"fields":fields}]))
            .await;
    }
    async fn tick(&self) {
        self.plugin
            .tick(&self.kernel, &self.space, self.clock.as_ref())
            .await
            .unwrap();
    }
    fn received(&self) -> Vec<(NodeId, Notification)> {
        self.sink.received.lock().unwrap().clone()
    }
    async fn invoke(
        &self,
        actor: &ActorContext,
        plugin: &str,
        name: &str,
        params: Value,
    ) -> Result<Commit, ApiError> {
        self.kernel
            .invoke_plugin_command(
                actor,
                &self.space,
                PluginCommand {
                    plugin_id: plugin.into(),
                    name: name.into(),
                    params,
                },
                None,
                false,
            )
            .await
    }
    async fn query_as(&self, actor: &ActorContext, name: &str) -> Result<Value, ApiError> {
        self.plugin
            .query(PluginQueryContext {
                kernel: &self.kernel,
                actor,
                space_id: &self.space,
                name,
                params: &json!({}),
                catalog: &Default::default(),
            })
            .await
    }
    async fn query(&self, name: &str) -> Value {
        self.query_as(&owner(), name).await.unwrap()
    }
}

#[tokio::test]
async fn custom_ontology_dry_run_delivery_and_restart_dedupe() {
    let mut f = Fixture::new().await;
    let ticket = f.ticket("new").await;
    let status = f.query("status").await;
    let preview = f.query("ready").await;
    assert_eq!(preview["items"][0]["eligible"], true);
    assert_eq!(preview["items"][0]["manager_id"], json!(f.lead));
    assert_eq!(f.query("status").await, status);
    assert!(f.received().is_empty());
    f.tick().await;
    let deliveries = f.received();
    assert_eq!(deliveries.len(), 1);
    let (recipient, n) = &deliveries[0];
    assert_eq!(*recipient, f.lead);
    assert_eq!(n.node_ids, vec![ticket]);
    assert_eq!(n.anchor, Some(f.team));
    assert_eq!(
        n.metadata["spawn_policy"],
        document().plugins[&ID.into()]["rules"][0]["spawn_policy"]
    );
    assert_eq!(
        n.instruction,
        format!(
            "triage {ticket} literal {{max_workers}} {} {} responder local small 2",
            f.team, n.delivery_id
        )
    );
    assert_eq!(
        f.query("history").await["history"][0]["status"],
        "dispatched"
    );
    f.plugin = WorkDispatchPlugin::new(f.sink.clone(), Arc::new(CelEvaluator));
    let head = f.query("status").await["cursor_rev"].clone();
    f.tick().await;
    assert_eq!(f.query("status").await["cursor_rev"], head);
    f.patch(ticket, json!({"title":"renamed"})).await;
    f.tick().await;
    assert_eq!(
        f.query("history").await["history"][0]["status"],
        "suppressed_cooldown"
    );
    f.clock.advance_ms(61000);
    f.tick().await;
    assert_eq!(f.received().len(), 1);
    f.invoke(
        &owner(),
        ID,
        "dispatch.reset_cooldown",
        json!({"work_node_id":ticket}),
    )
    .await
    .unwrap();
    f.tick().await;
    assert_eq!(f.received().len(), 2);
    assert_ne!(f.received()[1].1.delivery_id, n.delivery_id);
}

#[tokio::test]
async fn dependent_tickets_follow_check_edits_unlinks_and_lead_availability() {
    let f = Fixture::new().await;
    let pending = f.node("check", json!({"passed":false})).await;
    let a = f.ticket("new").await;
    let b = f.ticket("new").await;
    f.tx(json!([
        edge(a, "depends_on", pending),
        edge(b, "depends_on", pending)
    ]))
    .await;
    f.tick().await;
    assert!(f.received().is_empty());
    let mut unlink = edge(a, "depends_on", pending);
    unlink["op"] = json!("unlink_edge");
    f.tx(json!([unlink])).await;
    f.tick().await;
    assert_eq!(f.received()[0].1.node_ids, vec![a]);
    f.patch(f.lead, json!({"on_call":false})).await;
    f.patch(pending, json!({"passed":true})).await;
    f.tick().await;
    assert_eq!(f.received().len(), 1);
    assert!(
        f.query("ready").await["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["reason"] == "suppressed_no_manager")
    );
    f.patch(f.lead, json!({"on_call":true})).await;
    f.tick().await;
    assert_eq!(f.received()[1].1.node_ids, vec![b]);
}

#[tokio::test]
async fn lease_release_and_expiry_wake_without_graph_edits() {
    let f = Fixture::new().await;
    let a = f.ticket("new").await;
    let b = f.ticket("new").await;
    for id in [a, b] {
        f.invoke(
            &owner(),
            "std.work_lease",
            "lease.claim",
            json!({"node_id":id,"ttl_ms":100}),
        )
        .await
        .unwrap();
    }
    f.tick().await;
    assert!(f.received().is_empty());
    f.invoke(
        &owner(),
        "std.work_lease",
        "lease.release",
        json!({"node_id":a}),
    )
    .await
    .unwrap();
    f.tick().await;
    assert_eq!(f.received()[0].1.node_ids, vec![a]);
    f.clock.advance_ms(100);
    f.tick().await;
    assert_eq!(f.received()[1].1.node_ids, vec![b]);
}

#[tokio::test]
async fn hard_cap_counts_active_and_unstarted_without_double_counting() {
    let f = Fixture::new().await;
    let a = f.ticket("new").await;
    let b = f.ticket("new").await;
    let active = f.ticket("busy").await;
    f.tick().await;
    let first = f.received()[0].1.node_ids[0];
    let second = if first == a { b } else { a };
    assert_eq!(f.received().len(), 1);
    let preview = f.query("ready").await;
    let row = preview["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["work_node_id"] == json!(second))
        .unwrap();
    assert_eq!(row["reason"], "suppressed_concurrency");
    assert_eq!(
        (
            row["active"].as_u64(),
            row["reserved"].as_u64(),
            row["load"].as_u64()
        ),
        (Some(1), Some(1), Some(2))
    );
    f.patch(first, json!({"phase":"busy"})).await;
    f.tick().await;
    assert_eq!(f.received().len(), 1);
    f.patch(active, json!({"phase":"closed"})).await;
    f.tick().await;
    assert_eq!(f.received()[1].1.node_ids, vec![second]);
}

#[tokio::test]
async fn durable_pause_resume_and_fail_closed_controls() {
    let f = Fixture::new().await;
    let other = ActorContext::anonymous();
    for name in ["status", "ready", "history"] {
        assert_eq!(
            f.query_as(&other, name).await.unwrap_err().code,
            ErrorCode::Forbidden
        );
    }
    for name in [
        "dispatch.pause",
        "dispatch.resume",
        "dispatch.evaluate",
        "dispatch.reset_cooldown",
    ] {
        assert_eq!(
            f.invoke(&other, ID, name, json!({}))
                .await
                .unwrap_err()
                .code,
            ErrorCode::Forbidden
        );
    }
    assert_eq!(
        f.invoke(&owner(), ID, "checkpoint", json!({}))
            .await
            .unwrap_err()
            .code,
        ErrorCode::Forbidden
    );
    f.invoke(&owner(), ID, "dispatch.pause", json!({}))
        .await
        .unwrap();
    f.ticket("new").await;
    f.tick().await;
    assert_eq!(f.query("status").await["paused"], true);
    assert_eq!(f.query("ready").await["items"][0]["reason"], "paused");
    f.invoke(&owner(), ID, "dispatch.evaluate", json!({}))
        .await
        .unwrap();
    f.tick().await;
    assert!(f.received().is_empty());
    f.invoke(&owner(), ID, "dispatch.resume", json!({}))
        .await
        .unwrap();
    f.tick().await;
    assert_eq!(f.received().len(), 1);
}

#[tokio::test]
async fn skipped_and_failed_handoffs_never_spin_on_evaluation() {
    for (outcome, status) in [
        (Err(DeliveryError::Timeout), "failed"),
        (
            Ok(DeliveryOutcome::Skipped(SkipReason::ProviderMissing)),
            "unavailable",
        ),
    ] {
        let f = Fixture::new().await;
        *f.sink.outcome.lock().unwrap() = Some(outcome);
        f.ticket("new").await;
        f.tick().await;
        assert_eq!(f.query("history").await["history"][0]["status"], status);
        f.tick().await;
        f.clock.advance_ms(70000);
        f.invoke(&owner(), ID, "dispatch.evaluate", json!({}))
            .await
            .unwrap();
        f.tick().await;
        assert_eq!(f.received().len(), 1);
    }
}

#[tokio::test]
async fn racing_workers_cannot_claim_twice_or_restore_a_stale_checkpoint() {
    let f = Fixture::new().await;
    f.ticket("new").await;
    let r = f.kernel.storage().snapshot(&f.space).await.unwrap();
    let meta = r.space_meta().await.unwrap();
    let stale = State::default().checkpoint(&meta);
    drop(r);
    let tick = || f.plugin.tick(&f.kernel, &f.space, f.clock.as_ref());
    let (a, b) = tokio::join!(tick(), tick());
    for result in [a, b] {
        if let Err(err) = result {
            assert_eq!(err.code, ErrorCode::WriteConflict);
        }
    }
    f.tick().await;
    assert_eq!(f.received().len(), 1);
    let err = f
        .kernel
        .invoke_plugin_command(&ActorContext::system(SYSTEM), &f.space, stale, None, false)
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::WriteConflict);
}

#[test]
fn validates_unknown_fields_references_templates_limits_and_expressions() {
    assert!(!Settings::read(&OntologyDocument::empty()).unwrap().enabled);
    let plugin = WorkDispatchPlugin::new(Arc::new(Collector::default()), Arc::new(CelEvaluator));
    for (path, value) in [
        ("/rules/0/work_node_types", json!(["unknown"])),
        ("/rules/0/project_route/along", json!(["missing"])),
        ("/rules/0/manager_route/levels", json!(0)),
        ("/rules/0/concurrency/max_active_per_project", json!(0)),
        ("/rules/0/cooldown_ms", json!(0)),
        ("/rules/0/instruction", json!("{unsupported}")),
        (
            "/rules/0/spawn_policy",
            json!({"create_agent":true,"other":true}),
        ),
        ("/rules/0/ready_when", json!("true &&")),
        ("/manage_when", json!("(")),
        ("/rules", json!([])),
    ] {
        let mut doc = document();
        *doc.plugins
            .get_mut(&ID.into())
            .unwrap()
            .pointer_mut(path)
            .unwrap() = value;
        assert!(
            plugin
                .validate_ontology(&OntologyCompileView {
                    space_id: &SpaceId::parse("test").unwrap(),
                    ontology: &doc
                })
                .is_err(),
            "{path}"
        );
    }
}

#[tokio::test]
async fn ambiguous_timeout_reserves_capacity_and_only_new_work_runs_after_the_window() {
    let f = Fixture::new().await;
    f.ticket("busy").await;
    let first = f.ticket("new").await;
    *f.sink.outcome.lock().unwrap() = Some(Err(DeliveryError::Timeout));
    f.tick().await;
    *f.sink.outcome.lock().unwrap() = None;
    let next = f.ticket("new").await;
    f.tick().await;
    assert_eq!(f.received().len(), 1);
    assert_eq!(f.received()[0].1.node_ids, vec![first]);
    f.clock.advance_ms(60000);
    f.tick().await;
    assert_eq!(f.received().len(), 2);
    assert_eq!(f.received()[1].1.node_ids, vec![next]);
}

#[tokio::test]
async fn capacity_is_independent_per_team_and_audit_is_bounded() {
    let f = Fixture::new().await;
    let other = f.node("team", json!({})).await;
    f.tx(json!([edge(other, "lead", f.lead)])).await;
    f.ticket("busy").await;
    f.ticket("busy").await;
    f.ticket("new").await;
    let free = f.node("ticket", json!({"phase":"new"})).await;
    f.tx(json!([edge(free, "belongs_to", other)])).await;
    f.tick().await;
    assert_eq!(f.received().len(), 1);
    assert_eq!(f.received()[0].1.node_ids, vec![free]);
    let reader = f.kernel.storage().snapshot(&f.space).await.unwrap();
    let mut state = State::load(reader.as_ref(), f.clock.now_ms())
        .await
        .unwrap();
    let a = state.attempts.values().next().unwrap().clone();
    for now in 0..300 {
        state.audit(a.record(now));
    }
    assert_eq!(state.history.len(), 256);
    assert_eq!(state.history.front().unwrap().at_ms, 299);
}

#[tokio::test]
async fn dry_run_distinguishes_real_load_from_earlier_proposals() {
    let f = Fixture::new().await;
    for _ in 0..3 {
        f.ticket("new").await;
    }
    let preview = f.query("ready").await;
    let rows = preview["items"].as_array().unwrap();
    assert!(rows.iter().all(|r| r["load"] == 0 && r["reserved"] == 0));
    assert_eq!(rows[2]["planned"], 2);
    assert_eq!(rows[2]["reason"], "suppressed_concurrency");
    assert!(f.received().is_empty());
    f.tick().await;
    let preview = f.query("ready").await;
    assert!(
        preview["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["load"] == 2
                && r["reserved"] == 2
                && r["planned"] == 0
                && r["eligible"] == false)
    );
}

#[tokio::test]
async fn missing_and_failing_authorization_expressions_deny_access() {
    let f = Fixture::new().await;
    let r = f.kernel.storage().snapshot(&f.space).await.unwrap();
    for expr in [None, Some("actor.claims.missing"), Some("'invalid'")] {
        let err = f
            .plugin
            .authorize(
                expr,
                ExprEvalCtx {
                    reader: r.as_ref(),
                    actor: &owner(),
                    space_id: &f.space,
                    now_ms: f.clock.now_ms(),
                    ontology: None,
                    vars: Default::default(),
                },
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Forbidden);
    }
}
