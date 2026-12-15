import { randomUUID } from "node:crypto";
import { z } from "zod";
import { nodeId, spaceId, ulid, type Settings } from "../shared/settings";
import { managementEnabled, type LifecycleBridge } from "./lifecycle";
import type { Presence, Runtime } from "./localPaseo";
import { AgentStore, privateFile, receiptKey, type AgentRecord, type QueueReceipt } from "./state";

// Match the reference-only notification rendered by plug.agents. Never relay
// arbitrary response text, node bodies, credentials or a server-selected agent.
const notice = z.object({
  delivery_id: ulid, space_id: spaceId, subscription_id: z.string(), rule_label: z.string(),
  anchor: nodeId.nullish(), node_ids: z.array(nodeId), instruction: z.string(),
  reply: z.object({ node_id: nodeId, target: z.string() }).nullish(),
});
const response = z.object({ delivery: notice.nullable(), error: z.null().optional() });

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
  return settings.enabled && record.phase === "active" && !record.awaitingBinding && record.runtimeHostId &&
    record.plugServerUrl === settings.plugServerUrl && record.spaceId === settings.spaceId &&
    record.tokenPrefix && record.expiresAtMs > Date.now();
}

export class Bridge {
  private readonly session = randomUUID();
  private readonly unsaved = new Map<string, { receipt: QueueReceipt; agentId: string; expiresAtMs: number }>();
  private running?: Promise<void>;
  private controlling?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly store: AgentStore,
    private readonly settings: () => Promise<Settings>,
    private readonly runtime: Runtime,
    private readonly lifecycle?: LifecycleBridge,
  ) {}

  start() {
    const timer = setInterval(() => {
      if (this.running) return;
      this.running = this.tick(true).catch(() => {
        console.warn("Plug bridge paused. Check host settings and local Paseo availability.");
      }).finally(() => { this.running = undefined; });
    }, 10_000);
    timer.unref();
    return async () => {
      clearInterval(timer);
      this.stopped = true;
      await this.running;
      await this.controlling;
    };
  }

  async tick(background = false) {
    const config = await this.settings();
    if (!config.enabled || this.stopped) return;
    const { records: all, receipts } = await this.store.scan();
    const records = all.filter(r => active(r, config));
    // A scan can skip an unreadable record. Only a known retirement, replacement
    // or expiry should discard the last copy of a receipt.
    if (this.unsaved.size) {
      const byAgent = new Map(all.map(r => [r.paseoAgentId, r]));
      for (const [key, pending] of this.unsaved) {
        const current = byAgent.get(pending.agentId);
        let removed = false;
        if (!current) {
          try { removed = (await this.store.load(pending.agentId)) === null; }
          catch { /* Keep the last copy while the binding file is unreadable. */ }
        }
        if (pending.expiresAtMs <= Date.now() || removed ||
            (current && (current.phase !== "active" || receiptKey(current) !== key))) {
          this.unsaved.delete(key);
        }
      }
    }
    const manage = this.lifecycle && managementEnabled(config);
    if (!records.length && !manage) return;
    const host = await this.runtime.hostId();
    if (manage && this.lifecycle) {
      // A slow launch must not block presence heartbeats or queue receipts.
      // Only one lifecycle claim can be in flight on this host.
      this.controlling ??= this.lifecycle.tick(config, host, this.session, () => this.stopped)
        .catch(() => { console.warn("Plug lifecycle bridge paused. Check host settings and availability."); })
        .finally(() => { this.controlling = undefined; });
      if (!background) await this.controlling;
    }
    const local = records.filter(r => r.runtimeHostId === host);
    if (!local.length) return;
    // Confirm an existing handoff with its original session even if listing
    // agents fails. Only new claims need a fresh inventory, shared per tick.
    let listing: Promise<Map<string, Presence>> | undefined;
    const presenceFor = async (id: string) => {
      listing ??= this.inventory(host);
      return (await listing).get(id);
    };
    let failures = 0;
    const work = async () => {
      while (!this.stopped) {
        const record = local.pop();
        if (!record) return;
        const key = receiptKey(record);
        const previous = this.unsaved.get(key)?.receipt ?? receipts.get(key);
        const presence = previous ? undefined : await presenceFor(record.paseoAgentId);
        if (this.stopped || (!presence && !previous)) continue;
        try { await this.poll(record, presence, previous); }
        catch { failures++; } // Never log upstream, filesystem or CLI error details.
      }
    };
    await Promise.all(Array.from({ length: Math.min(local.length, 4) }, work));
    if (failures) console.warn("Plug bridge could not complete " + failures + " agent polls.");
  }

  private async inventory(host: string) {
    try {
      const agents = await this.runtime.agents();
      if (this.stopped || !agents.size) return new Map<string, Presence>();
      // The CLI can reconnect to another daemon with the same agent IDs.
      // Reject that inventory before any poll can take a lease or claim work.
      if (await this.runtime.hostId() === host) return agents;
    } catch { /* Keep private CLI diagnostics out of the log. */ }
    console.warn("Plug bridge could not verify the local agent list. Skipping new claims.");
    return new Map<string, Presence>();
  }

  private async isCurrent(record: AgentRecord, verifyHost = false) {
    const current = await this.store.load(record.paseoAgentId);
    if (current === null || receiptKey(current) !== receiptKey(record) ||
        !active(current, await this.settings()) || this.stopped) {
      return false;
    }
    if (!verifyHost) return true;
    try { return await this.runtime.hostId() === record.runtimeHostId; }
    catch { return false; }
  }

  private async persist(record: AgentRecord, receipt: QueueReceipt) {
    const key = receiptKey(record);
    try {
      await this.store.saveReceipt(record, receipt);
      this.unsaved.delete(key);
    } catch {
      // Keep trying to confirm even if the disk is still full.
      this.unsaved.set(key, { receipt, agentId: record.paseoAgentId, expiresAtMs: record.expiresAtMs });
    }
  }

  private async poll(record: AgentRecord, presence?: Presence, previous?: QueueReceipt) {
    const { runtimeHostId: host, paseoAgentId: agent, tokenPrefix: prefix } = record;
    if (!host || !prefix) return;
    const url = record.plugServerUrl.replace(/\/+$/, "") + "/v1/spaces/" + record.spaceId +
      "/plugins/plug.subscriptions/bridge/poll";
    const request = async (receipt?: QueueReceipt) => {
      if (this.stopped) return undefined;
      const token = (await privateFile(this.store.tokenPath(agent))).trim();
      if (!token.startsWith(prefix + ".") || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
        throw new Error("Invalid agent credential.");
      }
      // Both discovery and recording a queue receipt can outlive the route.
      // Recheck it at dispatch, including the local host for confirmations.
      if (!(await this.isCurrent(record, receipt !== undefined))) return undefined;
      const result = await fetch(url, {
        method: "POST", signal: AbortSignal.timeout(5000), redirect: "error",
        headers: { "Content-Type": "application/json", "Plug-RPC": "1", Authorization: "Bearer " + token },
        body: JSON.stringify({
          sink: "agent", target: { provider: "paseo", host_id: host, runtime_agent_id: agent },
          session: receipt?.session ?? this.session, presence: presence ?? "offline", queued: receipt?.deliveryId,
        }),
      });
      if (!result.ok) throw new Error("Bridge poll failed.");
      return response.parse(await result.json()).delivery;
    };
    // An old session is valid only for its original queue confirmation.
    const confirm = async (receipt: QueueReceipt) => {
      const delivery = await request(receipt);
      if (delivery === undefined) return; // Deferred locally. Keep the receipt.
      if (delivery !== null) throw new Error("Unexpected delivery during bridge confirmation.");
      this.unsaved.delete(receiptKey(record));
      await this.store.clearReceipt(record, receipt.deliveryId);
    };
    if (previous) {
      // Storage can recover before the network. Make the receipt restart-safe
      // before the next confirmation attempt, without rewriting durable receipts.
      if (this.unsaved.has(receiptKey(record))) {
        if (!(await this.isCurrent(record, true))) return;
        await this.persist(record, previous);
      }
      return confirm(previous);
    }
    if (!presence) return;
    const n = await request();
    if (!n || n.space_id !== record.spaceId || this.stopped || !(await this.isCurrent(record))) return;
    await this.runtime.queue(host, agent, prompt(n), () => this.isCurrent(record));
    const receipt = { session: this.session, deliveryId: n.delivery_id };
    await this.persist(record, receipt);
    await confirm(receipt);
  }
}
