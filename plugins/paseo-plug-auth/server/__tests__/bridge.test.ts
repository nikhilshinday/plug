import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { settingsSchema } from "../../shared/settings";
import { Bridge } from "../bridge";
import type { Runtime } from "../localPaseo";
import { disposablePaseo } from "./paseoCli";
import { AgentStore, type AgentRecord } from "../state";

const notice = {
  delivery_id: "01J00000000000000000000004", space_id: "demo-space", rule_label: "Task activity",
  subscription_id: "my-rule", anchor: "proj-1", node_ids: ["task-2"],
  reply: { node_id: "thread-1", target: "thread" }, instruction: "Reply in Plug.",
  body: "sensitive extra fields", agent_id: "other",
};
async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "bridge-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const store = new AgentStore(root);
  const config = settingsSchema.parse({
    enabled: true, plugServerUrl: "https://example.invalid", spaceId: notice.space_id,
    provisionerTokenFile: join(root, "absent"), defaultHumanSponsorNodeId: "human-1",
  });
  const record: AgentRecord = {
    paseoAgentId: "exact", agentNodeId: "agent-1", runtimeHostId: "forge", phase: "active",
    delegatedBy: { kind: "human", nodeId: "human-1" }, projectId: null, role: "worker",
    mintedAtMs: Date.now(), expiresAtMs: Date.now() + 60000, tokenPrefix: "agent",
    plugServerUrl: config.plugServerUrl, spaceId: config.spaceId, provisionerTokenFile: config.provisionerTokenFile,
  };
  await store.save(record);
  await store.saveToken("exact", "agent.fixture");
  const sent: string[][] = [];
  const runtime: Runtime = {
    hostId: async () => "forge",
    agents: async () => new Map([["exact", "working"]]),
    queue: async (host, agent, message) => { sent.push([host, agent, message]); },
  };
  const bridge = new Bridge(store, async () => config, runtime);
  return { bridge, config, runtime, record, sent, store, root };
}

test("a dropped receipt retries only the receipt, always with the current agent credential", async t => {
  const { bridge, sent, store } = await setup(t);
  const calls: { url: string; agent: boolean; body: any }[] = [];
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const expected = calls.length < 2 ? "agent.fixture" : "agent.rotated";
    calls.push({ url, agent: new Headers(init.headers).get("authorization") === "Bearer " + expected,
      body: JSON.parse(init.body as string) });
    if (calls.length === 2) throw new Error("lost reply");
    return Response.json({ delivery: calls.length === 1 ? notice : null });
  });
  await bridge.tick();
  await store.saveToken("exact", "agent.rotated");
  await bridge.tick();
  assert.deepEqual(calls.map(c => c.body.queued), [undefined, notice.delivery_id, notice.delivery_id]);
  assert.ok(calls.every(c => c.agent && c.url === "https://example.invalid/v1/spaces/demo-space/plugins/plug.subscriptions/bridge/poll"));
  assert.deepEqual(calls[0].body.target, { provider: "paseo", host_id: "forge", runtime_agent_id: "exact" });
  assert.equal(calls[0].body.session, calls[2].body.session);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].slice(0, 2), ["forge", "exact"]);
  assert.match(sent[0][2], /Reference: task-2/);
  assert.match(sent[0][2], /Reply in Plug \(thread\): thread-1/);
  assert.doesNotMatch(sent[0][2], /sensitive|fixture|other/);
});

test("a restarted bridge confirms local acceptance even after the agent goes offline", async t => {
  const { bridge, config, runtime, root, sent } = await setup(t);
  const calls: { session: string; queued?: string }[] = [];
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(init.body as string));
    if (calls.length === 2) throw new Error("connection lost before receipt arrived");
    return Response.json({ delivery: calls.length === 1 ? notice : null });
  });
  await bridge.tick();
  const files = (await readdir(root)).filter(f => f.endsWith(".queued"));
  assert.equal(files.length, 1);
  const path = join(root, files[0]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    session: calls[0].session, deliveryId: notice.delivery_id,
  });
  const next = new Bridge(new AgentStore(root), async () => config, { ...runtime, agents: async () => new Map() });
  await next.tick();
  await next.tick();
  assert.deepEqual(calls.map(r => r.queued), [undefined, notice.delivery_id, notice.delivery_id]);
  assert.equal(calls[2].session, calls[0].session);
  assert.equal(sent.length, 1);
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("a failed agent listing permits only saved receipts from the verified host", async t => {
  const { bridge, runtime, config, store, record, sent } = await setup(t);
  const receipt = { session: randomUUID(), deliveryId: notice.delivery_id };
  await store.saveReceipt(record, receipt);
  // Other agents need a fresh inventory. Never use an old presence to claim work.
  for (const id of ["second", "third"]) {
    await store.save({ ...record, paseoAgentId: id, agentNodeId: "agent-" + id });
    await store.saveToken(id, "agent.fixture");
  }
  const reports: { queued?: string; session: string; presence: string; target: { runtime_agent_id: string } }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    reports.push(JSON.parse(init.body as string));
    return Response.json({ delivery: null });
  });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => { warnings.push(message); });
  const listing = t.mock.method(runtime, "agents", async () => { throw new Error("private CLI diagnostic"); });
  config.enabled = false;
  await bridge.tick();
  config.enabled = true;
  runtime.hostId = async () => "laptop";
  await bridge.tick();
  runtime.hostId = async () => { throw new Error("no host identity"); };
  await assert.rejects(bridge.tick(), /no host identity/);
  assert.equal(reports.length, 0);
  assert.equal((await store.scan()).receipts.size, 1);

  runtime.hostId = async () => "forge";
  await bridge.tick();
  assert.equal(listing.mock.callCount(), 1);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /private CLI diagnostic/);
  assert.deepEqual(reports.map(r => [r.target.runtime_agent_id, r.queued, r.session, r.presence]),
    [["exact", receipt.deliveryId, receipt.session, "offline"]]);
  assert.equal((await store.scan()).receipts.size, 0);
  assert.equal(sent.length, 0);
  listing.mock.restore();
  runtime.agents = async () => new Map([["second", "idle"]]);
  await bridge.tick();
  assert.deepEqual(reports.map(r => r.target.runtime_agent_id), ["exact", "second"]);
  assert.equal(reports[1].queued, undefined);
  assert.equal(reports[1].presence, "idle");
});

for (const change of ["changed", "unavailable"] as const) {
  test(`discard the shared inventory if the host is ${change} after listing`, async t => {
    const { bridge, runtime, record, store, sent } = await setup(t);
    const ids = ["exact", "second", "third", "fourth", "fifth"];
    for (const id of ids.slice(1)) {
      await store.save({ ...record, paseoAgentId: id, agentNodeId: "agent-" + id });
      await store.saveToken(id, "agent.fixture");
    }
    const listing = t.mock.method(runtime, "agents", async () =>
      new Map(ids.map(id => [id, "idle" as const])));
    let changed = true;
    const status = t.mock.method(runtime, "hostId", async () => {
      if (!changed || !listing.mock.callCount()) return "forge";
      if (change === "unavailable") throw new Error("private status diagnostic");
      return "laptop";
    });
    const warnings: string[] = [];
    t.mock.method(console, "warn", (message: string) => { warnings.push(message); });
    const polls: string[] = [];
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      polls.push(JSON.parse(init.body as string).target.runtime_agent_id);
      return Response.json({ delivery: null });
    });
    await bridge.tick();
    assert.deepEqual(polls, []);
    assert.equal(listing.mock.callCount(), 1);
    assert.equal(status.mock.callCount(), 2);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0], /private status diagnostic/);
    changed = false;
    await bridge.tick();
    assert.deepEqual(polls.sort(), [...ids].sort());
    assert.equal(listing.mock.callCount(), 2);
    assert.equal(status.mock.callCount(), 4);
    assert.equal(sent.length, 0);
  });
}

test("a replacement credential cannot report a previous credential's queue receipt", async t => {
  const { bridge, config, runtime, root, record, sent, store } = await setup(t);
  const reports: (string | undefined)[] = [];
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    reports.push(JSON.parse(init.body as string).queued);
    if (reports.length === 2) throw new Error("network error");
    return Response.json({ delivery: reports.length === 1 ? notice : null });
  });
  await bridge.tick();
  await store.save({ ...record, tokenPrefix: "replacement" });
  await store.saveToken("exact", "replacement.fixture");
  await new Bridge(new AgentStore(root), async () => config, runtime).tick();
  assert.deepEqual(reports, [undefined, notice.delivery_id, undefined]);
  assert.equal(sent.length, 1);
});

test("an ambiguous local send never creates a positive receipt", async t => {
  const { bridge, runtime, root } = await setup(t);
  runtime.queue = async () => { throw new Error("local CLI timeout"); };
  t.mock.method(console, "warn", () => {});
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({ delivery: notice }));
  await bridge.tick();
  assert.equal(request.mock.callCount(), 1);
  assert.ok(!(await readdir(root)).some(f => f.endsWith(".queued")));
});

test("local disk and network errors still allow receipt-only retry in memory", async t => {
  const { bridge, runtime, sent, store } = await setup(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(store, "saveReceipt", async () => { throw new Error("out of space"); });
  const attempts: (string | undefined)[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    attempts.push(JSON.parse(init.body as string).queued);
    if (attempts.length === 2) throw new Error("lost connection");
    return Response.json({ delivery: attempts.length === 1 ? notice : null });
  });
  await bridge.tick();
  const listing = t.mock.method(runtime, "agents");
  await bridge.tick();
  assert.equal(listing.mock.callCount(), 0);
  assert.deepEqual(attempts, [undefined, notice.delivery_id, notice.delivery_id]);
  assert.equal(sent.length, 1);
});

test("a recovered disk saves the original receipt before retrying confirmation and only once", async t => {
  const { bridge, config, store, sent, runtime, root } = await setup(t);
  const offline = t.mock.method(store, "saveReceipt", async () => { throw new Error("disk full"); });
  t.mock.method(console, "warn", () => {});
  const reports: { queued?: string; session: string }[] = [];
  const persistedAtConfirmation: number[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    reports.push(JSON.parse(init.body as string));
    if (reports.length === 1) return Response.json({ delivery: notice });
    persistedAtConfirmation.push((await store.scan()).receipts.size);
    if (reports.length < 5) throw new Error("network down");
    return Response.json({ delivery: null });
  });
  await bridge.tick();
  offline.mock.restore();
  const saved = t.mock.method(store, "saveReceipt");
  const listing = t.mock.method(runtime, "agents");
  await bridge.tick();
  await bridge.tick();
  assert.equal(saved.mock.callCount(), 1);
  const files = (await readdir(root)).filter(f => f.endsWith(".queued"));
  assert.equal(files.length, 1);
  const path = join(root, files[0]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    session: reports[0].session, deliveryId: notice.delivery_id,
  });
  await new Bridge(new AgentStore(root), async () => config, runtime).tick();
  assert.equal(listing.mock.callCount(), 0);
  assert.deepEqual(persistedAtConfirmation, [0, 1, 1, 1]);
  assert.deepEqual(reports.map(r => r.queued), [undefined, ...Array(4).fill(notice.delivery_id)]);
  assert.ok(reports.every(r => r.session === reports[0].session));
  assert.equal(sent.length, 1);
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("a temporarily unreadable binding does not discard the only copy of an acceptance", async t => {
  const { bridge, store, root, sent } = await setup(t);
  const disk = t.mock.method(store, "saveReceipt", async () => { throw new Error("disk full"); });
  t.mock.method(console, "warn", () => {});
  const reports: (string | undefined)[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    reports.push(JSON.parse(init.body as string).queued);
    if (reports.length === 2) throw new Error("network down");
    return Response.json({ delivery: reports.length === 1 ? notice : null });
  });
  await bridge.tick();
  disk.mock.restore();
  const binding = join(root, (await readdir(root)).find(f => f.endsWith(".json"))!);
  await chmod(binding, 0o400);
  await bridge.tick();
  assert.equal(reports.length, 2);
  await chmod(binding, 0o600);
  await bridge.tick();
  assert.deepEqual(reports, [undefined, notice.delivery_id, notice.delivery_id]);
  assert.equal(sent.length, 1);
  assert.equal((await store.scan()).receipts.size, 0);
});

test("a rotated binding cannot restore an earlier acceptance to disk or report it", async t => {
  const { bridge, store, runtime, record, sent } = await setup(t);
  const disk = t.mock.method(store, "saveReceipt", async () => { throw new Error("disk full"); });
  t.mock.method(console, "warn", () => {});
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({ delivery: notice }));
  await bridge.tick();
  disk.mock.restore();
  const save = t.mock.method(store, "saveReceipt");
  runtime.hostId = async () => {
    await store.save({ ...record, mintedAtMs: record.mintedAtMs + 1 });
    return "forge";
  };
  await bridge.tick();
  assert.equal(save.mock.callCount(), 0);
  assert.equal(request.mock.callCount(), 2);
  assert.equal(sent.length, 1);
});

test("do not poll disabled, legacy, foreign, stale, expired, unbound or misconfigured routes", async t => {
  const { bridge, config, record, store, runtime, sent } = await setup(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ delivery: notice }));
  config.enabled = false;
  await bridge.tick();
  config.enabled = true;
  for (const changes of [
    { phase: "revoking" as const }, { runtimeHostId: undefined }, { runtimeHostId: "laptop" },
    { expiresAtMs: 1 }, { spaceId: "another" }, { plugServerUrl: "https://elsewhere.invalid" },
  ]) {
    await store.save({ ...record, ...changes });
    await bridge.tick();
  }
  await store.save(record);
  runtime.agents = async () => new Map([["exact-suffix", "idle"]]);
  await bridge.tick();
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(sent.length, 0);
});

test("disabling the bridge or retiring a binding during discovery leaves new work unclaimed", async t => {
  const { bridge, config, runtime, record, store, sent } = await setup(t);
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({ delivery: notice }));
  const agents = runtime.agents;
  runtime.agents = async () => {
    config.enabled = false;
    return agents();
  };
  await bridge.tick();
  config.enabled = true;
  runtime.agents = async () => {
    await store.save({ ...record, phase: "revoking" });
    return agents();
  };
  await bridge.tick();
  assert.equal(request.mock.callCount(), 0);
  assert.equal(sent.length, 0);
  // Once the binding is active again, the pending delivery can still be claimed.
  await store.save(record);
  runtime.agents = agents;
  await bridge.tick();
  assert.equal(request.mock.callCount(), 2);
  assert.equal(sent.length, 1);
});

test("a close during poll or an incorrect space prevents a local enqueue", async t => {
  const { bridge, store, sent } = await setup(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 1) return Response.json({ delivery: { ...notice, space_id: "different" } });
    await store.removeRecord("exact");
    return Response.json({ delivery: notice });
  });
  await bridge.tick();
  await bridge.tick();
  assert.equal(calls, 2);
  assert.equal(sent.length, 0);
});

for (const change of ["disabled", "revoking", "rotated", "host changed", "stopped"] as const) {
  test(`final CLI listing blocks a stale route (${change})`, async t => {
    const host = await disposablePaseo(t);
    const cli = await host("forge", "exact");
    const { config, store, record, root } = await setup(t);
    const bridge = new Bridge(store, async () => config, cli.runtime);
    const stop = bridge.start();
    t.after(stop);
    t.mock.method(console, "warn", () => {});
    const reports: (string | undefined)[] = [];
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const { queued } = JSON.parse(init.body as string);
      reports.push(queued);
      return Response.json({ delivery: queued ? null : notice });
    });
    const list = cli.runtime.agents.bind(cli.runtime);
    let listings = 0;
    t.mock.method(cli.runtime, "agents", async () => {
      const inventory = await list();
      if (++listings === 2) {
        switch (change) {
          case "disabled": config.enabled = false; break;
          case "revoking": await store.save({ ...record, phase: "revoking" }); break;
          case "rotated": await store.save({ ...record, mintedAtMs: record.mintedAtMs + 1 }); break;
          case "host changed": t.mock.method(cli.runtime, "hostId", async () => "laptop"); break;
          case "stopped": await stop(); break;
        }
      }
      return inventory;
    });
    await bridge.tick();
    assert.equal(listings, 2);
    assert.deepEqual(await cli.sent(), []);
    assert.deepEqual(reports, [undefined]);
    assert.ok(!(await readdir(root)).some(f => f.endsWith(".queued")));
  });
}

test("the local CLI uses only the exact home and ID, queue mode and a private temporary prompt", async t => {
  const host = await disposablePaseo(t);
  const cli = await host("forge", "exact");
  const local = cli.runtime;
  const current = async () => true;
  for (const id of ["ex", "closed", "archive", "--option"]) await assert.rejects(local.queue("forge", id, "skip", current));
  await assert.rejects(local.queue("laptop", "exact", "skip", current));
  assert.deepEqual(await cli.sent(), []);
  await local.queue("forge", "exact", "a reference", current);
  assert.equal(await cli.message(), "a reference");
  await assert.rejects(readFile(await cli.promptFile()), { code: "ENOENT" });
  await cli.respond(JSON.stringify({ agentId: "exact", status: "sent", message: "sent without waiting" }));
  await local.queue("forge", "exact", "immediate", current);
  assert.deepEqual(await cli.sent(), ["exact", "exact"]);
});

test("zero exit without matching CLI acceptance leaves the handoff unconfirmed", async t => {
  const host = await disposablePaseo(t);
  const cli = await host("forge", "exact");
  const { config, store, root } = await setup(t);
  const bridge = new Bridge(store, async () => config, cli.runtime);
  const reports: (string | undefined)[] = [];
  const warnings: string[] = [];
  t.mock.method(console, "warn", (value: string) => { warnings.push(value); });
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { queued } = JSON.parse(init.body as string);
    reports.push(queued);
    return Response.json({ delivery: queued ? null : notice });
  });
  const replies = [
    "", "private diagnostic", "{}", '{"agentId":"exact","status":"error"}',
    '{"agentId":"exact-suffix","status":"queued"}',
    '{"agentId":"exact","status":"queued","activeTurnBehavior":"interrupt"}',
    '{"agentId":"exact","status":"queued","error":"private diagnostic"}',
  ];
  for (const reply of replies) {
    await cli.respond(reply);
    await bridge.tick();
    await assert.rejects(readFile(await cli.promptFile()), { code: "ENOENT" });
  }
  assert.deepEqual(reports, replies.map(() => undefined));
  assert.equal(warnings.length, replies.length);
  assert.ok(warnings.every(warning => !warning.includes("private diagnostic")));
  assert.ok(!(await readdir(root)).some(f => f.endsWith(".queued")));
});

for (const change of ["disabled", "stopped", "space", "server", "retiring", "rotated", "host changed", "host unavailable"] as const) {
  test(`a route change while recording acceptance defers the confirmation (${change})`, async t => {
    const { bridge, store, runtime, config, record, sent } = await setup(t);
    const stop = bridge.start();
    t.after(stop);
    let currentHost: string | Error = "forge";
    runtime.hostId = async () => {
      if (currentHost instanceof Error) throw currentHost;
      return currentHost;
    };
    const reports: { session: string; queued?: string }[] = [];
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const poll = JSON.parse(init.body as string);
      reports.push(poll);
      return Response.json({ delivery: poll.queued ? null : notice });
    });
    const save = store.saveReceipt.bind(store);
    t.mock.method(store, "saveReceipt", async (...args: Parameters<typeof save>) => {
      await save(...args);
      switch (change) {
        case "disabled": config.enabled = false; break;
        case "stopped": await stop(); break;
        case "space": config.spaceId = "other-space"; break;
        case "server": config.plugServerUrl = "https://other.invalid"; break;
        case "retiring": await store.save({ ...record, phase: "revoking" }); break;
        case "rotated": await store.save({ ...record, mintedAtMs: record.mintedAtMs + 1 }); break;
        case "host changed": currentHost = "laptop"; break;
        case "host unavailable": currentHost = new Error("daemon stopped"); break;
      }
    });
    await bridge.tick();
    assert.equal(sent.length, 1);
    assert.deepEqual(reports.map(r => r.queued), [undefined]);
    assert.equal((await store.scan()).receipts.size, 1);
    if (change === "retiring" || change === "rotated") return;

    config.enabled = true;
    config.spaceId = record.spaceId;
    config.plugServerUrl = record.plugServerUrl;
    currentHost = "forge";
    await new Bridge(store, async () => config, runtime).tick();
    assert.deepEqual(reports.map(r => r.queued), [undefined, notice.delivery_id]);
    assert.equal(reports[1].session, reports[0].session);
    assert.equal((await store.scan()).receipts.size, 0);
    assert.equal(sent.length, 1);
  });
}

test("a temporary space switch preserves an in-memory receipt after a disk failure", async t => {
  const { bridge, config, store, record, sent } = await setup(t);
  const reports: (string | undefined)[] = [];
  t.mock.method(store, "saveReceipt", async () => { throw new Error("out of space"); });
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { queued } = JSON.parse(init.body as string);
    reports.push(queued);
    if (reports.length === 2) throw new Error("lost connection");
    return Response.json({ delivery: reports.length === 1 ? notice : null });
  });
  await bridge.tick();
  config.spaceId = "other-space";
  await bridge.tick();
  config.spaceId = record.spaceId;
  await bridge.tick();
  assert.deepEqual(reports, [undefined, notice.delivery_id, notice.delivery_id]);
  assert.equal(sent.length, 1);
});

for (const [reason, response] of [
  ["a new delivery", { delivery: notice }],
  ["an error", { delivery: null, error: { message: "rejected" } }],
] as const) {
  test(`a confirmation response containing ${reason} cannot clear the original receipt`, async t => {
    const { bridge, store, sent } = await setup(t);
    const reports: (string | undefined)[] = [];
    t.mock.method(console, "warn", () => {});
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      reports.push(JSON.parse(init.body as string).queued);
      if (reports.length === 2) return Response.json(response);
      return Response.json({ delivery: reports.length === 1 ? notice : null });
    });
    await bridge.tick();
    assert.equal((await store.scan()).receipts.size, 1);
    await bridge.tick();
    assert.deepEqual(reports, [undefined, notice.delivery_id, notice.delivery_id]);
    assert.equal((await store.scan()).receipts.size, 0);
    assert.equal(sent.length, 1);
  });
}

for (const failure of ["host changed", "host unavailable"] as const) {
  test(`a ${failure} before recovering an unsaved receipt defers both persistence and confirmation`, async t => {
    const { bridge, store, runtime, record, sent } = await setup(t);
    let host: string | Error = "forge";
    runtime.hostId = async () => {
      if (host instanceof Error) throw host;
      return host;
    };
    const disk = t.mock.method(store, "saveReceipt", async () => { throw new Error("disk full"); });
    t.mock.method(console, "warn", () => {});
    const reports: (string | undefined)[] = [];
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      reports.push(JSON.parse(init.body as string).queued);
      if (reports.length === 2) throw new Error("network down");
      return Response.json({ delivery: reports.length === 1 ? notice : null });
    });
    await bridge.tick();
    disk.mock.restore();
    const save = t.mock.method(store, "saveReceipt");
    const load = store.load.bind(store);
    const switcher = t.mock.method(store, "load", async (...args: Parameters<typeof load>) => {
      host = failure === "host changed" ? "laptop" : new Error("daemon stopped");
      return load(...args);
    });
    await bridge.tick();
    switcher.mock.restore();
    assert.equal(save.mock.callCount(), 0);
    assert.deepEqual(reports, [undefined, notice.delivery_id]);
    host = "forge";
    await bridge.tick();
    assert.equal(save.mock.callCount(), 1);
    assert.deepEqual(reports, [undefined, notice.delivery_id, notice.delivery_id]);
    assert.equal((await store.scan()).receipts.size, 0);
    assert.equal(sent.length, 1);
    assert.equal(record.paseoAgentId, "exact");
  });
}

test("a deleted binding discards its in-memory receipt on the next tick", async t => {
  const { bridge, store, record, sent } = await setup(t);
  const disk = t.mock.method(store, "saveReceipt", async () => { throw new Error("disk full"); });
  t.mock.method(console, "warn", () => {});
  const reports: (string | undefined)[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    reports.push(JSON.parse(init.body as string).queued);
    if (reports.length === 2) throw new Error("network down");
    return Response.json({ delivery: reports.length === 1 ? notice : null });
  });
  await bridge.tick();
  disk.mock.restore();
  await store.removeRecord(record.paseoAgentId);
  await bridge.tick();
  // Even if the exact old record reappears later, the deleted binding's unsaved receipt is gone.
  await store.save(record);
  await bridge.tick();
  assert.deepEqual(reports, [undefined, notice.delivery_id, undefined]);
  assert.equal(sent.length, 1);
});
