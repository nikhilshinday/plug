import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { LocalPaseo } from "../localPaseo";

// These tests exercise the real CLI adapter. Never fall back to a user's Paseo.
export async function disposablePaseo(t: TestContext) {
  const bin = await mkdtemp(join(tmpdir(), "bridge-cli-"));
  const path = process.env.PATH;
  t.after(async () => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    await rm(bin, { force: true, recursive: true });
  });
  await writeFile(join(bin, "paseo"), `#!/bin/sh
set -eu
test "$1" = --home && test "$2" = "$PASEO_HOME" || exit 1
shift 2
case "$1" in
  daemon) test "$*" = "daemon status --json"; /bin/cat "$PASEO_HOME/status" ;;
  --json) test "$*" = "--json ls"; /bin/cat "$PASEO_HOME/agents" ;;
  logs) test "$*" = "logs --json --filter text made"; /bin/cat "$PASEO_HOME/history" ;;
  workspace) test "$*" = "workspace --json ls"; /bin/cat "$PASEO_HOME/workspaces" ;;
  provider)
    case "$*" in
      "provider ls --json") /bin/cat "$PASEO_HOME/providers" ;;
      "provider models codex --thinking --json") /bin/cat "$PASEO_HOME/models" ;;
      *) exit 1 ;;
    esac ;;
  agent)
    printf '%s\\n' "$@" >> "$PASEO_HOME/actions"
    case "$2" in
      run)
        # Tests can pause at the SDK open hook before returning a runtime ID.
        while test -f "$PASEO_HOME/opening"; do /bin/sleep 0.02; done
        if test -f "$PASEO_HOME/fail-launch"; then exit 1; fi
        test "$3" = --json && test "$4" = --no-wait && test "$5" = --workspace && test "$6" = ws
        test "$7" = --provider && test "$8" = codex && test "$9" = --model
        printf '%s' '[{"id":"made","status":"running","provider":"codex/astra","workspaceId":"ws"}]' > "$PASEO_HOME/agents"
        printf '%s' '{"agentId":"made","status":"running","provider":"codex"}' ;;
      stop) test "$*" = "agent stop --json made"; printf '%s' '{"agentIds":["made"],"stoppedCount":1}' ;;
      archive) test "$*" = "agent archive --json made"; printf '%s' '{"agentId":"made","status":"archived"}' ;;
      *) exit 1 ;;
    esac ;;
  send)
    test "$#" = 8
    test "$*" = "send --no-wait --behavior queue --json $6 --prompt-file $8"
    test "$(/usr/bin/stat -c %a "$8")" = 600
    /bin/cat "$8" > "$PASEO_HOME/message"
    printf '%s\\n' "$8" > "$PASEO_HOME/path"
    printf '%s\\n' "$6" >> "$PASEO_HOME/sent"
    /bin/cat "$PASEO_HOME/response" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  process.env.PATH = bin;
  return async (serverId: string, agentId: string) => {
    const home = await mkdtemp(join(bin, "home-"));
    const put = (file: string, data: string) => writeFile(join(home, file), data);
    const get = (file: string) => readFile(join(home, file), "utf8");
    const setHost = (id: string) => put("status", JSON.stringify({
      serverId: id, localDaemon: "running", connectedDaemon: "reachable", home,
    }));
    await setHost(serverId);
    await put("agents", JSON.stringify([{ id: agentId, status: "running" }, { id: "closed", status: "closed" },
      { id: "archive", status: "idle", archivedAt: "now" }]));
    await put("actions", "");
    await put("workspaces", JSON.stringify([{workspaceId:"ws", name:"Studio", cwd:"/private"}, {workspaceId:"unlisted"}]));
    await put("providers", JSON.stringify([{provider:"codex", status:"available", enabled:"Enabled"},
      {provider:"other", status:"available", enabled:"Enabled"}, {provider:"disabled", status:"unavailable", enabled:"Disabled"}]));
    await put("models", JSON.stringify([{id:"astra", thinkingOptionIds:["high","low"]}, {id:"hidden"}]));
    await put("sent", "");
    await put("response", JSON.stringify({ agentId, status: "queued", activeTurnBehavior: "queue" }));
    return {
      home, runtime: new LocalPaseo(home),
      waitForOpen: () => put("opening", ""),
      failLaunch: () => put("fail-launch", ""),
      finishOpen: () => rm(join(home, "opening"), { force: true }),
      setHost,
      actions: () => get("actions"),
      failListing: () => rm(join(home, "agents")),
      respond: (data: string) => put("response", data),
      sent: async () => (await get("sent")).split("\n").filter(Boolean),
      message: () => get("message"),
      promptFile: async () => (await get("path")).trim(),
    };
  };
}
