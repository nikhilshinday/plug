import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { runtimeId } from "./address";
import { principal } from "../shared/rpc";
import { serverUrl, spaceId, ulid } from "../shared/settings";

const recordSchema = principal.extend({
  paseoAgentId: runtimeId, runtimeHostId: runtimeId.optional(),
  awaitingBinding: z.string().min(1).optional(),
  tokenPrefix: z.string().min(1).nullable(),
  plugServerUrl: serverUrl, spaceId, provisionerTokenFile: z.string().min(1),
});
export type AgentRecord = z.infer<typeof recordSchema>;
const receiptSchema = z.strictObject({ session: z.uuid(), deliveryId: ulid });
export type QueueReceipt = z.infer<typeof receiptSchema>;

// Bind the receipt to this credential generation without persisting a key or
// token prefix in the receipt. Delivery IDs identify independent cleanup paths.
export function receiptKey(r: AgentRecord) {
  return hash(JSON.stringify([r.plugServerUrl, r.spaceId, r.runtimeHostId, r.paseoAgentId,
    r.agentNodeId, r.mintedAtMs, r.tokenPrefix]));
}

export function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export async function privateFile(path: string) {
  if (!isAbsolute(path)) throw new Error("Configure an absolute credential path.");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.()) {
      throw new Error("Credentials and state must be daemon-owned regular mode 0600 files.");
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function writePrivate(path: string, value: string) {
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, value, { flag: "wx", mode: 0o600, flush: true });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export class AgentStore {
  constructor(private readonly directory: string) {}

  tokenPath(id: string) { return join(this.directory, hash(id) + ".token"); }
  private statePath(id: string) { return join(this.directory, hash(id) + ".json"); }

  private async checkDirectory() {
    const stat = await lstat(this.directory);
    if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid?.()) {
      throw new Error("Plug broker state requires a daemon-owned mode 0700 directory.");
    }
  }

  async load(id: string): Promise<AgentRecord | null> {
    try {
      await this.checkDirectory();
      const record = recordSchema.parse(JSON.parse(await privateFile(this.statePath(id))));
      if (record.paseoAgentId !== id) throw new Error("Plug broker state identity mismatch.");
      return record;
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  async scan() {
    const records: AgentRecord[] = [];
    const receipts = new Map<string, QueueReceipt>();
    try {
      await this.checkDirectory();
      for (const file of await readdir(this.directory)) {
        const queued = /^([a-f0-9]{64})\.([0-9A-Z]{26})\.queued$/.exec(file);
        if (!queued && !/^[a-f0-9]{64}\.json$/.test(file)) continue;
        try {
          const path = join(this.directory, file);
          const data = JSON.parse(await privateFile(path));
          if (queued) {
            // Recover at most one receipt per binding per pass.
            const receipt = receiptSchema.parse(data);
            if (receipt.deliveryId === queued[2]) receipts.set(queued[1], receipt);
          } else {
            const record = recordSchema.parse(data);
            if (path === this.statePath(record.paseoAgentId)) records.push(record);
          }
        } catch {
          // A concurrent close or a corrupt file must not block other agents.
        }
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
    return { records, receipts };
  }

  private receiptPath(record: AgentRecord, deliveryId: string) {
    return join(this.directory, receiptKey(record) + "." + ulid.parse(deliveryId) + ".queued");
  }

  async saveReceipt(record: AgentRecord, receipt: QueueReceipt) {
    await this.checkDirectory();
    await writePrivate(this.receiptPath(record, receipt.deliveryId), JSON.stringify(receiptSchema.parse(receipt)));
  }

  async clearReceipt(record: AgentRecord, deliveryId: string) {
    await this.checkDirectory();
    await rm(this.receiptPath(record, deliveryId), { force: true });
  }

  async discardReceipts(record: AgentRecord) {
    await this.checkDirectory();
    const prefix = receiptKey(record) + ".";
    for (const file of await readdir(this.directory)) {
      if (file.startsWith(prefix) && file.endsWith(".queued")) {
        const id = ulid.safeParse(file.slice(prefix.length, -".queued".length));
        if (id.success) await this.clearReceipt(record, id.data);
      }
    }
  }

  // One outstanding lifecycle result per connection. Save only the sanitized
  // receipt, never the prompt, command payload or a credential.
  async lifecycleReceipt(route: string): Promise<unknown> {
    try {
      await this.checkDirectory();
      return JSON.parse(await privateFile(join(this.directory, hash(route) + ".completion")));
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  async setLifecycleReceipt(route: string, receipt: object | null) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.checkDirectory();
    const path = join(this.directory, hash(route) + ".completion");
    if (receipt) await writePrivate(path, JSON.stringify(receipt));
    else await rm(path, { force: true });
  }

  async save(record: AgentRecord) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.checkDirectory();
    await writePrivate(this.statePath(record.paseoAgentId), JSON.stringify(record));
  }

  async hasToken(record: AgentRecord) {
    try {
      const token = (await privateFile(this.tokenPath(record.paseoAgentId))).trim();
      return record.tokenPrefix !== null && token.startsWith(record.tokenPrefix + ".");
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  saveToken(id: string, token: string) { return writePrivate(this.tokenPath(id), token + "\n"); }
  removeToken(id: string) { return rm(this.tokenPath(id), { force: true }); }
  removeRecord(id: string) { return rm(this.statePath(id), { force: true }); }
}
