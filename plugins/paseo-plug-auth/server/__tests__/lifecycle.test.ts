import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { settingsSchema } from "../../shared/settings";
import { Bridge } from "../bridge";
import { LifecycleBridge } from "../lifecycle";
import { PlugBroker } from "../plugBroker";
import { disposablePaseo } from "./paseoCli";

test("management is opt-in and idle ticks share a cached advertisement", async t => {
  const root = await mkdtemp(join(tmpdir(), "lifecycle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = await (await disposablePaseo(t))("north", "other");
  const config = settingsSchema.parse({ enabled: true, defaultHumanSponsorNodeId: "person",
    provisionerTokenFile: join(root, "admin"), hostTokenFile: join(root, "host") });
  assert.deepEqual([config.allowSpawn, config.allowStop, config.allowArchive], [false, false, false]);
  const read = async () => config;
  const broker = new PlugBroker(join(root, "private"), read, () => cli.runtime.hostId());
  const bridge = new Bridge(broker.store, read, cli.runtime, new LifecycleBridge(cli.runtime, broker, read));
  const status = t.mock.method(cli.runtime, "hostId");
  const discover = t.mock.method(cli.runtime, "discover");
  const post = t.mock.method(globalThis, "fetch", async (url: string, req: RequestInit) => {
    assert.equal(new Headers(req.headers).get("authorization"), "Bearer host.fixture");
    if (url.endsWith("capabilities")) {
      assert.equal(JSON.parse(req.body as string).capabilities.supports_spawn, false);
      return Response.json({ registered: true });
    }
    throw new Error("No polling without eligible selections.");
  });
  await bridge.tick();
  assert.equal(status.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), 0);
  config.allowSpawn = true;
  await writeFile(config.hostTokenFile, "host.fixture", { mode: 0o600 });
  await bridge.tick();
  await bridge.tick();
  assert.equal(post.mock.callCount(), 2);
  assert.equal(discover.mock.callCount(), 1);
  assert.equal(status.mock.callCount(), 3);
  assert.equal(await cli.actions(), "");
});

test("strict local command checks reject unknown options, roles, models, workspaces and unmanaged runtimes", async t => {
  const root = await mkdtemp(join(tmpdir(), "lifecycle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = await (await disposablePaseo(t))("north", "unmanaged");
  const config = settingsSchema.parse({ enabled: true, defaultHumanSponsorNodeId: "person",
    provisionerTokenFile: join(root, "admin"), hostTokenFile: join(root, "host"),
    allowSpawn: true, allowStop: true, allowArchive: true, allowedWorkspaces: ["ws"], allowedProviders: ["codex"],
    allowedModels: ["astra"], allowedRoles: ["worker"] });
  await writeFile(config.hostTokenFile, "host.fixture", { mode: 0o600 });
  const read = async () => config;
  const broker = new PlugBroker(join(root, "private"), read, () => cli.runtime.hostId());
  const lifecycle = new LifecycleBridge(cli.runtime, broker, read);
  const session = randomUUID();
  const spec = { workspace_id: "ws", runtime_provider: "codex", model: "astra", thinking_option_id: "low",
    role: "worker", name: "Test", initial_prompt: "private prompt", project_id: null, features: [], metadata: {} };
  const tasks = [
    ...[{ cwd: "/home" }, { metadata: { cwd: "/home" } }, { features: ["unlisted"] }, { role: "coordinator" },
      { model: "hidden" }, { workspace_id: "unlisted" }, { runtime_provider: "other" }, { thinking_option_id: "extra" }]
      .map(extra => ({ kind: "spawn", spec: { ...spec, ...extra }, runtime_agent_id: null })),
    ...["stop", "archive"].map(kind => ({ kind, spec: null, runtime_agent_id: "unmanaged" })),
  ];
  const validate = t.mock.method(broker, "validateSpawn", async () => { throw new Error("invalid dispatch"); });
  let completed = 0;
  t.mock.method(globalThis, "fetch", async (url: string, req: RequestInit) => {
    const id = "01J00000000000000000000004-" + String(completed).padStart(20, "0");
    if (url.endsWith("capabilities")) return Response.json({ registered: true });
    if (url.endsWith("commands/poll")) return Response.json({ commands: [{ command_id: id, host_id: "north",
      agent_node_id: "requested", status: "claimed", requested_by: "user", created_at_ms: Date.now(), ...tasks[completed] }] });
    assert.ok(url.endsWith("/" + id + "/complete"));
    const completion = JSON.parse(req.body as string);
    assert.equal(completion.session, session);
    assert.equal(completion.result.status, "failed");
    assert.doesNotMatch(JSON.stringify(completion), /private prompt|\/home/);
    completed++;
    return Response.json({ command_id: id, status: "failed" });
  });
  for (const _ of tasks) await lifecycle.tick(config, "north", session, () => false);
  assert.equal(completed, tasks.length);
  assert.equal(validate.mock.callCount(), 0);
  assert.equal(await cli.actions(), "");
});
