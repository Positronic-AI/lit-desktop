export interface ServerConfig {
  url: string;
  name: string;
}

export interface Agent {
  id: string;
  name: string;
  backend: string;
  model: string;
  status: string;
  heartbeat_enabled?: boolean;
  effort?: string | null;
  /** Bound credential id — used to pick which pool tuple shows the checkmark. */
  credentials_id?: string | null;
}

export interface Channel {
  id: string;
  name: string;
  unreadCount: number;
  /** Absolute filesystem path for folder-backed channels. */
  folderPath?: string;
  /** The channel this one nests under (the webapp's ↳ children). */
  parentChannelId?: string;
  lastMessage?: {
    id: string;
    timestamp: string;
    from: string;
  };
}

export interface Reaction {
  emoji: string;
  reactor: string;
  timestamp?: string;
}

export interface ChannelMessage {
  id: string;
  file: string;
  timestamp: string;
  direction: "in" | "out";
  from: string;
  content: string;
  role: "user" | "assistant" | "system";
  read: boolean;
  metadata?: Record<string, unknown>;
  file_path?: string;
  reactions?: Reaction[];
  pinned?: boolean;
}

export interface UsageQuota {
  name: string;
  used: number; // 0.0 - 1.0
  resets_at?: string | null;
}

export interface UsageReport {
  provider: string;
  available: boolean;
  error?: string | null;
  quotas: UsageQuota[];
  fetched_at: string;
}

export interface BackendModel {
  name: string;
  display_name: string;
}

export type ThrottleState = "disabled" | "enabled" | "safe" | "stopped";

// ---- Native HTTP (packaged app) ----
// The packaged webview serves the UI from the tauri:// custom scheme, and
// Linux WebKitGTK refuses cross-origin https fetches from custom-scheme pages
// ("Load failed") — remote servers are unreachable via window.fetch. Route all
// API traffic through the Rust host's HTTP client instead (immune to webview
// scheme/CORS rules). Dev (vite origin) and plain browsers keep window.fetch.
const nativeFetchP: Promise<typeof globalThis.fetch> =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
    ? import("@tauri-apps/plugin-http")
        .then((m) => m.fetch as typeof globalThis.fetch)
        .catch(() => globalThis.fetch.bind(globalThis))
    : Promise.resolve(globalThis.fetch.bind(globalThis));

// Set when the webview's own fetch cannot reach a backend the native client
// can (Lais's Mac, 2026-09-30: WebKit kept refusing 127.0.0.1:5000 for the
// whole page session once it had been refused while the backend was starting;
// a page reload did not clear it, only a new app process did). With it on,
// local HTTP and WebSockets take the same native route remote servers use.
let forceNativeLocal = false;
export function setForceNativeLocal(on: boolean): void { forceNativeLocal = on; }
export function isForceNativeLocal(): boolean { return forceNativeLocal; }

function useNativeSocket(full: string): boolean {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return false;
  return !full.startsWith("ws://127.0.0.1") || forceNativeLocal;
}

export async function hostFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  // Local backend stays on the webview's fetch (proven path; the plugin's URL
  // scope used to reject explicit ports like 127.0.0.1:5000) unless the
  // startup probe found that fetch stuck — see setForceNativeLocal.
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("http://127.0.0.1") && !forceNativeLocal) return globalThis.fetch(input, init);
  return (await nativeFetchP)(input, init);
}

// ---- Native WebSocket (packaged app, remote servers) ----
// Same webview limitation as fetch (see hostFetch): wss to remote hosts from
// the tauri:// scheme can't be trusted. This is a DOM-WebSocket-compatible
// shim over tauri-plugin-websocket, used only under Tauri for non-local URLs —
// the local ws:// path stays on the webview's WebSocket, which is proven.
class NativeWebSocketShim {
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  readyState = 0; // CONNECTING
  private inner: { send(d: string): Promise<unknown>; disconnect(): Promise<unknown> } | null = null;
  private closedLocally = false;

  constructor(url: string) {
    import("@tauri-apps/plugin-websocket")
      .then((m) => m.default.connect(url))
      .then((ws) => {
        if (this.closedLocally) { ws.disconnect().catch(() => {}); return; }
        this.inner = ws;
        this.readyState = 1; // OPEN
        ws.addListener((msg: { type?: string; data?: unknown }) => {
          // disconnect() is asynchronous: frames already in flight still
          // arrive after close(). A closed shim delivers nothing.
          if (this.closedLocally) return;
          if (msg.type === "Text" && typeof msg.data === "string") {
            this.onmessage?.({ data: msg.data });
          } else if (msg.type === "Close" || msg.type == null) {
            // Server closed (the plugin emits a Close frame / null at stream end)
            if (this.readyState !== 3) {
              this.readyState = 3;
              if (!this.closedLocally) this.onclose?.({});
            }
          }
        });
        this.onopen?.({});
      })
      .catch((e) => {
        this.readyState = 3;
        this.onerror?.(e);
        if (!this.closedLocally) this.onclose?.({});
      });
  }

  send(data: string): void { this.inner?.send(data).catch(() => {}); }

  close(): void {
    this.closedLocally = true;
    this.readyState = 3;
    const inner = this.inner;
    this.inner = null;
    inner?.disconnect().catch(() => {});
    // DOM fires close asynchronously after close(); consumers already guard
    // on channel/dispose state, so mirroring that is safe.
    setTimeout(() => this.onclose?.({}), 0);
  }
}

// ---- Connections (servers) ----
// A Connection makes a host's addresses reachable (see docs/plans/address-model.md).
// "Connection" always means a server connection — frontier-model credentials are
// "credentials", a different noun. The list is personal chrome: stored locally,
// never on any server. The Local connection is always present and needs no auth.

export interface Connection {
  id: string;
  name: string;      // "Local", "JovAI (jupiter)"
  url: string;       // http://127.0.0.1:5000, https://app.jov.ai
  auth: "none" | "keycloak";
  authUrl?: string;  // https://auth.lit.ai (until servers expose auth discovery)
  realm?: string;    // JOV-AI
  // Tokens from the device-flow sign-in. Access tokens live ~5 minutes on our
  // realms — apiFetch refreshes proactively; the refresh token rides the
  // Keycloak SSO session (days), so one sign-in lasts as long as the session.
  token?: string;
  refreshToken?: string;
  tokenExpiresAt?: number; // unix seconds
  /** Host affinity: this computer is linked to that server as hands for its
   *  channels (`lit link` under the hood: key, tunnel, mounts, always-on). */
  linked?: { name: string; home: string; at: string };
}

// ---- Scope ----
// The address-model unit of context: which host, which team. Every API call is
// scoped; omitting the argument uses the app-active scope (today's flip model).
// A chat tab holds its own Scope and passes it explicitly — that's how two tabs
// stand in two places at once (docs/plans/address-model.md).

export interface Scope {
  connection: Connection;
  team: string;
}

export function activeScope(): Scope {
  return { connection: getActiveConnection(), team: activeTeam };
}

const LOCAL_CONNECTION: Connection = {
  id: "local",
  name: "Local",
  // 127.0.0.1, not "localhost": on Windows localhost can resolve to IPv6 ::1
  // first, but the backend binds IPv4 127.0.0.1 only — so localhost fails to
  // connect there. 127.0.0.1 hits the exact bind address on every platform.
  url: "http://127.0.0.1:5000",
  auth: "none",
};

const CONNECTIONS_KEY = "lit-connections";
const ACTIVE_CONNECTION_KEY = "lit-active-connection";

function loadConnections(): Connection[] {
  try {
    const raw = localStorage.getItem(CONNECTIONS_KEY);
    if (raw) {
      const list = JSON.parse(raw) as Connection[];
      if (Array.isArray(list)) {
        // Local is pinned first and can't be removed or drift.
        return [LOCAL_CONNECTION, ...list.filter((c) => c && c.id !== "local")];
      }
    }
  } catch { /* corrupted store — fall back to just Local */ }
  return [LOCAL_CONNECTION];
}

let connections: Connection[] = loadConnections();
let activeConnectionId = localStorage.getItem(ACTIVE_CONNECTION_KEY) || "local";

/** Record (or clear) the `lit link` state of a connection. */
export function setConnectionLinked(id: string, linked: Connection["linked"] | null): void {
  const c = connections.find((x) => x.id === id);
  if (!c) return;
  if (linked) c.linked = linked; else delete c.linked;
  persistConnections();
}

function persistConnections(): void {
  localStorage.setItem(
    CONNECTIONS_KEY,
    JSON.stringify(connections.filter((c) => c.id !== "local")),
  );
}

export function getConnections(): Connection[] {
  return connections;
}

export function getActiveConnection(): Connection {
  return connections.find((c) => c.id === activeConnectionId) ?? LOCAL_CONNECTION;
}

/** Add or update a connection (by id) and persist. */
export function saveConnection(conn: Connection): void {
  const i = connections.findIndex((c) => c.id === conn.id);
  if (i >= 0) connections[i] = conn;
  else connections.push(conn);
  persistConnections();
}

/** Remove a connection. Local can't be removed; removing the active one flips to Local. */
export function removeConnection(id: string): void {
  if (id === "local") return;
  connections = connections.filter((c) => c.id !== id);
  persistConnections();
  if (activeConnectionId === id) setActiveConnectionId("local");
}

export function setActiveConnectionId(id: string): void {
  activeConnectionId = connections.some((c) => c.id === id) ? id : "local";
  localStorage.setItem(ACTIVE_CONNECTION_KEY, activeConnectionId);
}

// ---- Sign-in (Keycloak device flow) ----
// The desktop is a public OAuth client using the Device Authorization Grant:
// no client secret, no redirect URI, no loopback server — the browser does the
// login, the app polls for tokens. Client `lit-desktop` is registered per realm.

const DEVICE_CLIENT_ID = "lit-desktop";

export interface DeviceAuthStart {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

function oidcBase(conn: Connection): string {
  return `${(conn.authUrl || "").replace(/\/+$/, "")}/realms/${conn.realm}/protocol/openid-connect`;
}

export async function startDeviceAuth(conn: Connection): Promise<DeviceAuthStart> {
  const res = await hostFetch(`${oidcBase(conn)}/auth/device`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: DEVICE_CLIENT_ID, scope: "openid" }),
  });
  if (!res.ok) throw new Error(`Device auth failed: ${res.status}`);
  return res.json();
}

/** One poll for the device-flow token. Returns true once signed in (tokens are
 *  stored on the connection), false while the user hasn't approved yet. */
export async function pollDeviceToken(conn: Connection, deviceCode: string): Promise<boolean> {
  const res = await hostFetch(`${oidcBase(conn)}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
      client_id: DEVICE_CLIENT_ID,
    }),
  });
  const data = await res.json();
  if (res.ok) {
    storeTokens(conn, data);
    return true;
  }
  if (data.error === "authorization_pending" || data.error === "slow_down") return false;
  throw new Error(data.error_description || data.error || `token poll failed: ${res.status}`);
}

function storeTokens(conn: Connection, data: { access_token: string; refresh_token?: string; expires_in: number }): void {
  conn.token = data.access_token;
  if (data.refresh_token) conn.refreshToken = data.refresh_token;
  conn.tokenExpiresAt = Math.floor(Date.now() / 1000) + (data.expires_in || 300);
  saveConnection(conn);
}

/** Who the connection is signed in as, from the access token's claims. */
export function signedInUser(conn: Connection): string | null {
  if (!conn.token) return null;
  try {
    const payload = JSON.parse(atob(conn.token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return payload.preferred_username || payload.email || null;
  } catch {
    return null;
  }
}

/** Refresh the access token if it's missing or expiring within 30s. A dead
 *  refresh token (SSO session ended) clears auth so the UI shows Sign in again. */
export async function ensureFreshToken(conn: Connection): Promise<void> {
  if (conn.auth !== "keycloak" || !conn.refreshToken) return;
  const now = Math.floor(Date.now() / 1000);
  if (conn.token && conn.tokenExpiresAt && conn.tokenExpiresAt - now > 30) return;
  const res = await hostFetch(`${oidcBase(conn)}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: conn.refreshToken,
      client_id: DEVICE_CLIENT_ID,
    }),
  });
  if (res.ok) {
    storeTokens(conn, await res.json());
  } else if (res.status === 400 || res.status === 401) {
    conn.token = undefined;
    conn.refreshToken = undefined;
    conn.tokenExpiresAt = undefined;
    saveConnection(conn);
  }
}

/** Auth headers for a connection (default: the active one) — for the few call
 *  sites that fetch() directly (DELETE/cancel endpoints, uploads) instead of apiFetch. */
export function authHeaders(conn: Connection = getActiveConnection()): Record<string, string> {
  return conn.token ? { Authorization: `Bearer ${conn.token}` } : {};
}

async function apiFetch<T>(path: string, options?: RequestInit, scope: Scope = activeScope()): Promise<T> {
  const conn = scope.connection;
  await ensureFreshToken(conn);
  const headers = new Headers(options?.headers);
  if (conn.token) headers.set("Authorization", `Bearer ${conn.token}`);
  const res = await hostFetch(`${conn.url}/mux${path}`, { ...options, headers });
  if (res.status === 401 || res.status === 403) {
    throw new Error(`AUTH_REQUIRED: ${res.status} from ${conn.name}`);
  }
  if (!res.ok) throw new Error(`API ${res.status}: ${res.statusText}`);
  return res.json();
}

export function getServer(): ServerConfig {
  const conn = getActiveConnection();
  return { url: conn.url, name: conn.name };
}

/** @deprecated Use saveConnection + setActiveConnectionId. Kept for compatibility. */
export function setServer(config: ServerConfig) {
  saveConnection({ id: config.name, name: config.name, url: config.url, auth: "none" });
  setActiveConnectionId(config.name);
}

// ---- Teams (workspace separation) ----
// The active team scopes every data call (channels/agents/credentials/search/KG).
// Backend auto-creates the default "local" team; data lives under ~/.lit/data/{team}/.

export interface TeamInfo {
  id: string;
  name: string;
  slug: string;
  description: string;
  members: string[];
  agent_ids?: string[];
}

const TEAM_KEY = "lit-active-team";
let activeTeam = localStorage.getItem(TEAM_KEY) || "local";

export function getActiveTeam(): string {
  return activeTeam;
}

export function setActiveTeam(slug: string) {
  activeTeam = slug;
  localStorage.setItem(TEAM_KEY, slug);
}

/** Who this workspace's server knows the person as (the name at the foot of the channel list). */
export async function fetchMe(scope: Scope = activeScope()): Promise<string | null> {
  try {
    const conn = scope.connection;
    await ensureFreshToken(conn);
    const headers = new Headers();
    if (conn.token) headers.set("Authorization", `Bearer ${conn.token}`);
    const res = await hostFetch(`${conn.url}/api/me`, { headers });
    if (!res.ok) return null;
    return (await res.json())?.username || null;
  } catch {
    return null;
  }
}

/** Sign out of a server: end the session at the identity provider (best effort) and forget
 *  the tokens. Linking this computer to the server is separate and stays as it is. */
export async function signOutConnection(conn: Connection): Promise<void> {
  if (conn.auth === "keycloak" && conn.refreshToken) {
    try {
      await hostFetch(`${oidcBase(conn)}/logout`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: DEVICE_CLIENT_ID, refresh_token: conn.refreshToken }),
      });
    } catch { /* offline: the tokens are still forgotten here */ }
  }
  conn.token = undefined;
  conn.refreshToken = undefined;
  conn.tokenExpiresAt = undefined;
  saveConnection(conn);
}

export async function fetchTeams(scope: Scope = activeScope()): Promise<TeamInfo[]> {
  return apiFetch<TeamInfo[]>("/organizations", undefined, scope);
}

export async function createTeam(name: string, slug: string, description = "", scope: Scope = activeScope()): Promise<TeamInfo> {
  return apiFetch<TeamInfo>("/organizations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, slug, description }),
  }, scope);
}

export async function updateTeam(orgId: string, data: { name?: string; description?: string }, scope: Scope = activeScope()): Promise<TeamInfo> {
  return apiFetch<TeamInfo>(`/organizations/${orgId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  }, scope);
}

export async function deleteTeam(orgId: string, scope: Scope = activeScope()): Promise<void> {
  await apiFetch(`/organizations/${orgId}`, { method: "DELETE" }, scope);
}

export async function checkConnection(scope: Scope = activeScope()): Promise<boolean> {
  try {
    await apiFetch("/agents", undefined, scope);
    return true;
  } catch {
    return false;
  }
}

/** The same probe through the Rust host's HTTP client, bypassing the webview's
 *  fetch. On Lais's Mac (M1, macOS 26.5, 2026-09-30) the webview's fetch to
 *  127.0.0.1:5000 kept failing for the whole page session once it had been
 *  refused while the backend was still starting — the backend was listening
 *  40 s before the "not reachable" dialog and answered an iframe load, but
 *  never the probe. The native client has no such memory. */
export async function checkConnectionNative(scope: Scope = activeScope()): Promise<boolean> {
  try {
    const conn = scope.connection;
    const headers = new Headers();
    if (conn.token) headers.set("Authorization", `Bearer ${conn.token}`);
    const res = await (await nativeFetchP)(`${conn.url}/mux/agents`, { headers });
    return res.ok;
  } catch {
    return false;
  }
}

/** The backend's self-reported wheel version from /mux/health.
 *  `null` = the backend answered but reports no version (pre-2.6.16 — stale by
 *  definition). `undefined` = the probe itself failed, so don't judge. */
export async function backendVersion(scope: Scope = activeScope()): Promise<string | null | undefined> {
  try {
    const h = await apiFetch<{ version?: string | null }>("/health", undefined, scope);
    return h.version ?? null;
  } catch {
    return undefined;
  }
}

/** Read a file's text from the backend (the mux commander file API). */
export async function readServerFile(path: string, scope: Scope = activeScope()): Promise<string> {
  const r = await apiFetch<{ success: boolean; data?: string; error?: string }>(
    "/commander/read_file",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    },
    scope,
  );
  if (!r.success) throw new Error(r.error || "Failed to read file");
  return r.data ?? "";
}

/** Write a file's text via the backend (the mux commander file API). */
export async function writeServerFile(path: string, content: string, scope: Scope = activeScope()): Promise<void> {
  const r = await apiFetch<{ success: boolean; error?: string }>(
    "/commander/write_file",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, content }),
    },
    scope,
  );
  if (!r.success) throw new Error(r.error || "Failed to write file");
}

export async function fetchAgents(scope: Scope = activeScope()): Promise<Agent[]> {
  const data = await apiFetch<{ agents: Agent[] }>(`/agents?team=${scope.team}`, undefined, scope);
  return data.agents;
}

export interface AppWidget {
  id: string;
  name: string;
  title: string;
  type: string; // "iframe" | "markdown" | "component"
  url?: string | null;
}

/** Team apps (published apps, e.g. an iframe widget like the fluid simulation) —
 *  the same catalog the webapp's team-apps feature draws from. */
export async function fetchApps(scope: Scope = activeScope()): Promise<AppWidget[]> {
  const data = await apiFetch<{ data: AppWidget[] }>(`/widgets?team=${scope.team}`, undefined, scope);
  return data.data || [];
}

export async function fetchChannels(scope: Scope = activeScope()): Promise<Channel[]> {
  const [nav, unread] = await Promise.all([
    apiFetch<{ personal_channels: Array<{ id: string; name: string; folder_path?: string; parent_channel_id?: string }> }>(`/navigation?team=${scope.team}`, undefined, scope),
    apiFetch<{ channels: Array<{ id: string; unreadCount: number }> }>("/channels/unread", undefined, scope).catch(() => ({ channels: [] })),
  ]);

  const unreadMap = new Map(unread.channels.map(c => [c.id, c.unreadCount]));
  return (nav.personal_channels || []).map(ch => ({
    id: ch.id,
    name: ch.name,
    unreadCount: unreadMap.get(ch.id) || 0,
    folderPath: ch.folder_path,
    parentChannelId: ch.parent_channel_id || undefined,
  }));
}

export async function createChannel(name: string, scope: Scope = activeScope()): Promise<{ id: string }> {
  return apiFetch<{ id: string }>("/channels", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, team: scope.team }),
  }, scope);
}

export async function fetchChannelMessages(
  channelId: string,
  limit = 50,
  scope: Scope = activeScope(),
): Promise<ChannelMessage[]> {
  const data = await apiFetch<{ messages: ChannelMessage[] }>(
    `/channels/${channelId}/messages?limit=${limit}&team=${scope.team}`,
    undefined,
    scope,
  );
  return data.messages || [];
}

/** Load a window of messages centered on a specific message (seekable timeline).
 *  Used to jump to a search hit that isn't in the loaded tail. */
export async function fetchMessagesAround(
  channelId: string,
  messageId: string,
  limit = 50,
  scope: Scope = activeScope(),
): Promise<{ messages: ChannelMessage[]; hasNewer: boolean }> {
  const data = await apiFetch<{ messages: ChannelMessage[]; has_newer?: boolean }>(
    `/channels/${channelId}/messages?around=${encodeURIComponent(messageId)}&limit=${limit}&team=${scope.team}`,
    undefined,
    scope,
  );
  return { messages: data.messages || [], hasNewer: !!data.has_newer };
}

/** Message-count per day for the calendar heatmap: { "2026-06-01": 5, … } */
export async function fetchCalendarDates(channelId: string, scope: Scope = activeScope()): Promise<Record<string, number>> {
  const data = await apiFetch<{ dates: Record<string, number> }>(
    `/channels/${channelId}/messages/calendar?team=${scope.team}`,
    undefined,
    scope,
  );
  return data.dates || {};
}

export interface CalendarDayMessage {
  id: string;
  timestamp: string;
  from: string;
  direction: string;
  filename: string;
}

/** All messages for a specific day (YYYY-MM-DD), lightweight (no content). */
export async function fetchCalendarDay(channelId: string, date: string, scope: Scope = activeScope()): Promise<CalendarDayMessage[]> {
  const data = await apiFetch<{ messages: CalendarDayMessage[] }>(
    `/channels/${channelId}/messages/calendar?date=${encodeURIComponent(date)}&team=${scope.team}`,
    undefined,
    scope,
  );
  return data.messages || [];
}

/** Full raw content of a single message file, by ref ("channel/date/file.md"). */
export async function fetchMessageContent(ref: string, scope: Scope = activeScope()): Promise<string | null> {
  const data = await apiFetch<{ content: string | null }>(
    `/knowledge-graph/message?ref=${encodeURIComponent(ref)}&team=${scope.team}`,
    undefined,
    scope,
  );
  return data.content ?? null;
}

export interface GraphNode {
  id: string;
  type: string;
  label?: string;
  count: number;
  messages: { ref: string; excerpt: string; message_id?: string }[];
}
export interface GraphEdge { source: string; target: string; weight: number; }

/** Knowledge-graph nodes+edges built from the channel's LINKS: footers. */
export async function fetchKnowledgeGraph(channelId: string, scope: Scope = activeScope()): Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }> {
  const data = await apiFetch<{ nodes?: GraphNode[]; edges?: GraphEdge[] }>(
    `/knowledge-graph?channel=${encodeURIComponent(channelId)}&team=${scope.team}`,
    undefined,
    scope,
  );
  return { nodes: data.nodes || [], edges: data.edges || [] };
}

export interface AgentCapabilities {
  agent_id: string;
  model?: string;
  backend?: string;
  skills: { name: string; description: string; source: string }[];
  mcp_servers: { name: string; source: string }[];
}

/** Resolved skills + MCP servers the agent gets on its next dispatch in this
 *  channel — computed server-side by the same path dispatch uses, so it
 *  includes channel overrides and auto-injected servers (e.g. playwright
 *  while the shared browser is active). */
export async function fetchAgentCapabilities(
  agentId: string,
  channelId?: string,
  scope: Scope = activeScope(),
): Promise<AgentCapabilities> {
  const params = new URLSearchParams({ team: scope.team });
  if (channelId) params.set("channel_id", channelId);
  return apiFetch<AgentCapabilities>(
    `/agents/${encodeURIComponent(agentId)}/capabilities?${params.toString()}`,
    undefined,
    scope,
  );
}

export async function postChannelMessage(
  channelId: string,
  content: string,
  scope: Scope = activeScope(),
  source?: string,
): Promise<{ message_id?: string }> {
  // The server's id for the persisted message — the local echo adopts it so a
  // reaction that lands before the server copy renders finds its element.
  const res = await apiFetch<{ message_id?: string }>(`/channels/${channelId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, team: scope.team, ...(source ? { source } : {}) }),
  }, scope);
  return res || {};
}

// ---- Session restart (2026-09-10) ----
// Both go through hostFetch directly (not apiFetch) so the server's `detail`
// reaches the UI — a 409 while the agent is mid-reply carries the reason.

export interface RestartSessionResult {
  status: "restarted" | "no_session";
  session: string;
  killed: number;
  detail?: string;
  message_id?: string;
}

/** End this channel's live CLI session; the conversation resumes on the next message. */
export async function restartChannelSession(channelId: string, scope: Scope = activeScope()): Promise<RestartSessionResult> {
  const conn = scope.connection;
  await ensureFreshToken(conn);
  const res = await hostFetch(
    `${conn.url}/mux/channels/${encodeURIComponent(channelId)}/restart-session?team=${encodeURIComponent(scope.team)}`,
    { method: "POST", headers: authHeaders(conn) },
  );
  const body = await res.json().catch(() => ({} as any));
  if (!res.ok) throw new Error(body?.detail || `API ${res.status}: ${res.statusText}`);
  return body as RestartSessionResult;
}

export interface RestartAllResult {
  status: string;
  killed: number;
  daemons_killed: number;
  sessions: string[];
}

/** End every live CLI session the signed-in user has on this server. */
export async function restartAllSessions(scope: Scope = activeScope()): Promise<RestartAllResult> {
  const conn = scope.connection;
  await ensureFreshToken(conn);
  const res = await hostFetch(`${conn.url}/mux/sessions/restart-all`, { method: "POST", headers: authHeaders(conn) });
  const body = await res.json().catch(() => ({} as any));
  if (!res.ok) throw new Error(body?.detail || `API ${res.status}: ${res.statusText}`);
  return body as RestartAllResult;
}

export async function openFolder(folderPath: string, name?: string, scope: Scope = activeScope()): Promise<{ id: string; name: string }> {
  const res = await hostFetch(`${scope.connection.url}/mux/channels/open-folder`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(scope.connection) },
    body: JSON.stringify({ folder_path: folderPath, name, team: scope.team }),
  });

  if (res.status === 409) {
    const folderName = folderPath.replace(/\/$/, "").split("/").pop() || folderPath;
    return { id: folderName, name: name || folderName };
  }

  if (!res.ok) throw new Error(`API ${res.status}: ${res.statusText}`);
  return res.json();
}

export async function markChannelRead(channelId: string, scope: Scope = activeScope()): Promise<void> {
  await apiFetch(`/channels/${channelId}/mark-read`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ team: scope.team }),
  }, scope);
}

export async function setChannelAgent(channelId: string, agentId: string, scope: Scope = activeScope()): Promise<void> {
  await hostFetch(`${scope.connection.url}/mux/channels/${channelId}/config`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders(scope.connection) },
    body: JSON.stringify({ agent_id: agentId, team: scope.team }),
  });
}

export async function getChannelConfig(channelId: string, scope: Scope = activeScope()): Promise<Record<string, unknown>> {
  return apiFetch<Record<string, unknown>>(`/channels/${channelId}/config?team=${scope.team}`, undefined, scope);
}

/** This channel's per-agent model override, or null if it follows the agent default. */
export async function getChannelModelOverride(channelId: string, agentId: string, scope: Scope = activeScope()): Promise<string | null> {
  try {
    const data = await apiFetch<{ model: string | null }>(
      `/channels/${channelId}/model-override?agent_id=${encodeURIComponent(agentId)}&team=${scope.team}`,
      undefined,
      scope,
    );
    return data?.model ?? null;
  } catch {
    return null;
  }
}

/** Set (empty string clears → revert to agent default) this channel's model for one agent. */
export async function setChannelModelOverride(channelId: string, agentId: string, model: string, scope: Scope = activeScope()): Promise<void> {
  await apiFetch(`/channels/${channelId}/model-override`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agent_id: agentId, model, team: scope.team }),
  }, scope);
}

/** Toggle an emoji reaction (add if absent, remove if present) on a channel
 *  message. Returns the message's full reaction list after the toggle. */
export async function toggleChannelReaction(
  channelId: string,
  messageId: string,
  emoji: string,
  scope: Scope = activeScope(),
): Promise<Reaction[]> {
  const data = await apiFetch<{ reactions: Reaction[] }>(
    `/channels/${channelId}/messages/${encodeURIComponent(messageId)}/reactions`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ emoji, reactor: "user", team: scope.team }),
    },
    scope,
  );
  return data.reactions || [];
}

/** Ingest a LOCAL file by path (Tauri native drag-drop delivers paths, not
 *  bytes). Local-mode only — the backend shares our filesystem and reads it. */
export async function uploadPath(
  path: string,
  channelId: string,
  scope: Scope = activeScope(),
): Promise<{ url: string; name: string }> {
  const data = await apiFetch<{ url: string; original_name?: string; filename?: string }>(
    "/api/upload-path",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, channel_id: channelId, team: scope.team }),
    },
    scope,
  );
  return { url: `${scope.connection.url}/mux${data.url}`, name: data.original_name || data.filename || path.split("/").pop() || "file" };
}

/** A single-use, 30 s ticket for a WebSocket handshake (CASA 2.1.1): the
 *  bearer stays in a header and the socket URL carries only the ticket. null
 *  when the connection has no bearer (local mode needs none) or the server
 *  predates the route (an older sidecar or jovai) — then the caller falls back
 *  to `?token=`, which such servers still accept. */
export async function wsTicket(conn: Connection): Promise<string | null> {
  if (!conn.token) return null;
  try { await ensureFreshToken(conn); } catch { /* a stale token still tries */ }
  try {
    const res = await hostFetch(`${conn.url}/mux/ws-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { ticket?: string };
    return data.ticket || null;
  } catch {
    return null;
  }
}

function wsAuthParams(conn: Connection, ticket: string | null): URLSearchParams {
  const params = new URLSearchParams();
  if (ticket) params.set("ticket", ticket);
  else if (conn.token) params.set("token", conn.token);
  return params;
}

/** The telemetry WS — reaction events (and other activity) arrive here as
 *  `telemetry_batch` frames, on a separate socket from the channel WS (same
 *  split as the webapp). Same native-shim routing as the channel WS. */
export async function createTelemetryWebSocket(scope: Scope = activeScope()): Promise<WebSocket> {
  const conn = scope.connection;
  const wsUrl = conn.url.replace(/^http/, "ws");
  const params = wsAuthParams(conn, await wsTicket(conn));
  const full = `${wsUrl}/mux/ws/telemetry?${params.toString()}`;
  if (useNativeSocket(full)) {
    return new NativeWebSocketShim(full) as unknown as WebSocket;
  }
  return new WebSocket(full);
}

export interface ChannelSearchResult {
  ref: string; // "channelname/YYYY-MM-DD/NNN_dir_x.md"
  excerpt: string;
  message_id?: string;
}

/** Full-text (or regex) search over a channel's message history. */
export async function searchChannelMessages(
  channelId: string,
  q: string,
  regex = false,
  scope: Scope = activeScope(),
): Promise<ChannelSearchResult[]> {
  const data = await apiFetch<{ results: ChannelSearchResult[] }>(
    `/channels/${channelId}/messages/search?q=${encodeURIComponent(q)}&regex=${regex}&team=${scope.team}`,
    undefined,
    scope,
  );
  return data.results || [];
}

// ---- Pins (webapp heartbeat-widget parity, 2026-11-01) ----
// Channel-scoped: POST/DELETE /channels/{id}/pins/{message_id}, GET /channels/{id}/pins.

export interface PinnedMessage {
  id: string;
  timestamp: string;
  direction: "in" | "out";
  from?: string;
  role?: string;
  content: string;
  file?: string;
}

export async function fetchChannelPins(channelId: string, scope: Scope = activeScope()): Promise<PinnedMessage[]> {
  const data = await apiFetch<{ pins: PinnedMessage[]; count: number }>(
    `/channels/${channelId}/pins?team=${encodeURIComponent(scope.team)}`, undefined, scope);
  return data?.pins || [];
}

export async function pinChannelMessage(channelId: string, messageId: string, scope: Scope = activeScope()): Promise<void> {
  await apiFetch(`/channels/${channelId}/pins/${messageId}?team=${encodeURIComponent(scope.team)}`, { method: "POST" }, scope);
}

export async function unpinChannelMessage(channelId: string, messageId: string, scope: Scope = activeScope()): Promise<void> {
  await apiFetch(`/channels/${channelId}/pins/${messageId}?team=${encodeURIComponent(scope.team)}`, { method: "DELETE" }, scope);
}

export async function createChannelWebSocket(channelId: string, scope: Scope = activeScope()): Promise<WebSocket> {
  const conn = scope.connection;
  const wsUrl = conn.url.replace(/^http/, "ws");
  // A single-use ticket in the query (WS has no headers), as the web app does;
  // `?token=` only against a server without the ticket route. Team scoping
  // rides along for remote hosts, matching the webapp's channel WS URL shape.
  const params = wsAuthParams(conn, await wsTicket(conn));
  params.set("team", scope.team);
  const full = `${wsUrl}/mux/ws/channel/${channelId}?${params.toString()}`;
  if (useNativeSocket(full)) {
    return new NativeWebSocketShim(full) as unknown as WebSocket;
  }
  return new WebSocket(full);
}

// --- Agent control APIs ---

export async function fetchModels(scope: Scope = activeScope()): Promise<Record<string, BackendModel[]>> {
  const data = await apiFetch<{ models: Record<string, { name: string; display_name?: string }[]> }>("/models", undefined, scope);
  const result: Record<string, BackendModel[]> = {};
  for (const [backend, models] of Object.entries(data.models)) {
    result[backend] = models.map((m) => ({
      name: m.name || String(m),
      display_name: m.display_name || m.name || String(m),
    }));
  }
  return result;
}

export async function updateAgent(agentId: string, updates: Partial<Agent>, scope: Scope = activeScope()): Promise<Agent> {
  return apiFetch<Agent>("/agents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: agentId, ...updates }),
  }, scope);
}

export async function setHeartbeatEnabled(agentId: string, enabled: boolean, scope: Scope = activeScope()): Promise<{ heartbeat_enabled: boolean }> {
  return apiFetch<{ heartbeat_enabled: boolean }>(`/agents/${agentId}/heartbeat/enabled`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  }, scope);
}

export async function setSafeMode(agentId: string, enabled: boolean, scope: Scope = activeScope()): Promise<{ safe_mode: boolean }> {
  return apiFetch<{ safe_mode: boolean }>(`/agents/${agentId}/safe_mode`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  }, scope);
}

export async function getSafeMode(agentId: string, scope: Scope = activeScope()): Promise<{ safe_mode: boolean }> {
  return apiFetch<{ safe_mode: boolean }>(`/agents/${agentId}/safe_mode`, undefined, scope);
}

/** Pause the assistant (its menu's "Paused"). An engine with Pause (after 2.8.13) holds
 *  it until Resume, across restarts, and a message sent meanwhile waits. An older engine
 *  has only the raised hand, which the next message clears. */
export async function setInterrupt(agentId: string, reason: string, scope: Scope = activeScope()): Promise<void> {
  try {
    await apiFetch(`/agents/${agentId}/pause`, { method: "POST" }, scope);
    return;
  } catch (err) {
    if (!String(err).includes("API 404") && !String(err).includes("API 405")) throw err;
  }
  await apiFetch(`/agents/${agentId}/heartbeat/interrupt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason }),
  }, scope);
}

export async function clearInterrupt(agentId: string, scope: Scope = activeScope()): Promise<void> {
  await apiFetch(`/agents/${agentId}/heartbeat/interrupt`, {
    method: "DELETE",
  }, scope);
}

export async function getInterrupt(agentId: string, scope: Scope = activeScope()): Promise<{ interrupt_requested: boolean }> {
  return apiFetch<{ interrupt_requested: boolean }>(`/agents/${agentId}/heartbeat/interrupt`, undefined, scope);
}

/** Usage/quota for the credential an AGENT is bound to. The server resolves the
 *  credential from the agent (per-agent, team-scoped); without agent_id it fell
 *  back to whatever flat default existed, which is why the meter only showed up
 *  some of the time (Ben, 2026-09-10). */
export async function fetchUsage(backendId: string, agentId: string, scope: Scope = activeScope()): Promise<UsageReport> {
  const q = `?team=${encodeURIComponent(scope.team)}&agent_id=${encodeURIComponent(agentId)}`;
  return apiFetch<UsageReport>(`/backends/${backendId}/usage${q}`, undefined, scope);
}

/** Stop, the web app's: end this person's reply in flight for the agent in this channel.
 *  The server stops it where it runs, keeps what was said and announces the end on the
 *  channel socket. (A reply start on that socket carries no stream id, so the old
 *  per-stream route was never reachable from the Stop button.) */
export async function stopReply(agentId: string, channelId: string, scope: Scope = activeScope()): Promise<void> {
  const res = await hostFetch(`${scope.connection.url}/mux/agents/${encodeURIComponent(agentId)}/cancel`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(scope.connection) },
    body: JSON.stringify({ channel_id: channelId }),
  });
  if (!res.ok) throw new Error(`Stop failed: ${res.status}`);
}

export async function uploadImage(file: File, channelId?: string, scope: Scope = activeScope()): Promise<{ url: string; filename: string }> {
  const formData = new FormData();
  formData.append("file", file);
  const base = scope.connection.url;
  let url = `${base}/mux/api/upload`;
  if (channelId) url += `?channel_id=${encodeURIComponent(channelId)}`;
  const res = await hostFetch(url, { method: "POST", headers: authHeaders(scope.connection), body: formData });
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
  const data = await res.json();
  return { url: `${base}/mux${data.url}`, filename: data.filename };
}

/** Upload an arbitrary attachment (CSV/PDF/log/…) to the channel's uploads
 *  dir — same endpoint the webapp's composer attach uses. Returns the display
 *  name and a resolvable URL for the [name](url) markdown reference. */
export async function uploadFile(
  file: File,
  channelId: string,
  scope: Scope = activeScope(),
): Promise<{ url: string; name: string }> {
  const formData = new FormData();
  formData.append("file", file);
  const base = scope.connection.url;
  const url = `${base}/mux/api/upload?channel_id=${encodeURIComponent(channelId)}&team=${encodeURIComponent(scope.team)}`;
  const res = await hostFetch(url, { method: "POST", headers: authHeaders(scope.connection), body: formData });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    throw new Error(data.detail || `Upload failed: ${res.status}`);
  }
  return { url: `${base}/mux${data.url}`, name: data.original_name || data.filename || file.name };
}

// --- Credentials ---

export type Vendor = "anthropic" | "google" | "openai" | "local";
export type CredMode = "subscription" | "api_key" | "local";
export type CredStatus = "authed" | "expiring" | "expired" | "unconfigured";

export interface Credential {
  id: string | null;
  name: string;
  vendor: Vendor;
  mode: CredMode;
  status: CredStatus;
  is_default: boolean;
  has_manifest: boolean;
}

export interface TokenDetails {
  scopes?: string[];
  expires_in?: string;
  expires_at?: number;
  auth_method?: string;
}

export interface BackendStatus {
  id: string;
  registered?: boolean;
  enabled?: boolean;
  healthy?: boolean;
  configured?: boolean;
  auth_status: string;
  error?: string | null;
  token_details?: TokenDetails | null;
  warning?: string | null;
}

// Which backend serves a given (vendor, mode) — mirror of the server's
// _BACKEND_BY_VENDOR_MODE, used to pick the status/OAuth endpoint.
export function backendForVendorMode(vendor: Vendor, mode: CredMode): string {
  if (vendor === "anthropic") return "claude-cli";
  if (vendor === "google") return mode === "subscription" ? "antigravity" : "gemini";
  if (vendor === "openai") return "chatgpt";
  return "claude-cli";
}

export async function listCredentials(team = "local", scope: Scope = activeScope()): Promise<Credential[]> {
  const data = await apiFetch<{ credentials: Credential[] }>(`/credentials?team=${team}`, undefined, scope);
  return data.credentials || [];
}

export async function createCredential(
  req: { id: string; name: string; vendor: Vendor; mode: CredMode },
  team = getActiveTeam(),
  scope: Scope = activeScope(),
): Promise<Credential> {
  return apiFetch<Credential>(`/credentials?team=${team}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  }, scope);
}

export async function updateCredential(
  cid: string,
  updates: { name?: string; status?: CredStatus },
  team = getActiveTeam(),
  scope: Scope = activeScope(),
): Promise<Credential> {
  return apiFetch<Credential>(`/credentials/${cid}?team=${team}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  }, scope);
}

export async function deleteCredential(cid: string, team = "local", scope: Scope = activeScope()): Promise<void> {
  await apiFetch(`/credentials/${cid}?team=${team}`, { method: "DELETE" }, scope);
}

export async function setCredentialApiKey(cid: string, apiKey: string, team = "local", scope: Scope = activeScope()): Promise<Credential> {
  return apiFetch<Credential>(`/credentials/${cid}/api-key?team=${team}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: apiKey }),
  }, scope);
}

export async function fetchBackendStatus(backendId: string, credentialsId?: string, scope: Scope = activeScope()): Promise<BackendStatus> {
  const q = credentialsId ? `?credentials_id=${encodeURIComponent(credentialsId)}` : "";
  return apiFetch<BackendStatus>(`/backends/${backendId}/status${q}`, undefined, scope);
}

// --- OAuth (paste-code flow: claude-cli, gemini, antigravity) ---

export interface OAuthSession {
  session_id: string;
  status: string;
  oauth_url?: string | null;
  device_url?: string | null;
  device_code?: string | null;
  error?: string | null;
}

export async function startOAuth(backendId: string, credentialsId?: string, scope: Scope = activeScope()): Promise<OAuthSession> {
  const q = credentialsId ? `?credentials_id=${encodeURIComponent(credentialsId)}` : "";
  return apiFetch<OAuthSession>(`/backends/${backendId}/auth/start${q}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  }, scope);
}

export async function oauthStatus(backendId: string, sessionId: string, scope: Scope = activeScope()): Promise<OAuthSession> {
  return apiFetch<OAuthSession>(`/backends/${backendId}/auth/status?session_id=${encodeURIComponent(sessionId)}`, undefined, scope);
}

export async function submitOAuthCode(backendId: string, sessionId: string, code: string, scope: Scope = activeScope()): Promise<{ status: string; error?: string | null }> {
  return apiFetch(`/backends/${backendId}/auth/submit-code`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sessionId, code }),
  }, scope);
}

export async function cancelOAuth(backendId: string, sessionId: string, scope: Scope = activeScope()): Promise<void> {
  await apiFetch(`/backends/${backendId}/auth/cancel?session_id=${encodeURIComponent(sessionId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  }, scope).catch(() => {});
}

// --- Agents (full config) ---

export interface FullAgent {
  id: string;
  name: string;
  backend: string;
  model: string;
  credentials_id?: string | null;
  system_prompt?: string | null;
  temperature?: number;
  max_tokens?: number | null;
  effort?: string | null;
  mcp_servers?: string[];
  disabled_skills?: string[];
  [key: string]: unknown;
}

export interface ModelsResponse {
  models: Record<string, BackendModel[]>;
  constraints: Record<string, string[]>;
}

export async function fetchModelsWithConstraints(scope: Scope = activeScope()): Promise<ModelsResponse> {
  // team → the server filters through the team's policy (org-policy.md); no policy = unfiltered.
  const data = await apiFetch<{ models: Record<string, { name: string; display_name?: string }[]>; constraints?: Record<string, string[]> }>(`/models?team=${encodeURIComponent(scope.team)}`, undefined, scope);
  const models: Record<string, BackendModel[]> = {};
  for (const [backend, list] of Object.entries(data.models || {})) {
    models[backend] = list.map((m) => ({ name: m.name || String(m), display_name: m.display_name || m.name || String(m) }));
  }
  return { models, constraints: data.constraints || {} };
}

export async function fetchFullAgents(team = "local", scope: Scope = activeScope()): Promise<FullAgent[]> {
  const data = await apiFetch<{ agents: FullAgent[] }>(`/agents?team=${team}`, undefined, scope);
  return data.agents || [];
}

export async function getAgent(agentId: string, scope: Scope = activeScope()): Promise<FullAgent | null> {
  try {
    return await apiFetch<FullAgent>(`/agents/${agentId}`, undefined, scope);
  } catch {
    return null;
  }
}

export async function saveAgent(config: Partial<FullAgent> & { id: string; name: string }, scope: Scope = activeScope()): Promise<FullAgent> {
  return apiFetch<FullAgent>("/agents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  }, scope);
}

export async function deleteAgent(agentId: string, deleteSessions = false, scope: Scope = activeScope()): Promise<void> {
  await apiFetch(`/agents/${agentId}?delete_sessions=${deleteSessions}`, { method: "DELETE" }, scope);
}

export async function fetchDefaultPrompt(model = "claude", scope: Scope = activeScope()): Promise<string> {
  try {
    const data = await apiFetch<{ prompt: string }>(`/agents/default-prompt?model=${model}`, undefined, scope);
    return data.prompt || "";
  } catch {
    return "";
  }
}

// --- First run: the provider's own program, key check ---

/** A provider's command-line program on the machine the engine runs on (/setup/tools). */
export interface SetupTool {
  id: "claude" | "codex" | "antigravity" | "gemini";
  tool: string;
  maker: string;
  installed: boolean;
  command: string | null;
  can_install: boolean;
  install: { state: "running" | "done" | "failed" | null; output: string };
}

/** Empty on an engine older than 2.8.0: nothing known, nothing offered. */
export async function fetchSetupTools(scope: Scope = activeScope()): Promise<SetupTool[]> {
  try { return await apiFetch<SetupTool[]>("/setup/tools", undefined, scope); } catch { return []; }
}

export async function installSetupTool(toolId: string, scope: Scope = activeScope()): Promise<void> {
  await apiFetch(`/setup/tools/${toolId}/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  }, scope);
}

/** Why the provider refuses a pasted key, or "" (accepted, or it could not be asked). */
export async function apiKeyRefusal(vendor: Vendor, apiKey: string, scope: Scope = activeScope()): Promise<string> {
  try {
    const r = await apiFetch<{ ok: boolean | null; reason?: string }>("/setup/key-check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vendor, api_key: apiKey }),
    }, scope);
    return r.ok === false ? (r.reason || "That key was not accepted.") : "";
  } catch { return ""; }
}

/** OpenAI's key runs through Codex, which keeps it itself (not in the credential pool). */
export async function codexLoginApiKey(apiKey: string, credentialsId: string, scope: Scope = activeScope()): Promise<void> {
  await apiFetch(`/backends/chatgpt/auth/api-key?credentials_id=${encodeURIComponent(credentialsId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: apiKey }),
  }, scope);
}

// --- First run: a local model (Ollama) ---

export interface OllamaModel { name: string; size_gb: number; label?: string; fits?: boolean; recommended?: boolean }
export interface OllamaStatus {
  installed: boolean; running: boolean; models: OllamaModel[];
  machine: { ram_gb: number | null; vram_gb: number | null };
  suggestions: OllamaModel[]; command: string;
  pull: { model: string | null; state: "running" | "done" | "failed" | null; completed: number | null; total: number | null; error: string | null };
  /** The engine can fetch and run Ollama itself, with no administrator (Linux only). */
  can_install?: boolean;
  install?: { state: "running" | "done" | "failed" | null; output: string };
}

/** null on an engine with no local-model setup (before 2.8.0): the card is not shown. */
export async function fetchOllama(scope: Scope = activeScope()): Promise<OllamaStatus | null> {
  try { return await apiFetch<OllamaStatus>("/setup/ollama", undefined, scope); } catch { return null; }
}

export async function installOllama(scope: Scope = activeScope()): Promise<OllamaStatus> {
  return apiFetch<OllamaStatus>("/setup/ollama/install", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }, scope);
}

export async function pullOllamaModel(model: string, scope: Scope = activeScope()): Promise<OllamaStatus> {
  return apiFetch<OllamaStatus>("/setup/ollama/pull", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model }) }, scope);
}

// --- Connections (accounts signed in to) and Secrets: the web app's
// services/connections.service.ts, same routes. ---

export type ConnStatus = "authed" | "expiring" | "expired" | "revoked" | "missing";
export interface ConnBindings { agents: string[]; channels: Record<string, "allow" | "deny"> }
export interface ConnRow {
  id: string; provider: string; account: string; app: string; name: string; status: ConnStatus;
  detail: string | null; checked: string | null; scopes: string[]; bindings: ConnBindings;
}
export interface ConnProvider {
  id: string; title: string; icon: string; app: string; has_check: boolean;
  scopes?: string[]; auth_uri?: string | null;
}
export interface SecretEntry { name: string; note: string; updated: string | null; keys: string[]; value?: Record<string, string> }

const teamQ = (scope: Scope) => `team=${encodeURIComponent(scope.team)}`;
const jsonBody = (method: string, body: unknown): RequestInit =>
  ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export function listConnections(scope: Scope): Promise<{ connections: ConnRow[]; providers: ConnProvider[] }> {
  return apiFetch(`/connections?${teamQ(scope)}`, undefined, scope);
}
export function checkAccountConnection(id: string, scope: Scope): Promise<ConnRow> {
  return apiFetch(`/connections/${encodeURIComponent(id)}/check?${teamQ(scope)}`, jsonBody("POST", {}), scope);
}
export async function checkAllConnections(scope: Scope): Promise<ConnRow[]> {
  const r = await apiFetch<{ connections: ConnRow[] }>(`/connections/check?${teamQ(scope)}`, jsonBody("POST", {}), scope);
  return r.connections || [];
}
export async function revokeConnection(id: string, scope: Scope): Promise<void> {
  await apiFetch(`/connections/${encodeURIComponent(id)}?${teamQ(scope)}`, { method: "DELETE" }, scope);
}
export async function setConnectionBindings(id: string, bindings: ConnBindings, scope: Scope): Promise<ConnBindings> {
  const r = await apiFetch<{ bindings: ConnBindings }>(`/connections/${encodeURIComponent(id)}/bindings?${teamQ(scope)}`, jsonBody("PUT", bindings), scope);
  return r.bindings;
}
/** The provider's sign-in address, with the grant to land as a connection. The
 *  callback is the server's own route, so the redirect goes to wherever this
 *  app reaches that server (for the local engine, http://127.0.0.1:5000). */
export async function connectionSignInUrl(provider: ConnProvider, scope: Scope, account?: string | null): Promise<string> {
  const cfg = await apiFetch<{ clients: Array<{ client_id?: string; auth_uri?: string }> }>(
    `/apps/oauth/client-config/${encodeURIComponent(provider.app)}?${teamQ(scope)}`, undefined, scope);
  const client = cfg?.clients?.[0];
  if (!client?.client_id) throw new Error(`${provider.app} has no sign-in client configured.`);
  const redirectUri = `${scope.connection.url}/mux/apps/oauth/callback/${provider.app}`;
  const scopes = provider.scopes || [];
  const start = await apiFetch<{ state: string }>("/apps/oauth/start", jsonBody("POST", {
    app_name: provider.app, team: scope.team,
    extra: { target_type: "connection", provider: provider.id, redirect_uri: redirectUri, client_id: client.client_id, scopes,
             ...(account ? { account } : {}) },
  }), scope);
  const authUri = provider.auth_uri || client.auth_uri;
  if (!authUri) throw new Error(`${provider.app} declares no sign-in address.`);
  const params = new URLSearchParams({
    client_id: client.client_id, redirect_uri: redirectUri, response_type: "code", scope: scopes.join(" "),
    access_type: "offline", prompt: "consent", state: start.state,
  });
  return `${authUri}?${params.toString()}`;
}

export function listSecrets(scope: Scope): Promise<{ secrets: SecretEntry[]; path: string }> {
  return apiFetch("/secrets", undefined, scope);
}
export function getSecret(name: string, scope: Scope): Promise<SecretEntry> {
  return apiFetch(`/secrets/${encodeURIComponent(name)}`, undefined, scope);
}
export function putSecret(name: string, value: Record<string, string>, note: string, scope: Scope): Promise<SecretEntry> {
  return apiFetch(`/secrets/${encodeURIComponent(name)}`, jsonBody("PUT", { value, note }), scope);
}
export function renameSecret(name: string, to: string, scope: Scope): Promise<SecretEntry> {
  return apiFetch(`/secrets/${encodeURIComponent(name)}`, jsonBody("PUT", { rename_to: to }), scope);
}
export async function deleteSecret(name: string, scope: Scope): Promise<void> {
  await apiFetch(`/secrets/${encodeURIComponent(name)}`, { method: "DELETE" }, scope);
}

// --- Computers linked to a home (the web app's Settings → Computers) ---
export interface LinkedHost {
  name: string; alive: boolean; linked: boolean; linked_at?: string; last_hello?: string; last_closed?: string;
}
export function listHosts(scope: Scope): Promise<{ home: string; hosts: LinkedHost[] }> {
  return apiFetch("/hosts", undefined, scope);
}
export async function removeHost(name: string, scope: Scope): Promise<void> {
  await apiFetch(`/hosts/${encodeURIComponent(name)}`, { method: "DELETE" }, scope);
}
/** A device token for a computer without the desktop app: used once by `lit link`. */
export function createDeviceLink(scope: Scope): Promise<{ url: string; token: string }> {
  return apiFetch("/device-link", jsonBody("POST", { name: "computer" }), scope);
}
