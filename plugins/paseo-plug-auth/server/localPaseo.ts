import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { runtimeId } from "./address";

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

  private async cli(args: string[]) {
    const { stdout } = await run("paseo", ["--home", this.home, ...args], {
      env: { HOME: process.env.HOME, PATH: process.env.PATH, PASEO_HOME: this.home },
      timeout: 5000, maxBuffer: 16 * 1024 * 1024,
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
