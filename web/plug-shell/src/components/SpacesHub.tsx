import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  Cable,
  Check,
  Copy,
  Layers,
  LogOut,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Sun,
  Upload,
} from "lucide-react";
import {
  PlugClient,
  hostCreateSpace,
  hostSpaceTemplates,
  hostSpaces,
} from "../api/plugClient";
import type {
  HostSession,
  Ontology,
  SpaceSummary,
  SpaceTemplateSummary,
} from "../api/types";
import { SpaceAccess } from "./SpaceAccess";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Callout } from "./ui/callout";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "./ui/card";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { Input, Label } from "./ui/input";
import { Segmented } from "./ui/tabs";
import { Textarea } from "./ui/textarea";

const SPACE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function claimString(session: HostSession, key: string): string {
  const value = session.claims?.[key];
  return typeof value === "string" ? value.trim() : "";
}

function defaultHandleFrom(session: HostSession): string {
  const preferred = claimString(session, "preferred_username");
  const email = claimString(session, "email");
  const name = claimString(session, "name");
  const raw = preferred || (email ? email.split("@")[0] : "") || name || "admin";
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function SpacesHub({
  session,
  onSelectSpace,
  onLogout,
}: {
  session: HostSession;
  onSelectSpace: (spaceId: string) => void;
  onLogout: () => Promise<void>;
}) {
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [canCreate, setCanCreate] = useState(Boolean(session.can_create_spaces));
  const [templates, setTemplates] = useState<SpaceTemplateSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [copied, setCopied] = useState(false);

  const [theme, setTheme] = useState<"light" | "dark">(() =>
    localStorage.getItem("plug.theme") === "light" ? "light" : "dark",
  );
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("plug.theme", theme);
  }, [theme]);

  // Create space modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [spaceId, setSpaceId] = useState("");
  const [sourceMode, setSourceMode] = useState<"template" | "custom">("template");
  const [selectedTemplate, setSelectedTemplate] = useState("workspace");
  const [customJson, setCustomJson] = useState("");
  const [creatorName, setCreatorName] = useState(
    () =>
      claimString(session, "name") ||
      claimString(session, "preferred_username") ||
      claimString(session, "email") ||
      "Admin",
  );
  const [creatorHandle, setCreatorHandle] = useState(() => defaultHandleFrom(session));
  const [creatorEmail, setCreatorEmail] = useState(() => claimString(session, "email"));
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState("");

  // Manage space access modal state
  const [manageSpaceId, setManageSpaceId] = useState<string | null>(null);
  const manageClient = useMemo(
    () => (manageSpaceId ? new PlugClient(manageSpaceId) : null),
    [manageSpaceId],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [spacesRes, templatesRes] = await Promise.all([
        hostSpaces(),
        hostSpaceTemplates().catch(() => ({ templates: [] as SpaceTemplateSummary[] })),
      ]);
      setSpaces(spacesRes.spaces ?? []);
      setCanCreate(Boolean(spacesRes.can_create_spaces ?? session.can_create_spaces));
      setTemplates(templatesRes.templates ?? []);
      if (
        templatesRes.templates?.length &&
        !templatesRes.templates.some((t) => t.id === selectedTemplate)
      ) {
        setSelectedTemplate(templatesRes.templates[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [session.can_create_spaces, selectedTemplate]);

  useEffect(() => {
    void load();
  }, [load]);

  const filteredSpaces = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return spaces;
    return spaces.filter(
      (s) =>
        s.space_id.toLowerCase().includes(q) ||
        (s.display_name ?? "").toLowerCase().includes(q) ||
        (s.principal_name ?? "").toLowerCase().includes(q),
    );
  }, [spaces, filter]);

  const displayName =
    claimString(session, "name") ||
    claimString(session, "preferred_username") ||
    claimString(session, "email") ||
    session.subject ||
    "Signed in";
  const displayEmail = claimString(session, "email");

  const copySubject = async () => {
    if (!session.subject) return;
    try {
      await navigator.clipboard.writeText(session.subject);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* Clipboard unavailable */
    }
  };

  const handleUploadOntology = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setCustomJson(text);
    setCreateError("");
  };

  const submitCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (createBusy) return;
    const id = spaceId.trim().toLowerCase();
    if (!SPACE_ID_PATTERN.test(id)) {
      setCreateError(
        "Space ID must start with a lowercase letter or digit and use only a-z, 0-9, '-' or '_'.",
      );
      return;
    }
    let ontology: Ontology | undefined;
    if (sourceMode === "custom") {
      try {
        ontology = JSON.parse(customJson) as Ontology;
      } catch {
        setCreateError("Custom ontology must be valid JSON.");
        return;
      }
    }
    setCreateBusy(true);
    setCreateError("");
    try {
      const created = await hostCreateSpace({
        space_id: id,
        ...(sourceMode === "template" ? { template: selectedTemplate } : { ontology }),
        creator_name: creatorName.trim() || undefined,
        creator_handle: creatorHandle.trim() || undefined,
        creator_email: creatorEmail.trim() || undefined,
      });
      setCreateOpen(false);
      setSpaceId("");
      setCustomJson("");
      await load();
      onSelectSpace(created.space.space_id);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreateBusy(false);
    }
  };

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="sticky top-0 z-10 border-b border-border bg-background/95 backdrop-blur">
        <div className="mx-auto flex h-14 w-full max-w-5xl items-center justify-between gap-3 px-4">
          <div className="flex min-w-0 items-center gap-2.5 text-[15px] font-semibold">
            <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <Cable className="size-4" />
            </span>
            <span className="truncate">Plug</span>
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <div className="hidden min-w-0 text-right sm:block">
              <div className="truncate text-[13px] font-medium leading-tight">{displayName}</div>
              {displayEmail && displayEmail !== displayName && (
                <div className="truncate text-[11px] text-muted-foreground">{displayEmail}</div>
              )}
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
              onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            >
              {theme === "dark" ? <Sun /> : <Moon />}
            </Button>
            <Button variant="outline" size="sm" onClick={() => void onLogout()}>
              <LogOut />
              Sign out
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="grid min-w-0 gap-1">
            <h1 className="text-2xl font-semibold tracking-[-0.02em]">Spaces</h1>
            <p className="text-[13.5px] text-muted-foreground">
              Choose a space to open, or create and manage access across spaces.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={loading}
              onClick={() => void load()}
            >
              <RefreshCw className={loading ? "animate-spin" : undefined} />
              Refresh
            </Button>
            {canCreate && (
              <Button
                size="sm"
                onClick={() => {
                  setCreateError("");
                  setCreateOpen(true);
                }}
              >
                <Plus />
                New space
              </Button>
            )}
          </div>
        </div>

        {spaces.length > 4 && (
          <div className="relative max-w-sm">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="Filter spaces"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter spaces…"
              className="pl-9"
            />
          </div>
        )}

        {error ? (
          <div className="grid gap-3">
            <Callout tone="danger" role="alert">
              <strong className="font-semibold">Unable to load spaces</strong>
              <span className="text-subtle-foreground">{error}</span>
            </Callout>
            <div>
              <Button variant="outline" size="sm" onClick={() => void load()}>
                <RefreshCw />
                Retry
              </Button>
            </div>
          </div>
        ) : loading && spaces.length === 0 ? (
          <div className="py-12 text-center text-[13px] text-muted-foreground" role="status">
            Loading your spaces…
          </div>
        ) : spaces.length === 0 ? (
          <Card>
            <CardHeader>
              <CardTitle>No spaces assigned yet</CardTitle>
              <CardDescription>
                {canCreate
                  ? "Create your first space to get started. Your SSO account will be bound as its initial administrator."
                  : "Ask a space administrator to bind your SSO identity to a principal in their space."}
              </CardDescription>
            </CardHeader>
            <CardContent className="grid gap-3">
              {session.subject && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="text-[11px] font-medium text-muted-foreground">
                      Your SSO subject ID
                    </div>
                    <div className="mt-0.5 break-all font-mono text-foreground">
                      {session.subject}
                    </div>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => void copySubject()}>
                    {copied ? <Check /> : <Copy />}
                    {copied ? "Copied" : "Copy ID"}
                  </Button>
                </div>
              )}
              {canCreate && (
                <div>
                  <Button
                    onClick={() => {
                      setCreateError("");
                      setCreateOpen(true);
                    }}
                  >
                    <Plus />
                    Create your first space
                  </Button>
                </div>
              )}
            </CardContent>
          </Card>
        ) : filteredSpaces.length === 0 ? (
          <div className="grid gap-3 rounded-lg border border-dashed border-border p-8 text-center">
            <p className="text-[13px] text-muted-foreground">
              No spaces match &ldquo;{filter}&rdquo;.
            </p>
            <div>
              <Button variant="outline" size="sm" onClick={() => setFilter("")}>
                Clear filter
              </Button>
            </div>
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {filteredSpaces.map((s) => (
              <Card key={s.space_id} className="flex min-w-0 flex-col">
                <CardHeader className="flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                        <Layers className="size-4" />
                      </span>
                      <div className="min-w-0">
                        <CardTitle className="truncate">
                          {s.display_name || s.space_id}
                        </CardTitle>
                        {s.display_name && (
                          <p className="truncate font-mono text-[11.5px] text-muted-foreground">
                            {s.space_id}
                          </p>
                        )}
                      </div>
                    </div>
                    {s.is_admin ? (
                      <Badge tone="primary" size="sm">
                        Admin
                      </Badge>
                    ) : s.principal_role ? (
                      <Badge tone="neutral" size="sm">
                        {s.principal_role}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    {s.head_rev !== undefined && <span>Rev {s.head_rev}</span>}
                    {s.ontology_rev !== undefined && <span>Ontology v{s.ontology_rev}</span>}
                    {s.principal_name && (
                      <span className="truncate">Signed in as {s.principal_name}</span>
                    )}
                  </div>
                </CardHeader>
                <CardFooter className="flex-wrap justify-between gap-2">
                  <Button
                    size="sm"
                    className="flex-1"
                    onClick={() => onSelectSpace(s.space_id)}
                  >
                    Open
                    <ArrowRight />
                  </Button>
                  {s.is_admin && (
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`Manage access for ${s.space_id}`}
                      onClick={() => setManageSpaceId(s.space_id)}
                    >
                      <Settings2 />
                      Access
                    </Button>
                  )}
                </CardFooter>
              </Card>
            ))}
          </div>
        )}

        {session.subject && spaces.length > 0 && (
          <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4 text-xs text-muted-foreground">
            <span className="min-w-0 break-all">
              SSO subject: <span className="font-mono text-foreground">{session.subject}</span>
            </span>
            <Button variant="ghost" size="sm" onClick={() => void copySubject()}>
              {copied ? <Check /> : <Copy />}
              {copied ? "Copied" : "Copy subject"}
            </Button>
          </div>
        )}
      </main>

      {/* Create Space Dialog */}
      <Dialog
        open={createOpen}
        onOpenChange={(o) => !o && !createBusy && setCreateOpen(false)}
      >
        <DialogContent className="max-w-lg" aria-describedby="create-space-desc">
          <form className="flex min-h-0 flex-col" onSubmit={submitCreate}>
            <DialogHeader>
              <DialogTitle>Create a new space</DialogTitle>
              <DialogDescription id="create-space-desc">
                Each space has its own isolated graph, ontology, and member permissions.
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="grid gap-4">
              <Label>
                Space ID
                <Input
                  value={spaceId}
                  onChange={(e) => setSpaceId(e.target.value)}
                  placeholder="e.g. acme-eng or product-ops"
                  required
                  autoComplete="off"
                />
                <span className="text-[11.5px] font-normal text-muted-foreground">
                  Lowercase letters, numbers, hyphens, or underscores. Used in space URLs.
                </span>
              </Label>

              <div className="grid gap-2">
                <span className="text-xs font-medium text-foreground">Ontology</span>
                <Segmented
                  label="Ontology source"
                  className="w-full [&>button]:flex-1"
                  value={sourceMode}
                  onValueChange={(v) => setSourceMode(v)}
                  options={[
                    { value: "template", label: "Starter template" },
                    { value: "custom", label: "Custom JSON" },
                  ]}
                />
              </div>

              {sourceMode === "template" ? (
                <div className="grid gap-2" role="radiogroup" aria-label="Starter ontology template">
                  {(templates.length > 0
                    ? templates
                    : [
                        {
                          id: "workspace",
                          name: "Workspace",
                          description:
                            "Projects, milestones, tasks, human decisions, comments, and principals.",
                          built_in: true,
                          node_types: ["project", "milestone", "task", "human", "agent"],
                        },
                        {
                          id: "minimal",
                          name: "Minimal Graph",
                          description:
                            "Principals, items, comments, and attachments — ready to extend.",
                          built_in: true,
                          node_types: ["item", "human", "agent"],
                        },
                      ]
                  ).map((tpl) => {
                    const active = selectedTemplate === tpl.id;
                    return (
                      <button
                        key={tpl.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => setSelectedTemplate(tpl.id)}
                        className={`grid gap-1 rounded-lg border p-3 text-left transition-colors ${
                          active
                            ? "border-primary bg-primary/5"
                            : "border-border hover:bg-accent/50"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[13px] font-semibold">{tpl.name}</span>
                          <Badge tone={tpl.built_in ? "neutral" : "info"} size="sm">
                            {tpl.built_in ? "Built-in" : "Template"}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">{tpl.description}</p>
                        {tpl.node_types.length > 0 && (
                          <p className="font-mono text-[11px] text-muted-foreground">
                            Types: {tpl.node_types.join(", ")}
                          </p>
                        )}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="grid gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-muted-foreground">
                      Paste a plug.ontology/2 JSON document or upload a file.
                    </span>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-accent">
                      <Upload className="size-3.5" />
                      Upload JSON
                      <input
                        type="file"
                        accept=".json,application/json"
                        className="sr-only"
                        onChange={(e) => void handleUploadOntology(e.target.files?.[0])}
                      />
                    </label>
                  </div>
                  <Textarea
                    aria-label="Custom ontology JSON"
                    rows={6}
                    value={customJson}
                    onChange={(e) => setCustomJson(e.target.value)}
                    placeholder='{"format": "plug.ontology/2", "version": 1, ...}'
                    className="font-mono text-xs"
                    required
                  />
                </div>
              )}

              {session.provider === "builtin.oidc" && (
                <div className="grid gap-2.5 rounded-lg border border-border/80 bg-muted/25 p-3">
                  <div className="text-xs font-medium text-foreground">
                    Initial admin principal (auto-bound to your SSO account)
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Label>
                      Name
                      <Input
                        value={creatorName}
                        onChange={(e) => setCreatorName(e.target.value)}
                        placeholder="Your name"
                      />
                    </Label>
                    <Label>
                      Handle
                      <Input
                        value={creatorHandle}
                        onChange={(e) => setCreatorHandle(e.target.value)}
                        placeholder="your-handle"
                      />
                    </Label>
                  </div>
                  <Label>
                    Email
                    <Input
                      type="email"
                      value={creatorEmail}
                      onChange={(e) => setCreatorEmail(e.target.value)}
                      placeholder="you@example.com"
                    />
                  </Label>
                </div>
              )}

              {createError && (
                <p role="alert" className="text-[13px] text-destructive">
                  {createError}
                </p>
              )}
            </DialogBody>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={createBusy}
                onClick={() => setCreateOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={createBusy}>
                {createBusy ? "Creating…" : "Create space"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Space Access Management Dialog */}
      <Dialog
        open={!!manageSpaceId}
        onOpenChange={(o) => !o && setManageSpaceId(null)}
      >
        <DialogContent className="max-w-2xl" aria-describedby="manage-access-desc">
          <DialogHeader>
            <DialogTitle>Manage space access</DialogTitle>
            <DialogDescription id="manage-access-desc">
              Add members and bind or revoke SSO identities for {manageSpaceId}.
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            {manageClient && (
              <SpaceAccess
                client={manageClient}
                currentSubject={session.subject}
                onChanged={() => void load()}
              />
            )}
          </DialogBody>
        </DialogContent>
      </Dialog>
    </div>
  );
}
