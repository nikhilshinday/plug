use super::*;
use std::time::Duration;

pub(super) async fn poll(
    client: &reqwest::Client,
    base: &str,
    host: &str,
    session: &str,
    queued: Option<&str>,
) -> reqwest::Response {
    client
        .post(format!(
            "{base}/v1/spaces/daemon-test/plugins/plug.subscriptions/bridge/poll"
        ))
        .header("Plug-RPC", "1")
        .json(
            &json!({"sink":"agent","session":session, "presence":"idle","queued":queued,
            "target":{"provider":"paseo","host_id":host,"runtime_agent_id":"same-agent"}}),
        )
        .send()
        .await
        .unwrap()
}
pub(super) async fn result(response: reqwest::Response) -> Value {
    let status = response.status();
    let data = response.json::<Value>().await.unwrap();
    assert!(status.is_success(), "{status}: {data}");
    data["delivery"].clone()
}

#[tokio::test]
async fn same_runtime_id_routes_only_to_its_host_and_claim_survives_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let mut doc = decision_ontology();
    merge_ontology_fragment(&mut doc, plug_std::threads::default_ontology_fragment());
    doc.node_types.get_mut(&"project".into()).unwrap().compose =
        serde_json::from_value(json!([{"trait":"std.commentable"}])).unwrap();
    doc.plugins.insert(
        "plug.agents".into(),
        json!({"bindings":[{"node_types":["agent"],"provider":"paseo","id_field":"handle"}]}),
    );
    doc.plugins.insert("plug.subscriptions".into(),json!({"implied":[{
        "id":"manager-chat","label":"Manager chat","watch":{"node_types":["comment"],"events":["create_node","link_edge"]},
        "when":"anchor.role == 'manager_chat'","route":{"along":["in_thread","discusses"],"recipient_edges":["agent_manager"],"from":"node"},
        "reply":{"target":"thread"},"instruction":"Answer in Plug on {reply}.",
        "sink":"agent","coalesce_ms":5000
    }]}));
    fs::write(
        tmp.path().join("ontology.json"),
        serde_json::to_vec(&doc).unwrap(),
    )
    .unwrap();
    let args = ["--no-skills", "--no-editorial-guard", "--no-paseo"];
    let (_daemon, base) = launch(tmp.path(), &args).await;
    let admin = authenticated_client(&fs::read_to_string(tmp.path().join("admin.key")).unwrap());
    let mut f = Fixture {
        _daemon,
        base,
        client: admin.clone(),
    };
    let mut clients = Vec::new();
    let mut ids = Vec::new();
    for host in ["forge", "laptop"] {
        let node = f
            .create_node(
                "agent",
                json!({"active":true,"handle":format!("{host}/same-agent")}),
            )
            .await;
        let credential = f
            .rpc(
                "auth.api_key.mint",
                json!({"actor_id":format!("key:{host}"),"principal_node_id":node}),
            )
            .await;
        ids.push(node);
        clients.push(authenticated_client(credential["token"].as_str().unwrap()));
    }
    let providers = f
        .rpc(
            "plugin.query",
            json!({"plugin_id":"plug.agents","name":"providers","params":{}}),
        )
        .await;
    // A legacy binding alone grants neither lifecycle privilege, even to an admin.
    let hosts = f
        .rpc(
            "plugin.query",
            json!({"plugin_id":"plug.agents","name":"hosts","params":{}}),
        )
        .await;
    assert_eq!(hosts["can_manage"], false);
    assert_eq!(hosts["can_spawn"], false);
    assert_eq!(providers["providers"][0]["bridge_only"], true);
    assert_eq!(providers["providers"][0]["messaging"]["queue"], true);
    let directory = f
        .rpc(
            "plugin.query",
            json!({"plugin_id":"plug.agents","name":"directory","params":{}}),
        )
        .await;
    let agents = directory["agents"].as_array().unwrap();
    assert_eq!(agents.len(), 2);
    for (i, host) in ["forge", "laptop"].iter().enumerate() {
        assert!(agents.iter().any(|r| r["principal_id"] == ids[i]
            && r["host_id"] == *host
            && r["runtime_agent_id"] == "same-agent"));
    }
    let writer = f.create_node("human", json!({"active":true})).await;
    let writer_key = f
        .rpc(
            "auth.api_key.mint",
            json!({"actor_id":"key:author","principal_node_id":writer}),
        )
        .await;
    let project = f.create_node("project", json!({})).await;
    f.rpc("tx.apply",json!({"changeset":{"ops":[{"op":"link_edge","from":project,"kind":"agent_manager","to":{"kind":"local","value":ids[0]}}]}})).await;
    assert_eq!(
        poll(&clients[1], &f.base, "forge", "wrong", None)
            .await
            .status(),
        403
    );
    assert_eq!(
        poll(&admin, &f.base, "forge", "wrong", None).await.status(),
        403
    );
    assert!(
        result(poll(&clients[0], &f.base, "forge", "first", None).await)
            .await
            .is_null()
    );
    assert_eq!(
        poll(&clients[0], &f.base, "forge", "second", None)
            .await
            .status(),
        403
    );
    let presence = f
        .rpc(
            "plugin.query",
            json!({"plugin_id":"plug.agents","name":"presence","params":{"principal_ids":ids}}),
        )
        .await;
    let rows = presence["presence"].as_array().unwrap();
    assert!(rows.iter().any(|v| v["principal_id"] == ids[0]
        && v["host_id"] == "forge"
        && v["presence"] == "idle"));
    assert!(rows.iter().any(|v| v["principal_id"] == ids[1]
        && v["host_id"] == "laptop"
        && v["presence"] == "offline"));
    f.client = authenticated_client(writer_key["token"].as_str().unwrap());
    let opened = success(f.command(
        "std.threads",
        "thread.open",
        json!({"target_id":project,"anchor":{"role":"manager_chat"},"initial_body":"private body"}),
    ))
    .await;
    let thread = &opened["results"][0]["node_id"];
    let audit =
        json!({"plugin_id":"plug.subscriptions","name":"deliveries","params":{"thread_id":thread}});
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let rows = f.rpc("plugin.query", audit.clone()).await;
            if rows["deliveries"][0]["reason"] == "bridge_pending" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    })
    .await
    .unwrap();
    // Two overlapping requests from the authorized session must not hand off twice.
    let next = || poll(&clients[0], &f.base, "forge", "first", None);
    let (a, b) = tokio::join!(next(), next());
    let mut received = vec![];
    for response in [a, b] {
        if response.status() != 409 {
            let v = result(response).await;
            if !v.is_null() {
                received.push(v);
            }
        }
    }
    assert_eq!(received.len(), 1);
    let delivery = &received[0];
    assert_eq!(delivery["reply"]["node_id"], *thread);
    assert!(!delivery.to_string().contains("private body"));
    let id = delivery["delivery_id"].as_str().unwrap();
    assert!(
        result(poll(&clients[1], &f.base, "laptop", "other", None).await)
            .await
            .is_null()
    );
    assert_eq!(
        poll(&clients[1], &f.base, "laptop", "other", Some(id))
            .await
            .status(),
        403
    );
    f._daemon.kill().await.unwrap();
    (f._daemon, f.base) = launch(tmp.path(), &args).await;
    // An invalid receipt must not take a fresh lease after server restart.
    assert_eq!(
        poll(&clients[0], &f.base, "forge", "unrelated", Some(id))
            .await
            .status(),
        403
    );
    assert!(
        result(poll(&clients[0], &f.base, "forge", "replacement", None).await)
            .await
            .is_null()
    );
    f.client = clients[0].clone();
    let rows = f.rpc("plugin.query", audit.clone()).await;
    assert_eq!(rows["deliveries"][0]["reason"], "bridge_indeterminate");
    for _ in 0..2 {
        assert!(
            result(poll(&clients[0], &f.base, "forge", "first", Some(id)).await)
                .await
                .is_null()
        );
    }
    // Confirming the old session's claim cannot evict the new agent.
    assert!(
        result(poll(&clients[0], &f.base, "forge", "replacement", None).await)
            .await
            .is_null()
    );
    assert_eq!(
        poll(&clients[0], &f.base, "forge", "first", None)
            .await
            .status(),
        403
    );
    let rows = f.rpc("plugin.query", audit).await;
    assert_eq!(rows["deliveries"][0]["status"], "queued_in_sink");
    let inbox = f
        .rpc(
            "plugin.query",
            json!({"plugin_id":"plug.subscriptions","name":"inbox","params":{}}),
        )
        .await;
    assert_eq!(inbox["deliveries"][0]["delivery_id"], id);
    f.client = admin;
    f.rpc(
        "tx.apply",
        json!({"changeset":{"ops":[{
            "op":"patch_node","target":ids[0],"fields":{"handle":"another/same-agent"}
        }]}}),
    )
    .await;
    assert_eq!(
        poll(&clients[0], &f.base, "forge", "first", None)
            .await
            .status(),
        403
    );
    assert_eq!(
        poll(&clients[0], &f.base, "another", "first", Some(id))
            .await
            .status(),
        403
    );
}

mod lifecycle;
