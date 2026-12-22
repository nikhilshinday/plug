use crate::invalid;
use jsonwebtoken::{
    Algorithm, DecodingKey,
    jwk::{AlgorithmParameters, EllipticCurve, Jwk, KeyAlgorithm, KeyOperations, PublicKeyUse},
};
use plug_model::{ApiError, ErrorCode};
use reqwest::{Client, RequestBuilder, Url};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

pub(super) fn config_error(message: &str) -> ApiError {
    ApiError::new(ErrorCode::InvalidRequest, message)
}

pub fn oidc_endpoint(raw: &str) -> Result<Url, ApiError> {
    let u = Url::parse(raw).map_err(|_| config_error("invalid OIDC endpoint"))?;
    let local = matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if u.host().is_none()
        || !u.username().is_empty()
        || u.password().is_some()
        || u.fragment().is_some()
        || !(u.scheme() == "https" || local && u.scheme() == "http")
    {
        return Err(config_error(
            "OIDC endpoints require HTTPS or a loopback HTTP address",
        ));
    }
    Ok(u)
}

pub(super) fn issuer_url(raw: &str) -> Result<Url, ApiError> {
    let u = oidc_endpoint(raw)?;
    if raw.contains('|') || u.query().is_some() {
        return Err(config_error("invalid OIDC issuer"));
    }
    Ok(u)
}

fn client() -> Result<Client, ApiError> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| config_error("cannot configure OIDC HTTP client"))
}

async fn request_json<T: DeserializeOwned>(request: RequestBuilder) -> Result<T, ApiError> {
    let mut response = request.send().await.map_err(|_| invalid())?;
    if !response.status().is_success() {
        return Err(invalid());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| invalid())? {
        if body.len() + chunk.len() > 1024 * 1024 {
            return Err(invalid());
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| invalid())
}

#[derive(Deserialize)]
pub struct OidcDiscovery {
    issuer: String,
    pub jwks_uri: Option<String>,
    pub authorization_endpoint: Option<String>,
    pub token_endpoint: Option<String>,
}

impl OidcDiscovery {
    pub async fn fetch(issuer: &str) -> Result<Self, ApiError> {
        issuer_url(issuer)?;
        let url = format!(
            "{}/.well-known/openid-configuration",
            issuer.trim_end_matches('/')
        );
        let metadata: Self = request_json(client()?.get(url))
            .await
            .map_err(|_| config_error("could not read OIDC discovery metadata"))?;
        if metadata.issuer != issuer {
            return Err(config_error(
                "discovered OIDC issuer differs from configured issuer",
            ));
        }
        Ok(metadata)
    }
}

pub struct OidcTokenEndpoint {
    url: Url,
    http: Client,
}

impl OidcTokenEndpoint {
    pub fn new(url: &str) -> Result<Self, ApiError> {
        Ok(Self {
            url: oidc_endpoint(url)?,
            http: client()?,
        })
    }

    pub async fn exchange(
        &self,
        client_id: &str,
        secret: Option<&str>,
        code: &str,
        verifier: &str,
        redirect_uri: &str,
    ) -> Result<String, ApiError> {
        #[derive(Deserialize)]
        struct Tokens {
            id_token: String,
        }
        let mut form = vec![
            ("grant_type", "authorization_code"),
            ("client_id", client_id),
            ("code", code),
            ("code_verifier", verifier),
            ("redirect_uri", redirect_uri),
        ];
        if let Some(secret) = secret {
            form.push(("client_secret", secret));
        }
        let tokens: Tokens = request_json(self.http.post(self.url.clone()).form(&form)).await?;
        Ok(tokens.id_token)
    }
}

#[derive(Default)]
struct Cache {
    keys: HashMap<String, (Algorithm, DecodingKey)>,
    fresh_until: Option<Instant>,
    retry_after: Option<Instant>,
}

pub(super) struct Jwks {
    uri: Url,
    http: Client,
    cache: Mutex<Cache>,
}

impl Jwks {
    pub(super) fn new(uri: Url) -> Result<Self, ApiError> {
        Ok(Self {
            uri,
            http: client()?,
            cache: Mutex::default(),
        })
    }

    pub(super) async fn key(
        &self,
        kid: &str,
        algorithm: Algorithm,
    ) -> Result<DecodingKey, ApiError> {
        const TTL: Duration = Duration::from_secs(300);
        const COOLDOWN: Duration = Duration::from_secs(10);
        // One refresh per issuer at a time. Set the backoff before network I/O
        // so failed or cancelled refreshes also rate-limit later requests.
        let mut cache = self.cache.lock().await;
        let now = Instant::now();
        let fresh = cache.fresh_until.is_some_and(|end| end > now);
        if !fresh || !cache.keys.contains_key(kid) {
            if cache.retry_after.is_some_and(|end| end > now) {
                return Err(invalid());
            }
            cache.retry_after = Some(now + COOLDOWN);
            cache.keys = self.fetch().await?;
            cache.fresh_until = Some(Instant::now() + TTL);
            if !fresh && cache.keys.contains_key(kid) {
                // A regular load can be followed immediately by one rotation.
                cache.retry_after = None;
            }
        }
        cache
            .keys
            .get(kid)
            .filter(|(alg, _)| *alg == algorithm)
            .map(|(_, key)| key.clone())
            .ok_or_else(invalid)
    }

    async fn fetch(&self) -> Result<HashMap<String, (Algorithm, DecodingKey)>, ApiError> {
        #[derive(Deserialize)]
        struct Set {
            keys: Vec<Value>,
        }
        let set: Set = request_json(self.http.get(self.uri.clone())).await?;
        let mut keys = HashMap::new();
        for value in set.keys {
            // Ignore keys for encryption and algorithms this verifier doesn't support.
            let Ok(jwk) = serde_json::from_value::<Jwk>(value) else {
                continue;
            };
            let Some((alg, key)) = signing_key(&jwk) else {
                continue;
            };
            if let Some(kid) = jwk.common.key_id
                && keys.insert(kid, (alg, key)).is_some()
            {
                return Err(invalid());
            }
        }
        Ok(keys)
    }
}

fn signing_key(jwk: &Jwk) -> Option<(Algorithm, DecodingKey)> {
    if jwk
        .common
        .public_key_use
        .as_ref()
        .is_some_and(|u| *u != PublicKeyUse::Signature)
        || jwk
            .common
            .key_operations
            .as_ref()
            .is_some_and(|ops| !ops.contains(&KeyOperations::Verify))
    {
        return None;
    }
    let (alg, declared) = match &jwk.algorithm {
        AlgorithmParameters::RSA(_) => (Algorithm::RS256, KeyAlgorithm::RS256),
        AlgorithmParameters::EllipticCurve(k) if k.curve == EllipticCurve::P256 => {
            (Algorithm::ES256, KeyAlgorithm::ES256)
        }
        AlgorithmParameters::OctetKeyPair(k) if k.curve == EllipticCurve::Ed25519 => {
            (Algorithm::EdDSA, KeyAlgorithm::EdDSA)
        }
        _ => return None,
    };
    if jwk.common.key_algorithm.is_some_and(|a| a != declared) {
        return None;
    }
    Some((alg, DecodingKey::from_jwk(jwk).ok()?))
}
