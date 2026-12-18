import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Bot,
  Check,
  Copy,
  KeyRound,
  Link2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  User,
  UserCheck,
  UserX,
} from "lucide-react";
import { PlugClient, PlugError } from "../api/plugClient";
import type {
  Fields,
  SpaceBinding,
  SpaceBindingsResponse,
  SpacePrincipalEntry,
  SpacePrincipalType,
} from "../api/types";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Callout } from "./ui/callout";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { Input, Label, NativeSelect } from "./ui/input";

export function formatOidcActorId(raw: string, issuer?: string | null): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("oidc:")) return trimmed;
  if (issuer) return `oidc:${issuer}|${trimmed}`;
  return trimmed;
}

function bindingLabel(plugin: string): string {
  switch (plugin) {
    case "builtin.oidc":
      return "SSO (OIDC)";
    case "builtin.api_key":
      return "API key";
    case "builtin.webauthn_presence":
      return "Passkey";
    default:
      return plugin;
  }
}

function principalName(entry: SpacePrincipalEntry): string {
  const f = entry.node.fields;
  return (
    (typeof f.name === "string" && f.name.trim()) ||
    (typeof f.handle === "string" && f.handle.trim()) ||
    (typeof f.email === "string" && f.email.trim()) ||
    entry.node.id
  );
}

function schemaEnum(typeDef: SpacePrincipalType | undefined, fieldName: string): string[] {
  const prop = typeDef?.fields_schema?.properties?.[fieldName];
  if (!prop?.enum) return [];
  return prop.enum.filter((v): v is string => typeof v === "string");
}

function hasProp(typeDef: SpacePrincipalType | undefined, fieldName: string): boolean {
  return Boolean(typeDef?.fields_schema?.properties && fieldName in typeDef.fields_schema.properties);
}

export function SpaceAccess({
  client,
  currentSubject,
  onChanged,
}: {
  client: PlugClient;
  currentSubject?: string;
  onChanged?: () => void;
}) {
  const [data, setData] = useState<SpaceBindingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [forbidden, setForbidden] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [actionError, setActionError] = useState("");
  const [copied, setCopied] = useState("");

  // Add member modal state
  const [addOpen, setAddOpen] = useState(false);
  const [memberType, setMemberType] = useState("");
  const [memberName, setMemberName] = useState("");
  const [memberHandle, setMemberHandle] = useState("");
  const [memberEmail, setMemberEmail] = useState("");
  const [memberRole, setMemberRole] = useState("");
  const [memberOidc, setMemberOidc] = useState("");
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState("");

  // Bind OIDC modal state
  const [bindTarget, setBindTarget] = useState<SpacePrincipalEntry | null>(null);
  const [bindInput, setBindInput] = useState("");
  const [bindBusy, setBindBusy] = useState(false);
  const [bindError, setBindError] = useState("");

  // Revoke confirmation state
  const [revokeTarget, setRevokeTarget] = useState<{
    entry: SpacePrincipalEntry;
    binding: SpaceBinding;
  } | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    setForbidden(false);
    try {
      const next = await client.bindings();
      setData(next);
    } catch (err) {
      if (err instanceof PlugError && err.status === 403) {
        setForbidden(true);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const typeMap = useMemo(() => {
    const map = new Map<string, SpacePrincipalType>();
    for (const t of data?.principal_types ?? []) map.set(t.node_type, t);
    return map;
  }, [data]);

  const activeTypeDef = useMemo(() => {
    if (!data?.principal_types.length) return undefined;
    return (
      typeMap.get(memberType) ??
      typeMap.get("human") ??
      data.principal_types[0]
    );
  }, [data, memberType, typeMap]);

  const openAddModal = () => {
    const defaultType =
      data?.principal_types.find((t) => t.node_type === "human") ??
      data?.principal_types[0];
    setMemberType(defaultType?.node_type ?? "human");
    setMemberName("");
    setMemberHandle("");
    setMemberEmail("");
    const roles = schemaEnum(defaultType, "role");
    setMemberRole(roles.includes("member") ? "member" : roles[0] ?? "");
    setMemberOidc("");
    setAddError("");
    setAddOpen(true);
  };

  const handleTypeChange = (nextType: string) => {
    setMemberType(nextType);
    const def = typeMap.get(nextType);
    const roles = schemaEnum(def, "role");
    setMemberRole(roles.includes("member") ? "member" : roles[0] ?? "");
  };

  const submitAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeTypeDef || addBusy) return;
    setAddBusy(true);
    setAddError("");
    try {
      const fields: Fields = {};
      if (hasProp(activeTypeDef, "name")) fields.name = memberName.trim();
      if (hasProp(activeTypeDef, "handle")) {
        const rawHandle =
          memberHandle.trim() ||
          memberName
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, "-")
            .replace(/^-+|-+$/g, "");
        fields.handle = rawHandle;
      }
      if (hasProp(activeTypeDef, "email") && memberEmail.trim()) {
        fields.email = memberEmail.trim();
      }
      if (hasProp(activeTypeDef, "role") && memberRole) {
        fields.role = memberRole;
      }
      if (hasProp(activeTypeDef, "active")) {
        fields.active = true;
      }
      const commit = await client.rpc("tx.apply", {
        changeset: {
          ops: [
            {
              op: "create_node",
              node_type: activeTypeDef.node_type,
              fields,
            },
          ],
        },
      });
      const nodeId = commit.results?.[0]?.node_id;
      const actorId = formatOidcActorId(memberOidc, data?.issuer);
      if (nodeId && actorId) {
        await client.command("std.principals", "bind_credential", {
          inner_plugin_id: "builtin.oidc",
          actor_id: actorId,
          node_id: nodeId,
        });
      }
      setAddOpen(false);
      await load();
      onChanged?.();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddBusy(false);
    }
  };

  const submitBind = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bindTarget || bindBusy) return;
    const actorId = formatOidcActorId(bindInput, data?.issuer);
    if (!actorId) return;
    setBindBusy(true);
    setBindError("");
    try {
      await client.command("std.principals", "bind_credential", {
        inner_plugin_id: "builtin.oidc",
        actor_id: actorId,
        node_id: bindTarget.node.id,
      });
      setBindTarget(null);
      setBindInput("");
      await load();
      onChanged?.();
    } catch (err) {
      setBindError(err instanceof Error ? err.message : String(err));
    } finally {
      setBindBusy(false);
    }
  };

  const confirmRevoke = async () => {
    if (!revokeTarget || revokeBusy) return;
    setRevokeBusy(true);
    setActionError("");
    try {
      await client.command("std.principals", "revoke_credential", {
        inner_plugin_id: revokeTarget.binding.inner_plugin_id,
        actor_id: revokeTarget.binding.actor_id,
      });
      setRevokeTarget(null);
      await load();
      onChanged?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRevokeBusy(false);
    }
  };

  const toggleActive = async (entry: SpacePrincipalEntry) => {
    const nextActive = entry.node.fields.active !== true;
    setBusyId(entry.node.id);
    setActionError("");
    try {
      await client.rpc("tx.apply", {
        changeset: {
          ops: [
            {
              op: "patch_node",
              target: entry.node.id,
              fields: { active: nextActive },
            },
          ],
        },
      });
      await load();
      onChanged?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId("");
    }
  };

  const updateRole = async (entry: SpacePrincipalEntry, role: string) => {
    setBusyId(entry.node.id);
    setActionError("");
    try {
      await client.rpc("tx.apply", {
        changeset: {
          ops: [
            {
              op: "patch_node",
              target: entry.node.id,
              fields: { role },
            },
          ],
        },
      });
      await load();
      onChanged?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId("");
    }
  };

  const copyValue = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(value);
      window.setTimeout(() => setCopied((prev) => (prev === value ? "" : prev)), 1800);
    } catch {
      /* Clipboard unavailable */
    }
  };

  if (loading && !data) {
    return (
      <div className="py-8 text-center text-[13px] text-muted-foreground" role="status">
        Loading space members and bindings…
      </div>
    );
  }

  if (forbidden) {
    return (
      <Callout tone="warning" icon={<ShieldAlert />} role="alert">
        <strong className="font-semibold">Admin access required</strong>
        <span className="text-subtle-foreground">
          Only space administrators can view and manage principal bindings in {client.space}.
        </span>
      </Callout>
    );
  }

  if (error) {
    return (
      <div className="grid gap-3">
        <Callout tone="danger" role="alert">
          <strong className="font-semibold">Unable to load access settings</strong>
          <span className="text-subtle-foreground">{error}</span>
        </Callout>
        <div>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw />
            Retry
          </Button>
        </div>
      </div>
    );
  }

  const principals = data?.principals ?? [];
  const bindPreview = formatOidcActorId(bindInput, data?.issuer);
  const addBindPreview = formatOidcActorId(memberOidc, data?.issuer);

  return (
    <div className="grid min-w-0 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">
            Members &amp; SSO bindings · {client.space}
          </h2>
          {data?.issuer && (
            <p className="mt-0.5 truncate text-xs text-muted-foreground" title={data.issuer}>
              OIDC issuer: <span className="font-mono">{data.issuer}</span>
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            aria-label="Refresh members"
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw className={loading ? "animate-spin" : undefined} />
            Refresh
          </Button>
          {(data?.principal_types.length ?? 0) > 0 && (
            <Button size="sm" onClick={openAddModal}>
              <Plus />
              Add member
            </Button>
          )}
        </div>
      </div>

      {actionError && (
        <Callout tone="danger" role="alert">
          {actionError}
        </Callout>
      )}

      {principals.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-6 text-center text-[13px] text-muted-foreground">
          No principals in this space yet. Add a member to bind an SSO account.
        </div>
      ) : (
        <div className="grid min-w-0 gap-2.5">
          {principals.map((entry) => {
            const def = typeMap.get(entry.node.node_type);
            const roles = schemaEnum(def, "role");
            const activeField = hasProp(def, "active");
            const isActive = entry.node.fields.active !== false;
            const roleVal =
              typeof entry.node.fields.role === "string" ? entry.node.fields.role : "";
            const isSelf =
              !!currentSubject &&
              entry.bindings.some((b) => b.actor_id === currentSubject);
            const isAgent = entry.node.node_type === "agent";
            return (
              <div
                key={entry.node.id}
                className="grid min-w-0 gap-3 rounded-lg border border-border bg-card p-3.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                      {isAgent ? <Bot className="size-4" /> : <User className="size-4" />}
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13.5px] font-semibold text-foreground">
                          {principalName(entry)}
                        </span>
                        <Badge tone="neutral" size="sm">
                          {def?.display_name ?? entry.node.node_type}
                        </Badge>
                        {isSelf && (
                          <Badge tone="primary" size="sm">
                            You
                          </Badge>
                        )}
                        {activeField && !isActive && (
                          <Badge tone="warning" size="sm">
                            Disabled
                          </Badge>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                        {typeof entry.node.fields.handle === "string" && (
                          <span className="font-mono">@{entry.node.fields.handle}</span>
                        )}
                        {typeof entry.node.fields.email === "string" && (
                          <span className="break-all">{entry.node.fields.email}</span>
                        )}
                        <span className="font-mono text-[11px] opacity-75">
                          {entry.node.id}
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {roles.length > 0 && (
                      <NativeSelect
                        aria-label={`Role for ${principalName(entry)}`}
                        value={roleVal}
                        disabled={busyId === entry.node.id}
                        className="h-8 text-xs"
                        onChange={(e) => void updateRole(entry, e.target.value)}
                      >
                        {roles.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </NativeSelect>
                    )}
                    {activeField && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busyId === entry.node.id}
                        onClick={() => void toggleActive(entry)}
                      >
                        {isActive ? <UserX /> : <UserCheck />}
                        {isActive ? "Disable" : "Enable"}
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setBindTarget(entry);
                        setBindInput("");
                        setBindError("");
                      }}
                    >
                      <Link2 />
                      Bind SSO
                    </Button>
                  </div>
                </div>

                <div className="grid min-w-0 gap-1.5 border-t border-border/70 pt-2.5">
                  {entry.bindings.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      No credentials bound yet — this principal cannot sign in.
                    </p>
                  ) : (
                    entry.bindings.map((binding) => (
                      <div
                        key={binding.inner_plugin_id + ":" + binding.actor_id}
                        className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-2.5 py-1.5 text-xs"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
                          <Badge tone="outline" size="sm">
                            {bindingLabel(binding.inner_plugin_id)}
                          </Badge>
                          <span
                            className="min-w-0 flex-1 break-all font-mono text-[11.5px] text-foreground"
                            title={binding.actor_id}
                          >
                            {binding.actor_id}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Copy ${binding.actor_id}`}
                            onClick={() => void copyValue(binding.actor_id)}
                          >
                            {copied === binding.actor_id ? <Check /> : <Copy />}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-destructive hover:text-destructive"
                            onClick={() => setRevokeTarget({ entry, binding })}
                          >
                            <Trash2 />
                            Revoke
                          </Button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Add member dialog */}
      <Dialog open={addOpen} onOpenChange={(o) => !o && !addBusy && setAddOpen(false)}>
        <DialogContent aria-describedby="add-member-desc">
          <form className="flex min-h-0 flex-col" onSubmit={submitAddMember}>
            <DialogHeader>
              <DialogTitle>Add member to {client.space}</DialogTitle>
              <DialogDescription id="add-member-desc">
                Create a principal node in this space and optionally bind their SSO subject immediately.
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="grid gap-3">
              {(data?.principal_types.length ?? 0) > 1 && (
                <Label>
                  Principal type
                  <NativeSelect
                    value={activeTypeDef?.node_type ?? ""}
                    onChange={(e) => handleTypeChange(e.target.value)}
                  >
                    {data?.principal_types.map((t) => (
                      <option key={t.node_type} value={t.node_type}>
                        {t.display_name}
                      </option>
                    ))}
                  </NativeSelect>
                </Label>
              )}
              {hasProp(activeTypeDef, "name") && (
                <Label>
                  Name
                  <Input
                    value={memberName}
                    onChange={(e) => setMemberName(e.target.value)}
                    placeholder="Alex Rivera"
                    required
                  />
                </Label>
              )}
              {hasProp(activeTypeDef, "handle") && (
                <Label>
                  Handle
                  <Input
                    value={memberHandle}
                    onChange={(e) => setMemberHandle(e.target.value)}
                    placeholder="alex"
                  />
                </Label>
              )}
              {hasProp(activeTypeDef, "email") && (
                <Label>
                  Email
                  <Input
                    type="email"
                    value={memberEmail}
                    onChange={(e) => setMemberEmail(e.target.value)}
                    placeholder="alex@example.com"
                  />
                </Label>
              )}
              {schemaEnum(activeTypeDef, "role").length > 0 && (
                <Label>
                  Role
                  <NativeSelect
                    value={memberRole}
                    onChange={(e) => setMemberRole(e.target.value)}
                  >
                    {schemaEnum(activeTypeDef, "role").map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </NativeSelect>
                </Label>
              )}
              <Label>
                SSO subject ID (optional)
                <Input
                  value={memberOidc}
                  onChange={(e) => setMemberOidc(e.target.value)}
                  placeholder={data?.issuer ? "User subject UUID or full oidc:..." : "oidc:<issuer>|<sub>"}
                  autoComplete="off"
                />
              </Label>
              {addBindPreview && (
                <p className="break-all rounded-md bg-muted/50 px-2.5 py-2 font-mono text-[11.5px] text-subtle-foreground">
                  Will bind: {addBindPreview}
                </p>
              )}
              {addError && (
                <p role="alert" className="text-[13px] text-destructive">
                  {addError}
                </p>
              )}
            </DialogBody>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={addBusy}
                onClick={() => setAddOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={addBusy}>
                {addBusy ? "Adding…" : "Add member"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Bind SSO dialog */}
      <Dialog
        open={!!bindTarget}
        onOpenChange={(o) => !o && !bindBusy && setBindTarget(null)}
      >
        <DialogContent aria-describedby="bind-sso-desc">
          <form className="flex min-h-0 flex-col" onSubmit={submitBind}>
            <DialogHeader>
              <DialogTitle>
                Bind SSO identity to {bindTarget ? principalName(bindTarget) : ""}
              </DialogTitle>
              <DialogDescription id="bind-sso-desc">
                Paste the user&apos;s SSO subject ID (sub) or full{" "}
                <span className="font-mono">oidc:issuer|sub</span> identifier.
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="grid gap-3">
              <Label>
                OIDC subject
                <Input
                  value={bindInput}
                  onChange={(e) => setBindInput(e.target.value)}
                  placeholder={data?.issuer ? "e.g. 550e8400-e29b-41d4-a716-446655440000" : "oidc:<issuer>|<sub>"}
                  required
                  autoComplete="off"
                />
              </Label>
              {bindPreview && (
                <p className="break-all rounded-md bg-muted/50 px-2.5 py-2 font-mono text-[11.5px] text-subtle-foreground">
                  Binding target: {bindPreview}
                </p>
              )}
              {bindError && (
                <p role="alert" className="text-[13px] text-destructive">
                  {bindError}
                </p>
              )}
            </DialogBody>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={bindBusy}
                onClick={() => setBindTarget(null)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={bindBusy || !bindPreview}>
                {bindBusy ? "Binding…" : "Bind SSO identity"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Revoke confirmation dialog */}
      <Dialog
        open={!!revokeTarget}
        onOpenChange={(o) => !o && !revokeBusy && setRevokeTarget(null)}
      >
        <DialogContent aria-describedby="revoke-desc">
          <DialogHeader>
            <DialogTitle>Revoke credential binding?</DialogTitle>
            <DialogDescription id="revoke-desc">
              {revokeTarget
                ? `This removes ${bindingLabel(revokeTarget.binding.inner_plugin_id)} access for ${principalName(revokeTarget.entry)} in ${client.space} immediately.`
                : ""}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="grid gap-3">
            {revokeTarget && (
              <p className="break-all rounded-md bg-muted/50 px-2.5 py-2 font-mono text-[11.5px] text-foreground">
                {revokeTarget.binding.actor_id}
              </p>
            )}
            {revokeTarget &&
              currentSubject &&
              revokeTarget.binding.actor_id === currentSubject && (
                <Callout tone="warning" icon={<ShieldAlert />} role="alert">
                  <strong className="font-semibold">This is your active SSO binding</strong>
                  <span className="text-subtle-foreground">
                    Revoking it will immediately remove your access to {client.space}.
                  </span>
                </Callout>
              )}
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={revokeBusy}
              onClick={() => setRevokeTarget(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={revokeBusy}
              onClick={() => void confirmRevoke()}
            >
              {revokeBusy ? "Revoking…" : "Revoke access"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
