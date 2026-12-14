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
    await put("sent", "");
    await put("response", JSON.stringify({ agentId, status: "queued", activeTurnBehavior: "queue" }));
    return {
      runtime: new LocalPaseo(home),
      setHost,
      failListing: () => rm(join(home, "agents")),
      respond: (data: string) => put("response", data),
      sent: async () => (await get("sent")).split("\n").filter(Boolean),
      message: () => get("message"),
      promptFile: async () => (await get("path")).trim(),
    };
  };
}
