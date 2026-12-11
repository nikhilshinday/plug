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

    async fn fixture(&self) -> Fixture {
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
        let f = Fixture::start(Config {
            origin: "https://shell.example".into(),
            rp_id: "shell.example".into(),
            allow_anonymous_loopback: true,
            browser_oidc: Some(browser),
            bearer_verifiers: vec![verifier],
            ..Default::default()
        })
        .await;
        f.create().await;
        f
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
