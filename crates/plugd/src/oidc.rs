use super::Failure;
use jsonwebtoken::{Algorithm, DecodingKey};
use plug_net::{BrowserOidc, Config};
use plug_plugin_api::SystemClock;
use plug_std::auth::{JWKS_ALGORITHMS, OidcDiscovery, OidcJwtAuthPlugin};
use serde::Deserialize;
use std::{fs::File, path::Path, sync::Arc};

#[derive(Deserialize)]
struct Oidc {
    issuer: String,
    audience: String,
    public_key_pem: Option<String>,
    jwks_uri: Option<String>,
    allowed_algorithms: Option<Vec<Algorithm>>,
    browser: Option<Browser>,
    #[serde(default)]
    space_admins: Vec<String>,
    #[serde(default)]
    space_admin_roles: Vec<String>,
}

#[derive(Deserialize)]
struct Browser {
    client_id: String,
    client_secret: Option<String>,
    client_secret_env: Option<String>,
    display_name: Option<String>,
    scopes: Option<Vec<String>>,
    authorization_endpoint: Option<String>,
    token_endpoint: Option<String>,
}

impl Browser {
    fn secret(&self) -> Result<Option<String>, Failure> {
        let secret = match (&self.client_secret, &self.client_secret_env) {
            (Some(_), Some(_)) => return Err("configure only one OIDC client secret source".into()),
            (_, Some(name)) => Some(
                std::env::var(name)
                    .map_err(|_| "OIDC client secret environment variable is unavailable")?,
            ),
            (inline, None) => inline.clone(),
        };
        if secret.as_deref() == Some("") {
            return Err("configured OIDC client secret is empty".into());
        }
        Ok(secret)
    }
}

pub(super) async fn configure(path: &Path, cfg: &mut Config) -> Result<(), Failure> {
    let p: Oidc = serde_json::from_reader(File::open(path)?)
        .map_err(|_| "invalid OIDC configuration JSON")?;
    let needs_discovery = (p.public_key_pem.is_none() && p.jwks_uri.is_none())
        || p.browser
            .as_ref()
            .is_some_and(|b| b.authorization_endpoint.is_none() || b.token_endpoint.is_none());
    let metadata = if needs_discovery {
        Some(OidcDiscovery::fetch(&p.issuer).await?)
    } else {
        None
    };
    let algorithms = p.allowed_algorithms.as_deref().unwrap_or(JWKS_ALGORITHMS);
    let verifier = Arc::new(if let Some(pem) = p.public_key_pem {
        if !algorithms.contains(&Algorithm::RS256) {
            return Err("static OIDC PEM requires RS256".into());
        }
        OidcJwtAuthPlugin::new(
            &p.issuer,
            &p.audience,
            Algorithm::RS256,
            DecodingKey::from_rsa_pem(pem.as_bytes())?,
            Arc::new(SystemClock),
        )?
    } else {
        let uri = p
            .jwks_uri
            .or_else(|| metadata.as_ref()?.jwks_uri.clone())
            .ok_or("missing discovered jwks_uri")?;
        OidcJwtAuthPlugin::from_jwks(
            &p.issuer,
            &p.audience,
            Some(&uri),
            algorithms,
            Arc::new(SystemClock),
        )
        .await?
    });
    if let Some(b) = p.browser {
        let secret = b.secret()?;
        let authorization = b
            .authorization_endpoint
            .or_else(|| metadata.as_ref()?.authorization_endpoint.clone())
            .ok_or("missing OIDC authorization_endpoint")?;
        let token = b
            .token_endpoint
            .or_else(|| metadata.as_ref()?.token_endpoint.clone())
            .ok_or("missing OIDC token_endpoint")?;
        cfg.browser_oidc = Some(BrowserOidc::new(
            b.client_id,
            secret,
            b.display_name.unwrap_or_else(|| "SSO".into()),
            b.scopes
                .unwrap_or_else(|| vec!["openid".into(), "profile".into(), "email".into()]),
            &authorization,
            &token,
            verifier.clone(),
        )?);
    }
    cfg.space_admins.extend(p.space_admins);
    cfg.space_admin_roles.extend(p.space_admin_roles);
    cfg.bearer_verifiers.push(verifier);
    Ok(())
}
