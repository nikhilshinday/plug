use super::*;
use axum::{
    extract::{Query, rejection::QueryRejection},
    http::HeaderValue,
};
use plug_std::auth::{OidcJwtAuthPlugin, OidcTokenEndpoint, oidc_endpoint};
use ring::digest;
use url::{Position, Url};

const CALLBACK: &str = "/v1/auth/oidc/callback";
const TX_COOKIE: &str = "plug_oidc_tx";
const TX_DOMAIN: &str = "plug.oidc.transaction.v1:";
const TX_SECONDS: i64 = 600;

pub struct BrowserOidc {
    client_id: String,
    client_secret: Option<String>,
    display_name: String,
    scope: String,
    authorization: Url,
    token: OidcTokenEndpoint,
    verifier: Arc<OidcJwtAuthPlugin>,
}

impl BrowserOidc {
    pub fn new(
        client_id: String,
        client_secret: Option<String>,
        display_name: String,
        scopes: Vec<String>,
        authorization_endpoint: &str,
        token_endpoint: &str,
        verifier: Arc<OidcJwtAuthPlugin>,
    ) -> Result<Self, ApiError> {
        if client_id.trim().is_empty()
            || display_name.trim().is_empty()
            || !scopes.iter().any(|s| s == "openid")
            || scopes
                .iter()
                .any(|s| s.is_empty() || s.contains(char::is_whitespace))
        {
            return Err(invalid(
                "browser OIDC requires a client ID, display name and openid scope",
            ));
        }
        let authorization = oidc_endpoint(authorization_endpoint)?;
        if authorization.query_pairs().any(|(k, _)| {
            matches!(
                k.as_ref(),
                "client_id"
                    | "redirect_uri"
                    | "response_type"
                    | "scope"
                    | "nonce"
                    | "state"
                    | "code_challenge"
                    | "code_challenge_method"
            )
        }) {
            return Err(invalid(
                "OIDC authorization endpoint contains a reserved query parameter",
            ));
        }
        Ok(Self {
            client_id,
            client_secret,
            display_name,
            scope: scopes.join(" "),
            authorization,
            token: OidcTokenEndpoint::new(token_endpoint)?,
            verifier,
        })
    }

    pub(super) fn discovery(&self, space: &SpaceId) -> Value {
        json!({"enabled":true, "display_name":self.display_name, "login_url":format!("/v1/spaces/{space}/auth/oidc/start")})
    }
}

#[derive(Serialize, Deserialize)]
struct Transaction {
    state: String,
    nonce: String,
    code_verifier: String,
    space: SpaceId,
    return_to: String,
    expires: i64,
}

#[derive(Deserialize)]
pub(crate) struct Start {
    #[serde(default)]
    return_to: String,
}

fn destination(origin: &str, space: &SpaceId, target: &str) -> Result<String, ApiError> {
    let invalid_target = || invalid("return_to must be a local path or fragment");
    if target.len() > 1536
        || target.contains(['\\', ' '])
        || target.chars().any(char::is_control)
        || target.starts_with("//")
        || !(target.is_empty() || target.starts_with(['/', '#']))
    {
        return Err(invalid_target());
    }
    let base = Url::parse(origin).map_err(|_| invalid_target())?;
    let mut url = base.join(target).map_err(|_| invalid_target())?;
    if url.origin() != base.origin() || url.path().starts_with("//") {
        return Err(invalid_target());
    }
    let pairs: Vec<_> = url
        .query_pairs()
        .filter(|(key, _)| key != "space" && key != "auth_error")
        .map(|p| (p.0.into_owned(), p.1.into_owned()))
        .collect();
    url.query_pairs_mut()
        .clear()
        .extend_pairs(pairs)
        .append_pair("space", space.as_str());
    Ok(url[Position::BeforePath..].to_owned())
}

fn tx_cookie(value: &str, age: i64, secure: bool) -> String {
    let secure = if secure { "; Secure" } else { "" };
    format!("{TX_COOKIE}={value}; HttpOnly; SameSite=Lax; Path={CALLBACK}; Max-Age={age}{secure}")
}

fn redirect(location: &str) -> Response {
    (
        StatusCode::FOUND,
        [
            (header::LOCATION, location),
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
        ],
    )
        .into_response()
}

pub(crate) async fn start(
    State(app): State<App>,
    Path(space): Path<String>,
    Query(query): Query<Start>,
) -> Result<Response, HttpError> {
    let browser = app
        .browser_oidc
        .as_ref()
        .ok_or_else(|| missing("browser OIDC unavailable"))?;
    let space = SpaceId::parse(space)?;
    let tx = Transaction {
        state: random::<32>()?,
        nonce: random::<32>()?,
        code_verifier: random::<32>()?,
        return_to: destination(&app.origin, &space, &query.return_to)?,
        space,
        expires: SystemClock.now_ms() + TX_SECONDS * 1000,
    };
    let challenge = B64.encode(digest::digest(&digest::SHA256, tx.code_verifier.as_bytes()));
    let mut authorization = browser.authorization.clone();
    authorization
        .query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &browser.client_id)
        .append_pair("redirect_uri", &format!("{}{CALLBACK}", app.origin))
        .append_pair("scope", &browser.scope)
        .append_pair("state", &tx.state)
        .append_pair("nonce", &tx.nonce)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");
    let signed = app.sessions.sign(TX_DOMAIN, &tx)?;
    if signed.len() > 3800 {
        return Err(invalid("return_to is too large for a transaction cookie").into());
    }
    let mut res = redirect(authorization.as_str());
    res.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::try_from(tx_cookie(&signed, TX_SECONDS, app.secure_cookie))
            .map_err(|_| invalid("invalid transaction cookie"))?,
    );
    Ok(res)
}

#[derive(Deserialize)]
pub(crate) struct Callback {
    state: Option<String>,
    code: Option<String>,
    error: Option<String>,
}

pub(crate) async fn callback(
    State(app): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    query: Result<Query<Callback>, QueryRejection>,
) -> Response {
    let mut res = match finish(&app, peer, &headers, query).await {
        Ok(res) => res,
        Err(error) => HttpError(error).into_response(),
    };
    res.headers_mut().append(
        header::SET_COOKIE,
        HeaderValue::try_from(tx_cookie("", 0, app.secure_cookie))
            .expect("fixed cookie attributes"),
    );
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    res
}

async fn finish(
    app: &Server,
    peer: SocketAddr,
    headers: &HeaderMap,
    query: Result<Query<Callback>, QueryRejection>,
) -> Result<Response, ApiError> {
    let browser = app
        .browser_oidc
        .as_ref()
        .ok_or_else(|| missing("browser OIDC unavailable"))?;
    let signed = named_cookie(headers, TX_COOKIE)?.ok_or_else(unauth)?;
    let tx: Transaction = app.sessions.open(TX_DOMAIN, signed)?;
    let error = |reason: &str| redirect(&format!("/?space={}&auth_error={reason}", tx.space));
    let Ok(Query(query)) = query else {
        return Ok(error("invalid_transaction"));
    };
    if tx.expires <= SystemClock.now_ms() || query.state.as_deref() != Some(&tx.state) {
        return Ok(error("invalid_transaction"));
    }
    if query.error.is_some() {
        return Ok(error("idp_error"));
    }
    let Some(code) = query.code.filter(|s| !s.is_empty()) else {
        return Ok(error("idp_error"));
    };
    let callback = format!("{}{CALLBACK}", app.origin);
    let Ok(token) = browser
        .token
        .exchange(
            &browser.client_id,
            browser.client_secret.as_deref(),
            &code,
            &tx.code_verifier,
            &callback,
        )
        .await
    else {
        return Ok(error("idp_error"));
    };
    let Ok(mut raw) = browser
        .verifier
        .verify_id_token(&token, &browser.client_id, &tx.nonce)
        .await
    else {
        return Ok(error("idp_error"));
    };
    let subject = raw.id.clone();
    let claims = raw.claims.clone();
    // Signature and token time checks have completed. The new space session
    // has its own lifetime and remains subject to the principal decorator.
    let expires = SystemClock.now_ms() + SESSION_TTL_MS;
    raw.caveats.expires_at_ms = Some(expires);
    raw.caveats.allowed_spaces = Some(vec![tx.space.clone()]);
    let actor = match app.bound_subject(&base_request(&tx.space, peer), raw).await {
        Ok(actor) => actor,
        Err(e)
            if matches!(
                e.code,
                ErrorCode::Forbidden | ErrorCode::Unauthenticated | ErrorCode::NotFound
            ) =>
        {
            return Ok(error("not_authorized"));
        }
        Err(e) => return Err(e),
    };
    let login = Login::Oidc {
        subject,
        principal: actor.id.clone(),
        claims,
        expires,
    };
    let mut res = redirect(&tx.return_to);
    let cookie = app.session_cookie(&tx.space, &actor, login)?;
    res.headers_mut().append(
        header::SET_COOKIE,
        HeaderValue::try_from(cookie).map_err(|_| store_error())?,
    );
    Ok(res)
}
