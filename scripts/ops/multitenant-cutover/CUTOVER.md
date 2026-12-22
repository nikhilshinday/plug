# Multi-tenant & Keycloak Auto-Login Cutover for `plug.buildbetter.ai`

This runbook migrates `plug.buildbetter.ai` from the single-space, single-owner edge proxy (`buildbetter-eng` + `session.py` + synthetic `browser-owner` JWT) to native multi-tenant Keycloak OIDC served directly by `plugd`.

## What changes on the live path

| Component | Before (single-tenant) | After (multi-tenant) |
| --- | --- | --- |
| Edge `nginx.conf` | Routes only `buildbetter-eng` auth to `plug-staging`; runs `auth_request /_session`; strips `Cookie` and injects `X-Plug-Verified: owner`. | Proxies `/v1/*` directly over mTLS to `plug-route origin`, forwarding `Cookie`, `Origin`, and `Authorization`. Retires `session.py` and the `plug-staging` auth split. |
| `plug-route origin` (`main.go`) | Hardcodes `const api = "/v1/spaces/buildbetter-eng"`; replaces browser auth with a synthetic `browser-owner` JWT. | Passes mTLS-verified `edge` and `forge` requests for `/v1/auth/*`, `/v1/spaces`, `/v1/space-templates`, and `/v1/spaces/{space}/*` straight to `plugd` (`127.0.0.1:7792`), preserving `Cookie` and `Origin` (enforcing `Origin == https://plug.buildbetter.ai` on browser POSTs). |
| `plug-primary` (`plugd`) | Validates synthetic `https://plug.buildbetter.ai/identity/edge` issuer. | Validates Keycloak directly via `/opt/plug-primary/oidc.json` (`browser` PKCE + `prompt=none` silent login + `space_admins`/`space_admin_roles`), mounts `--templates-dir /opt/plug-primary/templates`, and sets `--hide-healthz-spaces`. |

## Step-by-step cutover

### 1. Pre-flight (no downtime)
1. **Verify Keycloak client configuration** (for `client_id` in `oidc.json`):
   - Exact redirect URI registered: `https://plug.buildbetter.ai/v1/auth/oidc/callback`
   - Standard Flow (Authorization Code + PKCE S256) enabled (supports `prompt=none` automatically).
   - Note the Keycloak `sub` UUID for Nikhil (and any other platform space admins).
2. **Bind Nikhil's real Keycloak subject in `buildbetter-eng`** *before* flipping `oidc.json`:
   ```sh
   plug cmd std.principals bind_credential --params '{
     "inner_plugin_id": "builtin.oidc",
     "actor_id": "oidc:https://auth-staging.buildbetter.app/realms/buildbetter|<NIKHIL_KEYCLOAK_SUB>",
     "node_id": "bb-human-1"
   }'
   ```
   (Repeat for any other existing human principals in `buildbetter-eng`.)
3. **Stage artifacts on Lightsail primary**:
   - Build release `plugd` and `web/plug-shell/dist` from the certified commit.
   - Stage `/opt/plug-primary/templates/buildbetter-v2.json` from `ontologies/buildbetter-v2.json`.
   - Create `/etc/plug-primary/oidc.env` (`0600`, owned by `plugprimary`) containing `PLUG_OIDC_CLIENT_SECRET=...` (if using a confidential Keycloak client).
   - Create `/opt/plug-primary/oidc.json` (`0640`, owned by `root:plugprimary`) from `oidc.example.json` with real `client_id`, `audience`, and `space_admins`.
   - Back up current `/opt/plug-primary/plugd`, `/opt/plug-primary/web`, `/opt/plug-primary/oidc.json`, `/opt/plug-primary/plug-route`, and edge `nginx.conf`.

### 2. Update `plug-route origin` (`main.go`) for multi-space pass-through
Update `frontend()` in `scripts/ops/primary/main.go`:
- Allow `p == "/v1/auth/me" || p == "/v1/auth/logout" || p == "/v1/auth/oidc/start" || p == "/v1/auth/oidc/callback" || p == "/v1/spaces" || p == "/v1/space-templates" || strings.HasPrefix(p, "/v1/spaces/")`.
- Keep `clean(r)` path-traversal checks and `r.Host == hostname`.
- For `name == "edge"`: preserve `Cookie`, `Origin`, and `Authorization` headers; on `POST` require `r.Header.Get("Origin") == "https://" + hostname`; remove the `X-Plug-Verified` gate and synthetic `assertion()` JWT injection.
- For `name == "forge"`: allow `/v1/spaces` and `/v1/spaces/` (instead of only `buildbetter-eng`) so CLI/agents can access newly created spaces too.

### 3. Switch traffic
1. Deploy updated `plugd`, `web/plug-shell/dist`, `plug-primary.service`, and `plug-route` on Lightsail primary; run `systemctl daemon-reload && systemctl restart plug-primary plug-origin`.
2. Deploy updated `nginx.conf` to the edge ingress and remove the unused `session.py` sidecar.

### 4. Post-cutover verification
1. **Unauthenticated `/healthz`**: `curl -sS https://plug.buildbetter.ai/healthz` returns `{"driver":"sqlite","ok":true,"version":"2.0.0"}` (no `spaces` leaked).
2. **Host OIDC discovery**: `curl -sS https://plug.buildbetter.ai/v1/auth/me` returns `{"authenticated":false,"oidc":{"display_name":"BuildBetter","enabled":true,"login_url":"/v1/auth/oidc/start"}}`.
3. **Silent Keycloak auto-login**:
   - Sign into Keycloak in a browser, then visit `https://plug.buildbetter.ai/` → lands automatically on the **Spaces** hub with zero login clicks.
   - Click **Sign out** → lands on the Plug sign-in screen and stays signed out (no redirect loop).
   - Visit in a private window (logged out of Keycloak) → silent `prompt=none` returns cleanly to the Plug sign-in screen with no error alert.
4. **Multi-tenant spaces & access**:
   - Open `buildbetter-eng` from the Spaces hub → existing projects, decisions, and agent threads load normally.
   - Click **Manage spaces** → **New space** → create a disposable test space (e.g., `smoke-test`) → verify creator is auto-bound as admin → add/bind/revoke a test member in **Access**.
   - Verify a second Keycloak user without a binding in `buildbetter-eng` sees zero access to `buildbetter-eng`.

### 5. Rollback
Restore backed-up `/opt/plug-primary/oidc.json`, `plug-primary.service`, `plug-route`, and edge `nginx.conf` (+ `session.py`), then restart `plug-primary`, `plug-origin`, and the edge ingress. The SQLite ledger and `buildbetter-eng` bindings remain backwards-compatible.
