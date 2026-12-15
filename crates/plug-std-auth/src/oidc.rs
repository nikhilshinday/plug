use async_trait::async_trait;
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode};
use plug_model::{ActorId, ApiError, ErrorCode};
use plug_plugin_api::*;
use serde_json::{Map, Value};
use std::sync::Arc;

mod jwks;
use jwks::Jwks;
pub use jwks::{OidcDiscovery, OidcTokenEndpoint, oidc_endpoint};

pub const OIDC_ID: &str = "builtin.oidc";
pub const JWKS_ALGORITHMS: &[Algorithm] = &[Algorithm::RS256, Algorithm::ES256, Algorithm::EdDSA];

enum Keys {
    Static(DecodingKey),
    Remote(Jwks),
}

/// One trusted issuer and bearer audience, with static or rotating signing keys.
pub struct OidcJwtAuthPlugin {
    issuer: String,
    keys: Keys,
    validation: Validation,
    clock: Arc<dyn Clock>,
}

impl OidcJwtAuthPlugin {
    pub fn new(
        issuer: &str,
        audience: &str,
        algorithm: Algorithm,
        key: DecodingKey,
        clock: Arc<dyn Clock>,
    ) -> Result<Self, ApiError> {
        if issuer.is_empty()
            || issuer.contains('|')
            || audience.is_empty()
            || !matches!(
                algorithm,
                Algorithm::HS256 | Algorithm::RS256 | Algorithm::EdDSA
            )
        {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "unsupported OIDC verifier configuration",
            ));
        }
        Ok(Self {
            issuer: issuer.to_owned(),
            keys: Keys::Static(key),
            validation: validation(issuer, audience, &[algorithm]),
            clock,
        })
    }

    pub async fn from_jwks(
        issuer: &str,
        audience: &str,
        jwks_uri: Option<&str>,
        algorithms: &[Algorithm],
        clock: Arc<dyn Clock>,
    ) -> Result<Self, ApiError> {
        jwks::issuer_url(issuer)?;
        if audience.is_empty()
            || algorithms.is_empty()
            || !algorithms.iter().all(|alg| JWKS_ALGORITHMS.contains(alg))
        {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "invalid OIDC audience or algorithms",
            ));
        }
        let uri = match jwks_uri {
            Some(uri) => oidc_endpoint(uri)?,
            None => {
                let metadata = OidcDiscovery::fetch(issuer).await?;
                oidc_endpoint(
                    metadata
                        .jwks_uri
                        .as_deref()
                        .ok_or_else(|| jwks::config_error("missing jwks_uri"))?,
                )?
            }
        };
        Ok(Self {
            issuer: issuer.to_owned(),
            keys: Keys::Remote(Jwks::new(uri)?),
            validation: validation(issuer, audience, algorithms),
            clock,
        })
    }

    pub fn issuer(&self) -> &str {
        &self.issuer
    }

    /// Browser ID tokens are issued to the relying party's client ID, which can
    /// differ from the resource server audience used for bearer authentication.
    pub async fn verify_id_token(
        &self,
        token: &str,
        client_id: &str,
        expected_nonce: &str,
    ) -> Result<ActorContext, ApiError> {
        let mut validation = self.validation.clone();
        validation.set_audience(&[client_id]);
        let actor = self.verify(token, validation).await?;
        let claims = &actor.claims;
        let multiple = claims["aud"].as_array().is_some_and(|a| a.len() > 1);
        if client_id.is_empty()
            || expected_nonce.is_empty()
            || claims.get("nonce").and_then(Value::as_str) != Some(expected_nonce)
            || ((multiple || claims.contains_key("azp"))
                && claims.get("azp").and_then(Value::as_str) != Some(client_id))
        {
            return Err(super::invalid());
        }
        Ok(actor)
    }

    async fn verify(
        &self,
        token: &str,
        mut validation: Validation,
    ) -> Result<ActorContext, ApiError> {
        let remote;
        let key = match &self.keys {
            Keys::Static(key) => key,
            Keys::Remote(jwks) => {
                let header = jsonwebtoken::decode_header(token).map_err(|_| super::invalid())?;
                if !validation.algorithms.contains(&header.alg) {
                    return Err(super::invalid());
                }
                let kid = header
                    .kid
                    .filter(|s| !s.is_empty())
                    .ok_or_else(super::invalid)?;
                remote = jwks.key(&kid, header.alg).await?;
                // The matching JWK has established the one algorithm for this key.
                validation.algorithms = vec![header.alg];
                &remote
            }
        };
        let claims = decode::<Map<String, Value>>(token, key, &validation)
            .map_err(|_| super::invalid())?
            .claims;
        let exp = claims
            .get("exp")
            .and_then(Value::as_i64)
            .and_then(|t| t.checked_mul(1000))
            .ok_or_else(super::invalid)?;
        let now = self.clock.now_ms();
        if exp <= now {
            return Err(super::invalid());
        }
        if let Some(nbf) = claims.get("nbf")
            && nbf
                .as_i64()
                .and_then(|t| t.checked_mul(1000))
                .is_none_or(|t| t > now)
        {
            return Err(super::invalid());
        }
        let iss = claims
            .get("iss")
            .and_then(Value::as_str)
            .ok_or_else(super::invalid)?;
        let sub = claims
            .get("sub")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(super::invalid)?;
        Ok(ActorContext {
            id: ActorId::new(format!("oidc:{iss}|{sub}")).map_err(|_| super::invalid())?,
            authentication_plugin: self.id().into(),
            claims,
            caveats: TokenCaveats {
                expires_at_ms: Some(exp),
                ..Default::default()
            },
        })
    }
}

fn validation(issuer: &str, audience: &str, algorithms: &[Algorithm]) -> Validation {
    let mut validation = Validation::new(algorithms[0]);
    validation.algorithms = algorithms.to_vec();
    validation.set_issuer(&[issuer]);
    validation.set_audience(&[audience]);
    validation.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
    // NumericDate validation uses the host clock.
    validation.validate_exp = false;
    validation.validate_nbf = false;
    validation.leeway = 0;
    validation
}

#[async_trait]
impl AuthenticationPlugin for OidcJwtAuthPlugin {
    fn id(&self) -> &str {
        OIDC_ID
    }
    async fn authenticate(
        &self,
        req: &AuthenticationRequest,
    ) -> Result<AuthenticationOutcome, ApiError> {
        let Some(token) = super::bearer(req).filter(|t| t.split('.').count() == 3) else {
            return Ok(AuthenticationOutcome::Abstain);
        };
        Ok(match self.verify(token, self.validation.clone()).await {
            Ok(actor) => AuthenticationOutcome::Authenticated(actor),
            Err(err) => AuthenticationOutcome::Rejected(err),
        })
    }
}
