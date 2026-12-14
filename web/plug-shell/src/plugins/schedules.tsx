import { useRef, useState } from "react";
import { History, Plus, RefreshCw } from "lucide-react";
import { PlugError, randomId } from "../api/plugClient";
import { Avatar } from "../components/Avatar";
import { PrincipalPicker, principalOption } from "../components/PrincipalPicker";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { Input, Label, NativeSelect } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import { humanize, nameOf } from "../model";
import { useWork } from "../workspace";
import { usePluginQuery } from "./agents";

const plugin = "plug.schedules";
type Definition = {
  schedule_id: string;
  name: string;
  target_id: string;
  cron: string;
  timezone: string;
  prompt: string;
  paused: boolean;
  overlap_policy: "skip" | "queue";
  max_catchup_slots: number;
};
type Schedule = Definition & {
  next_run_at_ms: number;
  last_status: string | null;
  in_flight_delivery_id: string | null;
  queued_pending: boolean;
  can_manage: boolean;
};
type Run = {
  run_id: string;
  target_id: string;
  status: string;
  trigger: string;
  scheduled_for_ms: number;
  started_at_ms: number;
  finished_at_ms: number;
  delivery_id?: string;
  error?: string;
};
type Panel = { kind: "create" } | { kind: "edit" | "delete" | "run_once"; row: Schedule };
type Save = (action: string, params: Partial<Definition>) => void;

function time(ms: number, zone: string) {
  const date = new Date(ms);
  try {
    return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: zone });
  } catch {
    // Browser and server timezone databases can be different versions.
    return date.toISOString();
  }
}

function Outcome({ status }: { status: string }) {
  const failed = status === "failed" || status === "unavailable";
  return <Badge tone={failed ? "danger" : status === "delivered" ? "success" : "neutral"}>{humanize(status)}</Badge>;
}

function Recipient({ id }: { id: string }) {
  const { graph } = useWork();
  const node = graph.byId.get(id);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <Avatar node={node} fallback={id} decorative size="xs" />
      <span>{node ? nameOf(node) : id}</span>
    </span>
  );
}

function RunHistory({ row, tick }: { row: Schedule; tick: number }) {
  const result = usePluginQuery<{ runs: Run[] }>(
    plugin,
    "runs",
    { schedule_id: row.schedule_id, limit: 100 },
    true,
    tick,
  );
  if (result?.error) return <p role="alert">{result.error}</p>;
  if (!result?.data) return <p role="status">Loading run history…</p>;
  const runs = result.data.runs;
  if (!runs.length) return <p className="text-muted-foreground">No completed runs yet.</p>;
  return (
    <section aria-label="Run history" className="grid min-w-0 gap-1 border-t border-border pt-3">
      <p className="text-xs text-muted-foreground">
        Times in {row.timezone}. Delivered means the provider accepted the wake.
      </p>
      <ol className="divide-y divide-border">
        {runs.map((r) => (
          <li key={r.run_id} className="grid gap-1 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <Outcome status={r.status} />
              <span>{humanize(r.trigger)}</span>
              {r.target_id && r.target_id !== row.target_id && <Recipient id={r.target_id} />}
              <time dateTime={new Date(r.scheduled_for_ms).toISOString()}>
                {time(r.scheduled_for_ms, row.timezone)}
              </time>
            </div>
            {r.error && <p className="text-destructive">{r.error}</p>}
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">Run details</summary>
              <p>
                Started {time(r.started_at_ms, row.timezone)} · Finished {time(r.finished_at_ms, row.timezone)}
              </p>
              <p>Run ID {r.run_id}</p>
              {r.delivery_id && <p>Delivery ID {r.delivery_id}</p>}
            </details>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Editor({
  row,
  save,
  busy,
  close,
  error,
}: {
  row?: Schedule;
  save: Save;
  busy: boolean;
  close: () => void;
  error: string;
}) {
  const { graph } = useWork();
  const [target, setTarget] = useState(row?.target_id ?? "");
  const [id] = useState(() => row?.schedule_id ?? randomId());
  const [paused, setPaused] = useState(row?.paused ?? false);
  const options = graph.nodes
    .filter((n) =>
      graph.ontology.node_types[n.node_type]?.compose?.some(
        (t) => t.trait === "std.principal" && t.config?.authenticatable !== false,
      ),
    )
    .map(principalOption)
    .sort((a, b) => a.name.localeCompare(b.name));
  const labels = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of options) {
    if (labels.has(name)) duplicates.add(name);
    labels.add(name);
  }
  const validTarget = options.some((o) => o.id === target);
  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        if (!validTarget || busy) return;
        const data = new FormData(e.currentTarget);
        const field = (key: string) => String(data.get(key)).trim();
        save(row ? "update" : "create", {
          schedule_id: id,
          name: field("name"),
          target_id: target,
          prompt: field("prompt"),
          cron: field("cron"),
          timezone: field("timezone"),
          paused,
          overlap_policy: field("overlap") === "queue" ? "queue" : "skip",
          max_catchup_slots: Number(field("catchup")),
        });
      }}
    >
      <DialogHeader>
        <DialogTitle>{row ? "Edit schedule" : "Create schedule"}</DialogTitle>
        <DialogDescription>
          Plug sends the prompt to the selected principal through their configured provider.
        </DialogDescription>
      </DialogHeader>
      <DialogBody className="grid gap-3 text-sm [overflow-wrap:anywhere]">
        <Label>
          Name
          <Input name="name" required defaultValue={row?.name} placeholder="Morning review" />
        </Label>
        <div className="grid min-w-0 gap-1.5">
          <Label htmlFor="schedule-target">Target principal</Label>
          <PrincipalPicker
            id="schedule-target"
            label="Target principal"
            value={target}
            onChange={setTarget}
            options={options.map((o) => (duplicates.has(o.name) ? { ...o, label: o.name + " · " + o.id } : o))}
            empty="Choose a principal"
          />
          {target && validTarget && (
            <span className="text-xs text-muted-foreground">
              {nameOf(graph.byId.get(target))} · {target}
            </span>
          )}
          {row && target !== row.target_id && (
            <p className="text-warning">Future prompts will go to the new recipient.</p>
          )}
          {!options.length && <p>No principals are visible in this space.</p>}
        </div>
        <Label>
          Prompt
          <Textarea name="prompt" rows={3} required defaultValue={row?.prompt} />
        </Label>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <Label>
            Cron expression
            <Input name="cron" required defaultValue={row?.cron} placeholder="0 9 * * MON-FRI" />
          </Label>
          <Label>
            Time zone
            <Input name="timezone" required defaultValue={row?.timezone ?? "UTC"} placeholder="America/New_York" />
          </Label>
        </div>
        <p className="text-xs text-muted-foreground">
          Use minute, hour, day, month and weekday. The example runs at 9 am on weekdays.
        </p>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <Label>
            On overlap
            <NativeSelect name="overlap" defaultValue={row?.overlap_policy ?? "skip"}>
              <option value="skip">Skip this run</option>
              <option value="queue">Queue one run</option>
            </NativeSelect>
          </Label>
          <Label>
            Catch-up limit
            <Input name="catchup" type="number" min={0} max={16} required defaultValue={row?.max_catchup_slots ?? 1} />
          </Label>
        </div>
        <p className="text-xs text-muted-foreground">
          After downtime, run up to this many missed slots. Set to 0 to skip them.
        </p>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={paused} onChange={(e) => setPaused(e.target.checked)} />
          Paused
        </label>
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={close}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || !validTarget}>
          {busy ? "Saving…" : row ? "Save changes" : "Create schedule"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function Schedules() {
  const { client, graph, headRev } = useWork();
  const [version, refresh] = useState(0);
  const tick = (headRev ?? 0) + version;
  const list = usePluginQuery<{ schedules: Schedule[] }>(plugin, "list", {}, true, tick);
  const [panel, open] = useState<Panel>();
  const [history, setHistory] = useState("");
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const change = (value?: Panel) => {
    setError("");
    open(value);
  };
  const close = () => {
    if (!lock.current) change();
  };
  async function save(action: string, params: Partial<Definition>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await client.command(plugin, "schedule." + action, params);
      open(undefined);
      if (action === "run_once") setHistory(params.schedule_id!);
      refresh((v) => v + 1);
    } catch (e) {
      if (e instanceof PlugError && (e.status === 404 || (e.data as { code?: string })?.code === "not_found"))
        client.extensionChanges.dispatchEvent(new Event("change"));
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const all = list?.data?.schedules;
  const rows = all
    ?.filter((s) =>
      [s.name, s.cron, s.timezone, s.target_id, nameOf(graph.byId.get(s.target_id))].some((field) =>
        field.toLowerCase().includes(filter.trim().toLowerCase()),
      ),
    )
    .sort((a, b) => Number(a.paused) - Number(b.paused) || a.next_run_at_ms - b.next_run_at_ms);
  return (
    <section
      aria-label="Schedules"
      className="mx-auto grid max-w-5xl min-w-0 gap-4 p-3 text-sm [overflow-wrap:anywhere] desk:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Input
          aria-label="Find schedules"
          type="search"
          placeholder="Find schedules or recipients"
          className="max-w-sm"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="icon-touch"
            aria-label="Refresh schedules"
            disabled={busy}
            onClick={() => refresh((v) => v + 1)}
          >
            <RefreshCw />
          </Button>
          <Button size="touch" onClick={() => change({ kind: "create" })} disabled={busy}>
            <Plus />
            Create schedule
          </Button>
        </div>
      </div>
      {list?.error ? (
        <p role="alert">Couldn’t load schedules. {list.error}</p>
      ) : !rows ? (
        <p role="status">Loading schedules…</p>
      ) : !all?.length ? (
        <p>No schedules yet. Create one to send a recurring prompt.</p>
      ) : !rows.length ? (
        <p>
          No matches.{" "}
          <Button variant="link" onClick={() => setFilter("")}>
            Clear filters
          </Button>
        </p>
      ) : (
        <ul className="grid min-w-0 gap-3">
          {rows.map((row) => {
            const id = row.schedule_id;
            const expanded = history === id;
            return (
              <li key={id} className="grid min-w-0 gap-3 rounded-lg border border-border bg-card p-3 desk:p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-semibold">{row.name}</h2>
                  <Badge tone={row.paused ? "neutral" : "success"}>{row.paused ? "Paused" : "Active"}</Badge>
                  <Recipient id={row.target_id} />
                </div>
                <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <dt className="text-xs text-muted-foreground">Cron · time zone</dt>
                    <dd>
                      <code>{row.cron}</code> · {row.timezone}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Next run</dt>
                    <dd>{row.paused ? "On hold" : time(row.next_run_at_ms, row.timezone)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">On overlap</dt>
                    <dd>{row.overlap_policy === "queue" ? "Queue one" : "Skip"}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Last result</dt>
                    <dd>{row.last_status ? <Outcome status={row.last_status} /> : "No runs yet"}</dd>
                  </div>
                </dl>
                {row.in_flight_delivery_id && (
                  <p role="status">Delivery pending{row.queued_pending && " · One more run queued"}</p>
                )}
                <details>
                  <summary className="cursor-pointer text-subtle-foreground">Prompt and references</summary>
                  <p className="my-2 whitespace-pre-wrap">{row.prompt}</p>
                  <p className="text-xs text-muted-foreground">
                    Schedule ID {id} · Principal ID {row.target_id}
                  </p>
                </details>
                <div className="flex flex-wrap gap-1.5 max-desk:[&>button]:min-h-11">
                  <Button variant="outline" aria-expanded={expanded} onClick={() => setHistory(expanded ? "" : id)}>
                    <History />
                    Run history
                  </Button>
                  {row.can_manage && (
                    <>
                      <Button variant="outline" disabled={busy} onClick={() => change({ kind: "edit", row })}>
                        Edit
                      </Button>
                      <Button
                        variant="outline"
                        disabled={busy}
                        onClick={() => save(row.paused ? "resume" : "pause", { schedule_id: id })}
                      >
                        {row.paused ? "Resume" : "Pause"}
                      </Button>
                      <Button variant="secondary" disabled={busy} onClick={() => change({ kind: "run_once", row })}>
                        Run once
                      </Button>
                      <Button
                        className="text-destructive"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => change({ kind: "delete", row })}
                      >
                        Delete
                      </Button>
                    </>
                  )}
                </div>
                {expanded && <RunHistory row={row} tick={tick} />}
              </li>
            );
          })}
        </ul>
      )}
      {error && !panel && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {panel && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v) close();
          }}
        >
          <DialogContent hideClose={busy}>
            {panel.kind === "create" || panel.kind === "edit" ? (
              <Editor row={panel.kind === "edit" ? panel.row : undefined} {...{ save, close, error, busy }} />
            ) : (
              <>
                <DialogHeader>
                  <DialogTitle>{panel.kind === "delete" ? "Delete schedule?" : "Run once?"}</DialogTitle>
                  <DialogDescription>
                    {panel.kind === "delete"
                      ? "This permanently removes the schedule and its run history. Already sent wakes cannot be recalled."
                      : "Request one wake now. The overlap policy applies and the recurring schedule stays unchanged."}
                  </DialogDescription>
                </DialogHeader>
                <DialogBody className="grid gap-2 text-sm [overflow-wrap:anywhere]">
                  <strong>{panel.row.name}</strong>
                  <Recipient id={panel.row.target_id} />
                  <span className="text-xs text-muted-foreground">{panel.row.target_id}</span>
                  <p className="whitespace-pre-wrap">{panel.row.prompt}</p>
                  {error && (
                    <p role="alert" className="text-destructive">
                      {error}
                    </p>
                  )}
                </DialogBody>
                <DialogFooter>
                  <Button variant="outline" disabled={busy} onClick={close}>
                    Cancel
                  </Button>
                  <Button
                    variant={panel.kind === "delete" ? "destructive" : "default"}
                    disabled={busy}
                    onClick={() => save(panel.kind, { schedule_id: panel.row.schedule_id })}
                  >
                    {panel.kind === "delete" ? "Delete schedule" : "Send wake"}
                  </Button>
                </DialogFooter>
              </>
            )}
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}

export default function SchedulesView() {
  const { client, session, plugins } = useWork();
  return plugins.includes(plugin) ? <Schedules key={JSON.stringify([client.space, session.actor?.id])} /> : null;
}
