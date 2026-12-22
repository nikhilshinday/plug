import type {
  Assertion,
  BlobInfo,
  Challenge,
  CreateSpaceInput,
  CreateSpaceResult,
  DecisionExplanation,
  DemoTransport,
  Fields,
  HostSession,
  LiveStatus,
  PolicyGuide,
  PresenceTarget,
  RpcMethods,
  Session,
  SpaceBindingsResponse,
  SpaceSummary,
  SpaceTemplateSummary,
} from "./types";

export class PlugError extends Error {
  constructor(
    message: string,
    readonly code: string | number,
    readonly status?: number,
    readonly data?: unknown,
  ) {
    super(message);
  }
}
export function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export function base64url(bytes: ArrayBuffer | Uint8Array) {
  return btoa(
    Array.from(
      bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
      (n) => String.fromCharCode(n),
    ).join(""),
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
export function decode64(value: string) {
  return Uint8Array.from(
    atob(value.replaceAll("-", "+").replaceAll("_", "/")),
    (ch) => ch.charCodeAt(0),
  );
}
async function body(response: Response) {
  try {
    return await response.json();
  } catch {
    throw new PlugError(
      "Expected a JSON response from Plug (HTTP " + response.status + ")",
      "invalid_response",
      response.status,
    );
  }
}
export class PlugClient {
  readonly extensionChanges = new EventTarget();
  private nextId = 0;
  private onUnauthorized?: () => void;
  readonly base: string;
  constructor(
    readonly space: string,
    readonly demo?: DemoTransport,
  ) {
    if (!space || space === "." || space === "..")
      throw new Error("Choose a valid space.");
    this.base = "/v1/spaces/" + encodeURIComponent(space);
  }
  setUnauthorizedHandler(handler?: () => void) {
    this.onUnauthorized = handler;
  }
  private checkStatus(status: number, handler: (() => void) | undefined) {
    // A response from an earlier session must not expire the current one.
    if (status === 401 && handler && handler === this.onUnauthorized) {
      this.onUnauthorized = undefined;
      handler();
    }
  }
  private async request(url: string, init: RequestInit) {
    const handler = this.onUnauthorized;
    const response = await fetch(url, init);
    if (url !== this.base + "/auth/login/token" && url !== this.base + "/auth/webauthn/verify")
      this.checkStatus(response.status, handler);
    return response;
  }
  private async json<T>(
    url: string,
    payload?: object,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.request(url, {
      signal,
      method: payload === undefined ? "GET" : "POST",
      credentials: "same-origin",
      headers:
        payload === undefined
          ? {}
          : { "Content-Type": "application/json", "Plug-RPC": "1" },
      body: JSON.stringify(payload),
    });
    const data = await body(response);
    if (!response.ok && (data.error?.details?.unregistered_plugin || data.details?.unregistered_plugin))
      this.extensionChanges.dispatchEvent(new Event("change"));
    if (!response.ok)
      throw new PlugError(
        data.error?.message ?? data.message ?? response.statusText,
        data.error?.code ?? data.code ?? "http_error",
        response.status,
        data,
      );
    return data;
  }
  rpc<K extends string>(
    method: K,
    params: K extends keyof RpcMethods ? RpcMethods[K][0] : Fields,
    assertion?: Assertion,
  ): Promise<K extends keyof RpcMethods ? RpcMethods[K][1] : unknown>;
  async rpc(
    method: string,
    params: object,
    assertion?: Assertion,
  ): Promise<unknown> {
    if (this.demo) return this.demo.rpc(method, params as Fields);
    const id = ++this.nextId;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Plug-RPC": "1",
    };
    if (assertion)
      headers["X-Plug-WebAuthn"] = base64url(
        new TextEncoder().encode(JSON.stringify(assertion)),
      );
    const res = await this.request(this.base + "/rpc", {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const data = await body(res);
    if (data && data.jsonrpc === "2.0" && data.id === id && data.error)
      throw new PlugError(
        data.error.message,
        data.error.code,
        res.status,
        data.error.data,
      );
    if (
      !res.ok ||
      !data ||
      data.jsonrpc !== "2.0" ||
      data.id !== id ||
      !("result" in data)
    )
      throw new PlugError(
        "Invalid response to " + method,
        "invalid_response",
        res.status,
      );
    return data.result;
  }
  command(
    plugin_id: string,
    name: string,
    params: object,
    assertion?: Assertion,
    idempotencyKey = randomId(),
  ) {
    return this.rpc(
      "plugin.command",
      { plugin_id, name, params, idempotency_key: idempotencyKey },
      assertion,
    );
  }
  startOidc(loginUrl: string, opts?: { silent?: boolean; space?: string }) {
    window.location.assign(buildOidcStartUrl(loginUrl, opts));
  }
  me(): Promise<Session> {
    return this.demo
      ? Promise.resolve(this.demo.session())
      : this.json<Session>(
          this.base + "/auth/me",
          undefined,
          AbortSignal.timeout(6000),
        );
  }
  spaces(): Promise<{ spaces: SpaceSummary[]; can_create_spaces?: boolean }> {
    return this.demo
      ? Promise.resolve({ spaces: [{ space_id: this.space, is_admin: true }] })
      : this.json<{ spaces: SpaceSummary[]; can_create_spaces?: boolean }>("/v1/spaces");
  }
  bindings(): Promise<SpaceBindingsResponse> {
    if (this.demo) {
      return Promise.resolve({
        issuer: null,
        principal_types: [],
        principals: [],
        orphan_bindings: [],
      });
    }
    return this.json<SpaceBindingsResponse>(
      this.base + "/auth/bindings",
      undefined,
      AbortSignal.timeout(8000),
    );
  }
  login(token: string) {
    return this.json<Session>(this.base + "/auth/login/token", { token });
  }
  logout() {
    return this.demo
      ? Promise.resolve(this.demo.logout())
      : this.json(this.base + "/auth/logout", {});
  }
  challenge(credential_id: string, target: PresenceTarget) {
    return this.json<{ challenge: Challenge; challenge_bytes_b64u: string }>(
      this.base + "/auth/webauthn/challenge",
      { credential_id, ...target },
    );
  }
  verify(assertion: Assertion) {
    return this.json<Session & { verified: boolean }>(
      this.base + "/auth/webauthn/verify",
      { assertion, create_session: true },
    );
  }
  plugins() {
    return this.demo ? Promise.resolve({ plugins: ["plug.agents", "plug.subscriptions"] }) :
      this.json<{ plugins: string[] }>(this.base + "/plugins", undefined, AbortSignal.timeout(6000));
  }
  explainDecision(obligationId: string, refresh = false) {
    if (this.demo)
      return Promise.reject(
        new PlugError("Explain requires a live Plug server with an LLM endpoint.", "demo"),
      );
    return this.json<DecisionExplanation>(
      this.base + "/plugins/editorial.guard/explain/" + encodeURIComponent(obligationId),
      { refresh },
      AbortSignal.timeout(30000),
    );
  }
  policyGuide() {
    if (this.demo)
      return Promise.resolve<PolicyGuide>({
        space_id: this.space,
        mode: "disabled",
        fail_open: true,
        configured: false,
        rubrics: [],
        markdown: "",
      });
    return this.json<PolicyGuide>(
      this.base + "/plugins/editorial.guard/guide",
      undefined,
      AbortSignal.timeout(10000),
    );
  }
  attachFile(targetId: string, file: File, blob: BlobInfo, idempotencyKey?: string) {
    return this.command("std.artifacts", "artifact.attach", {
      target_id: targetId,
      kind: "file",
      summary: file.name,
      media_type: file.type || "application/octet-stream",
      blob_digest: blob.digest,
      size_bytes: blob.size_bytes,
    }, undefined, idempotencyKey);
  }
  async upload(blob: Blob, onProgress?: (percent: number) => void): Promise<BlobInfo> {
    if (this.demo) return this.demo.upload(blob);
    if (onProgress) {
      return new Promise((resolve, reject) => {
        const handler = this.onUnauthorized;
        const request = new XMLHttpRequest();
        request.open("POST", this.base + "/blobs");
        request.setRequestHeader("Content-Type", "application/octet-stream");
        request.setRequestHeader("Plug-RPC", "1");
        request.responseType = "json";
        request.upload.onprogress = event => {
          if (event.lengthComputable && event.total) onProgress(Math.floor(100 * event.loaded / event.total));
        };
        request.onload = () => {
          this.checkStatus(request.status, handler);
          if (request.status >= 200 && request.status < 300 && request.response?.digest)
            resolve(request.response as BlobInfo);
          else reject(new PlugError(request.response?.error?.message ?? "Upload failed", "blob_error", request.status));
        };
        request.onerror = request.onabort = () => reject(new Error("File upload interrupted"));
        request.send(blob);
      });
    }
    const res = await this.request(this.base + "/blobs", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/octet-stream", "Plug-RPC": "1" },
      body: blob,
    });
    const data = await body(res);
    if (!res.ok)
      throw new PlugError(
        data.error?.message ?? "Upload failed",
        "blob_error",
        res.status,
      );
    return data;
  }
  async download(digest: string) {
    if (this.demo) return this.demo.download(digest);
    const res = await this.request(
      this.base + "/blobs/" + encodeURIComponent(digest),
      { credentials: "same-origin" },
    );
    if (!res.ok)
      throw new PlugError(
        "Unable to download attachment",
        "blob_error",
        res.status,
      );
    return res.blob();
  }
  events(
    afterRev: number,
    commit: (rev: number) => void,
    status: (s: LiveStatus) => void,
  ) {
    if (this.demo) {
      status("Demo");
      return this.demo.subscribe(commit);
    }
    status("Connecting");
    let revision = afterRev;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    let stream: EventSource;
    const connect = () => {
      stream = new EventSource(this.base + "/events?after_rev=" + revision, {
        withCredentials: true,
      });
      const current = stream;
      const reconnect = () => {
        if (closed || current !== stream) return;
        current.close();
        clearTimeout(timer);
        status("Reconnecting");
        timer = setTimeout(connect, 1500);
      };
      current.onopen = () => {
        if (!closed && current === stream) status("Live");
      };
      current.addEventListener("commit", (event) => {
        if (closed || current !== stream) return;
        try {
          const entry = JSON.parse(event.data);
          if (!Number.isSafeInteger(entry.rev)) {
            reconnect();
            return;
          }
          if (entry.rev <= revision) return;
          revision = entry.rev;
          commit(revision);
        } catch {
          reconnect();
        }
      });
      current.onerror = reconnect;
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      stream.close();
    };
  }
}

export function buildOidcStartUrl(
  loginUrl: string,
  opts?: { silent?: boolean; space?: string; returnTo?: string },
): string {
  const returnTo = opts?.returnTo ?? (window.location.hash || "");
  let url = loginUrl + "?return_to=" + encodeURIComponent(returnTo);
  if (opts?.space) url += "&space=" + encodeURIComponent(opts.space);
  if (opts?.silent) url += "&prompt=none";
  return url;
}

export function startHostOidc(
  loginUrl: string,
  opts?: { silent?: boolean; space?: string; returnTo?: string },
) {
  window.location.assign(buildOidcStartUrl(loginUrl, opts));
}

async function hostJson<T>(
  url: string,
  payload?: object,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(url, {
    signal,
    method: payload === undefined ? "GET" : "POST",
    credentials: "same-origin",
    headers:
      payload === undefined
        ? {}
        : { "Content-Type": "application/json", "Plug-RPC": "1" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const data = await body(response);
  if (!response.ok) {
    throw new PlugError(
      data.error?.message ?? data.message ?? response.statusText,
      data.error?.code ?? data.code ?? "http_error",
      response.status,
      data,
    );
  }
  return data;
}

export function hostMe(): Promise<HostSession> {
  return hostJson<HostSession>("/v1/auth/me", undefined, AbortSignal.timeout(6000));
}

export function hostLogout(): Promise<{ ok: boolean }> {
  return hostJson<{ ok: boolean }>("/v1/auth/logout", {});
}

export function hostSpaces(): Promise<{ spaces: SpaceSummary[]; can_create_spaces?: boolean }> {
  return hostJson<{ spaces: SpaceSummary[]; can_create_spaces?: boolean }>(
    "/v1/spaces",
    undefined,
    AbortSignal.timeout(8000),
  );
}

export function hostSpaceTemplates(): Promise<{
  templates: SpaceTemplateSummary[];
  can_create_spaces?: boolean;
}> {
  return hostJson<{ templates: SpaceTemplateSummary[]; can_create_spaces?: boolean }>(
    "/v1/space-templates",
    undefined,
    AbortSignal.timeout(8000),
  );
}

export function hostCreateSpace(input: CreateSpaceInput): Promise<CreateSpaceResult> {
  return hostJson<CreateSpaceResult>("/v1/spaces", input, AbortSignal.timeout(15000));
}
