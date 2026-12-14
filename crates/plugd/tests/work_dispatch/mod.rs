use super::*;
use std::time::Duration;
use tokio::time::{sleep, timeout};

const ID: &str = "plug.work_dispatch";
const REMOTE_ARGS: &[&str] = &["--no-editorial-guard", "--no-paseo", "--no-skills"];

fn link(from: &Value, kind: &str, to: &Value) -> Value {
    json!({"op":"link_edge","from":from,"kind":kind,"to":{"kind":"local","value":to}})
}

fn fields(labels: &[&str]) -> Value {
    json!({"title":"Test dispatch","kind":"task","labels":labels,"priority":2})
}

async fn credential(f: &Fixture, name: &str, id: &Value) -> reqwest::Client {
    let key = f
        .rpc(
            "auth.api_key.mint",
            json!({"actor_id":format!("key:{name}"),"principal_node_id":id}),
        )
        .await;
    authenticated_client(key["token"].as_str().unwrap())
}

struct Space {
    f: Fixture,
    project: Value,
    manager: Value,
    manager_client: reqwest::Client,
    coordinator: reqwest::Client,
    dir: tempfile::TempDir,
}

impl Space {
    async fn start(remote: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("ontology.json"),
            include_bytes!("../../../../ontologies/buildbetter-v2.json"),
        )
        .unwrap();
        let provider = dir.path().join("fake-provider");
        fs::write(
            &provider,
            r#"#!/bin/sh
case "$1" in
  --json) echo '[{"id":"local-manager","status":"idle"}]' ;;
  workspace) echo '[]' ;;
  send) printf '%s\n' "$*" >> "$0.log" ;;
  *) exit 1 ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&provider, fs::Permissions::from_mode(0o755)).unwrap();
        let local_args = [
            "--no-editorial-guard",
            "--no-subscriptions",
            "--paseo-bin",
            provider.to_str().unwrap(),
        ];
        let (daemon, base) =
            launch(dir.path(), if remote { REMOTE_ARGS } else { &local_args }).await;
        let client =
            authenticated_client(&fs::read_to_string(dir.path().join("admin.key")).unwrap());
        let mut f = Fixture {
            _daemon: daemon,
            base,
            client,
        };
        let admin = f
            .create_node(
                "human",
                json!({"name":"Administrator","handle":"owner","role":"admin","active":true}),
            )
            .await;
        let agent = f
            .create_node(
                "agent",
                json!({"name":"Organizer","role":"coordinator","active":true}),
            )
            .await;
        let handle = if remote {
            "remote/same-agent"
        } else {
            "local-manager"
        };
        let manager = f
            .create_node(
                "agent",
                json!({"name":"Manager","role":"worker","active":true,"paseo_agent_id":handle}),
            )
            .await;
        let manager_client = credential(&f, "manager", &manager).await;
        let coordinator = credential(&f, "organizer", &agent).await;
        f.client = credential(&f, "admin", &admin).await;
        let project = f
            .create_node("project", json!({"name":"Test project"}))
            .await;
        f.rpc(
            "tx.apply",
            json!({"changeset":{"ops":[link(&project,"agent_manager",&manager)]}}),
        )
        .await;
        Self {
            f,
            project,
            manager,
            manager_client,
            coordinator,
            dir,
        }
    }
    async fn query(&self, name: &str) -> Value {
        self.f
            .rpc(
                "plugin.query",
                json!({"plugin_id":ID,"name":name,"params":{}}),
            )
            .await
    }
    async fn control(&self, name: &str) -> Value {
        timeout(Duration::from_secs(10), async {
            loop {
                let v = self
                    .f
                    .command(ID, name, json!({}))
                    .send()
                    .await
                    .unwrap()
                    .json::<Value>()
                    .await
                    .unwrap();
                if v["error"]["data"]["code"] == "write_conflict" {
                    continue;
                }
                assert!(v["error"].is_null(), "{v}");
                break v["result"].clone();
            }
        })
        .await
        .unwrap()
    }
    async fn tx(&self, ops: Value) -> Value {
        self.f
            .rpc("tx.apply", json!({"changeset":{"ops":ops}}))
            .await
    }
    async fn task(&self) -> Value {
        self.tx(json!([
            {"op":"create_node","temp_key":"$work","node_type":"task","fields":fields(&[])},
            link(&json!("$work"),"in_project",&self.project)
        ]))
        .await["results"][0]["node_id"]
            .clone()
    }
    async fn caught_up(&self, commit: &Value) {
        let rev = commit["revision"].as_u64().unwrap();
        timeout(Duration::from_secs(10), async {
            while self.query("status").await["cursor_rev"].as_u64().unwrap() < rev {
                sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .expect("dispatch cursor did not advance");
    }
    async fn history(&self, id: &Value, status: &str) -> Value {
        timeout(Duration::from_secs(10), async {
            loop {
                let history = self.query("history").await;
                if let Some(record) = history["history"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|v| v["work_node_id"] == *id && v["status"] == status)
                {
                    break record.clone();
                }
                sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no {status} for {id}"))
    }
    fn prompts(&self) -> String {
        fs::read_to_string(self.dir.path().join("fake-provider.log")).unwrap_or_default()
    }
    async fn poll(&self, queued: Option<&str>) -> Value {
        let response = self
            .manager_client
            .post(self.f.url("plugins/plug.subscriptions/bridge/poll"))
            .header("Plug-RPC", "1")
            .json(
                &json!({"sink":"agent","session":"own-host","presence":"idle","queued":queued,
                "target":{"provider":"paseo","host_id":"remote","runtime_agent_id":"same-agent"}}),
            )
            .send()
            .await
            .unwrap();
        response
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["delivery"]
            .clone()
    }
}

#[tokio::test]
async fn discovery_with_dispatch_present_and_absent() {
    for enabled in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let mut args = vec!["--no-paseo", "--no-editorial-guard"];
        if !enabled {
            args.push("--no-work-dispatch");
        }
        let mut f = Fixture::start(dir.path(), &args).await;
        f.client = authenticated_client(&fs::read_to_string(dir.path().join("admin.key")).unwrap());
        let catalog = f
            .client
            .get(f.url("plugins"))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(
            catalog["plugins"].as_array().unwrap().contains(&json!(ID)),
            enabled
        );
        let v = f
            .request(
                "plugin.query",
                json!({"plugin_id":ID,"name":"status","params":{}}),
            )
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        // Absent inspection policy fails closed even for the enrollment key.
        assert_eq!(
            v["error"]["data"]["code"],
            if enabled { "forbidden" } else { "not_found" }
        );
    }
}

#[tokio::test]
async fn manager_gets_one_local_instruction_and_only_authorized_principals_control_dispatch() {
    let mut s = Space::start(false).await;
    let admin = s.f.client.clone();
    s.f.client = s.coordinator.clone();
    s.caught_up(&s.control("dispatch.pause").await).await;
    let id = s.task().await;
    s.history(&id, "paused").await;
    assert!(s.prompts().is_empty());
    s.f.client = s.manager_client.clone();
    for request in [
        s.f.command(ID, "dispatch.resume", json!({})),
        s.f.request(
            "plugin.query",
            json!({"plugin_id":ID,"name":"ready","params":{}}),
        ),
    ] {
        let v = request.send().await.unwrap().json::<Value>().await.unwrap();
        assert_eq!(v["error"]["data"]["code"], "forbidden");
    }
    s.f.client = admin;
    let preview = s.query("ready").await;
    assert_eq!(preview["items"][0]["manager_id"], s.manager);
    assert_eq!(preview["items"][0]["reason"], "paused");
    s.control("dispatch.resume").await;
    let first = s.history(&id, "dispatched").await;
    s.tx(json!([{"op":"patch_node","target":id,"fields":{"priority":1}}]))
        .await;
    s.history(&id, "suppressed_cooldown").await;
    s.caught_up(&s.control("dispatch.evaluate").await).await;
    let log = s.prompts();
    assert_eq!(log.matches("send --no-wait").count(), 1, "{log}");
    for term in [
        "local-manager",
        "create one new worker agent",
        "cap of 3",
        "holds",
        id.as_str().unwrap(),
        s.project.as_str().unwrap(),
        first["dispatch_id"].as_str().unwrap(),
    ] {
        assert!(log.contains(term), "{term} missing from {log}");
    }
}

#[tokio::test]
async fn incoming_blocker_completion_releases_dependent_and_holds_stay_silent() {
    let s = Space::start(false).await;
    let blocker = s.f.create_node("task", fields(&["hold"])).await;
    let mut ops = vec![
        json!({"op":"create_node","temp_key":"$work","node_type":"task","fields":fields(&[])}),
        link(&json!("$work"), "in_project", &s.project),
        link(&blocker, "blocks", &json!("$work")),
    ];
    for (i, label) in ["hold", "held", "vetoed", "option-3-hold", "do-not-dispatch"]
        .iter()
        .enumerate()
    {
        let key = json!(format!("$held{i}"));
        ops.push(
            json!({"op":"create_node","node_type":"task","temp_key":key,"fields":fields(&[label])}),
        );
        ops.push(link(&key, "in_project", &s.project));
    }
    let commit = s.tx(json!(ops)).await;
    s.caught_up(&commit).await;
    assert_eq!(s.query("ready").await["items"], json!([]));
    assert!(s.prompts().is_empty());
    for action in ["start", "submit_review", "complete"] {
        let tx = success(s.f.command(
            "std.state_machine",
            "transition",
            json!({"node_id":blocker,"action":action}),
        ))
        .await;
        s.caught_up(&tx).await;
        if action != "complete" {
            assert!(s.prompts().is_empty());
        }
    }
    s.history(&commit["results"][0]["node_id"], "dispatched")
        .await;
    assert_eq!(s.prompts().matches("send --no-wait").count(), 1);
}

#[tokio::test]
async fn lease_and_unanswered_obligations_prevent_delivery_until_release_or_resolution() {
    let s = Space::start(false).await;
    let leased = s.f.create_node("task", fields(&[])).await;
    let pending = s.f.create_node("task", fields(&[])).await;
    let rejected = s.f.create_node("task", fields(&[])).await;
    success(s.f.command("std.work_lease", "lease.claim", json!({"node_id":leased}))).await;
    let mut obligations = Vec::new();
    for id in [&pending, &rejected] {
        let tx = success(s.f.command(
            "std.obligations",
            "obligation.open",
            json!({"target_id":id,"policy_key":"human_decision"}),
        ))
        .await;
        obligations.push(tx["results"][0]["node_id"].clone());
    }
    success(s.f.command(
        "std.obligations",
        "obligation.attest",
        json!({"obligation_id":obligations[1],"expected_epoch":1,"outcome":"veto"}),
    ))
    .await;
    let commit = s
        .tx(json!([
            link(&leased, "in_project", &s.project),
            link(&pending, "in_project", &s.project),
            link(&rejected, "in_project", &s.project)
        ]))
        .await;
    s.caught_up(&commit).await;
    assert_eq!(s.query("ready").await["items"], json!([]));
    assert!(s.prompts().is_empty());
    success(s.f.command("std.work_lease", "lease.release", json!({"node_id":leased}))).await;
    s.history(&leased, "dispatched").await;
    success(s.f.command(
        "std.obligations",
        "obligation.attest",
        json!({"obligation_id":obligations[0],"expected_epoch":1,"outcome":"approve"}),
    ))
    .await;
    s.history(&pending, "dispatched").await;
    let log = s.prompts();
    assert_eq!(log.matches("send --no-wait").count(), 2);
    assert!(!log.contains(rejected.as_str().unwrap()));
}

#[tokio::test]
async fn three_unstarted_offers_fill_capacity_until_one_finishes() {
    let s = Space::start(false).await;
    let mut ids = vec![];
    for _ in 0..3 {
        let id = s.task().await;
        s.history(&id, "dispatched").await;
        ids.push(id);
    }
    let fourth = s.task().await;
    s.history(&fourth, "suppressed_concurrency").await;
    assert_eq!(s.prompts().matches("send --no-wait").count(), 3);
    let preview = s.query("ready").await;
    let row = preview["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["work_node_id"] == fourth)
        .unwrap();
    assert_eq!(row["cap"], 3);
    assert_eq!(row["load"], 3);
    success(s.f.command(
        "std.state_machine",
        "transition",
        json!({"node_id":ids[0],"action":"cancel"}),
    ))
    .await;
    s.history(&fourth, "dispatched").await;
    assert_eq!(s.prompts().matches("send --no-wait").count(), 4);
}

#[tokio::test]
async fn remote_claim_preserves_structured_policy_and_is_not_replayed_after_restart() {
    let mut s = Space::start(true).await;
    let id = s.task().await;
    s.caught_up(&s.control("dispatch.evaluate").await).await;
    let delivery = s.poll(None).await;
    assert_eq!(delivery["node_ids"], json!([id]));
    assert_eq!(delivery["anchor"], s.project);
    assert_eq!(delivery["subscription_id"], "ready-task-to-project-manager");
    let meta = &delivery["metadata"];
    assert_eq!(
        meta["spawn_policy"],
        json!({"create_agent":true,"default_role":"worker","max_workers_per_project":3})
    );
    assert_eq!(meta["dispatch_id"], delivery["delivery_id"]);
    assert_eq!(meta["work_id"], id);
    assert_eq!(meta["manager_id"], s.manager);
    assert!(
        delivery["instruction"]
            .as_str()
            .unwrap()
            .contains("create one new worker agent")
    );
    s.f._daemon.kill().await.unwrap();
    (s.f._daemon, s.f.base) = launch(s.dir.path(), REMOTE_ARGS).await;
    assert!(s.poll(None).await.is_null());
    assert!(s.poll(delivery["delivery_id"].as_str()).await.is_null());
    s.history(&id, "dispatched").await;
    assert!(s.poll(None).await.is_null());
}

#[tokio::test]
async fn bridge_rechecks_holds_and_pauses_before_claiming_inherited_work() {
    let s = Space::start(true).await;
    let child =
        s.f.create_node("project", json!({"name":"Subproject"}))
            .await;
    let milestone =
        s.f.create_node("milestone", json!({"name":"Delivery"}))
            .await;
    let id = s.f.create_node("task", fields(&[])).await;
    let routed = s
        .tx(json!([
            link(&child, "parent_project", &s.project),
            link(&milestone, "in_project", &child),
            link(&id, "in_project", &child),
            link(&id, "in_milestone", &milestone)
        ]))
        .await;
    s.caught_up(&routed).await;
    let preview = s.query("ready").await;
    assert_eq!(preview["items"][0]["manager_id"], s.manager);
    assert_eq!(preview["items"][0]["project_id"], s.project);
    let held = s
        .tx(json!([{"op":"patch_node","target":id,"fields":{"labels":["hold"]}}]))
        .await;
    s.caught_up(&held).await;
    assert!(s.poll(None).await.is_null());
    s.caught_up(&s.control("dispatch.pause").await).await;
    let released = s
        .tx(json!([{"op":"patch_node","target":id,"fields":{"labels":[]}}]))
        .await;
    s.caught_up(&released).await;
    assert!(s.poll(None).await.is_null());
    s.caught_up(&s.control("dispatch.resume").await).await;
    let delivery = s.poll(None).await;
    assert_eq!(delivery["node_ids"], json!([id]));
    assert_eq!(delivery["anchor"], s.project);
}
