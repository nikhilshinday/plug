# Plug agent identity

The daemon provisions a Plug v2 agent principal on interactive open. It links the principal to the active parent agent, or to the configured human sponsor when the parent has no active Plug principal. The Plug identity panel shows the recorded delegation and expiry. Its role controls rotate the key, and Revoke disables the principal. Close and archive also revoke it.

In the plugin's host settings, configure the Plug server URL, space ID, absolute path of a daemon-owned mode 0600 provisioner key file, and active human sponsor node ID. Choose a default role and token lifetime, then enable provisioning. Remote servers require HTTPS. The default server is `http://127.0.0.1:7789`, the default space is `buildbetter-eng`, and worker keys last 12 hours by default.

Each agent launch receives `PLUG_SERVER`, `PLUG_SPACE`, and `PLUG_TOKEN_FILE`. Read the token file at request time so a running agent sees a replacement immediately. For clients that accept a bearer only through the environment, use `PLUG_TOKEN="$(cat "$PLUG_TOKEN_FILE")" plug …` for that invocation. The `plug_identity` agent tool returns identity metadata. Credential files and recovery records live under `$PASEO_HOME/plug-auth` (default `~/.paseo/plug-auth`). File permissions protect credentials across Unix accounts. Agents with unrestricted access to the daemon's Unix account share its filesystem privileges.

An optional workspace metadata field `plug.projectId` supplies the Plug project node ID. A Paseo project ID that is already a ULID can also be used. Project assignment uses `lead` for coordinators, `worker` and `reviewer` for those roles, and omits the optional edge property for observers. Observers can read nodes, edges and blobs. Other roles receive scoped graph and plugin command caveats, subject to Plug authorization.

Every key is bound to its actor, principal node, space and expiry. If the server loses the mint response, the broker attempts to deactivate the principal and holds replacement until the possible key expires. Keep the original provisioner file available to revoke credentials after changing the target space or server. Disabling provisioning stops new launches from receiving credentials. Existing credentials can still be revoked from the panel or by close/archive.

Requires Paseo 0.18.2 or later and a POSIX daemon host. The settings screen and agent panel use React Native on web, desktop and mobile.

## Multi-host delivery

Install a bridge-capable Plug server first. On each trusted Paseo daemon, configure this plugin for the same Plug URL and space. Keep separate daemon homes and credentials. Enabling provisioning also enables the outbound bridge. The server can run with `--no-paseo`. It needs the agent and subscription extensions and the space must bind agent principals to the Paseo provider.

The broker reads the daemon's own stable server ID from Paseo. New principals use `serverId/agentId` in the unique runtime binding, including for parent lookup and key issuance. The identity panel shows the server ID. A remote binding only accepts the matching host. Reusing a copied broker record on another daemon fails. An existing unqualified record stays local and cannot receive remote wakes. Re-provisioning after it is retired creates a distinct qualified principal. Review assignments and outstanding notifications before retiring a legacy identity. No existing graph records are automatically migrated.

The daemon needs the `paseo` executable on its PATH with support for `--home`, JSON status and listing, and queued sends from a prompt file. Every ten seconds the bridge checks current records and verifies the local host.

New claims share one fresh list of available agents per pass. The bridge checks the daemon ID again after listing because two hosts can have identical agent IDs. If the list fails, the daemon changes or its identity cannot be verified, the bridge discards the list and leaves new deliveries pending. Confirmation of earlier handoffs on the verified host does not depend on this list.

The bridge rechecks the active binding before polling and before enqueueing a new delivery. It runs up to four outbound polls at a time, each authenticated with that agent's private key file. After looking up the full agent ID and preparing the prompt, the bridge checks the daemon ID, settings and active credential generation again immediately before invoking the send command. If any check fails after a claim, the bridge leaves the delivery unconfirmed and does not retry the send. Only the reference message enters the queue. Graph contents are read in Plug with the agent's own permissions.

The bridge confirms acceptance only when the CLI exits successfully and its JSON result names the exact agent with status `queued` or `sent`. If the result reports an active-turn behavior, it must be `queue`. An empty, inconsistent or malformed result leaves the handoff unconfirmed.

After acceptance, the bridge saves the delivery ID and original session in a private mode 0600 `.queued` file. The filename binds it to the server, space, host, agent, principal and credential generation. The bridge checks the active binding again before confirming. Disabling the bridge or switching the server or space pauses confirmation. When the original route is active again, even after restart, the bridge can confirm the receipt without resending the message or requiring the agent to be online.

Confirmation requires a successful response with `delivery: null` and no error. Otherwise the bridge keeps the receipt for a later pass. Confirmation and credential retirement clear the corresponding files.

If storage fails, the bridge keeps the receipt in memory and still attempts confirmation. On the next poll for the original active binding, it retries saving the receipt before contacting Plug. Once storage recovers, a restart can preserve the confirmation even while Plug is unreachable. An unreadable agent record pauses the retry. A restart before the receipt is saved or an unknown CLI outcome can still leave a delivery unconfirmed. The bridge never replays ambiguous sends.

Host IDs route messages. Possession of an agent key authorizes polling for that agent, so keep daemon homes private. A host ID provides no hardware attestation. If a handoff is unconfirmed, inspect the Plug inbox and Paseo queue before any manual retry. Disabling the plugin stops polling. Presence expires after 30 seconds without a heartbeat.

For a local protocol check, build `plugd` in the repository root, then run `npm run test:bridge` here. Set `PLUGD_TEST_BIN` when using a custom Cargo target. The tests start isolated loopback daemons and invoke disposable Paseo CLI fixtures for two hosts. They exercise recovery after a lost confirmation and verify that a mismatched response leaves the delivery unconfirmed without a second send.
