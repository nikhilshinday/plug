import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { Cable, Fingerprint, KeyRound, Layers, ShieldAlert } from "lucide-react";
import {
  PlugClient,
  PlugError,
  base64url,
  decode64,
  hostLogout,
  hostMe,
  startHostOidc,
} from "../api/plugClient";
import type { Assertion, HostSession, PresenceTarget, Session } from "../api/types";
import { cn } from "../lib/utils";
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
import { Segmented } from "./ui/tabs";

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
const SSO_SIGNED_OUT_KEY = "plug.oidc.signed_out";
const SSO_SILENT_PREFIX = "plug.oidc.silent:";

function readStorage(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
  } catch {
    /* Storage may be unavailable in restricted contexts. */
  }
}

export function clearSsoState(scopeKey?: string) {
  writeStorage(SSO_SIGNED_OUT_KEY, null);
  if (scopeKey) writeStorage(SSO_SILENT_PREFIX + scopeKey, null);
}

export function markSsoSignedOut() {
  writeStorage(SSO_SIGNED_OUT_KEY, "1");
}

function consumeSsoQueryParams(): { authError: string | null; ssoChecked: boolean } {
  const url = new URL(window.location.href);
  const authError = url.searchParams.get("auth_error");
  const ssoChecked = url.searchParams.get("sso_checked") === "1";
  let mutated = false;
  if (authError !== null) {
    url.searchParams.delete("auth_error");
    mutated = true;
  }
  if (ssoChecked) {
    url.searchParams.delete("sso_checked");
    mutated = true;
  }
  if (mutated) history.replaceState(history.state, "", url);
  return { authError, ssoChecked };
}

function shouldAttemptSilentSso(scopeKey: string, authError: string | null, ssoChecked: boolean): boolean {
  if (authError !== null || ssoChecked) return false;
  if (readStorage(SSO_SIGNED_OUT_KEY) === "1") return false;
  if (readStorage(SSO_SILENT_PREFIX + scopeKey) === "1") return false;
  return true;
}

function isLoopbackOfflineError(err: unknown): boolean {
  return (
    LOOPBACK.includes(location.hostname) &&
    (err instanceof TypeError ||
      (err instanceof Error && err.name === "TimeoutError") ||
      (err instanceof PlugError &&
        err.code === "invalid_response" &&
        [200, 404].includes(err.status ?? 0)))
  );
}
/**
 * Why passkeys cannot work on this page, if they can't. WebAuthn requires a
 * secure context; plain http:// is only allowed for localhost.
 */
export function passkeyBlockedReason(
  env: { secure?: boolean; hostname: string; host: string } = {
    secure: typeof window === "undefined" ? true : window.isSecureContext,
    hostname: location.hostname,
    host: location.host,
  },
): string | null {
  if (env.secure !== false) return null;
  if (LOOPBACK.includes(env.hostname) || env.hostname.endsWith(".localhost")) return null;
  return (
    "Passkeys need HTTPS. This page is served over plain HTTP from " +
    env.host +
    ", so the browser blocks passkey signing here. Open Plug over https:// or on localhost."
  );
}

export async function getAssertion(
  client: PlugClient,
  credentialId: string,
  target: PresenceTarget,
): Promise<Assertion> {
  if (!navigator.credentials?.get)
    throw new Error("This browser needs a secure origin and passkey support.");
  const { challenge, challenge_bytes_b64u } = await client.challenge(
    credentialId,
    target,
  );
  if (
    challenge.space_id !== client.space ||
    challenge.credential_id !== credentialId ||
    ("target_digest" in target &&
      target.target_digest !== challenge.target_digest)
  )
    throw new Error("Server returned a challenge for another target.");
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: decode64(challenge_bytes_b64u),
      allowCredentials: [{ type: "public-key", id: decode64(credentialId) }],
      userVerification: "required",
      timeout: 60000,
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("Passkey request cancelled.");
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    challenge,
    client_data_json: base64url(response.clientDataJSON),
    authenticator_data: base64url(response.authenticatorData),
    signature: base64url(response.signature),
  };
}
export type StepRequest = {
  title: string;
  target: PresenceTarget;
  perform: (assertion?: Assertion) => Promise<unknown>;
  /** The exact outcome being authorized, e.g. "One-time XTRIM" or "Veto". */
  outcome?: string;
  /** Extra summary lines, e.g. the structured response or the note. */
  details?: [string, string][];
  /** Sealed digest of what is being decided. */
  digest?: string;
  destructive?: boolean;
};
export function PasskeyStepUp({
  client,
  request,
  close,
  done,
}: {
  client: PlugClient;
  request: StepRequest;
  close: () => void;
  done: () => void;
}) {
  const [id, setId] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const blocked = client.demo ? null : passkeyBlockedReason();
  const vote =
    "obligation_attest" in request.target ? request.target.obligation_attest : undefined;
  const digest =
    request.digest ??
    ("target_digest" in request.target ? request.target.target_digest : undefined);
  const outcome =
    request.outcome ?? (vote ? (vote.outcome === "approve" ? "Approve" : "Deny") : undefined);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent aria-describedby="stepup-desc">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy || blocked) return;
            setBusy(true);
            setError("");
            try {
              const assertion = client.demo
                ? undefined
                : await getAssertion(client, id.trim(), request.target);
              await request.perform(assertion);
              done();
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <DialogHeader>
            <span className="mb-1 inline-flex size-9 items-center justify-center rounded-lg bg-primary/12 text-primary">
              <Fingerprint className="size-5" />
            </span>
            <DialogTitle>{request.title}</DialogTitle>
            <DialogDescription id="stepup-desc">
              {client.demo
                ? "This action affects the local demo workspace."
                : "Your passkey signature is the confirmation. It is bound to exactly this outcome."}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="grid gap-3">
            {blocked && (
              <Callout tone="danger" icon={<ShieldAlert />} role="alert">
                <strong className="font-semibold">Passkey signing is unavailable here</strong>
                <span className="text-subtle-foreground">{blocked}</span>
              </Callout>
            )}
            {outcome && (
              <div
                className={cn(
                  "rounded-lg border px-3.5 py-3",
                  request.destructive || vote?.outcome === "veto"
                    ? "border-destructive/40 bg-destructive/8"
                    : "border-primary/40 bg-primary/8",
                )}
              >
                <div className="text-[11px] font-semibold tracking-[0.06em] text-muted-foreground uppercase">
                  You are signing
                </div>
                <div
                  data-testid="stepup-outcome"
                  className={cn(
                    "mt-0.5 text-[17px] leading-snug font-semibold tracking-[-0.01em]",
                    request.destructive || vote?.outcome === "veto"
                      ? "text-destructive"
                      : "text-foreground",
                  )}
                >
                  {outcome}
                </div>
                {request.details && request.details.length > 0 && (
                  <dl className="mt-2 grid gap-1 text-[13px]">
                    {request.details.map(([k, v]) => (
                      <div key={k} className="flex gap-2">
                        <dt className="shrink-0 text-muted-foreground">{k}</dt>
                        <dd className="min-w-0 break-words text-subtle-foreground">{v}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            )}
            <div className="grid gap-1 text-xs text-muted-foreground">
              {vote && (
                <span>
                  Epoch {vote.expected_epoch} · {vote.outcome}
                </span>
              )}
              {digest && (
                <>
                  <span>Sealed digest</span>
                  <code className="block rounded-md border border-border bg-input px-2.5 py-2 font-mono text-[11.5px] leading-relaxed break-all text-subtle-foreground">
                    {digest}
                  </code>
                </>
              )}
            </div>
            {!client.demo && (
              <Label>
                Credential ID
                <Input
                  required
                  value={id}
                  disabled={!!blocked || busy}
                  onChange={(e) => setId(e.target.value)}
                  placeholder="Registered base64url ID"
                  autoComplete="off"
                />
              </Label>
            )}
            {error && (
              <p role="alert" className="text-[13px] text-destructive">
                {error}
              </p>
            )}
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" size="touch" disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button
              type="submit"
              size="touch"
              variant={vote?.outcome === "veto" ? "destructive-outline" : request.destructive ? "destructive" : "default"}
              disabled={busy || !!blocked}
            >
              <Fingerprint />
              {busy
                ? "Verifying…"
                : client.demo
                  ? "Confirm preview"
                  : "Verify with passkey"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
type Props = {
  client: PlugClient;
  spaces?: string[];
  switchSpace?: (id: string) => void;
  openSpaces?: () => void;
  offline: () => void;
  children: (session: Session, logout: () => Promise<void>) => ReactNode;
};
export function AuthGate({
  client,
  offline,
  children,
  spaces,
  switchSpace,
  openSpaces,
}: Props) {
  const [session, setSession] = useState<Session | null>(null),
    [expired, setExpired] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [autoChecking, setAutoChecking] = useState(false),
    [tab, setTab] = useState<"passkey" | "token">("passkey"),
    [value, setValue] = useState("");
  const [oidc, setOidc] = useState<Session["oidc"]>();
  const [ssoError, setSsoError] = useState("");
  const blocked = client.demo ? null : passkeyBlockedReason();
  const scopeKey = "space:" + client.space;
  useLayoutEffect(() => {
    if (!session?.actor || session.authenticated === false) return;
    client.setUnauthorizedHandler(() => {
      setSession({});
      setExpired(true);
      setValue("");
      setError("");
    });
    return () => client.setUnauthorizedHandler(undefined);
  }, [client, session]);
  useEffect(() => {
    let active = true;
    client
      .me()
      .then((s) => {
        if (!active) return;
        setSession(s);
        setOidc(s.oidc);
        if (s.authenticated !== false && s.actor) {
          clearSsoState(scopeKey);
          return;
        }
        if (s.oidc?.enabled) {
          const { authError, ssoChecked } = consumeSsoQueryParams();
          if (authError !== null) {
            setSsoError(
              authError === "not_authorized"
                ? "Your account is not bound to a principal in this space. Ask a space admin to grant access."
                : "SSO sign-in failed. Please try again.",
            );
            return;
          }
          if (ssoChecked) {
            writeStorage(SSO_SILENT_PREFIX + scopeKey, "1");
            return;
          }
          if (shouldAttemptSilentSso(scopeKey, authError, ssoChecked)) {
            writeStorage(SSO_SILENT_PREFIX + scopeKey, "1");
            setAutoChecking(true);
            client.startOidc(s.oidc.login_url, { silent: true });
          }
        }
      })
      .catch((err) => {
        if (!active) return;
        if (!client.demo && isLoopbackOfflineError(err)) {
          offline();
          return;
        }
        setSession({});
        if (!(err instanceof PlugError && [401, 403].includes(err.status ?? 0)))
          setError(String(err));
      });
    return () => {
      active = false;
    };
  }, [client, offline, scopeKey]);
  const signout = async () => {
    markSsoSignedOut();
    try {
      await client.logout();
      setExpired(false);
      setValue("");
      setSession({});
    } catch (e) {
      if (!(e instanceof PlugError && e.status === 401)) setError(String(e));
    }
  };
  const ssoAlert = oidc?.enabled && ssoError
    ? <Callout tone="danger" role="alert">{ssoError}</Callout>
    : null;
  if (session && session.authenticated !== false && session.actor)
    return (
      <>
        {error && (
          <div role="alert" className="bg-destructive/10 px-4 py-2 text-[13px] text-destructive">
            {error}
          </div>
        )}
        {ssoAlert}
        {children(session, signout)}
      </>
    );
  if (!session || autoChecking)
    return (
      <div className="flex h-full items-center justify-center text-[13px] text-muted-foreground">
        {autoChecking && oidc?.enabled
          ? `Checking ${oidc.display_name} session…`
          : `Connecting to ${client.space}…`}
      </div>
    );
  const passkeyBlocked = tab === "passkey" && !!blocked;
  return (
    <main className="flex min-h-full items-center justify-center px-4 py-10">
      <section className="grid w-full max-w-sm gap-5">
        <div className="flex items-center justify-between gap-2 text-[15px] font-semibold">
          <span className="flex items-center gap-2">
            <span className="inline-flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <Cable className="size-4" />
            </span>
            Plug
          </span>
          {openSpaces && (
            <Button variant="ghost" size="sm" onClick={openSpaces}>
              <Layers className="size-3.5" />
              All spaces
            </Button>
          )}
        </div>
        <div className="grid gap-1">
          <h1 className="text-xl font-semibold tracking-[-0.015em]">Sign in to your space</h1>
          {expired && (
            <p role="status" className="text-[13px] text-muted-foreground">
              Your session expired — sign in again to continue
            </p>
          )}
          {!(spaces && spaces.length > 1 && switchSpace) && (
            <p className="text-[13px] text-muted-foreground">{client.space}</p>
          )}
        </div>
        {spaces && spaces.length > 1 && switchSpace && (
          <Label>
            Space
            <NativeSelect value={client.space} onChange={(e) => switchSpace(e.target.value)}>
              {spaces.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </NativeSelect>
          </Label>
        )}
        {client.demo ? (
          <Button size="touch" onClick={() => setSession(client.demo!.previewLogin())}>
            Enter demo workspace
          </Button>
        ) : (
          <>
            {oidc?.enabled && (
              <>
                {ssoAlert}
                <Button
                  size="touch"
                  onClick={() => {
                    clearSsoState(scopeKey);
                    client.startOidc(oidc.login_url);
                  }}
                >
                  Sign in with {oidc.display_name}
                </Button>
              </>
            )}
            <Segmented
              label="Sign-in method"
              className="w-full [&>button]:flex-1"
              value={tab}
              onValueChange={(t) => {
                setTab(t);
                setValue("");
                setError("");
              }}
              options={[
                { value: "passkey", label: "Passkey", icon: <Fingerprint /> },
                { value: "token", label: "Token / OIDC", icon: <KeyRound /> },
              ]}
            />
            {passkeyBlocked && (
              <Callout tone="warning" icon={<ShieldAlert />} role="note">
                <strong className="font-semibold">Passkeys are unavailable over HTTP</strong>
                <span className="text-subtle-foreground">
                  {blocked} You can still sign in with a token.
                </span>
              </Callout>
            )}
            <form
              className="grid gap-3"
              onSubmit={async (e) => {
                e.preventDefault();
                if (passkeyBlocked) return;
                setBusy(true);
                setError("");
                try {
                  const result =
                    tab === "passkey"
                      ? await client.verify(
                          await getAssertion(client, value.trim(), {
                            target_digest: "0".repeat(64),
                          }),
                        )
                      : await client.login(value.trim());
                  setValue("");
                  setSsoError("");
                  setSession(result.actor ? result : await client.me());
                } catch (err) {
                  setError(String(err));
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Label>
                {tab === "passkey" ? "Registered credential ID" : "API token or OIDC JWT"}
                <Input
                  type={tab === "token" ? "password" : "text"}
                  value={value}
                  disabled={passkeyBlocked}
                  onChange={(e) => setValue(e.target.value)}
                  required
                  autoComplete="off"
                />
              </Label>
              <Button type="submit" variant={oidc?.enabled ? "secondary" : "default"} size="touch" disabled={busy || passkeyBlocked}>
                {busy ? "Signing in…" : "Sign in"}
              </Button>
            </form>
            <Button
              variant="link"
              className="justify-self-start"
              onClick={async () => {
                try {
                  const s = await client.me();
                  setSession(s);
                  setError(s.actor ? "" : "Loopback access is unavailable for this space.");
                } catch (e) {
                  setError(String(e));
                }
              }}
            >
              Check loopback access
            </Button>
          </>
        )}
        {error && (
          <p role="alert" className="text-[13px] text-destructive">
            {error}
          </p>
        )}
      </section>
    </main>
  );
}

export function HostAuthGate({
  offline,
  fallbackToSpace,
  children,
}: {
  offline: () => void;
  fallbackToSpace: () => void;
  children: (session: HostSession, logout: () => Promise<void>) => ReactNode;
}) {
  const [session, setSession] = useState<HostSession | null>(null);
  const [autoChecking, setAutoChecking] = useState(false);
  const [ssoError, setSsoError] = useState("");
  const [error, setError] = useState("");
  const scopeKey = "host";

  useEffect(() => {
    let active = true;
    hostMe()
      .then((s) => {
        if (!active) return;
        setSession(s);
        if (s.authenticated) {
          clearSsoState(scopeKey);
          return;
        }
        if (s.oidc?.enabled) {
          const { authError, ssoChecked } = consumeSsoQueryParams();
          if (authError !== null) {
            setSsoError(
              authError === "not_authorized"
                ? "Your account is not authorized yet. Ask an administrator to grant access."
                : "SSO sign-in failed. Please try again.",
            );
            return;
          }
          if (ssoChecked) {
            writeStorage(SSO_SILENT_PREFIX + scopeKey, "1");
            return;
          }
          if (shouldAttemptSilentSso(scopeKey, authError, ssoChecked)) {
            writeStorage(SSO_SILENT_PREFIX + scopeKey, "1");
            setAutoChecking(true);
            startHostOidc(s.oidc.login_url, { silent: true });
          }
          return;
        }
        fallbackToSpace();
      })
      .catch((err) => {
        if (!active) return;
        if (isLoopbackOfflineError(err)) {
          offline();
          return;
        }
        if (err instanceof PlugError && err.status === 404) {
          fallbackToSpace();
          return;
        }
        setSession({ authenticated: false });
        setError(String(err));
      });
    return () => {
      active = false;
    };
  }, [offline, fallbackToSpace]);

  const signout = async () => {
    markSsoSignedOut();
    try {
      await hostLogout();
      setSession((prev) => ({ authenticated: false, oidc: prev?.oidc }));
    } catch (e) {
      if (!(e instanceof PlugError && e.status === 401)) setError(String(e));
    }
  };

  if (session?.authenticated) {
    return (
      <>
        {error && (
          <div role="alert" className="bg-destructive/10 px-4 py-2 text-[13px] text-destructive">
            {error}
          </div>
        )}
        {children(session, signout)}
      </>
    );
  }

  if (!session || autoChecking) {
    return (
      <div className="flex h-dvh items-center justify-center text-[13px] text-muted-foreground">
        {autoChecking && session?.oidc?.enabled
          ? `Checking ${session.oidc.display_name} session…`
          : "Connecting to Plug…"}
      </div>
    );
  }

  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <section className="grid w-full max-w-sm gap-5">
        <div className="flex items-center gap-2 text-[15px] font-semibold">
          <span className="inline-flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Cable className="size-4" />
          </span>
          Plug
        </div>
        <div className="grid gap-1">
          <h1 className="text-xl font-semibold tracking-[-0.015em]">Sign in to Plug</h1>
          <p className="text-[13px] text-muted-foreground">
            Sign in once to view, switch, and manage your spaces.
          </p>
        </div>
        {ssoError && (
          <Callout tone="danger" role="alert">
            {ssoError}
          </Callout>
        )}
        {session.oidc?.enabled && (
          <Button
            size="touch"
            onClick={() => {
              clearSsoState(scopeKey);
              startHostOidc(session.oidc!.enabled ? session.oidc!.login_url : "/v1/auth/oidc/start");
            }}
          >
            Sign in with {session.oidc.display_name}
          </Button>
        )}
        <Button variant="ghost" size="touch" onClick={fallbackToSpace}>
          Sign in to a specific space with Passkey or Token
        </Button>
        {error && (
          <p role="alert" className="text-[13px] text-destructive">
            {error}
          </p>
        )}
      </section>
    </main>
  );
}
