use super::common::*;
use axum::{
    Form, Json, Router,
    extract::{Query, State},
    http::StatusCode,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use plug_net::{BrowserOidc, Config};
use plug_plugin_api::{Clock, SystemClock};
use plug_std::auth::{JWKS_ALGORITHMS, OidcDiscovery, OidcJwtAuthPlugin};
use reqwest::{Client, Response, Url};
use ring::{
    digest,
    rand::SystemRandom,
    signature::{Ed25519KeyPair, KeyPair},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

const CALLBACK: &str = "https://shell.example/v1/auth/oidc/callback";
type Params = HashMap<String, String>;

struct Key {
    kid: String,
    signing: EncodingKey,
    jwk: Value,
}
impl Key {
    fn new(kid: &str) -> Self {
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        Self {
            kid: kid.into(),
            signing: EncodingKey::from_ed_der(pkcs8.as_ref()),
            jwk: json!({"kid":kid, "alg":"EdDSA", "use":"sig", "kty":"OKP", "crv":"Ed25519", "x":B64.encode(pair.public_key().as_ref())}),
        }
    }
    fn sign(&self, claims: &Value, kid: &str) -> String {
        let mut header = Header::new(Algorithm::EdDSA);
        header.kid = Some(kid.into());
        encode(&header, claims, &self.signing).unwrap()
    }
}

struct Idp {
    issuer: String,
    key: Mutex<Key>,
    codes: Mutex<HashMap<String, Params>>,
    reads: AtomicUsize,
    exchanges: AtomicUsize,
    claims: Mutex<Value>,
    silent_error: Mutex<Option<String>>,
    secret: Option<String>,
}
impl Idp {
    async fn start(secret: Option<&str>) -> Arc<Self> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let idp = Arc::new(Self {
            issuer: format!("http://{}/tenant", listener.local_addr().unwrap()),
            key: Mutex::new(Key::new("first")),
            codes: Default::default(),
            reads: Default::default(),
            exchanges: Default::default(),
            claims: Mutex::new(json!({})),
            silent_error: Mutex::new(None),
            secret: secret.map(str::to_owned),
        });
        let routes = Router::new()
            .route("/tenant/.well-known/openid-configuration", get(|State(idp): State<Arc<Idp>>| async move {
                Json(json!({"issuer":idp.issuer,"jwks_uri":format!("{}/keys",idp.issuer),
                    "authorization_endpoint":format!("{}/authorize",idp.issuer),"token_endpoint":format!("{}/token",idp.issuer)}))
            }))
            .route("/tenant/keys", get(|State(idp): State<Arc<Idp>>| async move {
                idp.reads.fetch_add(1, Ordering::SeqCst);
                Json(json!({"keys":[idp.key.lock().unwrap().jwk]}))
            }))
            .route("/tenant/authorize", get(|State(idp): State<Arc<Idp>>, Query(p): Query<Params>| async move {
                assert_eq!(p["client_id"], "browser");
                assert_eq!(p["scope"], "openid profile");
                assert_eq!(p["response_type"], "code");
                assert_eq!(p["redirect_uri"], CALLBACK);
                assert_eq!(p["code_challenge_method"], "S256");
                assert_eq!(B64.decode(&p["nonce"]).unwrap().len(), 32);
                assert_eq!(B64.decode(&p["state"]).unwrap().len(), 32);
                if p.get("prompt").map(String::as_str) == Some("none")
                    && let Some(err) = idp.silent_error.lock().unwrap().clone()
                {
                    let callback = Url::parse_with_params(CALLBACK, [("state", &p["state"]), ("error", &err)]).unwrap();
                    return (StatusCode::FOUND, [("location", callback.to_string())]);
                }
                let code = format!("test-{}", p["state"]);
                let callback = Url::parse_with_params(CALLBACK, [("state", &p["state"]), ("code", &code)]).unwrap();
                idp.codes.lock().unwrap().insert(code, p);
                (StatusCode::FOUND, [("location", callback.to_string())])
            }))
            .route("/tenant/token", post(exchange))
            .with_state(idp.clone());
        tokio::spawn(async move {
            axum::serve(listener, routes).await.unwrap();
        });
        idp
    }

    async fn fixture_with(&self, customize: impl FnOnce(&mut Config)) -> Fixture {
        let metadata = OidcDiscovery::fetch(&self.issuer).await.unwrap();
        let verifier = Arc::new(
            OidcJwtAuthPlugin::from_jwks(
                &self.issuer,
                "api",
                metadata.jwks_uri.as_deref(),
                JWKS_ALGORITHMS,
                Arc::new(SystemClock),
            )
            .await
            .unwrap(),
        );
        let browser = BrowserOidc::new(
            "browser".into(),
            self.secret.clone(),
            "SSO".into(),
            vec!["openid".into(), "profile".into()],
            metadata.authorization_endpoint.as_deref().unwrap(),
            metadata.token_endpoint.as_deref().unwrap(),
            verifier.clone(),
        )
        .unwrap();
        let mut cfg = Config {
            origin: "https://shell.example".into(),
            rp_id: "shell.example".into(),
            allow_anonymous_loopback: true,
            browser_oidc: Some(browser),
            bearer_verifiers: vec![verifier],
            ..Default::default()
        };
        customize(&mut cfg);
        let loopback = cfg.allow_anonymous_loopback;
        let f = Fixture::start(cfg).await;
        if loopback {
            f.create().await;
        } else {
            f.app
                .kernel()
                .create_space(
                    &plug_net::Server::bootstrap_actor(),
                    space(),
                    f.doc.clone(),
                    None,
                )
                .await
                .unwrap();
        }
        f
    }

    async fn fixture(&self) -> Fixture {
        self.fixture_with(|_| {}).await
    }

    fn claims(&self, audience: &str, nonce: &str) -> Value {
        json!({"iss":self.issuer,"aud":audience,"sub":"alice","nonce":nonce,"exp":SystemClock.now_ms()/1000+60,"email":"alice@example.test"})
    }

    fn token(&self, audience: &str, kid: &str) -> String {
        self.key
            .lock()
            .unwrap()
            .sign(&self.claims(audience, "nonce"), kid)
    }
}

async fn exchange(
    State(idp): State<Arc<Idp>>,
    Form(p): Form<Params>,
) -> Result<Json<Value>, StatusCode> {
    idp.exchanges.fetch_add(1, Ordering::SeqCst);
    let auth = idp
        .codes
        .lock()
        .unwrap()
        .remove(&p["code"])
        .ok_or(StatusCode::BAD_REQUEST)?;
    assert_eq!(p["grant_type"], "authorization_code");
    assert_eq!(p["client_id"], auth["client_id"]);
    assert_eq!(p["redirect_uri"], auth["redirect_uri"]);
    assert_eq!(p.get("client_secret"), idp.secret.as_ref());
    assert_eq!(B64.decode(&p["code_verifier"]).unwrap().len(), 32);
    assert_eq!(
        B64.encode(digest::digest(
            &digest::SHA256,
            p["code_verifier"].as_bytes()
        )),
        auth["code_challenge"]
    );
    let mut claims = idp.claims("browser", &auth["nonce"]);
    claims
        .as_object_mut()
        .unwrap()
        .extend(idp.claims.lock().unwrap().as_object().unwrap().clone());
    let key = idp.key.lock().unwrap();
    Ok(Json(json!({"id_token":key.sign(&claims, &key.kid)})))
}

struct Flow {
    client: Client,
    callback: Url,
    cookie: String,
}
impl Flow {
    async fn start(f: &Fixture) -> Self {
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let start =
            Url::parse_with_params(&f.url("auth/oidc/start"), [("return_to", "#tasks")]).unwrap();
        let response = client.get(start).send().await.unwrap();
        assert_eq!(response.status(), 302);
        let set = response.headers()["set-cookie"].to_str().unwrap();
        for attr in [
            "HttpOnly",
            "Secure",
            "SameSite=Lax",
            "Path=/v1/auth/oidc/callback",
            "Max-Age=600",
        ] {
            assert!(set.contains(attr));
        }
        let cookie = set.split(';').next().unwrap().to_owned();
        let auth = client
            .get(response.headers()["location"].to_str().unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(auth.status(), 302);
        let redirect = Url::parse(auth.headers()["location"].to_str().unwrap()).unwrap();
        let mut callback = Url::parse(&f.base).unwrap().join(redirect.path()).unwrap();
        callback.set_query(redirect.query());
        Self {
            client,
            callback,
            cookie,
        }
    }
    async fn finish(&self) -> Response {
        let r = self
            .client
            .get(self.callback.clone())
            .header("cookie", &self.cookie)
            .send()
            .await
            .unwrap();
        assert!(r.headers().get_all("set-cookie").iter().any(|h| {
            let v = h.to_str().unwrap();
            v.starts_with("plug_oidc_tx=;")
                && v.contains("Max-Age=0")
                && v.contains("Secure")
                && v.contains("Path=/v1/auth/oidc/callback")
        }));
        r
    }
}

fn refused(r: &Response, reason: &str) {
    assert_eq!(r.status(), 302);
    assert_eq!(
        r.headers()["location"],
        format!("/?space=test-space&auth_error={reason}")
    );
    assert_eq!(r.headers().get_all("set-cookie").iter().count(), 1);
}

#[tokio::test]
async fn browser_pkce_requires_and_rechecks_a_bound_principal() {
    let idp = Idp::start(Some("test-secret")).await;
    let f = idp.fixture().await;
    let me = || f.client.get(f.url("auth/me"));
    let anon: Value = me().send().await.unwrap().json().await.unwrap();
    assert_eq!(
        anon,
        json!({"authenticated":false,"oidc":{"enabled":true,"display_name":"SSO","login_url":"/v1/spaces/test-space/auth/oidc/start"}})
    );
    refused(&Flow::start(&f).await.finish().await, "not_authorized");
    let principal = f.create_node("human", json!({"active":true})).await;
    let subject = format!("oidc:{}|alice", idp.issuer);
    success(f.command(
        "std.principals",
        "bind_credential",
        json!({"inner_plugin_id":"builtin.oidc","actor_id":subject,"node_id":principal}),
    ))
    .await;
    let token_exp = SystemClock.now_ms() / 1000 + 3;
    *idp.claims.lock().unwrap() = json!({"exp":token_exp});
    let r = Flow::start(&f).await.finish().await;
    assert_eq!(r.status(), 302);
    assert_eq!(r.headers()["location"], "/?space=test-space#tasks");
    let session = r
        .headers()
        .get_all("set-cookie")
        .iter()
        .map(|h| h.to_str().unwrap())
        .find(|v| v.starts_with("plug_session="))
        .unwrap();
    for attr in ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"] {
        assert!(session.contains(attr));
    }
    let cookie = session.split(';').next().unwrap();
    // Reuse the session after the issuer's token has actually expired.
    let until_expiry = (token_exp * 1000 - SystemClock.now_ms()).max(0) as u64;
    tokio::time::sleep(std::time::Duration::from_millis(until_expiry + 1)).await;
    *idp.claims.lock().unwrap() = json!({});
    let logged: Value = me()
        .header("cookie", cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(logged["oidc"], anon["oidc"]);
    assert_eq!(logged["actor"]["authentication_plugin"], "builtin.oidc");
    assert_eq!(logged["actor"]["claims"]["principal_node_id"], principal);
    assert_eq!(logged["actor"]["claims"]["email"], "alice@example.test");
    let remaining = logged["actor"]["caveats"]["expires_at_ms"]
        .as_i64()
        .unwrap()
        - SystemClock.now_ms();
    assert!(((8 * 60 * 60 - 10) * 1000..=8 * 60 * 60 * 1000).contains(&remaining));
    assert_eq!(idp.reads.load(Ordering::SeqCst), 1);
    let active = |value| json!({"changeset":{"ops":[{"op":"patch_node","target":principal,"fields":{"active":value}}]}});
    f.rpc("tx.apply", active(false)).await;
    let disabled: Value = me()
        .header("cookie", cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(disabled["authenticated"], false);
    assert_eq!(disabled["oidc"], anon["oidc"]);
    refused(&Flow::start(&f).await.finish().await, "not_authorized");
    f.rpc("tx.apply", active(true)).await;
    success(f.command(
        "std.principals",
        "revoke_credential",
        json!({"inner_plugin_id":"builtin.oidc","actor_id":subject}),
    ))
    .await;
    let revoked: Value = me()
        .header("cookie", cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(revoked["authenticated"], false);
    refused(&Flow::start(&f).await.finish().await, "not_authorized");
}

#[tokio::test]
async fn callback_validates_transaction_before_exchange_and_checks_id_token_claims() {
    let idp = Idp::start(None).await;
    let f = idp.fixture().await;
    let mut flow = Flow::start(&f).await;
    flow.callback
        .set_query(Some("error=access_denied&state=wrong"));
    refused(&flow.finish().await, "invalid_transaction");
    let mut flow = Flow::start(&f).await;
    flow.callback
        .query_pairs_mut()
        .append_pair("error", "access_denied");
    refused(&flow.finish().await, "idp_error");
    let mut flow = Flow::start(&f).await;
    flow.cookie.push('x');
    assert_eq!(flow.finish().await.status(), 401);
    assert_eq!(idp.exchanges.load(Ordering::SeqCst), 0);
    for bad in [
        json!({"nonce":"wrong"}),
        json!({"aud":"api"}),
        json!({"iss":"other"}),
        json!({"sub":""}),
        json!({"exp":1}),
        json!({"nbf":SystemClock.now_ms()/1000+300}),
    ] {
        *idp.claims.lock().unwrap() = bad;
        refused(&Flow::start(&f).await.finish().await, "idp_error");
    }
    assert_eq!(idp.exchanges.load(Ordering::SeqCst), 6);
}

#[tokio::test]
async fn discovery_cache_coalesces_rotation_and_rate_limits_unknown_keys() {
    let idp = Idp::start(None).await;
    let verifier = Arc::new(
        OidcJwtAuthPlugin::from_jwks(
            &idp.issuer,
            "api",
            None,
            JWKS_ALGORITHMS,
            Arc::new(SystemClock),
        )
        .await
        .unwrap(),
    );
    let first = idp.token("browser", "first");
    verifier
        .verify_id_token(&first, "browser", "nonce")
        .await
        .unwrap();
    *idp.key.lock().unwrap() = Key::new("second");
    let rotated = idp.token("browser", "second");
    let mut calls = tokio::task::JoinSet::new();
    for _ in 0..16 {
        let v = verifier.clone();
        let token = rotated.clone();
        calls.spawn(async move { v.verify_id_token(&token, "browser", "nonce").await });
    }
    while let Some(result) = calls.join_next().await {
        result.unwrap().unwrap();
    }
    for kid in ["missing-1", "missing-2", "first"] {
        assert!(
            verifier
                .verify_id_token(&idp.token("browser", kid), "browser", "nonce")
                .await
                .is_err()
        );
    }
    assert!(
        verifier
            .verify_id_token(&first, "browser", "nonce")
            .await
            .is_err()
    );
    assert_eq!(idp.reads.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn browser_routes_require_configuration_and_local_return_paths() {
    let f = Fixture::new().await;
    for url in [
        f.url("auth/oidc/start"),
        format!("{}/v1/auth/oidc/callback", f.base),
    ] {
        assert_eq!(f.client.get(url).send().await.unwrap().status(), 404);
    }
    let idp = Idp::start(None).await;
    let f = idp.fixture().await;
    for target in [
        "//remote.example",
        "http://remote.example",
        "/\\remote.example",
        "/a/..//remote.example",
    ] {
        let url =
            Url::parse_with_params(&f.url("auth/oidc/start"), [("return_to", target)]).unwrap();
        let r = f.client.get(url).send().await.unwrap();
        assert_eq!(r.status(), 400);
        assert!(!r.headers().contains_key("location") && !r.headers().contains_key("set-cookie"));
    }
}

#[tokio::test]
async fn jwks_verifies_rsa_and_p256_and_applies_the_configured_allowlist() {
    let vectors: Value = serde_json::from_str(include_str!("public-vectors.json")).unwrap();
    let set = vectors["jwks"].clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let uri = format!("http://{}/keys", listener.local_addr().unwrap());
    let routes = Router::new().route("/keys", get(move || async move { Json(set) }));
    tokio::spawn(async move {
        axum::serve(listener, routes).await.unwrap();
    });
    let clock = Arc::new(plug_plugin_api::SimClock::new(100_000));
    let build = |algorithms| {
        OidcJwtAuthPlugin::from_jwks(
            "https://issuer.example",
            "resource",
            Some(&uri),
            algorithms,
            clock.clone(),
        )
    };
    let verifier = build(JWKS_ALGORITHMS).await.unwrap();
    let restricted = build(&[Algorithm::ES256]).await.unwrap();
    for alg in ["RS256", "ES256"] {
        let token = vectors[alg].as_str().unwrap();
        let actor = verifier
            .verify_id_token(token, "browser", "test-nonce")
            .await
            .unwrap();
        assert_eq!(actor.id.as_str(), "oidc:https://issuer.example|user");
        assert_eq!(
            restricted
                .verify_id_token(token, "browser", "test-nonce")
                .await
                .is_ok(),
            alg == "ES256"
        );
    }
    clock.set(101_000);
    assert!(
        verifier
            .verify_id_token(vectors["ES256"].as_str().unwrap(), "browser", "test-nonce")
            .await
            .is_err()
    );
}

impl Flow {
    async fn start_url(f: &Fixture, start_url: Url) -> Self {
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let response = client.get(start_url).send().await.unwrap();
        assert_eq!(response.status(), 302);
        let set = response.headers()["set-cookie"].to_str().unwrap();
        let cookie = set.split(';').next().unwrap().to_owned();
        let auth = client
            .get(response.headers()["location"].to_str().unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(auth.status(), 302);
        let redirect = Url::parse(auth.headers()["location"].to_str().unwrap()).unwrap();
        let mut callback = Url::parse(&f.base).unwrap().join(redirect.path()).unwrap();
        callback.set_query(redirect.query());
        Self {
            client,
            callback,
            cookie,
        }
    }
}

fn session_cookie_from(r: &Response) -> String {
    r.headers()
        .get_all("set-cookie")
        .iter()
        .map(|h| h.to_str().unwrap())
        .find(|v| v.starts_with("plug_session="))
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned()
}

#[tokio::test]
async fn silent_prompt_none_auto_logins_or_returns_cleanly_without_error() {
    let idp = Idp::start(None).await;
    let f = idp
        .fixture_with(|cfg| {
            cfg.allow_anonymous_loopback = false;
        })
        .await;

    // Unsupported prompt values are rejected before redirecting.
    let bad = Url::parse_with_params(
        &format!("{}/v1/auth/oidc/start", f.base),
        [("prompt", "login")],
    )
    .unwrap();
    assert_eq!(f.client.get(bad).send().await.unwrap().status(), 400);

    // When IdP has no active session, silent prompt=none redirects cleanly with sso_checked=1 and no auth_error.
    *idp.silent_error.lock().unwrap() = Some("login_required".into());
    let start_silent = Url::parse_with_params(
        &format!("{}/v1/auth/oidc/start", f.base),
        [("prompt", "none"), ("return_to", "#decisions")],
    )
    .unwrap();
    let r = Flow::start_url(&f, start_silent.clone()).await.finish().await;
    assert_eq!(r.status(), 302);
    assert_eq!(r.headers()["location"], "/?sso_checked=1#decisions");
    assert_eq!(r.headers().get_all("set-cookie").iter().count(), 1);
    assert_eq!(idp.exchanges.load(Ordering::SeqCst), 0);

    // When IdP already has an active session, prompt=none completes sign-in automatically.
    *idp.silent_error.lock().unwrap() = None;
    let r = Flow::start_url(&f, start_silent).await.finish().await;
    assert_eq!(r.status(), 302);
    assert_eq!(r.headers()["location"], "/#decisions");
    let cookie = session_cookie_from(&r);
    let me: Value = f
        .client
        .get(format!("{}/v1/auth/me", f.base))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me["authenticated"], true);
    assert_eq!(me["scope"], "host");
    assert_eq!(me["subject"], format!("oidc:{}|alice", idp.issuer));
    assert_eq!(me["can_create_spaces"], false);
}

#[tokio::test]
async fn host_oidc_session_supports_multi_space_selection_creation_and_bindings_management() {
    let idp = Idp::start(Some("secret")).await;
    let subject = format!("oidc:{}|alice", idp.issuer);
    let f = idp
        .fixture_with(|cfg| {
            cfg.allow_anonymous_loopback = false;
            cfg.space_admins = vec!["alice".into()];
            cfg.hide_healthz_spaces = true;
        })
        .await;

    // /healthz omits spaces when hide_healthz_spaces is enabled.
    let health: Value = f
        .client
        .get(format!("{}/healthz", f.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(health.get("spaces").is_none());

    // Host /v1/auth/me advertises host OIDC login before authentication.
    let anon: Value = f
        .client
        .get(format!("{}/v1/auth/me", f.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        anon,
        json!({"authenticated":false,"oidc":{"enabled":true,"display_name":"SSO","login_url":"/v1/auth/oidc/start"}})
    );

    // Host OIDC login succeeds even before any space binding exists.
    let start = Url::parse_with_params(
        &format!("{}/v1/auth/oidc/start", f.base),
        [("return_to", "/")],
    )
    .unwrap();
    let r = Flow::start_url(&f, start).await.finish().await;
    assert_eq!(r.status(), 302);
    let alice_cookie = session_cookie_from(&r);

    let me: Value = f
        .client
        .get(format!("{}/v1/auth/me", f.base))
        .header("cookie", &alice_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me["authenticated"], true);
    assert_eq!(me["can_create_spaces"], true);

    // Initially Alice has 0 bound spaces (test-space exists, but Alice isn't bound in it!).
    let initial_spaces: Value = f
        .client
        .get(format!("{}/v1/spaces", f.base))
        .header("cookie", &alice_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(initial_spaces["spaces"].as_array().unwrap().len(), 0);
    assert_eq!(initial_spaces["can_create_spaces"], true);

    // Starter templates are discoverable.
    let templates: Value = f
        .client
        .get(format!("{}/v1/space-templates", f.base))
        .header("cookie", &alice_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ids: Vec<&str> = templates["templates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap())
        .collect();
    assert!(ids.contains(&"workspace") && ids.contains(&"minimal"));

    // Create two spaces using built-in templates; Alice is auto-bound as admin in both.
    for (space_id, template) in [("alpha-ops", "workspace"), ("beta-notes", "minimal")] {
        let created = f
            .client
            .post(format!("{}/v1/spaces", f.base))
            .header("cookie", &alice_cookie)
            .header("Plug-RPC", "1")
            .json(&json!({
                "space_id": space_id,
                "template": template,
                "creator_name": "Alice Admin",
                "creator_handle": "alice"
            }))
            .send()
            .await
            .unwrap();
        let status = created.status();
        let body: Value = created.json().await.unwrap();
        assert_eq!(status, 201, "create_space({space_id}, {template}) failed: {body}");
        assert_eq!(body["space"]["space_id"], space_id);
        assert!(body["creator_principal_id"].as_str().is_some());
    }

    // Duplicate space creation returns 409 Conflict.
    let dup = f
        .client
        .post(format!("{}/v1/spaces", f.base))
        .header("cookie", &alice_cookie)
        .header("Plug-RPC", "1")
        .json(&json!({"space_id": "alpha-ops", "template": "workspace"}))
        .send()
        .await
        .unwrap();
    assert_eq!(dup.status(), 409);

    // GET /v1/spaces now lists ONLY the two spaces Alice has bindings in (not test-space!).
    let listed: Value = f
        .client
        .get(format!("{}/v1/spaces", f.base))
        .header("cookie", &alice_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let space_ids: Vec<&str> = listed["spaces"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["space_id"].as_str().unwrap())
        .collect();
    assert_eq!(space_ids, vec!["alpha-ops", "beta-notes"]);
    assert!(listed["spaces"].as_array().unwrap().iter().all(|s| s["is_admin"] == true));

    // Accessing an unbound space with Alice's host session fails closed (401/unauthenticated).
    let unbound_me: Value = f
        .client
        .get(format!("{}/v1/spaces/test-space/auth/me", f.base))
        .header("cookie", &alice_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(unbound_me["authenticated"], false);

    // Space admin can inspect principals and OIDC bindings in alpha-ops.
    let bindings: Value = f
        .client
        .get(format!("{}/v1/spaces/alpha-ops/auth/bindings", f.base))
        .header("cookie", &alice_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bindings["issuer"], idp.issuer);
    let principals = bindings["principals"].as_array().unwrap();
    assert_eq!(principals.len(), 1);
    assert_eq!(principals[0]["bindings"][0]["actor_id"], subject);

    // Alice creates a member principal (Bob) in alpha-ops and binds Bob's OIDC subject.
    let bob_create: Value = f
        .client
        .post(format!("{}/v1/spaces/alpha-ops/rpc", f.base))
        .header("cookie", &alice_cookie)
        .header("Plug-RPC", "1")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tx.apply",
            "params": {
                "changeset": {
                    "ops": [{
                        "op": "create_node",
                        "node_type": "human",
                        "fields": {"name": "Bob Member", "handle": "bob", "role": "member", "active": true}
                    }]
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let bob_node_id = bob_create["result"]["results"][0]["node_id"].as_str().unwrap();
    let bob_subject = format!("oidc:{}|bob", idp.issuer);
    let bind_res: Value = f
        .client
        .post(format!("{}/v1/spaces/alpha-ops/rpc", f.base))
        .header("cookie", &alice_cookie)
        .header("Plug-RPC", "1")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "plugin.command",
            "params": {
                "plugin_id": "std.principals",
                "name": "bind_credential",
                "params": {"inner_plugin_id": "builtin.oidc", "actor_id": bob_subject, "node_id": bob_node_id}
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(bind_res.get("result").is_some(), "bind failed: {bind_res}");

    // Bob logs in via host OIDC: sees only alpha-ops (is_admin=false), cannot create spaces (403), cannot read bindings (403).
    *idp.claims.lock().unwrap() = json!({"sub": "bob", "email": "bob@example.test"});
    let bob_r = Flow::start_url(
        &f,
        Url::parse(&format!("{}/v1/auth/oidc/start", f.base)).unwrap(),
    )
    .await
    .finish()
    .await;
    let bob_cookie = session_cookie_from(&bob_r);
    let bob_spaces: Value = f
        .client
        .get(format!("{}/v1/spaces", f.base))
        .header("cookie", &bob_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bob_spaces["spaces"].as_array().unwrap().len(), 1);
    assert_eq!(bob_spaces["spaces"][0]["space_id"], "alpha-ops");
    assert_eq!(bob_spaces["spaces"][0]["is_admin"], false);
    assert_eq!(bob_spaces["can_create_spaces"], false);

    assert_eq!(
        f.client
            .post(format!("{}/v1/spaces", f.base))
            .header("cookie", &bob_cookie)
            .header("Plug-RPC", "1")
            .json(&json!({"space_id": "forbidden-space", "template": "minimal"}))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        f.client
            .get(format!("{}/v1/spaces/alpha-ops/auth/bindings", f.base))
            .header("cookie", &bob_cookie)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );

    // Host logout revokes Alice's session across all spaces.
    let out = f
        .client
        .post(format!("{}/v1/auth/logout", f.base))
        .header("cookie", &alice_cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(out.status(), 200);
    let after_logout: Value = f
        .client
        .get(format!("{}/v1/auth/me", f.base))
        .header("cookie", &alice_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after_logout["authenticated"], false);
}
