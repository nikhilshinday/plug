import { z } from "zod";
import { modelId, nodeId, providerId, role, workspaceId, type Settings } from "../shared/settings";
import { serveConversation, sharesFor } from "./conversation";
import { runtimeId } from "./address";
import type { LocalPaseo } from "./localPaseo";
import type { PlugBroker } from "./plugBroker";
import { hash, privateFile, receiptKey } from "./state";

const spec = z.strictObject({
  name: z.string().min(1).max(256).refine(v => !!v.trim() && !/[\x00-\x1f\x7f]/.test(v)),
  role, workspace_id: workspaceId, runtime_provider: providerId, model: modelId,
  thinking_option_id: runtimeId.nullable(),
  features: z.array(z.never()).max(0),
  initial_prompt: z.string().min(1).max(65536).refine(v => !!v.trim() && !v.includes("\0")),
  project_id: nodeId.nullable(), metadata: z.strictObject({}),
});
export type Spawn = z.infer<typeof spec>;
export type Launch = {
  spec: Spawn; node: string; host: string; settingsDigest: string; commandId: string; openedId?: string;
};
export type Catalog = {
  workspaces: { id: string; title: string }[];
  providers: { id: string; models: { id: string; thinking_options: string[]; features: string[] }[] }[];
};
const commandId = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}-[0-9]{20}$/);
const envelope = z.object({ command_id: commandId, host_id: runtimeId });
const command = z.strictObject({
  ...envelope.shape, agent_node_id: nodeId, status: z.literal("claimed"),
  created_at_ms: z.number().int(), requested_by: z.string().min(1),
  kind: z.enum(["spawn", "stop", "archive"]), spec: spec.nullable(), runtime_agent_id: runtimeId.nullable(),
});
const receipt = z.strictObject({
  command_id: commandId, session: z.uuid(),
  result: z.strictObject({
    host_id: runtimeId, runtime_agent_id: runtimeId.nullable(), status: z.enum(["succeeded", "failed"]),
    error: z.string().nullable(), completed_at_ms: z.number().int(),
  }),
});
type Receipt = z.infer<typeof receipt>;

export function managementEnabled(config: Settings) {
  return config.enabled && !!config.hostTokenFile && (config.allowSpawn || config.allowStop || config.allowArchive || config.conversationShares.length > 0);
}

function allowed(config: Settings, catalog: Catalog, workspace: string, provider: string, model: string) {
  if (!config.allowedWorkspaces.includes(workspace) || !config.allowedProviders.includes(provider) ||
      !config.allowedModels.includes(model) || !catalog.workspaces.some(w => w.id === workspace)) return;
  return catalog.providers.find(p => p.id === provider)?.models.find(m => m.id === model);
}

export function spawnInput(launch: Launch) {
  const s = launch.spec;
  return { name: s.name, role: s.role, provider: s.runtime_provider, model: s.model,
    projectId: s.project_id };
}

export class LifecycleBridge {
  private catalog?: { key: string; at: number; data: Catalog };
  private unsaved = new Map<string, Receipt>();

  constructor(
    private readonly runtime: LocalPaseo,
    private readonly broker: PlugBroker,
    private readonly settings: () => Promise<Settings>,
  ) {}

  async tick(config: Settings, host: string, session: string, stopped: () => boolean) {
    if (!managementEnabled(config) || stopped()) return;
    const digest = hash(JSON.stringify(config));
    const route = JSON.stringify([config.plugServerUrl, config.spaceId, host, config.hostTokenFile]);
    const current = async () => !stopped() && await this.runtime.hostId() === host &&
      hash(JSON.stringify(await this.settings())) === digest && !stopped();
    const post = async (path: string, body: object) => {
      const token = (await privateFile(config.hostTokenFile)).trim();
      if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token) || stopped() || hash(JSON.stringify(await this.settings())) !== digest) {
        throw new Error("Host credential or route unavailable.");
      }
      const url = config.plugServerUrl.replace(/\/+$/, "") + "/v1/spaces/" + config.spaceId + "/plugins/plug.agents/bridge/";
      const response = await fetch(url + path, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
        headers: { "Plug-RPC": "1", "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error("Lifecycle request failed.");
      return response.json();
    };
    const confirm = async (r: Receipt) => {
      if (r.result.host_id !== host || !await current()) return;
      const ack = await post("commands/" + r.command_id + "/complete", { session: r.session, result: r.result });
      z.strictObject({ command_id: z.literal(r.command_id), status: z.literal(r.result.status) }).parse(ack);
      if (r.result.status === "succeeded" && r.result.runtime_agent_id) {
        await this.broker.confirmBinding(r.result.runtime_agent_id, host, r.command_id);
      }
      await this.broker.store.setLifecycleReceipt(route, null);
      this.unsaved.delete(route);
    };
    const unsaved = this.unsaved.get(route);
    if (unsaved) {
      // Retry persistence even while the network is down.
      await this.broker.store.setLifecycleReceipt(route, unsaved).then(() => this.unsaved.delete(route)).catch(() => {});
      return confirm(unsaved);
    }
    const previous = await this.broker.store.lifecycleReceipt(route);
    if (previous) return confirm(receipt.parse(previous));

    const shares = sharesFor(config, host);
    const manage = config.allowSpawn || config.allowStop || config.allowArchive;
    if (!manage && !shares.length) return;
    const key = host + digest;
    if (this.catalog?.key !== key || Date.now() - this.catalog.at >= 60_000) {
      const data = manage ? await this.runtime.discover(config) : { workspaces: [], providers: [] };
      if (!await current()) return;
      this.catalog = { key, at: Date.now(), data };
    }
    const { data, at } = this.catalog;
    const ready = !!(data.workspaces.length && data.providers.length && config.allowedRoles.length);
    const caps = { ...data, host_id: host, provider: "paseo", display_name: host,
      allowed_roles: config.allowedRoles, supports_spawn: ready && config.allowSpawn,
      supports_stop: ready && config.allowStop, supports_archive: ready && config.allowArchive, observed_at_ms: at };
    const ad = await post("capabilities", { session, capabilities: caps,
      ...(shares.length ? { conversation_shares: shares } : {}) });
    const { conversation } = z.object({ registered: z.literal(true), conversation: z.unknown().optional() }).parse(ad);
    if (conversation && shares.length) {
      await serveConversation(conversation, config, host, session, this.runtime, current, post);
    }
    if (!ready) return;
    const poll = await post("commands/poll", { host_id: host, provider: "paseo", session });
    const [raw] = z.strictObject({ commands: z.array(z.unknown()).max(1) }).parse(poll).commands;
    if (!raw) return;
    const identity = envelope.parse(raw);
    if (identity.host_id !== host) throw new Error("Wrong host.");
    let id: string | null = null;
    let launch: Launch | undefined;
    let failure = "Host rejected the request. Check its permissions and current workspace and model lists.";
    try {
      const item = command.parse(raw);
      // Inventory is cached only for advertising. A command always needs a
      // fresh local inventory, current host identity and unchanged settings.
      const fresh = await this.runtime.discover(config);
      if (item.kind === "spawn") {
        const s = item.spec;
        if (!config.allowSpawn || !s || item.runtime_agent_id !== null || !config.allowedRoles.includes(s.role)) {
          throw new Error("Spawn disabled.");
        }
        const model = allowed(config, fresh, s.workspace_id, s.runtime_provider, s.model);
        if (!model || (s.thinking_option_id && !model.thinking_options.includes(s.thinking_option_id))) {
          throw new Error("Selection unavailable.");
        }
        launch = { spec: s, node: item.agent_node_id, host, settingsDigest: digest, commandId: identity.command_id };
        const input = spawnInput(launch);
        failure = "Unable to verify the requested Plug principal or project.";
        await this.broker.validateSpawn(input, launch);
        failure = "Launch or key provisioning was not confirmed. Check the host before retrying.";
        const runtimeId = await this.runtime.createAgent(launch, current);
        if (!await current()) throw new Error("Route changed.");
        // Normally agent.open.before mints the key before the first turn.
        // A runtime without the hook can still provision this exact node.
        if (!launch.openedId) {
          launch.openedId = runtimeId;
          await this.broker.provisionAgentPrincipal({ ...input, paseoAgentId: runtimeId }, { pending: launch });
        }
        const record = await this.broker.store.load(runtimeId);
        if (record?.phase !== "active" || record.awaitingBinding !== identity.command_id ||
            record.agentNodeId !== launch.node || record.runtimeHostId !== host || record.role !== s.role ||
            record.plugServerUrl !== config.plugServerUrl || record.spaceId !== config.spaceId ||
            !await this.broker.store.hasToken(record) || !await current()) throw new Error("Wrong launch key.");
        id = runtimeId;
      } else {
        const target = item.runtime_agent_id;
        if (!target || item.spec !== null || (item.kind === "stop" ? !config.allowStop : !config.allowArchive)) {
          throw new Error("Management disabled.");
        }
        const record = await this.broker.store.load(target);
        if (!record || record.phase !== "active" || record.runtimeHostId !== host || record.agentNodeId !== item.agent_node_id ||
            record.plugServerUrl !== config.plugServerUrl || record.spaceId !== config.spaceId ||
            !config.allowedRoles.includes(record.role)) throw new Error("Unmanaged agent.");
        await this.broker.validateManaged(record);
        const agent = await this.runtime.inspectAgent(target);
        const [provider, ...model] = (agent.provider ?? "").split("/");
        if (!allowed(config, fresh, agent.workspaceId ?? "", provider, model.join("/"))) throw new Error("Unlisted agent.");
        const latest = await this.broker.store.load(target);
        if (!latest || latest.phase !== "active" || receiptKey(latest) !== receiptKey(record) ||
            !await current()) throw new Error("Agent changed.");
        if (item.kind === "stop") {
          failure = "The host could not confirm that the turn stopped.";
          if (agent.status !== "idle") await this.runtime.cancelAgent(target);
        } else {
          failure = "Archive was not confirmed. Stop any active turn and check the host.";
          await this.runtime.archiveAgent(target);
          failure = "Runtime archived, but Plug key retirement needs attention.";
          await this.broker.revokeAgentPrincipal(target);
        }
        id = target;
      }
    } catch {
      // The open hook can mint a key before the CLI reports a timeout.
      // Retire only the credential issued for this exact unconfirmed launch.
      if (launch?.openedId) {
        try { await this.broker.cancelLaunch(launch.openedId, launch); }
        catch { failure = "Launch unconfirmed. Check host and key retirement before retrying."; }
      }
      // Never forward error bodies, CLI output, paths, prompts or key material.
    }
    const r: Receipt = { command_id: identity.command_id, session, result: {
      host_id: host, runtime_agent_id: id, status: id ? "succeeded" : "failed",
      error: id ? null : failure, completed_at_ms: Date.now(),
    } };
    await this.broker.store.setLifecycleReceipt(route, r).catch(() => { this.unsaved.set(route, r); });
    await confirm(r);
  }
}
