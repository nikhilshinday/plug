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
