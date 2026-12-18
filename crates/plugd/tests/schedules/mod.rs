use super::*;
use multi_host::{poll, result};
use plug_capability_api::notify::{
    Acceptance, DeliveryError, DeliveryOutcome, DeliveryRequest, NotificationSink,
};
use plug_model::{NodeId, SpaceId};
use plug_net::{Config, Server};
use plug_plugin_api::{Clock, GraphPlugin, OntologyCompileView, SimClock, SystemClock};
use plug_plugin_schedules::{ID, SchedulesPlugin};
use std::{net::SocketAddr, time::Duration};
use tokio::{
    sync::{Semaphore, mpsc},
    time::{sleep, timeout},
};

fn ontology() -> OntologyDocument {
    let mut doc = decision_ontology();
    let fragment: Value = serde_json::from_str(include_str!("policies.json")).unwrap();
    doc.plugins.insert(ID.into(), fragment[ID].clone());
    doc.plugins.insert(
        "plug.agents".into(),
        json!({
            "bindings":[{"node_types":["agent"],"provider":"paseo","id_field":"handle"}]
        }),
    );
    let mut cel = fragment["std.cel"].clone();
    cel["policies"].as_array_mut().unwrap().push(json!({
        "id":"fixture","effect":"permit",
        "when":"action != 'plugin_command' || command.plugin_id != 'plug.schedules'"
    }));
    doc.plugins.insert("std.cel".into(), cel);
    doc
}

async fn start(dir: &std::path::Path, args: &[&str]) -> Fixture {
    fs::write(
        dir.join("ontology.json"),
        serde_json::to_vec(&ontology()).unwrap(),
    )
    .unwrap();
    let (_daemon, base) = launch(dir, args).await;
    Fixture {
        _daemon,
        base,
        client: authenticated_client(&fs::read_to_string(dir.join("admin.key")).unwrap()),
    }
}

async fn principal(f: &Fixture, name: &str, handle: &str, role: &str) -> (Value, reqwest::Client) {
    let node = f
        .create_node("agent", json!({"active":true,"handle":handle,"role":role}))
        .await;
    let auth = f
        .rpc(
            "auth.api_key.mint",
            json!({"actor_id":format!("key:{name}"),"principal_node_id":node}),
        )
        .await;
    (node, authenticated_client(auth["token"].as_str().unwrap()))
}
fn definition(id: &str, target: &Value) -> Value {
    json!({"schedule_id":id,"name":"Review","target_id":target,"cron":"0 9 * * MON-FRI","prompt":"Review pending questions","paused":true})
}
fn params(id: &str) -> Value {
    json!({"schedule_id":id})
}
async fn query(f: &Fixture, name: &str, params: Value) -> Value {
    f.rpc(
        "plugin.query",
        json!({"plugin_id":ID,"name":name,"params":params}),
    )
    .await
}
async fn plugins(f: &Fixture) -> Vec<Value> {
    let body: Value = f
        .client
        .get(f.url("plugins"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    body["plugins"].as_array().unwrap().clone()
}
async fn error_code(req: reqwest::RequestBuilder) -> Value {
    let v: Value = req.send().await.unwrap().json().await.unwrap();
    v["error"]["data"]["code"].clone()
}
async fn history(f: &Fixture, id: &str, count: usize) -> Value {
    timeout(Duration::from_secs(10), async {
        loop {
            let rows = query(f, "runs", params(id)).await;
            if rows["runs"].as_array().unwrap().len() >= count {
                return rows["runs"].clone();
            }
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn discovery_crud_permissions_and_unavailable_provider() {
    let tmp = tempfile::tempdir().unwrap();
    let mut f = start(
        tmp.path(),
        &["--no-paseo", "--no-editorial-guard", "--no-schedules"],
    )
    .await;
    assert!(!plugins(&f).await.contains(&json!(ID)));
    f._daemon.kill().await.unwrap();
    f = start(
        tmp.path(),
        &["--no-paseo", "--no-editorial-guard", "--no-subscriptions"],
    )
    .await;
    assert!(plugins(&f).await.contains(&json!(ID)));
    let (id, owner) = principal(&f, "owner", "local", "worker").await;
    let (other, stranger) = principal(&f, "stranger", "other", "worker").await;
    let (_, manager) = principal(&f, "manager", "manager", "coordinator").await;
    let project = f.create_node("project", json!({})).await;
    f.client = owner.clone();
    success(f.command(ID, "schedule.create", definition("daily", &id))).await;
    let schedule = query(&f, "inspect", params("daily")).await;
    let row = &schedule["schedule"];
    assert_eq!(row["timezone"], "UTC");
    assert_eq!(row["created_by"], format!("node:{}", id.as_str().unwrap()));
    assert_eq!(row["overlap_policy"], "skip");
    assert_eq!(row["max_catchup_slots"], 1);
    assert_eq!(
        error_code(f.command(ID, "schedule.create", definition("foreign", &other))).await,
        "forbidden"
    );
    assert_eq!(
        error_code(f.command(
            ID,
            "schedule.update",
            json!({"schedule_id":"daily","target_id":other})
        ))
        .await,
        "forbidden"
    );
    assert_eq!(
        error_code(f.command(ID, "checkpoint", json!({}))).await,
        "forbidden"
    );
    f.client = stranger.clone();
    assert_eq!(query(&f, "list", json!({})).await["schedules"], json!([]));
    assert_eq!(
        error_code(f.command(ID, "schedule.delete", params("daily"))).await,
        "forbidden"
    );
    for name in ["inspect", "runs"] {
        assert_eq!(
            error_code(f.request(
                "plugin.query",
                json!({"plugin_id":ID,"name":name,"params":params("daily")})
            ))
            .await,
            "forbidden"
        );
    }
    f.client = manager.clone();
    assert_eq!(
        error_code(f.command(ID, "schedule.create", definition("project", &project))).await,
        "invalid_request"
    );
    assert_eq!(
        error_code(f.command(
            ID,
            "schedule.create",
            definition("not-a-node", &json!("runtime-uuid"))
        ))
        .await,
        "invalid_request"
    );
    success(f.command(
        ID,
        "schedule.update",
        json!({"schedule_id":"daily","cron":"*/5 * * * *","timezone":"Europe/Paris"}),
    ))
    .await;
    let rows = query(&f, "list", json!({"target_id":id,"paused":true})).await;
    assert_eq!(rows["schedules"][0]["timezone"], "Europe/Paris");
    success(f.command(ID, "schedule.resume", params("daily"))).await;
    assert_eq!(
        query(&f, "list", json!({"paused":true})).await["schedules"],
        json!([])
    );
    f.client = owner;
    success(f.command(ID, "schedule.pause", params("daily"))).await;
    success(f.command(ID, "schedule.run_once", params("daily"))).await;
    let runs = history(&f, "daily", 1).await;
    assert_eq!(runs[0]["trigger"], "manual");
    assert_eq!(runs[0]["status"], "unavailable");
    assert_eq!(runs[0]["error"], "provider missing");
    assert_eq!(
        query(&f, "inspect", params("daily")).await["schedule"]["paused"],
        true
    );
    f.client = manager;
    success(f.command(
        ID,
        "schedule.update",
        json!({"schedule_id":"daily","target_id":other}),
    ))
    .await;
    assert_eq!(
        query(&f, "runs", json!({"schedule_id":"daily","limit":1})).await["runs"][0]["target_id"],
        id
    );
    f.client = stranger;
    assert_eq!(query(&f, "runs", params("daily")).await["runs"], json!([]));
    success(f.command(ID, "schedule.delete", params("daily"))).await;
    assert_eq!(query(&f, "list", json!({})).await["schedules"], json!([]));
}

async fn take(f: &Fixture) -> Value {
    timeout(Duration::from_secs(10), async {
        loop {
            let response = poll(&f.client, &f.base, "test-host", "session", None).await;
            if response.status() != 409 {
                let n = result(response).await;
                if !n.is_null() {
                    return n;
                }
            }
            sleep(Duration::from_millis(60)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn remote_handoff_survives_restart_and_coalesces_until_confirmed() {
    let tmp = tempfile::tempdir().unwrap();
    let args = ["--no-editorial-guard", "--no-paseo"];
    let mut f = start(tmp.path(), &args).await;
    let (target, client) = principal(&f, "remote", "test-host/same-agent", "worker").await;
    f.client = client;
    let mut def = definition("heartbeat", &target);
    def["overlap_policy"] = json!("queue");
    success(f.command(ID, "schedule.create", def)).await;
    success(f.command(ID, "schedule.run_once", params("heartbeat"))).await;
    let first = take(&f).await;
    assert_eq!(first["instruction"], "Review pending questions");
    let id = first["delivery_id"].as_str().unwrap();
    for _ in 0..3 {
        success(f.command(ID, "schedule.run_once", params("heartbeat"))).await;
    }
    assert_eq!(
        query(&f, "inspect", params("heartbeat")).await["schedule"]["queued_pending"],
        true
    );
    f._daemon.kill().await.unwrap();
    (f._daemon, f.base) = launch(tmp.path(), &args).await;
    assert!(
        result(poll(&f.client, &f.base, "test-host", "session", None).await)
            .await
            .is_null()
    );
    assert_eq!(
        poll(&f.client, &f.base, "test-host", "wrong", Some(id))
            .await
            .status(),
        403
    );
    assert!(
        result(poll(&f.client, &f.base, "test-host", "session", Some(id)).await)
            .await
            .is_null()
    );
    let second = take(&f).await;
    assert_ne!(second["delivery_id"], id);
    result(
        poll(
            &f.client,
            &f.base,
            "test-host",
            "session",
            second["delivery_id"].as_str(),
        )
        .await,
    )
    .await;
    let runs = history(&f, "heartbeat", 3).await;
    assert_eq!(runs.as_array().unwrap().len(), 3);
    assert_eq!(runs[0]["trigger"], "queued");
    assert_eq!(runs[0]["status"], "delivered");
    assert_eq!(runs[1]["delivery_id"], id);
    assert_eq!(runs[2]["status"], "queued");
    assert!(
        result(poll(&f.client, &f.base, "test-host", "session", None).await)
            .await
            .is_null()
    );
}

struct Gate {
    events: mpsc::UnboundedSender<(NodeId, String, String)>,
    release: Semaphore,
}
#[async_trait::async_trait]
impl NotificationSink for Gate {
    fn ids(&self) -> &[&str] {
        &["test"]
    }
    async fn deliver(&self, req: &DeliveryRequest<'_>) -> Result<DeliveryOutcome, DeliveryError> {
        self.events
            .send((
                req.subscriber_id,
                req.notification.delivery_id.clone(),
                req.notification.instruction.clone(),
            ))
            .unwrap();
        self.release.acquire().await.unwrap().forget();
        Ok(DeliveryOutcome::Accepted(Acceptance::Queued))
    }
}

#[tokio::test]
async fn cron_over_http_skips_overlap_and_jumps_over_a_week_of_downtime() {
    let tmp = tempfile::tempdir().unwrap();
    let (events, mut messages) = mpsc::unbounded_channel();
    let sink = Arc::new(Gate {
        events,
        release: Semaphore::new(0),
    });
    let clock = Arc::new(SimClock::new(SystemClock.now_ms()));
    let plugin = Arc::new(
        SchedulesPlugin::new(sink.clone(), Arc::new(plug_std::cel::CelEvaluator))
            .with_clock(clock.clone()),
    );
    let store = plug_store_sqlite::SqliteStorageDriver::open_path(tmp.path().join("test.db"))
        .await
        .unwrap();
    let server = Server::new(
        Arc::new(store),
        Config {
            extra_graph_plugins: vec![plugin.clone()],
            plugin_extensions: vec![plugin],
            ..Default::default()
        },
    )
    .unwrap();
    let space = SpaceId::parse("schedule-test").unwrap();
    let (token, batch) = Server::bootstrap_key(&space).unwrap();
    let mut doc = decision_ontology();
    doc.plugins.insert(
        ID.into(),
        json!({"manage_when":"actor.claims.admin == true","list_all_when":"actor.claims.admin == true"}),
    );
    server
        .kernel()
        .create_space(&Server::bootstrap_actor(), space.clone(), doc, Some(batch))
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "http://{}/v1/spaces/{space}/rpc",
        listener.local_addr().unwrap()
    );
    let router = server
        .router()
        .into_make_service_with_connect_info::<SocketAddr>();
    let handle = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let client = authenticated_client(&token);
    let rpc = |method: &str, params: Value| {
        success(
            client
                .post(&url)
                .header("Plug-RPC", "1")
                .json(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params})),
        )
    };
    let create = rpc("tx.apply",json!({"changeset":{"ops":[{"op":"create_node","node_type":"agent","fields":{"active":true}}]}})).await;
    let target = &create["results"][0]["node_id"];
    let mut def = definition("minute", target);
    def["paused"] = json!(false);
    def["cron"] = json!("* * * * *");
    rpc(
        "plugin.command",
        json!({"plugin_id":ID,"name":"schedule.create","params":def}),
    )
    .await;
    let read = |name: &str| {
        rpc(
            "plugin.query",
            json!({"plugin_id":ID,"name":name,"params":params("minute")}),
        )
    };
    let due = read("inspect").await["schedule"]["next_run_at_ms"]
        .as_i64()
        .unwrap();
    clock.set(due);
    let (to, first, prompt) = timeout(Duration::from_secs(8), messages.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(json!(to), *target);
    assert_eq!(prompt, "Review pending questions");
    clock.advance_ms(60_000);
    let wait = |count: usize| async move {
        timeout(Duration::from_secs(10), async {
            loop {
                let value = read("runs").await;
                if value["runs"].as_array().unwrap().len() >= count {
                    return value["runs"].clone();
                }
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap()
    };
    assert_eq!(wait(1).await[0]["status"], "skipped_overlap");
    sink.release.add_permits(2);
    let runs = wait(2).await;
    assert_eq!(runs[0]["trigger"], "cron");
    assert_eq!(runs[0]["delivery_id"], first);
    assert_eq!(runs[0]["scheduled_for_ms"], due);
    clock.advance_ms(7 * 86400_000 + 23_000);
    let runs = wait(3).await;
    assert_eq!(runs[0]["trigger"], "catchup");
    assert_eq!(runs[0]["status"], "delivered");
    assert_eq!(messages.try_recv().unwrap().1, runs[0]["delivery_id"]);
    assert_eq!(
        read("inspect").await["schedule"]["next_run_at_ms"],
        clock.now_ms() + 37_000
    );
    assert!(messages.try_recv().is_err());
    server.shutdown();
    handle.abort();
}

#[test]
fn both_cel_settings_must_compile() {
    let (events, _) = mpsc::unbounded_channel();
    let plugin = SchedulesPlugin::new(
        Arc::new(Gate {
            events,
            release: Semaphore::new(0),
        }),
        Arc::new(plug_std::cel::CelEvaluator),
    );
    let space = SpaceId::parse("schedules-test").unwrap();
    for key in ["manage_when", "list_all_when"] {
        let mut doc = ontology();
        doc.plugins.get_mut(&ID.into()).unwrap()[key] = json!("actor && (");
        assert!(
            plugin
                .validate_ontology(&OntologyCompileView {
                    space_id: &space,
                    ontology: &doc
                })
                .is_err()
        );
    }
}

#[tokio::test]
async fn cel_errors_fail_closed_and_a_local_wake_is_only_sent_once() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path();
    let mut doc = ontology();
    doc.plugins.insert(
        ID.into(),
        json!({"manage_when":"1","list_all_when":"actor.claims.missing"}),
    );
    fs::write(
        path.join("ontology.json"),
        serde_json::to_vec(&doc).unwrap(),
    )
    .unwrap();
    let fake = path.join("test-runtime");
    let capture = path.join("captured.txt");
    fs::write(
        &fake,
        format!(
            r#"#!/bin/sh
case "$1" in
  --json) printf '%s\n' '[{{"id":"local","status":"idle"}}]' ;;
  workspace) printf '%s\n' '[]' ;;
  send) test "$4" = queue && test "$6" = local && printf '%s\n' "$8" >> '{}' ;;
  *) exit 1 ;;
esac
"#,
            capture.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&fake, fs::Permissions::from_mode(0o700)).unwrap();
    let (_daemon, base) = launch(
        path,
        &[
            "--no-editorial-guard",
            "--no-subscriptions",
            "--paseo-bin",
            fake.to_str().unwrap(),
        ],
    )
    .await;
    let mut f = Fixture {
        _daemon,
        base,
        client: authenticated_client(&fs::read_to_string(path.join("admin.key")).unwrap()),
    };
    let (target, owner) = principal(&f, "local", "local", "worker").await;
    let (_, coordinator) = principal(&f, "other", "other", "coordinator").await;
    f.client = owner.clone();
    success(f.command(ID, "schedule.create", definition("local", &target))).await;
    f.client = coordinator;
    assert_eq!(query(&f, "list", json!({})).await["schedules"], json!([]));
    assert_eq!(
        error_code(f.command(ID, "schedule.run_once", params("local"))).await,
        "forbidden"
    );
    f.client = owner;
    success(f.request(
        "plugin.command",
        json!({"plugin_id":ID,"name":"schedule.run_once","params":params("local"),"dry_run":true}),
    ))
    .await;
    assert!(
        query(&f, "inspect", params("local")).await["schedule"]["in_flight_delivery_id"].is_null()
    );
    for replayed in [false, true] {
        let result = success(
            f.command(ID, "schedule.run_once", params("local"))
                .header("Idempotency-Key", "local-wake"),
        )
        .await;
        assert_eq!(result["replayed"], replayed);
    }
    let runs = history(&f, "local", 1).await;
    assert_eq!(runs[0]["status"], "delivered");
    let message = fs::read_to_string(capture).unwrap();
    assert_eq!(message.matches("Review pending questions").count(), 1);
    assert!(message.contains(runs[0]["delivery_id"].as_str().unwrap()));
}

#[tokio::test]
async fn scheduled_wake_queues_only_for_non_archived_closed_paseo_agents() {
    let tmp = tempfile::tempdir().unwrap();
    let fake = tmp.path().join("paseo");
    fs::write(
        &fake,
        r#"#!/bin/sh
case "$1" in
  --json) echo '[
    {"id":"sleeping","status":"closed","archivedAt":null},
    {"id":"archived","status":"closed","archivedAt":"2026-12-01T00:00:00.000Z"},
    {"id":"broken","status":"error","archivedAt":null}
  ]' ;;
  workspace) echo '[]' ;;
  send) echo "$1 $2 $3 $4 $5 $6 $7" >> "$0.log" ;;
  *) exit 1 ;;
esac
"#,
    )
    .unwrap();
    fs::set_permissions(&fake, fs::Permissions::from_mode(0o700)).unwrap();
    let mut f = start(
        tmp.path(),
        &[
            "--no-editorial-guard",
            "--no-subscriptions",
            "--paseo-bin",
            fake.to_str().unwrap(),
        ],
    )
    .await;
    let admin = f.client.clone();
    for handle in ["archived", "broken", "sleeping"] {
        f.client = admin.clone();
        let (target, owner) = principal(&f, handle, handle, "worker").await;
        f.client = owner;
        success(f.command(ID, "schedule.create", definition(handle, &target))).await;
        success(f.command(ID, "schedule.run_once", params(handle))).await;
        let runs = history(&f, handle, 1).await;
        if handle == "sleeping" {
            assert_eq!(runs[0]["status"], "delivered");
        } else {
            assert_eq!(runs[0]["status"], "unavailable", "{handle}");
            assert_eq!(runs[0]["error"], "provider unavailable", "{handle}");
        }
    }
    assert_eq!(
        fs::read_to_string(tmp.path().join("paseo.log")).unwrap(),
        "send --no-wait --behavior queue --json sleeping --prompt\n"
    );
}

#[tokio::test]
async fn read_and_manage_grants_are_independent() {
    let tmp = tempfile::tempdir().unwrap();
    let mut doc = ontology();
    doc.plugins.insert(ID.into(),json!({
        "list_all_when":"node_get(actor.claims.principal_node_id).fields.role == 'reader'",
        "manage_when":"node_get(actor.claims.principal_node_id).fields.role == 'manager' && node_get(target_id).fields.role == 'worker'"
    }));
    fs::write(
        tmp.path().join("ontology.json"),
        serde_json::to_vec(&doc).unwrap(),
    )
    .unwrap();
    let (_daemon, base) = launch(tmp.path(), &["--no-paseo", "--no-editorial-guard"]).await;
    let mut f = Fixture {
        _daemon,
        base,
        client: authenticated_client(&fs::read_to_string(tmp.path().join("admin.key")).unwrap()),
    };
    let (target, owner) = principal(&f, "worker", "recipient", "worker").await;
    let (_, reader) = principal(&f, "reader", "reader", "reader").await;
    let (_, manager) = principal(&f, "manager", "manager", "manager").await;
    f.client = manager;
    success(f.command(ID, "schedule.create", definition("private", &target))).await;
    assert_eq!(query(&f, "list", json!({})).await["schedules"], json!([]));
    f.client = reader;
    assert_eq!(
        query(&f, "list", json!({})).await["schedules"][0]["can_manage"],
        false
    );
    assert_eq!(
        error_code(f.command(ID, "schedule.delete", params("private"))).await,
        "forbidden"
    );
    f.client = owner;
    assert_eq!(
        query(&f, "inspect", params("private")).await["can_manage"],
        true
    );
}
