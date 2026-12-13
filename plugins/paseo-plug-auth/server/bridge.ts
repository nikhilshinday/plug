import { randomUUID } from "node:crypto";
import { z } from "zod";
import { nodeId, spaceId, ulid, type Settings } from "../shared/settings";
import type { Presence, Runtime } from "./localPaseo";
import { AgentStore, privateFile, type AgentRecord } from "./state";

// Match the reference-only notification rendered by plug.agents. Never relay
// arbitrary response text, node bodies, credentials or a server-selected agent.
const notice = z.object({
  delivery_id: ulid, space_id: spaceId, subscription_id: z.string(), rule_label: z.string(),
  anchor: nodeId.nullish(), node_ids: z.array(nodeId), instruction: z.string(),
  reply: z.object({ node_id: nodeId, target: z.string() }).nullish(),
});
const response = z.object({ delivery: notice.nullable() });

function prompt(n: z.infer<typeof notice>) {
  return [
    n.rule_label, "Space: " + n.space_id, "Subscription: " + n.subscription_id,
    "Delivery ID: " + n.delivery_id,
    ...(n.anchor ? ["Anchor: " + n.anchor] : []),
    ...(n.reply ? ["Reply in Plug (" + n.reply.target + "): " + n.reply.node_id] : []),
    ...n.node_ids.map(id => "Reference: " + id), n.instruction,
  ].join("\n");
}

function active(record: AgentRecord, settings: Settings) {
  return settings.enabled && record.phase === "active" && record.runtimeHostId &&
    record.plugServerUrl === settings.plugServerUrl && record.spaceId === settings.spaceId &&
    record.tokenPrefix && record.expiresAtMs > Date.now();
}

export class Bridge {
  private readonly session = randomUUID();
  private readonly receipts = new Map<string, string>();
  private running?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly store: AgentStore,
    private readonly settings: () => Promise<Settings>,
    private readonly runtime: Runtime,
  ) {}

  start() {
    const timer = setInterval(() => {
      if (this.running) return;
      this.running = this.tick().catch(() => {
        console.warn("Plug bridge paused. Check host settings and local Paseo availability.");
      }).finally(() => { this.running = undefined; });
    }, 10_000);
    timer.unref();
    return async () => {
      clearInterval(timer);
      this.stopped = true;
      await this.running;
    };
  }

  async tick() {
    const config = await this.settings();
    if (!config.enabled || this.stopped) return;
    const records = (await this.store.records()).filter(r => active(r, config));
    const keys = new Set(records.map(r => r.tokenPrefix));
    for (const key of this.receipts.keys()) if (!keys.has(key)) this.receipts.delete(key);
    if (!records.length) return;
    const host = await this.runtime.hostId();
    const local = records.filter(r => r.runtimeHostId === host);
    if (!local.length) return;
    const agents = await this.runtime.agents();
    let failures = 0;
    const work = async () => {
      while (!this.stopped) {
        const record = local.pop();
        if (!record) return;
        const presence = agents.get(record.paseoAgentId);
        if (!presence) continue;
        try { await this.poll(record, presence); }
        catch { failures++; } // Never log upstream, filesystem or CLI error details.
      }
    };
    await Promise.all(Array.from({ length: Math.min(local.length, 4) }, work));
    if (failures) console.warn("Plug bridge could not complete " + failures + " agent polls.");
  }

  private async poll(record: AgentRecord, presence: Presence) {
    const { runtimeHostId: host, paseoAgentId: agent, tokenPrefix: prefix } = record;
    if (!host || !prefix) return;
    const url = record.plugServerUrl.replace(/\/+$/, "") + "/v1/spaces/" + record.spaceId +
      "/plugins/plug.subscriptions/bridge/poll";
    const request = async (queued?: string) => {
      const token = (await privateFile(this.store.tokenPath(agent))).trim();
      if (!token.startsWith(prefix + ".") || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
        throw new Error("Invalid agent credential.");
      }
      const result = await fetch(url, {
        method: "POST", signal: AbortSignal.timeout(5000), redirect: "error",
        headers: { "Content-Type": "application/json", "Plug-RPC": "1", Authorization: "Bearer " + token },
        body: JSON.stringify({
          sink: "agent", target: { provider: "paseo", host_id: host, runtime_agent_id: agent },
          session: this.session, presence, queued,
        }),
      });
      if (!result.ok) throw new Error("Bridge poll failed.");
      return response.parse(await result.json()).delivery;
    };
    // A lost receipt response retries only the receipt. Plug durably claims
    // before returning a notice, so even a process restart cannot resend it.
    const previous = this.receipts.get(prefix);
    if (previous) {
      await request(previous);
      this.receipts.delete(prefix);
      return;
    }
    const n = await request();
    if (!n || n.space_id !== record.spaceId || this.stopped) return;
    const current = await this.store.load(agent);
    if (!current || !active(current, await this.settings()) || current.tokenPrefix !== prefix ||
        current.runtimeHostId !== host || current.agentNodeId !== record.agentNodeId ||
        current.plugServerUrl !== record.plugServerUrl || current.spaceId !== record.spaceId ||
        this.stopped) return;
    await this.runtime.queue(host, agent, prompt(n));
    this.receipts.set(prefix, n.delivery_id);
    await request(n.delivery_id);
    this.receipts.delete(prefix);
  }
}
