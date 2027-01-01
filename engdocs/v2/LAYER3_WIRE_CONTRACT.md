# Plug v2 — Layer 3 Wire, Auth, Surface Bridge, and BuildBetter Ontology Contract

This document is the shared contract implemented by:
- **Lane 1 (`crates/plug-net` + `plugd`)**: HTTP/JSON-RPC/SSE/Blob/Auth server & static UI host.
- **Lane 2 (`crates/plug-cli` + `plug`)**: CLI client for humans and agents.
- **Lane 3 (`crates/plug-ontology-bb` + `ontologies/buildbetter-v2.json` + `plug-std-work-lease`/`plug-std-surfaces` updates)**: BuildBetter v2 ontology & plugin generalizations.
- **Lane 4 (`web/plug-shell` + `web/surfaces/linear-board`)**: Interactive Web UI shell, native declarative surface renderers, sandboxed bundle host, and Linear-style board bundle.
- **Lane 5 (`plugins/paseo-plug-auth`)**: Paseo plugin that provisions/revokes per-agent Plug principals and scoped API keys.
- **Lane 6 (`crates/plug-migrate-v1`)**: Read-only v1 → v2 data migrator & parity verifier.

---

## 1. HTTP Surface (`plug-net` / `plugd`)

Default bind: `127.0.0.1:7789` (configurable via `--listen` / `PLUG_LISTEN`; NEVER default to `:7788` while v1 is live).

### 1.1 Health & Discovery (Unauthenticated / Read-Only)
- `GET /healthz` → `200 OK`
  ```json
  { "ok": true, "version": "2.0.0", "driver": "sqlite|postgres", "spaces": ["buildbetter-eng"] }
  ```
- `GET /v1/spaces` → `200 OK` (requires valid auth or loopback)
  ```json
  { "spaces": [{ "space_id": "buildbetter-eng", "head_rev": 42, "ontology_rev": 1 }] }
  ```

### 1.2 Space JSON-RPC 2.0 Endpoint
- `POST /v1/spaces/{space_id}/rpc`
  - **Required header (CSRF protection):** `Plug-RPC: 1` (reject requests missing it with `403` JSON-RPC error).
  - **Auth:** `Authorization: Bearer <token>` OR `Cookie: plug_session=<session_token>` OR `X-Plug-WebAuthn: <base64url/json PresenceAssertion>` OR loopback anonymous (when enabled via `--allow-anonymous-loopback`).
  - **Idempotency:** optional `Idempotency-Key: <key>` HTTP header OR `idempotency_key` field inside `params` (if both are present and differ, return `InvalidRequest`).
  - **Standard JSON-RPC 2.0 envelope:**
    - Request: `{ "jsonrpc": "2.0", "id": 1, "method": "<method>", "params": { ... } }`
    - Success: `{ "jsonrpc": "2.0", "id": 1, "result": <value> }`
    - Error: `{ "jsonrpc": "2.0", "id": 1, "error": { "code": -32000..-32099, "message": "...", "data": <ApiError> } }`

#### Required JSON-RPC Methods
| Method | Params | Result |
|---|---|---|
| `space.create` | `{ "space_id"?: string, "ontology": OntologyDocument, "bootstrap"?: BootstrapBatch }` | `SpaceMeta` |
| `space.meta` | `{}` | `SpaceMeta` |
| `space.ontology` | `{ "version"?: u64 }` | `OntologyDocument` |
| `auth.whoami` | `{}` | `{ "actor": ActorContext, "principal_node"?: Node }` |
| `node.get` | `{ "node_id": NodeId }` | `Node` |
| `node.query` | `{ "node_type"?: TypeKey, "index_name"?: string, "index_prefix"?: number[], "cursor"?: QueryCursor, "limit"?: usize, "count_only"?: bool }` | `QueryResponse` |
| `node.actions` | `{ "node_id": NodeId }` | `{ "actions": ActionAvailability[] }` |
| `edge.list` | `{ "node_id": NodeId, "direction": "out"\|"in", "kind"?: EdgeKindKey }` | `{ "edges": Edge[] }` |
| `tx.apply` | `{ "changeset": ChangeSet, "idempotency_key"?: string, "dry_run"?: bool }` | `Commit` |
| `plugin.command` | `{ "plugin_id": PluginId, "name": string, "params": Value, "idempotency_key"?: string, "dry_run"?: bool }` | `Commit` |
| `history.list` | `{ "after_rev"?: u64, "limit"?: usize }` | `{ "entries": CommittedEntry[] }` |
| `rail.plan` | `{ "candidate_ontology": OntologyDocument }` | `RailPlanResult` |
| `rail.apply` | `{ "plan": RailPlanResult, "idempotency_key"?: string }` | `Commit` |
| `crdt.snapshot` | `{ "node_id": NodeId, "field": string }` | `{ "snapshot": number[] }` |
| `lease.get` | `{ "node_id": NodeId }` | `{ "lease": WorkLease \| null }` |
| `lease.list` | `{}` | `{ "leases": WorkLease[] }` |
| `lease.for_commit` | `{ "commit": Commit }` | `{ "lease": WorkLease \| null }` |
| `auth.api_key.mint` | `{ "actor_id": ActorId, "caveats"?: TokenCaveats, "principal_node_id"?: NodeId }` | `{ "token": string, "prefix": string }` |
| `auth.api_key.revoke` | `{ "prefix": string }` | `{ "revoked": true }` |

### 1.3 Blob Endpoints
- `POST /v1/spaces/{space_id}/blobs` (`Content-Type: application/octet-stream`, raw body) → `200 OK` `{ "digest": "<64-hex>", "size_bytes": <u64> }`
- `GET /v1/spaces/{space_id}/blobs/{digest}` → `200 OK` raw bytes (`Content-Type: application/octet-stream`, `Cache-Control: immutable`)

### 1.4 Real-Time Events (SSE)
- `GET /v1/spaces/{space_id}/events?after_rev=<u64>`
  - `Content-Type: text/event-stream`
  - Streams each committed entry (filtered through the caller's `ReadNode`/`ReadEdge` authorization chain via `kernel.history`):
    ```
    id: <rev>
    event: commit
    data: <JSON CommittedEntry>
    ```
  - Emits `: keepalive\n\n` every 15 seconds.

### 1.5 Human Auth & Session Endpoints
- `POST /v1/spaces/{space_id}/auth/login/token`
  - Body: `{ "token": "<api_key_or_oidc_jwt>" }`
  - Verifies via `Kernel::authenticate`, issues a signed `HttpOnly; SameSite=Strict; Path=/` cookie `plug_session` (plus returns `{ "actor": ActorContext, "principal_node"?: Node }`).
- `POST /v1/spaces/{space_id}/auth/webauthn/challenge`
  - Body: `{ "credential_id": string, "target_digest": "<64-hex>" }` (for login or `rail.apply` / obligation step-up)
  - Returns `{ "challenge": PresenceChallenge, "challenge_bytes_b64u": string }`.
- `POST /v1/spaces/{space_id}/auth/webauthn/verify`
  - Body: `{ "assertion": PresenceAssertion, "create_session"?: bool }`
  - Verifies via `WebAuthnPresenceService` + `PrincipalAuthenticationDecorator`; if `create_session: true`, sets `plug_session` cookie and returns `{ "actor": ActorContext, "principal_node"?: Node, "verified": true }`.
- `POST /v1/spaces/{space_id}/auth/logout` → clears `plug_session` cookie (`200 OK { "ok": true }`).
- `GET /v1/spaces/{space_id}/auth/me` returns `authenticated`, optional `actor` and `principal_node`. When browser OIDC is configured it also returns `oidc` on both authenticated and unauthenticated responses.

#### Browser OIDC and bearer verification

Configure one trusted issuer using a JSON file selected by `--oidc-config` or `PLUG_OIDC_CONFIG`. This example uses distinct audiences for the API and shell.

```json
{
  "issuer": "https://identity.example/tenant",
  "audience": "graph-api",
  "allowed_algorithms": ["RS256", "ES256", "EdDSA"],
  "browser": {
    "client_id": "graph-shell",
    "client_secret_env": "PLUG_OIDC_CLIENT_SECRET",
    "display_name": "Organization SSO",
    "scopes": ["openid", "profile", "email"]
  }
}
```

The existing `public_key_pem` option pins an RS256 key. With that option omitted, the verifier reads `jwks_uri` from the issuer's `/.well-known/openid-configuration` document or uses an explicit `jwks_uri` override. Discovery requires an exact issuer match. The verifier caches public signing keys by `kid` for five minutes and shares rate-limited refreshes across requests. `allowed_algorithms` defaults to the three asymmetric algorithms above for JWKS. OIDC endpoints require HTTPS, with HTTP available on `localhost`, `127.0.0.1`, and `[::1]` for development.

The optional `browser` object enables these routes. Register the exact callback `{PLUG_ORIGIN}/v1/auth/oidc/callback` with the issuer. Configure `PLUG_RP_ID` for the shell host. The daemon discovers missing `authorization_endpoint` and `token_endpoint` values from the same metadata. Public clients omit both secret settings. Confidential clients may set either `client_secret_env` (read at startup) or `client_secret` for form-post client authentication. The default label is `SSO` and default scopes are `openid profile email`.

- `auth/me` advertises `{"oidc":{"enabled":true,"display_name":"Organization SSO","login_url":"/v1/spaces/{space_id}/auth/oidc/start"}}`. Host-level `GET /v1/auth/me` advertises `{"oidc":{"enabled":true,"display_name":"Organization SSO","login_url":"/v1/auth/oidc/start"}}` along with `authenticated`, `subject`, `claims`, and `can_create_spaces` when a host-level session or bearer token is present. Without browser configuration, the `oidc` field is omitted and the OIDC routes return 404.
- `GET /v1/auth/oidc/start?return_to=...&prompt=none&space=...` (host-level) and `GET /v1/spaces/{space_id}/auth/oidc/start?return_to=...&prompt=none` (space-scoped) return a 302 to the issuer with a random state, nonce and S256 PKCE challenge. Supplying `prompt=none` initiates a silent SSO check: when the IdP reports `login_required`, `interaction_required`, `consent_required`, or `account_selection_required`, the callback redirects cleanly to `return_to` with `sso_checked=1` and no `auth_error`. The optional return target accepts a local absolute path or hash fragment. A signed, HttpOnly, SameSite=Lax `plug_oidc_tx` cookie is scoped to the fixed callback path for ten minutes.
- `GET /v1/auth/oidc/callback` clears the transaction cookie, checks its signature, expiry and state, and exchanges the code with its verifier. ID-token validation checks the signing key, issuer, client ID audience, nonce, expiration, optional not-before time and subject. The bearer verifier uses the separately configured API audience.
- A host-level login issues a host-scoped `plug_session` for up to eight hours; every request to `/v1/spaces/{space_id}/*` dynamically resolves and rechecks the `builtin.oidc` principal binding in that space so cross-space isolation remains kernel-enforced. A space-scoped login requires a current binding in the selected space at callback time. Both cookies carry `Secure` on HTTPS origins. The session cookie uses `HttpOnly; SameSite=Strict; Path=/`. `POST /v1/auth/logout` revokes and clears the session without requiring a space ID.
- Multi-space discovery and management:
  - `GET /v1/spaces` returns only the spaces where the caller resolves to an authorized principal (including `space_id`, `head_rev`, `ontology_rev`, `is_admin`, and optional `display_name`, `principal_id`, `principal_name`, `principal_role`), plus top-level `can_create_spaces` when host-authenticated.
  - `GET /v1/space-templates` lists built-in (`workspace`, `minimal`) and configured starter ontology templates (`--templates-dir` / `PLUG_TEMPLATES_DIR`).
  - `POST /v1/spaces` (requires `Plug-RPC: 1` and host admin authorization via `space_admins` / `space_admin_roles` or loopback) creates a new space from a `template` or custom `ontology` and automatically creates and binds the creator's OIDC admin principal when the ontology declares an authenticatable principal type.
  - `GET /v1/spaces/{space_id}/auth/bindings` (requires `SpaceAdmin` in that space) lists authenticatable principal types, principals, and current `std.principals` credential bindings along with the configured OIDC issuer so space admins can manage access via `tx.apply` and `std.principals` (`bind_credential` / `revoke_credential`).
- A missing or forbidden binding on a space-scoped flow redirects to `/?space={space_id}&auth_error=not_authorized`. Issuer or token failures return `auth_error=idp_error`. A signed transaction with invalid state or expiry returns `auth_error=invalid_transaction`. A missing or unverifiable transaction cookie yields an authentication error.

### 1.6 Web Shell & Sandboxed Surface Bundle Hosting

The space ontology can declare shell layout and graph addressing in JSON. See [Shell manifest](SHELL_MANIFEST.md).

- `GET /` and `GET /assets/*` → serves the host web shell from `--web-dir` (e.g. `web/plug-shell/dist`) when configured.
- `GET /v1/spaces/{space_id}/surfaces/{surface_node_id}/bundle`
  - Fetches the `_surface` node, verifies `surface_kind == "bundle"`, loads its `blob_digest`, and returns the HTML/bundle with:
    - `Content-Security-Policy: <BUNDLE_CSP from plug_std_surfaces>`
    - `X-Content-Type-Options: nosniff`
    - `Referrer-Policy: no-referrer`

---

### 1.7 Outbound agent bridges

Use `plugin.query` with `plugin_id: "plug.subscriptions"`, `name: "bridge"` and empty parameters to check for protocol 1 and the `agent` sink before provisioning a qualified principal. A missing extension or unsupported version prevents new provisioning.

The binding field configured by `plug.agents` accepts either a local runtime ID or `host_id/runtime_agent_id`. Each component matches `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`. Provider, space and principal are resolved by Plug. Host-qualified routes never enter the local adapter. Presence and directory rows include `host_id` for qualified routes. Providers visible only through those bindings advertise `bridge_only: true`.

The bridge sends an authenticated `POST /v1/spaces/{space}/plugins/plug.subscriptions/bridge/poll` with the subscriber's API key, `Plug-RPC: 1` and a JSON body.

```json
{
  "sink": "agent",
  "target": {"provider": "paseo", "host_id": "host-a", "runtime_agent_id": "worker-1"},
  "session": "unique-bridge-process-id",
  "presence": "idle"
}
```

A matching poll without a receipt renews a 30-second in-memory lease per space and target on the serving daemon. A competing session or mismatched principal receives 403. An idle, working or starting recipient may receive one reference notification in `delivery`. The field is null when no item is available. A revision conflict returns 409 and the bridge can poll again. Each claim requires the original credential, current route, visibility and subscription caveats. The server commits the claim before returning a notification.

After local acceptance, repeat the same poll with a `queued` field containing the delivery ID. The response contains no new work. Retry the receipt with the original claim's session and agent credential, even if the process has restarted. A receipt cannot claim work or acquire, refresh or replace a presence lease. Retrying a receipt is safe. The delivery audit distinguishes `bridge_pending` and `bridge_indeterminate` as reasons under `waiting`. An unconfirmed handoff remains in the inbox without automatic resend, including after a restart. Queue acceptance yields `queued_in_sink`. The existing subscriber acknowledgement and graph reply remain separate.

### 1.8 Shared agent conversations

The optional `plug.agents` binding property `runtime_fields` lists schema fields grouped with the provider's `id_field` in agent profiles and forms. It defaults to `["provider", "model"]` for existing spaces. Grouping has no effect on permissions.

The `plug.agents` query `conversation` accepts `agent_node_id`, `expected_address` (the full host-qualified binding) and an optional opaque `before` cursor. The response contains `messages` in chronological order with `role` (user or assistant) and `text`, plus `before` for the previous page or null at the start. A user text turn may carry the optional display hint `presentation: "plug_heartbeat"`. It changes only how an existing message is shown. It cannot identify a trusted sender or authorize an action. No graph thread is created. Readers need a visible principal and agent, an explicit `conversation_when` policy permitting the read, and a matching share on the live host. The default is deny.

A control principal can include `conversation_shares` beside `session` and `capabilities` in the authenticated `plug.agents/bridge/capabilities` advertisement. Each share contains `agent_node_id`, `runtime_agent_id` and `reader_node_id`. These grants stay private to the lease. A response may include a `conversation` request with `request_id`, `share` and `before`. After verifying the share locally, the same control principal, credential and session POST to `plug.agents/bridge/conversation` with `host_id`, `provider`, `session`, `request_id` and `page` (the response above or null on failure). The maximum body is 512 KiB.

The daemon holds at most 64 pending reads and one per route and reader. The browser request and host must reach the same daemon within 25 seconds. The host reply is single-use. Plug rechecks the policy, visibility, incarnation, route and lease before returning text. The broker [setup and limits](../../plugins/paseo-plug-auth/OVERVIEW.md#read-a-shared-session-in-plug) describe the separate host opt-in.

## 2. Sandboxed Surface Bridge Protocol (`postMessage`)

Custom `bundle` `_surface`s run inside `<iframe sandbox="allow-scripts">` (opaque origin, no `allow-same-origin`). They talk to the host shell solely via `window.parent.postMessage`:

- **Bundle → Host request:**
  ```json
  { "plugBridge": 1, "id": "req-1", "method": "node.query", "params": { "node_type": "task" } }
  ```
- **Host checks:** `method` MUST be in the `_surface` node's `fields.bridge_methods` allowlist. Otherwise reject immediately without calling `plug-net`.
- **Host → Bundle response:**
  ```json
  { "plugBridge": 1, "id": "req-1", "result": { ... } }
  ```
  or
  ```json
  { "plugBridge": 1, "id": "req-1", "error": { "code": "forbidden", "message": "..." } }
  ```
- **Host → Bundle init event (pushed on iframe load):**
  ```json
  { "plugBridge": 1, "event": "init", "space_id": "...", "surface_id": "...", "target_id": "...", "actor": { ... }, "theme": "dark"|"light" }
  ```

---

## 3. BuildBetter v2 Ontology Summary (`buildbetter-v2`)

Zero `std.scopes` / zero `lane`. Pure graph primitives:
- **Node types (6 domain + plugin defaults):**
  1. `human` — composes `std.principal` (`authenticatable: true`, `human_presence_capable: true`, `active_when: "node.fields.active == true"`). Fields: `name`, `email?`, `handle` (unique), `role` (`admin|member`), `active` (bool).
  2. `agent` — composes `std.principal` (`authenticatable: true`, `human_presence_capable: false`, `active_when: "node.fields.active == true"`). Fields: `name`, `role` (`coordinator|worker|reviewer|observer`), `paseo_agent_id?` (unique sparse), `provider?`, `model?`, `active` (bool).
  3. `project` — composes `std.commentable`, `std.attachable`, `std.rich_text` (`["description"]`). Fields: `key` (unique, e.g. `"proj-ops"`), `name`, `description?`, `archived` (bool).
  4. `milestone` — composes `std.stateful` (`planned -> active -> completed`, plus `cancelled`), `std.commentable`, `std.attachable`. Fields: `key?` (unique sparse), `name`, `description?`, `due_at_ms?`, `state`.
  5. `task` — composes `std.stateful` (`open -> in_progress -> in_review -> done`, plus `blocked`, `deferred`, `cancelled`), `std.claimable`, `std.commentable`, `std.attachable`, `std.rich_text` (`["description"]`). Fields: `legacy_id?` (unique sparse), `title`, `kind` (`task|issue|bug|decision|epic|spike|chore`), `priority` (`0..=4`), `labels` (`string[]`), `description?`, `state`, `close_reason?`.
  6. `release` — composes `std.stateful` (`draft -> deploying -> live -> rolled_back`, plus `aborted`), `std.attachable`, `std.commentable`, `std.rich_text` (`["notes"]`). Fields: `version`, `environment` (`staging|production`), `git_sha`, `notes?`, `state`. Unique index on `(environment, version)`.
  - Plus plugin defaults: `artifact`, `thread`, `comment`, `_obligation`, `_surface`.
- **Edges:**
  - `delegated_by`: `agent -> human | agent` (`max_out: 1`, `acyclic: true`)
  - `parent_project`: `project -> project` (`max_out: 1`, `acyclic: true`)
  - `human_manager`: `project -> human` (`max_out: 1`, `on_delete_to: Detach`)
  - `agent_manager`: `project -> agent` (`max_out: 1`, `on_delete_to: Detach`)
  - `assigned_to`: `agent -> project` (optional props: `{ "role": "lead"|"worker"|"reviewer" }`)
  - `in_project`: `task | milestone -> project` (`max_out: 1`, `on_delete_to: Restrict`)
  - `in_milestone`: `task -> milestone` (`max_out: 1`, `on_delete_to: Detach`)
  - `owned_by`: `task | release -> human | agent` (`max_out: 1`, `on_delete_to: Detach`)
  - `blocks`: `task -> task` (`acyclic: true`)
  - `shipped_in`: `task | milestone -> release` (`on_delete_to: Detach`)
  - `promoted_from`: `release -> release` (`max_out: 1`, `acyclic: true`)
- **Obligation Policies (`std.obligations`):**
  - `code_review`: `eligible_node_types: ["human", "agent"]`, `min_approvals: 1`, `dedupe_root_edge: "delegated_by"`, `exclude_creator: true`, `veto_on_any_reject: true`
  - `prod_release_go`: `eligible_node_types: ["human"]`, `min_approvals: 1`, `require_human_presence: true`, `veto_on_any_reject: true`
  - `security_signoff`: `eligible_node_types: ["human"]`, `min_approvals: 1`, `require_human_presence: true`, `veto_on_any_reject: true`
  - `human_decision`: `eligible_node_types: ["human"]`, `min_approvals: 1`, `veto_on_any_reject: true`
