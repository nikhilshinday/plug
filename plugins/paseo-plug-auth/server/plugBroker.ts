import { address, runtimeId } from "./address";
import { principal, type Principal } from "../shared/rpc";
import { nodeId, type Role, type Settings } from "../shared/settings";
import { existingRole, readDelegation, reconcileGraph, type AgentInput } from "./graph";
import { PlugRpc } from "./plugRpc";
import { AgentStore, hash, type AgentRecord } from "./state";

const reads = ["read_node", "read_edge", "read_blob"];
const writes = ["create_node", "patch_node", "link_edge", "patch_edge", "plugin_command"];
const actions: Record<Role, string[]> = {
  observer: reads,
  reviewer: [...reads, ...writes],
  worker: [...reads, ...writes, "unlink_edge"],
  coordinator: [...reads, ...writes, "unlink_edge", "delete_node"],
};

interface Options {
  resolveHost?: () => Promise<string>;
  force?: boolean;
  automatic?: boolean;
  signal?: AbortSignal;
  existingOnly?: boolean;
  // The lifecycle command already created this node. Only Plug's completion
  // transaction may bind the runtime ID.
  pending?: { node: string; host: string; settingsDigest: string; commandId: string };
  // Resolve Paseo facts inside the same queue as close/archive and manual RPCs.
  resolve?: () => Promise<Partial<AgentInput>>;
}

export class PlugBroker {
  readonly store: AgentStore;
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(directory: string, private readonly settings: () => Promise<Settings>, private readonly localHost: () => Promise<string>) {
    this.store = new AgentStore(directory);
  }

  private async ordered<T>(id: string, work: () => Promise<T>) {
    const previous = this.pending.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.pending.set(id, next);
    try { return await next; }
    finally { if (this.pending.get(id) === next) this.pending.delete(id); }
  }

  async drain() { await Promise.allSettled(this.pending.values()); }

  async getStatus(id: string) {
    const record = await this.ordered(id, () => this.store.load(id));
    if (!record) return null;
    const summary = principal.parse(record);
    try {
      const rpc = await PlugRpc.connect(await this.connectionFor(record));
      return { ...summary, chain: await readDelegation(rpc, record.agentNodeId) };
    } catch {
      return { ...summary, chain: { state: "unavailable" as const, nodes: [] } };
    }
  }

  private async deactivate(record: AgentRecord, rpc: PlugRpc) {
    const node = await rpc.getNode(record.agentNodeId);
    if (!(record.awaitingBinding && node.id === record.agentNodeId && node.node_type === "agent" &&
        node.fields.paseo_agent_id === undefined && node.fields.role === record.role)) this.checkIdentity(record, node);
    if (node.fields.active !== false) {
      await rpc.apply(address(record.paseoAgentId, record.runtimeHostId), [
        { op: "patch_node", target: node.id, fields: { active: false } },
      ], node.rev);
    }
  }

  private checkIdentity(record: AgentRecord, node: Awaited<ReturnType<PlugRpc["getNode"]>>) {
    if (node.id !== record.agentNodeId || node.node_type !== "agent" || node.fields.paseo_agent_id !== address(record.paseoAgentId, record.runtimeHostId)) {
      throw new Error("Stored Plug principal no longer matches this Paseo agent.");
    }
  }

  private async retire(record: AgentRecord, rpc: PlugRpc) {
    // A full disk must not prevent invalidating a known remote credential.
    // The existing durable record still carries its prefix or its expiry.
    await this.store.save({ ...record, phase: "revoking" }).catch(() => {});
    if (record.tokenPrefix) await rpc.revoke(record.tokenPrefix);
    await this.deactivate(record, rpc);
    await this.store.removeToken(record.paseoAgentId);
    if (!record.tokenPrefix && record.expiresAtMs > Date.now()) {
      // The API has no key lookup after a lost mint response. Reactivating the
      // principal before that key expires could make the untracked key usable.
      throw new Error("Mint outcome unknown. Principal disabled until the recorded key expiry.");
    }
    if (record.runtimeHostId) await this.store.discardReceipts(record);
    await this.store.removeRecord(record.paseoAgentId);
  }

  private async connectionFor(record: AgentRecord) {
    const config = await this.settings().catch(() => null);
    if (config?.plugServerUrl === record.plugServerUrl && config.spaceId === record.spaceId && config.provisionerTokenFile) {
      return config;
    }
    return record;
  }

  private checkHost(record: AgentRecord, host: string) {
    if (record.runtimeHostId !== undefined && record.runtimeHostId !== host) {
      throw new Error("Stored Plug principal belongs to another Paseo host.");
    }
  }

  revokeAgentPrincipal(id: string, resolveHost = this.localHost) {
    return this.ordered(id, async () => {
      const record = await this.store.load(id);
      if (!record) return null;
      if (record.runtimeHostId) this.checkHost(record, await resolveHost());
      // Use the original server/space even if the operator edited the defaults.
      await this.retire(record, await PlugRpc.connect(await this.connectionFor(record)));
      return null;
    });
  }

  async validateManaged(record: AgentRecord) {
    const rpc = await PlugRpc.connect(await this.connectionFor(record));
    const node = await rpc.getNode(record.agentNodeId);
    this.checkIdentity(record, node);
    if (record.awaitingBinding || node.fields.active !== true || node.fields.role !== record.role) {
      throw new Error("Plug principal changed.");
    }
  }

  cancelLaunch(id: string, launch: NonNullable<Options["pending"]>) {
    return this.ordered(id, async () => {
      const record = await this.store.load(id);
      if (!record || record.awaitingBinding !== launch.commandId ||
          record.runtimeHostId !== launch.host || record.agentNodeId !== launch.node) return;
      await this.retire(record, await PlugRpc.connect(await this.connectionFor(record)));
    });
  }

  confirmBinding(id: string, host: string, commandId: string) {
    return this.ordered(id, async () => {
      const record = await this.store.load(id);
      if (record?.awaitingBinding !== commandId || record.phase !== "active") return;
      this.checkHost(record, host);
      const rpc = await PlugRpc.connect(await this.connectionFor(record));
      this.checkIdentity(record, await rpc.getNode(record.agentNodeId));
      await this.store.save({ ...record, awaitingBinding: undefined });
    });
  }

  async validateSpawn(input: Omit<AgentInput, "paseoAgentId">, pending: NonNullable<Options["pending"]>) {
    const config = await this.settings();
    if (hash(JSON.stringify(config)) !== pending.settingsDigest || !config.enabled || !config.allowSpawn ||
        await this.localHost() !== pending.host) throw new Error("Host configuration changed.");
    const rpc = await PlugRpc.connect(config);
    await rpc.requireBridge();
    await this.pendingNode(rpc, pending.node, input);
  }

  private async pendingNode(rpc: PlugRpc, id: string, input: Omit<AgentInput, "paseoAgentId">) {
    const node = await rpc.getNode(id);
    if (node.id !== id || node.node_type !== "agent" || node.fields.name !== input.name ||
        node.fields.active !== true || node.fields.role !== input.role || node.fields.provider !== input.provider ||
        node.fields.model !== input.model || node.fields.paseo_agent_id !== undefined) {
      throw new Error("Spawn principal does not match the pending command.");
    }
    if (input.projectId && !(await rpc.outgoing(id)).some(edge => edge.kind === "assigned_to" &&
        edge.to.kind === "local" && edge.to.value === input.projectId)) {
      throw new Error("Spawn assignment changed.");
    }
    return node;
  }

  provisionAgentPrincipal(initial: AgentInput, options: Options = {}): Promise<Principal | null> {
    const id = initial.paseoAgentId;
    return this.ordered(id, async () => {
      if (options.signal?.aborted) throw new Error("Paseo cancelled the agent launch.");
      const config = await this.settings();
      if (!config.enabled) {
        if (options.automatic) return null;
        throw new Error("Enable the Plug broker in plugin settings first.");
      }
      let record = await this.store.load(id);
      if (options.existingOnly && record?.phase !== "active") return null;
      if (record && (config.plugServerUrl !== record.plugServerUrl || config.spaceId !== record.spaceId)) {
        throw new Error("Revoke the existing credential before switching its Plug server or space.");
      }
      const host = runtimeId.parse(await (options.resolveHost ?? this.localHost)());
      if (record) this.checkHost(record, host);
      // Never silently rebind a pre-bridge credential or adopt another host's local agent.
      const runtimeHostId = record ? record.runtimeHostId : host;
      const qualified = address(id, runtimeHostId);
      const input = { ...initial, ...await options.resolve?.(), paseoAgentId: id };
      if (input.projectId) nodeId.parse(input.projectId);
      const rpc = await PlugRpc.connect(config);
      if (runtimeHostId) await rpc.requireBridge();
      const pending = options.pending;
      if (pending && (record || host !== pending.host || hash(JSON.stringify(config)) !== pending.settingsDigest ||
          !config.allowSpawn || await rpc.findAgent(qualified))) {
        throw new Error("Launch route is no longer eligible.");
      }
      const node = pending ? await this.pendingNode(rpc, pending.node, input)
        : record ? await rpc.getNode(record.agentNodeId) : await rpc.findAgent(qualified);
      if (record?.awaitingBinding && options.existingOnly && node?.fields.paseo_agent_id === undefined) return null;
      if (record && node) this.checkIdentity(record, node);
      const role = input.role ?? record?.role ?? existingRole(node) ?? config.defaultAgentRole;
      const projectId = input.projectId ?? record?.projectId ?? null;
      const reusable = record?.phase === "active" && node?.fields.active === true &&
        record.role === role && record.expiresAtMs > Date.now() && !options.force &&
        await this.store.hasToken(record);
      if (record && !reusable) {
        await this.retire(record, rpc);
        record = null;
        // Revocation changed the graph revision and active flag.
        if (node) Object.assign(node, await rpc.getNode(node.id));
      }
      if (options.signal?.aborted) throw new Error("Paseo cancelled the agent launch.");
      const graph = await reconcileGraph(rpc, { ...input, projectId }, config, node, role, runtimeHostId, !!pending);
      if (record) {
        const updated = { ...record, ...graph, projectId, awaitingBinding: undefined, provisionerTokenFile: config.provisionerTokenFile };
        await this.store.save(updated);
        return principal.parse(updated);
      }

      if (options.signal?.aborted) throw new Error("Paseo cancelled the agent launch.");
      const mintedAtMs = Date.now();
      const expiresAtMs = mintedAtMs + Math.ceil(config.tokenTtlHours * 3_600_000);
      let next: AgentRecord = {
        paseoAgentId: id, runtimeHostId, ...graph, role, projectId, mintedAtMs, expiresAtMs,
        ...(pending && { awaitingBinding: pending.commandId }),
        phase: "minting", tokenPrefix: null, plugServerUrl: config.plugServerUrl,
        spaceId: config.spaceId, provisionerTokenFile: config.provisionerTokenFile,
      };
      await this.store.save(next);
      try {
        const key = await rpc.mint(qualified, graph.agentNodeId, {
          allowed_spaces: [config.spaceId], allowed_actions: actions[role], expires_at_ms: expiresAtMs,
        });
        next = { ...next, tokenPrefix: key.prefix };
        await this.store.save(next);
        // Obtain the mint response even if the open timed out so its prefix can be revoked.
        if (options.signal?.aborted) throw new Error("Paseo cancelled the agent launch.");
        if (!key.token.startsWith(key.prefix + ".")) throw new Error("Mint returned a mismatched token prefix.");
        await this.store.saveToken(id, key.token);
        next = { ...next, phase: "active" };
        await this.store.save(next);
        return principal.parse(next);
      } catch (error) {
        await this.retire(next, rpc);
        throw error;
      }
    });
  }
}
