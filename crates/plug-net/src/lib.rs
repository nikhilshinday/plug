//! HTTP transport for the Plug kernel. Use ConnectInfo when serving the router
//! so local development authentication sees the actual TCP peer.
mod auth;
pub use auth::oidc::BrowserOidc;
mod events;
mod extension;
pub use extension::{
    PluginCatalog, PluginExtension, PluginQueryContext, PluginRequestContext, PluginSkillContext,
};
mod rpc;
mod templates;
pub use templates::{
    SpaceTemplate, built_in as built_in_templates, load_dir as load_templates_dir,
};
mod web;

use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use plug_kernel::Kernel;
use plug_model::{
    ApiError, ChangeSet, ErrorCode, NodeId, OntologyDocument, Op, SpaceId, TypeKey,
};
use plug_plugin_api::{
    AuthenticationPlugin, AuthorizationPlugin, GraphPlugin, HookPlugin, StorageDriver, SystemClock,
};
use plug_std::{
    StdBundle,
    auth::{OIDC_ID, RegisteredPasskey, WebAuthnPresenceService},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, net::SocketAddr, path::PathBuf, sync::Arc};
use tower_http::services::{ServeDir, ServeFile};

pub struct Config {
    pub driver: &'static str,
    pub allow_anonymous_loopback: bool,
    pub session_store_path: Option<PathBuf>,
    pub web_dir: Option<PathBuf>,
    pub rp_id: String,
    pub origin: String,
    pub passkeys: BTreeMap<(SpaceId, String), RegisteredPasskey>,
    pub browser_oidc: Option<BrowserOidc>,
    /// Additional trusted bearer verifiers (e.g. a configured OIDC issuer).
    /// Their subjects must have graph principal bindings.
    pub bearer_verifiers: Vec<Arc<dyn AuthenticationPlugin>>,
    /// Subjects (full `oidc:{iss}|{sub}` or raw `sub`) allowed to create spaces via `POST /v1/spaces`.
    pub space_admins: Vec<String>,
    /// OIDC role/group names (checked in `roles`, `groups`, or `realm_access.roles`) allowed to create spaces.
    pub space_admin_roles: Vec<String>,
    /// Extra starter ontology templates offered by `GET /v1/space-templates` and `POST /v1/spaces`.
    pub space_templates: Vec<SpaceTemplate>,
    /// Omit the space ID list from unauthenticated `/healthz` responses in multi-tenant deployments.
    pub hide_healthz_spaces: bool,
    pub extra_graph_plugins: Vec<Arc<dyn GraphPlugin>>,
    pub extra_authorization_plugins: Vec<Arc<dyn AuthorizationPlugin>>,
    pub extra_hook_plugins: Vec<Arc<dyn HookPlugin>>,
    pub plugin_extensions: Vec<Arc<dyn PluginExtension>>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            driver: "sqlite",
            allow_anonymous_loopback: false,
            session_store_path: None,
            web_dir: None,
            rp_id: "localhost".into(),
            origin: "http://localhost:7789".into(),
            passkeys: BTreeMap::new(),
            browser_oidc: None,
            bearer_verifiers: Vec::new(),
            space_admins: Vec::new(),
            space_admin_roles: Vec::new(),
            space_templates: Vec::new(),
            hide_healthz_spaces: false,
            extra_graph_plugins: Vec::new(),
            extra_authorization_plugins: Vec::new(),
            extra_hook_plugins: Vec::new(),
            plugin_extensions: Vec::new(),
        }
    }
}

pub struct Server {
    kernel: Arc<Kernel>,
    authorization: Vec<Arc<dyn AuthorizationPlugin>>,
    bundle: StdBundle,
    presence: Arc<WebAuthnPresenceService>,
    subjects: BTreeMap<(SpaceId, String), plug_model::ActorId>,
    events: Arc<events::BroadcastHook>,
    sessions: auth::Sessions,
    catalog: PluginCatalog,
    stopping: tokio::sync::watch::Sender<bool>,
    driver: &'static str,
    allow_anonymous_loopback: bool,
    web_dir: Option<PathBuf>,
    secure_cookie: bool,
    origin: String,
    browser_oidc: Option<BrowserOidc>,
    host_bearer_verifiers: Vec<Arc<dyn AuthenticationPlugin>>,
    space_admins: Vec<String>,
    space_admin_roles: Vec<String>,
    space_templates: Vec<SpaceTemplate>,
    hide_healthz_spaces: bool,
}

pub type App = Arc<Server>;

impl Server {
    pub fn new(store: Arc<dyn StorageDriver>, config: Config) -> Result<App, ApiError> {
        let clock = Arc::new(SystemClock);
        let bundle = StdBundle::new(store.clone(), clock.clone());
        let events = Arc::new(events::BroadcastHook::default());
        let subjects = config
            .passkeys
            .iter()
            .map(|(k, v)| (k.clone(), v.actor_id.clone()))
            .collect();
        let secure_cookie = config
            .origin
            .split_once("://")
            .is_some_and(|(scheme, _)| scheme.eq_ignore_ascii_case("https"));
        let mut extensions = BTreeMap::new();
        for extension in config.plugin_extensions {
            let id = plug_model::PluginId::parse(extension.plugin_id())?;
            if extensions.insert(id.to_string(), extension).is_some() {
                return Err(invalid(format!("duplicate plugin extension: {id}")));
            }
        }
        let mut authorization = bundle.authorization_plugins();
        authorization.push(Arc::new(auth::HostAuthorization));
        authorization.extend(config.extra_authorization_plugins);
        let mut hooks: Vec<Arc<dyn HookPlugin>> = vec![events.clone()];
        hooks.extend(config.extra_hook_plugins);
        let host_bearer_verifiers = config.bearer_verifiers.clone();
        let allow_anonymous_loopback = config.allow_anonymous_loopback;
        let mut service = None;
        let mut manifests = Vec::new();
        let kernel = Arc::new_cyclic(|weak| {
            let presence = WebAuthnPresenceService::new(
                weak.clone(),
                store.clone(),
                clock.clone(),
                config.rp_id,
                config.origin.clone(),
                config.passkeys,
            )
            .map(Arc::new);
            let mut graph = bundle.graph_plugins();
            let mut inner = config.bearer_verifiers;
            inner.push(bundle.api_key_auth.clone());
            if let Ok(p) = &presence {
                graph.push(p.clone());
                inner.insert(0, p.clone());
            }
            graph.extend(config.extra_graph_plugins);
            manifests = graph.iter().map(|p| p.manifest()).collect();
            service = Some(presence);
            let mut authentication: Vec<Arc<dyn AuthenticationPlugin>> = vec![
                Arc::new(auth::UnboundKeys(bundle.api_key_auth.clone())),
                bundle.principal_auth_chain(inner),
            ];
            if allow_anonymous_loopback {
                authentication.push(bundle.loopback_auth.clone());
            }
            Kernel::new(store, authentication, authorization.clone(), graph, hooks)
        });
        let mut space_templates = templates::built_in();
        for extra in config.space_templates {
            if let Some(existing) = space_templates.iter_mut().find(|t| t.id == extra.id) {
                *existing = extra;
            } else {
                space_templates.push(extra);
            }
        }
        let app = Arc::new(Self {
            kernel,
            bundle,
            authorization,
            presence: service.expect("cyclic constructor ran")?,
            subjects,
            events,
            stopping: tokio::sync::watch::channel(false).0,
            sessions: auth::Sessions::new(config.session_store_path)?,
            catalog: PluginCatalog {
                manifests,
                extensions,
            },
            driver: config.driver,
            allow_anonymous_loopback,
            web_dir: config.web_dir,
            secure_cookie,
            origin: config.origin,
            browser_oidc: config.browser_oidc,
            host_bearer_verifiers,
            space_admins: config.space_admins,
            space_admin_roles: config.space_admin_roles,
            space_templates,
            hide_healthz_spaces: config.hide_healthz_spaces,
        });
        for ext in app.catalog.extensions.values() {
            ext.start(app.kernel.clone(), app.stopping.subscribe());
        }
        Ok(app)
    }

    pub fn shutdown(&self) {
        self.stopping.send_replace(true);
    }
    pub fn kernel(&self) -> &Kernel {
        &self.kernel
    }

    pub fn router(self: &Arc<Self>) -> Router {
        let api = Router::new()
            .route("/auth/me", get(auth::host_me))
            .route("/auth/logout", post(auth::host_logout))
            .route("/spaces", get(spaces).post(create_space))
            .route("/space-templates", get(space_templates))
            .route("/spaces/{space}/rpc", post(rpc::handle))
            .route("/spaces/{space}/events", get(events::stream))
            .route(
                "/spaces/{space}/blobs",
                post(web::upload).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
            )
            .route("/spaces/{space}/blobs/{digest}", get(web::download))
            .route("/spaces/{space}/surfaces/{node}/bundle", get(web::bundle))
            .route("/spaces/{space}/auth/login/token", post(auth::login))
            .route(
                "/spaces/{space}/auth/webauthn/challenge",
                post(auth::challenge),
            )
            .route("/spaces/{space}/auth/webauthn/verify", post(auth::verify))
            .route("/spaces/{space}/auth/logout", post(auth::logout))
            .route("/spaces/{space}/auth/me", get(auth::me))
            .route("/spaces/{space}/auth/bindings", get(auth::bindings))
            .route("/spaces/{space}/plugins", get(extension::list))
            .route(
                "/spaces/{space}/plugins/{plugin_id}/{*path}",
                get(extension::handle).post(extension::handle),
            );
        let api = if self.browser_oidc.is_some() {
            api.route("/auth/oidc/start", get(auth::oidc::start_host))
                .route("/spaces/{space}/auth/oidc/start", get(auth::oidc::start))
                .route("/auth/oidc/callback", get(auth::oidc::callback))
        } else {
            api
        };
        let api = api
            .fallback(|| async { StatusCode::NOT_FOUND })
            .layer(axum::middleware::from_fn(auth::same_origin_write));
        let mut router = Router::new()
            .route("/healthz", get(health))
            .nest("/v1", api);
        if let Some(dir) = &self.web_dir {
            router = router
                .nest_service("/assets", ServeDir::new(dir.join("assets")))
                .fallback_service(ServeFile::new(dir.join("index.html")));
        }
        router.with_state(self.clone())
    }
}

fn invalid(message: impl Into<String>) -> ApiError {
    ApiError::new(ErrorCode::InvalidRequest, message)
}
fn denied() -> ApiError {
    ApiError::new(ErrorCode::Forbidden, "permission denied")
}
fn unauth() -> ApiError {
    ApiError::new(ErrorCode::Unauthenticated, "invalid or missing credential")
}
fn missing(message: &str) -> ApiError {
    ApiError::new(ErrorCode::NotFound, message)
}

struct HttpError(ApiError);
impl From<ApiError> for HttpError {
    fn from(e: ApiError) -> Self {
        Self(e)
    }
}
impl From<plug_plugin_api::StorageError> for HttpError {
    fn from(e: plug_plugin_api::StorageError) -> Self {
        Self(e.into())
    }
}
impl IntoResponse for HttpError {
    fn into_response(self) -> Response {
        use ErrorCode::*;
        let status = match self.0.code {
            Unauthenticated | TokenExpired => StatusCode::UNAUTHORIZED,
            Forbidden => StatusCode::FORBIDDEN,
            NotFound | BlobNotFound => StatusCode::NOT_FOUND,
            InternalError => StatusCode::INTERNAL_SERVER_ERROR,
            AuthenticationUnavailable | AuthorizationUnavailable => StatusCode::SERVICE_UNAVAILABLE,
            PayloadTooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            AlreadyExists | PreconditionFailed | WriteConflict | IdempotencyKeyReused | Fenced => {
                StatusCode::CONFLICT
            }
            HistoryGone => StatusCode::GONE,
            _ => StatusCode::BAD_REQUEST,
        };
        (status, Json(self.0)).into_response()
    }
}

async fn health(State(app): State<App>) -> Result<Json<Value>, HttpError> {
    if app.hide_healthz_spaces {
        return Ok(Json(json!({"ok":true,"version":"2.0.0","driver":app.driver})));
    }
    let ids: Vec<_> = app
        .kernel
        .list_spaces()
        .await?
        .into_iter()
        .map(|m| m.space_id)
        .collect();
    Ok(Json(
        json!({"ok":true,"version":"2.0.0","driver":app.driver,"spaces":ids}),
    ))
}

async fn spaces(
    State(app): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Json<Value>, HttpError> {
    let host_ident = app.host_identity(peer, &headers).await?;
    let spaces = app.kernel.list_spaces().await?;
    let mut result = Vec::new();
    if spaces.is_empty() && host_ident.is_none() {
        app.actor(&SpaceId::parse("discovery")?, peer, &headers)
            .await?;
    }
    let mut last_error = None;
    for meta in spaces {
        match app.actor(&meta.space_id, peer, &headers).await {
            Ok(actor) => {
                let mut entry = json!({
                    "space_id": meta.space_id,
                    "head_rev": meta.head_rev,
                    "ontology_rev": meta.ontology_rev,
                });
                let is_admin = app.check_space_admin(&actor, &meta.space_id).await.is_ok();
                entry["is_admin"] = json!(is_admin);
                if let Ok(reader) = app.kernel.storage().snapshot(&meta.space_id).await
                    && let Ok(Some(doc)) = reader.get_ontology(meta.ontology_rev).await
                    && let Some(title) = doc
                        .plugins
                        .get(&"plug.shell".into())
                        .and_then(|v| v.get("title"))
                        .and_then(Value::as_str)
                {
                    entry["display_name"] = json!(title);
                }
                if let Some(id_val) = actor.claims.get("principal_node_id")
                    && let Ok(node_id) = serde_json::from_value::<NodeId>(id_val.clone())
                {
                    entry["principal_id"] = json!(node_id);
                    if let Ok(node) = app.kernel.get_node(&actor, &meta.space_id, node_id).await {
                        if let Some(name) = node.fields.get("name") {
                            entry["principal_name"] = name.clone();
                        }
                        if let Some(role) = node.fields.get("role") {
                            entry["principal_role"] = role.clone();
                        }
                    }
                }
                result.push(entry);
            }
            Err(e)
                if matches!(
                    e.code,
                    ErrorCode::Forbidden | ErrorCode::Unauthenticated | ErrorCode::TokenExpired
                ) =>
            {
                last_error = Some(e);
            }
            Err(e) => return Err(e.into()),
        }
    }
    if result.is_empty() && host_ident.is_none()
        && let Some(e) = last_error
    {
        return Err(e.into());
    }
    let mut body = json!({"spaces": result});
    if let Some(ident) = host_ident {
        body["can_create_spaces"] = json!(ident.can_create_spaces);
    }
    Ok(Json(body))
}

async fn space_templates(
    State(app): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Json<Value>, HttpError> {
    let ident = app
        .host_identity(peer, &headers)
        .await?
        .ok_or_else(unauth)?;
    let list: Vec<Value> = app
        .space_templates
        .iter()
        .map(SpaceTemplate::summary)
        .collect();
    Ok(Json(json!({
        "templates": list,
        "can_create_spaces": ident.can_create_spaces,
    })))
}

#[derive(Deserialize)]
struct CreateSpaceBody {
    space_id: String,
    #[serde(default)]
    template: Option<String>,
    #[serde(default)]
    ontology: Option<OntologyDocument>,
    #[serde(default)]
    creator_name: Option<String>,
    #[serde(default)]
    creator_handle: Option<String>,
    #[serde(default)]
    creator_email: Option<String>,
}

fn sanitize_handle(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        "admin".into()
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn build_creator_principal(
    doc: &OntologyDocument,
    ident: &auth::HostIdentity,
    body: &CreateSpaceBody,
) -> Option<(TypeKey, serde_json::Map<String, Value>)> {
    let (node_type, def) = doc
        .node_types
        .get_key_value(&TypeKey::from("human"))
        .filter(|(_, d)| {
            d.compose.iter().any(|u| {
                u.trait_key.as_str() == "std.principal"
                    && u.config
                        .get("authenticatable")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
            })
        })
        .or_else(|| {
            doc.node_types.iter().find(|(_, d)| {
                d.compose.iter().any(|u| {
                    u.trait_key.as_str() == "std.principal"
                        && u.config
                            .get("authenticatable")
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                })
            })
        })?;

    let props = def
        .fields_schema
        .get("properties")
        .and_then(Value::as_object);
    let has_prop = |k: &str| props.is_some_and(|p| p.contains_key(k));
    let mut fields = serde_json::Map::new();

    let claim_str = |k: &str| {
        ident
            .claims
            .get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    };
    let name = body
        .creator_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| claim_str("name"))
        .or_else(|| claim_str("preferred_username"))
        .or_else(|| claim_str("email"))
        .unwrap_or("Admin");
    let email = body
        .creator_email
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| claim_str("email"));
    let handle_src = body
        .creator_handle
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| claim_str("preferred_username"))
        .or_else(|| email.and_then(|e| e.split('@').next()))
        .unwrap_or(name);

    if has_prop("name") {
        fields.insert("name".into(), json!(name));
    }
    if has_prop("handle") {
        fields.insert("handle".into(), json!(sanitize_handle(handle_src)));
    }
    if has_prop("email")
        && let Some(email) = email
    {
        fields.insert("email".into(), json!(email));
    }
    if let Some(role_schema) = props.and_then(|p| p.get("role")) {
        let role = if let Some(allowed) = role_schema.get("enum").and_then(Value::as_array) {
            if allowed.iter().any(|v| v.as_str() == Some("admin")) {
                Some(json!("admin"))
            } else {
                allowed.first().cloned()
            }
        } else {
            Some(json!("admin"))
        };
        if let Some(role) = role {
            fields.insert("role".into(), role);
        }
    }
    if has_prop("active") {
        fields.insert("active".into(), json!(true));
    }
    Some((node_type.clone(), fields))
}

async fn create_space(
    State(app): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<CreateSpaceBody>,
) -> Result<(StatusCode, Json<Value>), HttpError> {
    if auth::one(&headers, "plug-rpc")? != Some("1") {
        return Err(invalid("missing Plug-RPC: 1 header").into());
    }
    let ident = app
        .host_identity(peer, &headers)
        .await?
        .ok_or_else(unauth)?;
    if !ident.can_create_spaces {
        return Err(denied().into());
    }
    let space_id = SpaceId::parse(body.space_id.trim())?;
    let ontology = match (&body.template, &body.ontology) {
        (Some(id), None) => templates::lookup(&app.space_templates, id)?.ontology.clone(),
        (None, Some(doc)) => doc.clone(),
        (None, None) => templates::lookup(&app.space_templates, "workspace")?
            .ontology
            .clone(),
        (Some(_), Some(_)) => {
            return Err(invalid("supply either template or ontology, not both").into());
        }
    };
    let creator_spec = if ident.provider == OIDC_ID {
        build_creator_principal(&ontology, &ident, &body)
    } else {
        None
    };
    let bootstrap_actor = Server::bootstrap_actor();
    let meta = app
        .kernel
        .create_space(&bootstrap_actor, space_id.clone(), ontology, None)
        .await?;

    let mut creator_principal_id: Option<NodeId> = None;
    let mut warning: Option<String> = None;
    if let Some((node_type, fields)) = creator_spec {
        let cs = ChangeSet {
            ops: vec![Op::CreateNode {
                temp_key: None,
                node_type,
                fields,
            }],
            expect: Vec::new(),
        };
        match app
            .kernel
            .apply_tx(&bootstrap_actor, &space_id, cs, None, false)
            .await
        {
            Ok(commit) => {
                if let Some(node_id) = commit.results.first().and_then(|r| r.node_id) {
                    app.bundle
                        .principals
                        .bind_credential(
                            &app.kernel,
                            &bootstrap_actor,
                            &space_id,
                            OIDC_ID,
                            &ident.subject,
                            node_id,
                        )
                        .await?;
                    creator_principal_id = Some(node_id);
                }
            }
            Err(err) => {
                warning = Some(format!(
                    "Space created, but automatic creator principal setup failed: {}",
                    err.message
                ));
            }
        }
    }
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "space": meta,
            "creator_principal_id": creator_principal_id,
            "warning": warning,
        })),
    ))
}
