import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { runtimeId } from "./address";
import { modelId, providerId, workspaceId, type Settings } from "../shared/settings";
import type { Spawn, Catalog, Launch } from "./lifecycle";

const run = promisify(execFile);
const agent = z.object({ id: z.string(), status: z.string(), archivedAt: z.unknown().optional() });
const acceptance = z.object({
  agentId: runtimeId,
  status: z.enum(["queued", "sent"]),
  activeTurnBehavior: z.literal("queue").optional(),
  error: z.null().optional(),
});
export type Presence = "idle" | "working" | "starting";
export interface Runtime {
  hostId(): Promise<string>;
  agents(): Promise<Map<string, Presence>>;
  queue(host: string, agentId: string, message: string, stillCurrent: () => Promise<boolean>): Promise<void>;
}

// Hook clients have a limited lifetime. Background work always targets the
// daemon in this plugin's own home, without inherited host overrides or keys.
export class LocalPaseo implements Runtime {
  constructor(private readonly home: string) {}

  // Bind the open hook to a single in-process launch. Never take a principal,
  // role or graph address directly from labels supplied by the CLI.
  private launches = new Map<string, Launch>();

  takeLaunch(key: string | undefined, agent: string) {
    const entry = key && this.launches.get(key);
    if (!entry || entry.openedId) throw new Error("Unrecognized lifecycle launch.");
    entry.openedId = runtimeId.parse(agent);
    return entry;
  }

  isLaunching(id: string) {
    return [...this.launches.values()].some(entry => entry.openedId === id);
  }

  async discover(settings: Settings): Promise<Catalog> {
    const workspaces = z.array(z.object({
      workspaceId: z.string(), title: z.string().nullish(), name: z.string().nullish(),
    })).parse(JSON.parse(await this.cli(["workspace", "--json", "ls"])));
    const providers = z.array(z.object({ provider: z.string(), status: z.string(), enabled: z.string() }))
      .parse(JSON.parse(await this.cli(["provider", "ls", "--json"])));
    const available = providers.filter(p => p.status === "available" && p.enabled === "Enabled" &&
      settings.allowedProviders.includes(p.provider) && providerId.safeParse(p.provider).success);
    const allowed = await Promise.all(available.map(async p => {
      const rows = z.array(z.object({ id: z.string(), thinkingOptionIds: z.array(z.string()).default([]) }))
        .parse(JSON.parse(await this.cli(["provider", "models", p.provider, "--thinking", "--json"])));
      return { id: p.provider, models: rows.filter(m => modelId.safeParse(m.id).success &&
        settings.allowedModels.includes(m.id)).map(m => ({
          id: m.id, thinking_options: m.thinkingOptionIds.filter(id => runtimeId.safeParse(id).success), features: [],
        })) };
    }));
    return {
      providers: allowed.filter(p => p.models.length > 0),
      workspaces: workspaces.filter(w => workspaceId.safeParse(w.workspaceId).success &&
        settings.allowedWorkspaces.includes(w.workspaceId)).map(w => ({
          id: w.workspaceId,
          title: [w.title, w.name].find(name => name && !/[\\/]/.test(name)) || w.workspaceId,
        })),
    };
  }

  async createAgent(launch: Launch, current: () => Promise<boolean>) {
    const spec: Spawn = launch.spec;
    const key = randomUUID();
    this.launches.set(key, launch);
    try {
      if (!await current()) throw new Error("Host settings changed.");
      // The CLI resolves --workspace by exact ID. No server-supplied path,
      // environment, labels or mode is passed to a process.
      const output = await this.cli(["agent", "run", "--json", "--no-wait", "--workspace", workspaceId.parse(spec.workspace_id),
        "--provider", providerId.parse(spec.runtime_provider), "--model", modelId.parse(spec.model),
        "--title", spec.name, "--label", "plug.spawn=" + key,
        ...(spec.thinking_option_id ? ["--thinking", runtimeId.parse(spec.thinking_option_id)] : []),
        "--", spec.initial_prompt]);
      const result = z.object({ agentId: runtimeId, provider: z.literal(spec.runtime_provider),
        status: z.enum(["running", "created"]), error: z.null().optional() }).parse(JSON.parse(output));
      if (launch.openedId && result.agentId !== launch.openedId) throw new Error("Spawn identity mismatch.");
      return result.agentId;
    } finally {
      this.launches.delete(key);
    }
  }

  async inspectAgent(id: string) {
    const rows = z.array(agent.extend({ provider: z.string().optional(), workspaceId: z.string().nullish() }))
      .parse(JSON.parse(await this.cli(["--json", "ls"])));
    const match = rows.find(row => row.id === runtimeId.parse(id) && !row.archivedAt);
    if (!match?.provider || !match.workspaceId) throw new Error("Agent unavailable.");
    return match;
  }

  async conversation(id: string) {
    return this.cli(["logs", "--json", "--filter", "text", runtimeId.parse(id)]);
  }

  async cancelAgent(id: string) {
    const response = await this.cli(["agent", "stop", "--json", runtimeId.parse(id)]);
    z.object({ stoppedCount: z.literal(1), agentIds: z.tuple([z.literal(id)]), error: z.null().optional() })
      .parse(JSON.parse(response));
  }

  async archiveAgent(id: string) {
    const response = await this.cli(["agent", "archive", "--json", runtimeId.parse(id)]);
    z.object({ agentId: z.literal(id), status: z.literal("archived"), error: z.null().optional() }).parse(JSON.parse(response));
  }

  private async cli(args: string[]) {
    const { stdout } = await run("paseo", ["--home", this.home, ...args], {
      env: { HOME: process.env.HOME, PATH: process.env.PATH, PASEO_HOME: this.home },
      timeout: args[1] === "run" ? 60_000 : args[0] === "logs" ? 12_000 : 5000,
      maxBuffer: (args[0] === "logs" ? 64 : 16) * 1024 * 1024,
    });
    return stdout;
  }

  async hostId() {
    const status = JSON.parse(await this.cli(["daemon", "status", "--json"]));
    if (status.localDaemon !== "running" || status.connectedDaemon !== "reachable" ||
        resolve(status.home) !== resolve(this.home)) throw new Error("Local Paseo daemon unavailable.");
    return runtimeId.parse(status.serverId);
  }

  async agents() {
    const rows = z.array(agent).parse(JSON.parse(await this.cli(["--json", "ls"])));
    const active = new Map<string, Presence>();
    for (const row of rows) {
      if (row.archivedAt || !runtimeId.safeParse(row.id).success) continue;
      switch (row.status) {
        case "idle": active.set(row.id, "idle"); break;
        case "running": case "working": active.set(row.id, "working"); break;
        case "starting": case "initializing": active.set(row.id, "starting"); break;
      }
    }
    return active;
  }

  async queue(host: string, agentId: string, message: string, stillCurrent: () => Promise<boolean>) {
    runtimeId.parse(agentId);
    if (!(await this.agents()).has(agentId)) {
      throw new Error("Agent is no longer on the expected host.");
    }
    const dir = await mkdtemp(join(tmpdir(), "plug-wake-"));
    try {
      const path = join(dir, "reference");
      await writeFile(path, message, { mode: 0o600, flag: "wx" });
      // Discovery and file creation can outlive a host change, retirement or
      // plugin shutdown. A skipped send must never produce a queue receipt.
      if (await this.hostId() !== host || !(await stillCurrent())) {
        throw new Error("Plug delivery route changed before enqueue.");
      }
      const output = await this.cli(["send", "--no-wait", "--behavior", "queue", "--json", agentId, "--prompt-file", path]);
      // A zero exit alone cannot confirm the handoff. Never expose CLI diagnostics
      // or resend a message that might already be in the queue.
      try {
        const result = acceptance.safeParse(JSON.parse(output));
        if (result.success && result.data.agentId === agentId) return;
      } catch { /* An invalid JSON response is also indeterminate. */ }
      throw new Error("Paseo did not confirm acceptance for the expected agent.");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
