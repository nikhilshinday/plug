use super::*;

const PLUGIN: &str = "plug.agents";

fn post(f: &Fixture, client: &reqwest::Client, path: &str, body: Value) -> reqwest::RequestBuilder {
    client
        .post(f.url(&format!("plugins/{PLUGIN}/bridge/{path}")))
        .header("Plug-RPC", "1")
        .json(&body)
}
async fn ok(req: reqwest::RequestBuilder) -> Value {
    let res = req.send().await.unwrap();
    let status = res.status();
    let body = res.json::<Value>().await.unwrap();
    assert!(status.is_success(), "{status} {body}");
    body
}
async fn rejected(req: reqwest::RequestBuilder) {
    let res = req.send().await.unwrap().json::<Value>().await.unwrap();
    assert!(res.get("error").is_some(), "{res}");
}
async fn query(f: &Fixture, name: &str) -> Value {
    f.rpc(
        "plugin.query",
        json!({"plugin_id":PLUGIN,"name":name,"params":{}}),
    )
    .await
}
async fn key(f: &Fixture, handle: &str) -> reqwest::Client {
    let id = f
        .create_node("agent", json!({"handle":handle,"active":true}))
        .await;
    let token = f
        .rpc(
            "auth.api_key.mint",
            json!({"actor_id":format!("host:{handle}"),"principal_node_id":id}),
        )
        .await;
    authenticated_client(token["token"].as_str().unwrap())
}

fn doc() -> OntologyDocument {
    let mut doc = decision_ontology();
    doc.edge_types.insert(
        "assigned".into(),
        serde_json::from_value(json!({"from_types":["agent"],"to_types":["project"]})).unwrap(),
    );
    doc.plugins.insert(
        PLUGIN.into(),
        json!({
            "bindings":[{"node_types":["agent"],"provider":"demo","id_field":"handle"}],
            "spawn_when":"has(actor.claims.admin) && actor.claims.admin",
            "manage_when":"has(actor.claims.admin) && actor.claims.admin",
            "project_edge":"assigned"
        }),
    );
    doc
}
fn spec() -> Value {
    json!({"name":"Dev","workspace_id":"workspace-1","role":"worker","runtime_provider":"test",
        "model":"model-1","thinking_option_id":"medium","initial_prompt":"private prompt"})
}

#[test]
fn lifecycle_policy_validation_preserves_directory_only_configs() {
    use plug_plugin_agents::AgentsPlugin;
    use plug_plugin_api::{GraphPlugin, OntologyCompileView};
    let space_id = plug_model::SpaceId::parse("test").unwrap();
    let validate = |plugin: &AgentsPlugin, ontology: &OntologyDocument| {
        plugin.validate_ontology(&OntologyCompileView {
            space_id: &space_id,
            ontology,
        })
    };
    let mut legacy = doc();
    let cfg = legacy
        .plugins
        .get_mut(&PLUGIN.into())
        .unwrap()
        .as_object_mut()
        .unwrap();
    cfg.remove("spawn_when");
    cfg.remove("manage_when");
    cfg.insert("directory_when".into(), json!("true"));
    let plugin = AgentsPlugin::new(vec![], vec![]);
    validate(&plugin, &legacy).unwrap();
    assert!(validate(&plugin, &doc()).is_err());
    let plugin = plugin.with_evaluator(Arc::new(plug_std::cel::CelEvaluator));
    validate(&plugin, &doc()).unwrap();
    for field in ["spawn_when", "manage_when", "directory_when"] {
        let mut invalid = doc();
        invalid.plugins.get_mut(&PLUGIN.into()).unwrap()[field] = json!("actor.(");
        assert!(validate(&plugin, &invalid).is_err());
    }
}

#[tokio::test]
async fn authenticated_host_lifecycle_with_atomic_binding_and_no_repeat_claims() {
    let tmp = tempfile::tempdir().unwrap();
    fs::write(
        tmp.path().join("ontology.json"),
        serde_json::to_vec(&doc()).unwrap(),
    )
    .unwrap();
    let args = [
        "--no-skills",
        "--no-editorial-guard",
        "--no-paseo",
        "--no-subscriptions",
    ];
    let (_daemon, base) = launch(tmp.path(), &args).await;
    let admin = authenticated_client(&fs::read_to_string(tmp.path().join("admin.key")).unwrap());
    let mut f = Fixture {
        _daemon,
        base,
        client: admin.clone(),
    };
    let owner = key(&f, "north/bridge").await;
    let other = key(&f, "south/bridge").await;
    let sibling = key(&f, "north/ordinary").await;
    let project = f.create_node("project", json!({})).await;
    let caps = json!({"session":"first","capabilities":{"host_id":"north","provider":"demo","display_name":"North",
        "workspaces":[{"id":"workspace-1","title":"Studio"}],"allowed_roles":["worker"],
        "providers":[{"id":"test","models":[{"id":"model-1","thinking_options":["medium"]}]}],
        "supports_spawn":true,"supports_stop":true,"supports_archive":true,"observed_at_ms":1}});
    let mut spec = spec();
    spec["project_id"] = project.clone();
    let params = json!({"host_id":"north","spec":spec});
    rejected(f.command(PLUGIN, "agent.spawn", params.clone())).await;
    for wrong in [&other, &sibling, &admin] {
        assert_eq!(
            post(&f, wrong, "capabilities", caps.clone())
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
    }
    ok(post(&f, &owner, "capabilities", caps.clone())).await;
    let hosts = query(&f, "hosts").await;
    assert_eq!(hosts["hosts"][0]["host_id"], "north");
    assert!(hosts["hosts"][0]["received_at_ms"].as_i64().unwrap() > 1);
    f.client = sibling.clone();
    rejected(f.command(PLUGIN, "agent.spawn", params.clone())).await;
    assert_eq!(query(&f, "hosts").await["hosts"], json!([]));
    f.client = admin.clone();
    for (key, value) in [
        ("workspace_id", json!("other")),
        ("role", json!("admin")),
        ("runtime_provider", json!("wrong")),
        ("model", json!("missing")),
        ("thinking_option_id", json!("high")),
        ("features", json!(["unsafe"])),
        ("cwd", json!("/etc")),
    ] {
        let mut bad = params.clone();
        bad["spec"][key] = value;
        rejected(f.command(PLUGIN, "agent.spawn", bad)).await;
    }
    assert_eq!(query(&f, "lifecycle").await["commands"], json!([]));
    let dry = f
        .rpc(
            "plugin.command",
            json!({"plugin_id":PLUGIN,"name":"agent.spawn","params":params,"dry_run":true}),
        )
        .await;
    assert!(dry.get("command_id").is_none());
    assert_eq!(query(&f, "lifecycle").await["commands"], json!([]));
    let spawn = f.rpc("plugin.command",json!({"plugin_id":PLUGIN,"name":"agent.spawn","params":params,"idempotency_key":"spawn-once"})).await;
    let agent = spawn["agent_node_id"].clone();
    assert_eq!(spawn["status"], "pending");
    assert_eq!(agent, spawn["results"][0]["node_id"]);
    assert_eq!(
        f.rpc("edge.list", json!({"node_id":agent,"direction":"out"}))
            .await["edges"][0]["to"]["value"],
        project
    );
    let pending = query(&f, "directory").await;
    assert!(!pending.to_string().contains("private prompt"));
    assert!(
        pending["agents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["principal_id"] == agent && a["lifecycle"]["status"] == "pending")
    );
    let poll = json!({"host_id":"north","provider":"demo","session":"first"});
    for wrong in [&other, &sibling, &admin] {
        assert_eq!(
            post(&f, wrong, "commands/poll", poll.clone())
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
    }
    let claim = || post(&f, &owner, "commands/poll", poll.clone()).send();
    let (left, right) = tokio::join!(claim(), claim());
    let mut commands = Vec::new();
    for response in [left.unwrap(), right.unwrap()] {
        if response.status() == 409 {
            continue;
        }
        let body = response.json::<Value>().await.unwrap();
        commands.extend(body["commands"].as_array().unwrap().iter().cloned());
    }
    assert_eq!(commands.len(), 1);
    assert_eq!(commands[0]["command_id"], spawn["command_id"]);
    assert_eq!(commands[0]["spec"]["model"], "model-1");
    let complete = |op: &Value| format!("commands/{}/complete", op["command_id"].as_str().unwrap());
    let result = json!({"session":"first","result":{"host_id":"north","runtime_agent_id":"runtime-1",
        "status":"succeeded","completed_at_ms":4}});
    assert_eq!(
        post(&f, &other, &complete(&spawn), result.clone())
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let mut forged = result.clone();
    forged["session"] = json!("wrong");
    assert_eq!(
        post(&f, &owner, &complete(&spawn), forged)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    // Restart drops only leases, never the claim or its completion rights.
    f._daemon.kill().await.unwrap();
    (f._daemon, f.base) = launch(tmp.path(), &args).await;
    ok(post(&f, &owner, "capabilities", caps.clone())).await;
    assert_eq!(
        ok(post(&f, &owner, "commands/poll", poll.clone())).await["commands"],
        json!([])
    );
    for _ in 0..2 {
        ok(post(&f, &owner, &complete(&spawn), result.clone())).await;
    }
    let replay = f.rpc("plugin.command",json!({"plugin_id":PLUGIN,"name":"agent.spawn","params":params,"idempotency_key":"spawn-once"})).await;
    assert_eq!(replay["command_id"], spawn["command_id"]);
    assert_eq!(replay["replayed"], true);
    assert_eq!(
        f.rpc("node.get", json!({"node_id":agent})).await["fields"]["handle"],
        "north/runtime-1"
    );
    let directory = query(&f, "directory").await;
    assert!(
        directory["agents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["principal_id"] == agent
                && a["role"] == "worker"
                && a["model"] == "model-1"
                && a["host_id"] == "north"
                && a["runtime_agent_id"] == "runtime-1")
    );
    rejected(f.command(
        PLUGIN,
        "agent.archive",
        json!({"agent_node_id":agent,"expected_address":"north/someone-else"}),
    ))
    .await;
    for (kind, status) in [
        ("stop", "failed"),
        ("stop", "succeeded"),
        ("archive", "succeeded"),
    ] {
        let name = format!("agent.{kind}");
        let target = json!({"agent_node_id":agent,"expected_address":"north/runtime-1"});
        f.client = sibling.clone();
        rejected(f.command(PLUGIN, &name, target.clone())).await;
        f.client = admin.clone();
        let op = success(f.command(PLUGIN, &name, target.clone())).await;
        rejected(f.command(PLUGIN, &name, target)).await;
        let received = ok(post(&f, &owner, "commands/poll", poll.clone())).await;
        assert_eq!(received["commands"][0]["kind"], kind);
        assert_eq!(received["commands"][0]["runtime_agent_id"], "runtime-1");
        let mut response = result.clone();
        response["result"]["status"] = json!(status);
        let mut mismatch = response.clone();
        mismatch["result"]["runtime_agent_id"] = json!("other");
        assert_eq!(
            post(&f, &owner, &complete(&op), mismatch)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        ok(post(&f, &owner, &complete(&op), response)).await;
        assert_eq!(
            f.rpc("node.get", json!({"node_id":agent})).await["fields"]["active"],
            kind != "archive"
        );
        assert_eq!(
            query(&f, "lifecycle").await["commands"][0]["status"],
            status
        );
    }
    // A withdrawn model must not be handed off, even for a previously valid spawn.
    let queued = success(f.command(PLUGIN, "agent.spawn", params.clone())).await;
    let mut withdrawn = caps.clone();
    withdrawn["capabilities"]["providers"][0]["models"] = json!([]);
    ok(post(&f, &owner, "capabilities", withdrawn)).await;
    assert_eq!(
        ok(post(&f, &owner, "commands/poll", poll.clone())).await["commands"],
        json!([])
    );
    let failed = query(&f, "lifecycle").await;
    assert_eq!(failed["commands"][0]["command_id"], queued["command_id"]);
    assert_eq!(failed["commands"][0]["status"], "failed");
    ok(post(&f, &owner, "capabilities", caps)).await;
    assert_eq!(
        ok(post(&f, &owner, "commands/poll", poll.clone())).await["commands"],
        json!([])
    );

    // A changed target must not receive a stale runtime's archive completion.
    let moved = f
        .create_node("agent", json!({"handle":"north/move","active":true}))
        .await;
    let op = success(f.command(PLUGIN, "agent.archive", json!({"agent_node_id":moved}))).await;
    let claim = ok(post(&f, &owner, "commands/poll", poll.clone())).await;
    assert_eq!(claim["commands"][0]["runtime_agent_id"], "move");
    f.rpc("tx.apply", json!({"changeset":{"ops":[{"op":"patch_node","target":moved,"fields":{"handle":"south/move"}}]}})).await;
    let mut stale = result.clone();
    stale["result"]["runtime_agent_id"] = json!("move");
    assert_eq!(
        post(&f, &owner, &complete(&op), stale)
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    assert_eq!(
        f.rpc("node.get", json!({"node_id":moved})).await["fields"]["active"],
        true
    );
    assert!(
        !query(&f, "lifecycle")
            .await
            .to_string()
            .contains("private prompt")
    );
}

#[tokio::test]
async fn local_provider_uses_only_exact_inventory_ids_and_a_committed_request() {
    let tmp = tempfile::tempdir().unwrap();
    let mut ontology = doc();
    ontology.plugins.get_mut(&PLUGIN.into()).unwrap()["bindings"][0]["provider"] = json!("paseo");
    fs::write(
        tmp.path().join("ontology.json"),
        serde_json::to_vec(&ontology).unwrap(),
    )
    .unwrap();
    let bin = tmp.path().join("fixture");
    fs::write(&bin,r#"#!/bin/sh
set -eu
state="$(dirname "$0")/calls"
case "$*" in
  "workspace --json ls") printf '%s' '[{"workspaceId":"workspace-1","name":"Code"}]' ;;
  "provider models test --thinking --json") printf '%s' '[{"id":"model-1","thinkingOptionIds":["medium"]}]' ;;
  "agent run --json --no-wait --workspace workspace-1 --provider test --model model-1 --title Dev --thinking medium -- private prompt")
    echo spawn >> "$state"
    printf '%s' '{"agentId":"worker","provider":"test","status":"running"}' ;;
  "--json ls") printf '%s' '[{"id":"worker","status":"running","name":"Dev","workspaceId":"workspace-1"}]' ;;
  "agent stop --json worker") echo stop >> "$state"; printf '%s' '{"stoppedCount":1,"agentIds":["worker"]}' ;;
  "agent archive --json worker") echo archive >> "$state"; printf '%s' '{"agentId":"worker","status":"archived"}' ;;
  *) exit 1 ;;
esac
"#).unwrap();
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
    let (_daemon, base) = launch(
        tmp.path(),
        &[
            "--no-skills",
            "--no-editorial-guard",
            "--no-subscriptions",
            "--paseo-bin",
            bin.to_str().unwrap(),
        ],
    )
    .await;
    let admin = authenticated_client(&fs::read_to_string(tmp.path().join("admin.key")).unwrap());
    let f = Fixture {
        _daemon,
        base,
        client: admin,
    };
    let node = f
        .create_node(
            "agent",
            json!({"name":"Waiting","active":true,"role":"worker"}),
        )
        .await;
    let existing = json!({"agent_node_id":node,"spec":spec()});
    for (name, params) in [
        ("agent.spawn", existing),
        ("agent.stop", json!({"agent_node_id":node})),
        ("agent.archive", json!({"agent_node_id":node})),
    ] {
        let response = success(f.command(PLUGIN, name, params)).await;
        assert_eq!(response["agent_node_id"], node);
        tokio::time::timeout(Duration::from_secs(12), async {
            loop {
                let state = query(&f, "lifecycle").await;
                let cmd = &state["commands"][0];
                if cmd["status"] == "succeeded" {
                    assert_eq!(cmd["command_id"], response["command_id"]);
                    break;
                }
                assert_ne!(cmd["status"], "failed", "{state}");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        let fields = f.rpc("node.get", json!({"node_id":node})).await["fields"].clone();
        assert_eq!(fields["active"], name != "agent.archive");
        assert_eq!(fields["handle"], "worker");
    }
    assert_eq!(
        fs::read_to_string(tmp.path().join("calls")).unwrap(),
        "spawn\nstop\narchive\n"
    );
}

#[tokio::test]
async fn buildbetter_manager_receives_ready_work_and_spawns_scoped_worker_alongside_schedules() {
    let tmp = tempfile::tempdir().unwrap();
    fs::write(
        tmp.path().join("ontology.json"),
        include_bytes!("../../../../ontologies/buildbetter-v2.json"),
    )
    .unwrap();
    let (_daemon, base) = launch(
        tmp.path(),
        &["--no-skills", "--no-editorial-guard", "--no-paseo"],
    )
    .await;
    let admin = authenticated_client(&fs::read_to_string(tmp.path().join("admin.key")).unwrap());
    let mut f = Fixture {
        _daemon,
        base,
        client: admin.clone(),
    };
    let link = |from: &Value, kind: &str, to: &Value| {
        json!({"op":"link_edge","from":from,"kind":kind,"to":{"kind":"local","value":to}})
    };
    let host_owner = f
        .create_node(
            "agent",
            json!({"name":"North Bridge","role":"observer","active":true,"paseo_agent_id":"north/bridge"}),
        )
        .await;
    let host_tok = f
        .rpc(
            "auth.api_key.mint",
            json!({"actor_id":"bridge:north","principal_node_id":host_owner}),
        )
        .await;
    let host_client = authenticated_client(host_tok["token"].as_str().unwrap());

    let manager = f
        .create_node(
            "agent",
            json!({"name":"Proj Manager","role":"coordinator","active":true,"paseo_agent_id":"north/manager-1"}),
        )
        .await;
    let manager_tok = f
        .rpc(
            "auth.api_key.mint",
            json!({"actor_id":"key:manager","principal_node_id":manager}),
        )
        .await;
    let manager_client = authenticated_client(manager_tok["token"].as_str().unwrap());

    let project = f
        .create_node("project", json!({"name":"Managed Project","archived":false}))
        .await;
    let other_project = f
        .create_node("project", json!({"name":"Other Project","archived":false}))
        .await;
    f.rpc(
        "tx.apply",
        json!({"changeset":{"ops":[link(&project, "agent_manager", &manager)]}}),
    )
    .await;

    // 1. Host advertises spawn capabilities on north.
    let caps = json!({
        "session":"sess-bb",
        "capabilities":{
            "host_id":"north",
            "provider":"paseo",
            "display_name":"North",
            "workspaces":[{"id":"ws-main","title":"Main"}],
            "allowed_roles":["worker","coordinator"],
            "providers":[{"id":"codex","models":[{"id":"gpt-6.3-astra","thinking_options":["max"]}]}],
            "supports_spawn":true,
            "supports_stop":true,
            "supports_archive":true,
            "observed_at_ms":1
        }
    });
    ok(post(&f, &host_client, "capabilities", caps)).await;

    // 2. Ready task in managed project dispatches to manager via unified BridgeSource.
    let task = f
        .create_node(
            "task",
            json!({"title":"Ship feature","priority":1,"kind":"task","labels":[]}),
        )
        .await;
    f.rpc(
        "tx.apply",
        json!({"changeset":{"ops":[link(&task, "in_project", &project)]}}),
    )
    .await;
    let retry_command = |f: &Fixture, plugin_id: &str, name: &str, params: Value| {
        let client = f.client.clone();
        let url = f.url("rpc");
        let plugin_id = plugin_id.to_owned();
        let name = name.to_owned();
        async move {
            for _ in 0..8 {
                let envelope: Value = client
                    .post(&url)
                    .header("Plug-RPC", "1")
                    .json(&json!({
                        "jsonrpc":"2.0",
                        "id":1,
                        "method":"plugin.command",
                        "params":{"plugin_id":plugin_id,"name":name,"params":params}
                    }))
                    .send()
                    .await
                    .unwrap()
                    .error_for_status()
                    .unwrap()
                    .json()
                    .await
                    .unwrap();
                if envelope["error"]["data"]["code"] == "write_conflict" {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    continue;
                }
                assert_eq!(envelope.get("error"), None, "{envelope}");
                return envelope["result"].clone();
            }
            panic!("plugin.command {plugin_id}.{name} stayed conflicted");
        }
    };
    f.client = manager_client.clone();
    retry_command(&f, "plug.work_dispatch", "dispatch.evaluate", json!({})).await;

    let poll_url = f.url("plugins/plug.subscriptions/bridge/poll");
    let bridge_poll = |queued: Option<&str>| {
        let client = manager_client.clone();
        let url = poll_url.clone();
        let mut body = json!({
            "sink":"agent",
            "target":{"provider":"paseo","host_id":"north","runtime_agent_id":"manager-1"},
            "session":"mgr-sess",
            "presence":"idle"
        });
        if let Some(id) = queued {
            body["queued"] = json!(id);
        }
        async move {
            for _ in 0..5 {
                let res = client
                    .post(&url)
                    .header("Plug-RPC", "1")
                    .json(&body)
                    .send()
                    .await
                    .unwrap();
                if res.status() == 409 {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    continue;
                }
                return res
                    .error_for_status()
                    .unwrap()
                    .json::<Value>()
                    .await
                    .unwrap();
            }
            panic!("bridge poll stayed conflicted");
        }
    };

    let mut work_delivery = Value::Null;
    for _ in 0..40 {
        let res = bridge_poll(None).await;
        if !res["delivery"].is_null() {
            work_delivery = res["delivery"].clone();
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        work_delivery["subscription_id"],
        "ready-task-to-project-manager"
    );
    assert_eq!(work_delivery["node_ids"], json!([task]));
    // Confirm bridge receipt for the work dispatch.
    bridge_poll(work_delivery["delivery_id"].as_str()).await;

    // 3. Manager discovers spawnable hosts and spawns a scoped worker for its managed project.
    f.client = manager_client.clone();
    let hosts = query(&f, "hosts").await;
    assert_eq!(hosts["can_spawn"], true);
    assert_eq!(hosts["can_manage"], false);
    assert_eq!(hosts["hosts"][0]["host_id"], "north");

    let worker_spec = |role: &str, proj: &Value| {
        json!({
            "host_id":"north",
            "spec":{
                "name":"Scoped Worker",
                "role":role,
                "workspace_id":"ws-main",
                "runtime_provider":"codex",
                "model":"gpt-6.3-astra",
                "thinking_option_id":"max",
                "initial_prompt":"Push the ready task forward",
                "project_id":proj
            }
        })
    };
    // Escalations are denied: coordinator role, unmanaged project, stop/archive.
    rejected(f.command(PLUGIN, "agent.spawn", worker_spec("coordinator", &project))).await;
    rejected(f.command(PLUGIN, "agent.spawn", worker_spec("worker", &other_project))).await;

    // Scoped worker spawn in managed project succeeds!
    let spawned = retry_command(&f, PLUGIN, "agent.spawn", worker_spec("worker", &project)).await;
    let worker_node = spawned["agent_node_id"].clone();
    assert_eq!(spawned["status"], "pending");

    // Host polls, claims, and completes spawn -> binds north/worker-99 atomically.
    let polled = ok(post(
        &f,
        &host_client,
        "commands/poll",
        json!({"host_id":"north","provider":"paseo","session":"sess-bb"}),
    ))
    .await;
    assert_eq!(polled["commands"][0]["command_id"], spawned["command_id"]);
    ok(post(
        &f,
        &host_client,
        &format!("commands/{}/complete", spawned["command_id"].as_str().unwrap()),
        json!({
            "session":"sess-bb",
            "result":{
                "status":"succeeded",
                "host_id":"north",
                "runtime_agent_id":"worker-99",
                "completed_at_ms":10
            }
        }),
    ))
    .await;
    let node = f.rpc("node.get", json!({"node_id":worker_node})).await;
    assert_eq!(node["fields"]["paseo_agent_id"], "north/worker-99");
    assert_eq!(node["fields"]["role"], "worker");

    // Manager still cannot stop or archive even a worker it spawned.
    rejected(f.command(PLUGIN, "agent.stop", json!({"agent_node_id":worker_node}))).await;
    rejected(f.command(PLUGIN, "agent.archive", json!({"agent_node_id":worker_node}))).await;

    // 4. Unified BridgeSource also delivers plug.schedules heartbeats to the same bridged manager.
    retry_command(
        &f,
        "plug.schedules",
        "schedule.create",
        json!({
            "schedule_id":"mgr-heartbeat",
            "name":"Manager Heartbeat",
            "target_id":manager,
            "cron":"0 * * * *",
            "timezone":"UTC",
            "prompt":"Run hourly review",
            "paused":true
        }),
    )
    .await;
    retry_command(
        &f,
        "plug.schedules",
        "schedule.run_once",
        json!({"schedule_id":"mgr-heartbeat"}),
    )
    .await;
    let mut sched_delivery = Value::Null;
    for _ in 0..40 {
        let res = bridge_poll(None).await;
        if !res["delivery"].is_null() {
            sched_delivery = res["delivery"].clone();
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(sched_delivery["subscription_id"], "mgr-heartbeat");
    assert_eq!(sched_delivery["instruction"], "Run hourly review");
}

#[tokio::test]
async fn conversation_requires_a_live_share_for_this_reader_host_binding_and_session() {
    let tmp = tempfile::tempdir().unwrap();
    let mut ontology = doc();
    ontology.plugins.get_mut(&PLUGIN.into()).unwrap()["conversation_when"] =
        json!("node_get(actor.claims.principal_node_id).type == 'human'");
    fs::write(
        tmp.path().join("ontology.json"),
        serde_json::to_vec(&ontology).unwrap(),
    )
    .unwrap();
    let (_daemon, base) = launch(
        tmp.path(),
        &[
            "--no-skills",
            "--no-editorial-guard",
            "--no-paseo",
            "--no-subscriptions",
        ],
    )
    .await;
    let admin = authenticated_client(&fs::read_to_string(tmp.path().join("admin.key")).unwrap());
    let f = Fixture {
        _daemon,
        base,
        client: admin,
    };
    let owner = key(&f, "north/bridge").await;
    let other = key(&f, "south/bridge").await;
    let agent = f
        .create_node("agent", json!({"handle":"north/worker","active":false}))
        .await;
    let reader = f.create_node("human", json!({"active":true})).await;
    let stranger = f.create_node("human", json!({"active":true})).await;
    let reader_key = f
        .rpc(
            "auth.api_key.mint",
            json!({"actor_id":"person:reader","principal_node_id":reader}),
        )
        .await;
    let stranger_key = f
        .rpc(
            "auth.api_key.mint",
            json!({"actor_id":"person:other","principal_node_id":stranger}),
        )
        .await;
    let client = authenticated_client(reader_key["token"].as_str().unwrap());
    let stranger = authenticated_client(stranger_key["token"].as_str().unwrap());
    let read = |c: &reqwest::Client, address: &str| {
        c.post(f.url("rpc")).header("Plug-RPC","1")
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"plugin.query","params":{
            "plugin_id":PLUGIN,"name":"conversation","params":{"agent_node_id":agent,"expected_address":address}}}))
    };
    let mut ad = json!({"session":"first","capabilities":{"host_id":"north","provider":"demo","display_name":"North",
        "workspaces":[],"allowed_roles":[],"providers":[],"supports_spawn":false,
        "supports_stop":false,"supports_archive":false,"observed_at_ms":1}});
    ok(post(&f, &owner, "capabilities", ad.clone())).await;
    rejected(read(&client, "north/worker")).await;
    let share = json!({"agent_node_id":agent,"reader_node_id":reader,"runtime_agent_id":"worker"});
    ad["conversation_shares"] = json!([share]);
    ok(post(&f, &owner, "capabilities", ad.clone())).await;
    rejected(read(&stranger, "north/worker")).await;
    rejected(read(&client, "south/worker")).await;
    for moved in [false, true] {
        let request = read(&client, "north/worker");
        let result =
            tokio::spawn(
                async move { request.send().await.unwrap().json::<Value>().await.unwrap() },
            );
        let pending = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let ad = ok(post(&f, &owner, "capabilities", ad.clone())).await;
                if !ad["conversation"].is_null() {
                    break ad["conversation"].clone();
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(pending["share"], share);
        let page = json!({"messages":[
            {"role":"user","text":"hello"},
            {"role":"user","text":"Morning review","presentation":"plug_heartbeat"},
            {"role":"assistant","text":"world"}
        ],"before":null});
        let mut reply = json!({"host_id":"north","provider":"demo","session":"wrong","request_id":pending["request_id"],"page":page});
        assert_eq!(
            post(&f, &owner, "conversation", reply.clone())
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        reply["session"] = json!("first");
        assert_eq!(
            post(&f, &other, "conversation", reply.clone())
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        if moved {
            f.rpc("tx.apply",json!({"changeset":{"ops":[{"op":"patch_node","target":agent,"fields":{"handle":"south/worker"}}]}})).await;
        }
        ok(post(&f, &owner, "conversation", reply.clone())).await;
        assert_eq!(
            post(&f, &owner, "conversation", reply)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        let result = result.await.unwrap();
        if moved {
            assert!(result.get("error").is_some());
            assert!(result.get("result").is_none());
        } else {
            assert_eq!(result["result"], page);
        }
    }
}
