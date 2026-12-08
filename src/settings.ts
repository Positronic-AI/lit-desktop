// Settings overlay — Connections (credential pool) + Agents management.
// Ports the web app's credential-pool + agents-lens surfaces to the desktop.

import { ask } from "@tauri-apps/plugin-dialog";
import { COLOR_PRESETS, PRESET_NAMES, getMode, getPreset, setMode, setPreset, type ColorPreset, type ThemeMode } from "./theme";
import { DENSITIES, WIDTHS, getDensity, getMessageWidth, getToolCallsExpanded, setDensity, setMessageWidth, setToolCallsExpanded } from "./display";
import { renderConnectionsTab, renderSecretsTab } from "./accounts";
import { renderComputersTab } from "./computers-tab";
import {
  restartAllSessions,
  listCredentials, createCredential, updateCredential, deleteCredential,
  setCredentialApiKey, fetchBackendStatus, backendForVendorMode, apiKeyRefusal, codexLoginApiKey,
  startOAuth, oauthStatus, submitOAuthCode, cancelOAuth,
  fetchFullAgents, getAgent, saveAgent, deleteAgent,
  fetchDefaultPrompt,
  getConnections, saveConnection, removeConnection, hostFetch, fetchTeams, type TeamInfo,
  getActiveConnection, setActiveConnectionId,
  startDeviceAuth, pollDeviceToken, signedInUser, activeScope,
  type Credential, type Vendor, type CredMode, type FullAgent,
  type Connection, type Scope,
} from "./api";
import { setRemoteAccess } from "./remote-access";
import { ensureTool } from "./first-run";
import { linkThisComputer, unlinkThisComputer } from "./link-computer";
import { PoolGroup, PoolEntry, buildModelPool, tupleLabel, attachPoolMenuContent } from "./model-pool";

interface VendorMeta {
  id: Vendor;
  label: string;
  blurb: string;
  modes: CredMode[];
  keyUrl: string;
  keyPlaceholder: string;
}

const VENDORS: VendorMeta[] = [
  { id: "anthropic", label: "Anthropic", blurb: "Claude — a Max/Pro plan, or a metered API key.", modes: ["subscription", "api_key"], keyUrl: "https://console.anthropic.com/settings/keys", keyPlaceholder: "sk-ant-…" },
  { id: "google", label: "Google", blurb: "Gemini via AI Studio key, or Antigravity login.", modes: ["api_key", "subscription"], keyUrl: "https://aistudio.google.com/app/apikey", keyPlaceholder: "AIza…" },
  { id: "openai", label: "OpenAI", blurb: "GPT via API key, or a ChatGPT Team login.", modes: ["api_key", "subscription"], keyUrl: "https://platform.openai.com/api-keys", keyPlaceholder: "sk-…" },
];

function vendorMeta(v: Vendor): VendorMeta {
  return VENDORS.find((x) => x.id === v) || VENDORS[0];
}

function modeLabel(vendor: Vendor, mode: CredMode): string {
  if (mode === "subscription") {
    if (vendor === "google") return "Antigravity";
    if (vendor === "openai") return "ChatGPT Team";
    return "Subscription";
  }
  if (mode === "api_key") {
    if (vendor === "google") return "AI Studio";
    return "Pay-per-token";
  }
  return "Local";
}

function statusMeta(status: string): { label: string; cls: string } {
  switch (status) {
    case "authed":
    case "authenticated":
      return { label: "Connected", cls: "ok" };
    case "expiring":
      return { label: "Expiring soon", cls: "warn" };
    case "expired":
    case "token_expired":
      return { label: "Re-auth needed", cls: "err" };
    default:
      return { label: "Not configured", cls: "muted" };
  }
}

function slug(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || `cred-${Date.now()}`;
}

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export async function openExternal(url: string): Promise<void> {
  try {
    const opener = await import("@tauri-apps/plugin-opener");
    await opener.openUrl(url);
  } catch {
    window.open(url, "_blank");
  }
}

// ---------------------------------------------------------------------------

let onCloseCb: (() => void) | null = null;
let pendingAgentId: string | null = null; // "new" = create form; an id = edit form
// Credential to preselect in the next agent-create form — set by the wizard's
// first-run funnel (fresh credential + zero agents → straight to agent create).
let pendingCredentialId: string | null = null;

// Settings lives in a dock tab like every other surface — one container
// paradigm, no modal. main.ts injects the opener (settings.ts can't import the
// WindowManager without a cycle).
let panelOpener: (() => void) | null = null;
export function registerSettingsOpener(fn: () => void): void {
  panelOpener = fn;
}

export function openSettings(
  onClose?: () => void,
  target?: { tab?: "connections" | "agents"; agentId?: string },
): void {
  onCloseCb = onClose || null;
  pendingAgentId = target?.agentId || null;
  panelOpener?.();
  // Already mounted (tab was open): re-render so a deep-link target (e.g. the
  // agent form) takes effect now rather than on next mount.
  if (bodyEl?.isConnected) renderSetup();
}

/** Panel mount — called by the dock when the Settings tab renders. */
export function mountSettingsPanel(host: HTMLElement): void {
  const wrap = el("div", "settings-panel");
  // Webapp-cue tab rail with REAL tab semantics (design session 2026-08-13):
  // Setup keeps the causal chain intact on one page — connection → credential
  // → models (derived) → agent — because splitting the chain across tabs
  // would orphan each noun. Mobile is reference material: its own tab.
  navEl = el("div", "settings-nav");
  bodyEl = el("div", "settings-body");
  wrap.append(navEl, bodyEl);
  host.appendChild(wrap);
  renderTabs();
  renderActiveTab();
}

// The Setup chain's ROOT (design session 2026-08-13): connection → credential
// → models → agents. Settings roots at ONE node at a time — independent of the
// workspace's active connection, so you can configure any reachable node
// without re-rooting your whole workspace. Default: Local (predictable).
let setupConn: Connection | null = null;
// On a multi-user server the credentials, agents and models live per TEAM (the
// web app's Agents app is one per team), so the Setup chain for a remote
// connection stands in one of that server's teams — the first by default, a
// picker in the banner for the rest. The local box keeps its per-user root.
let setupTeam: string | null = null;
let setupTeams: TeamInfo[] = [];

function setupScope(): Scope {
  const conn = setupConn
    ?? getConnections().find((c) => c.id === "local")
    ?? getActiveConnection();
  if (conn.id === "local") return { connection: conn, team: "local" };
  const first = setupTeams[0] ? (setupTeams[0].slug || setupTeams[0].name) : "local";
  return { connection: conn, team: setupTeam || first };
}

/** The remote connection's teams, for the banner picker and the default scope. */
function loadSetupTeams(): void {
  const conn = setupScope().connection;
  if (conn.id === "local") { setupTeams = []; return; }
  fetchTeams({ connection: conn, team: "local" })
    .then((list) => { setupTeams = list || []; if (bodyEl?.isConnected) renderSetup(); })
    .catch(() => { setupTeams = []; });
}

function setupConnSelectable(c: Connection): boolean {
  return c.id === "local" || Boolean(c.auth === "keycloak" && c.refreshToken && signedInUser(c));
}

function selectSetupConn(c: Connection): void {
  if ((setupConn?.id ?? "local") === c.id) return;
  setupConn = c;
  setupTeam = null;
  setupTeams = [];
  poolCache = [];
  renderSetup();
  loadSetupTeams();
}

type SettingsTab = "setup" | "theme" | "display" | "connections" | "secrets" | "computers" | "mobile";
let activeTab: SettingsTab = "setup";

function renderTabs(): void {
  if (!navEl) return;
  navEl.innerHTML = "";
  const tabs: [SettingsTab, string][] = [["setup", "Setup"], ["theme", "Theme"], ["display", "Display"], ["connections", "Connections"], ["secrets", "Secrets"], ["computers", "Computers"], ["mobile", "Mobile"]];
  for (const [id, label] of tabs) {
    const item = el("div", `settings-nav-item${id === activeTab ? " active" : ""}`, label);
    item.addEventListener("click", () => {
      if (activeTab === id) return;
      activeTab = id;
      renderTabs();
      renderActiveTab();
    });
    navEl.appendChild(item);
  }
}

function renderActiveTab(): void {
  if (activeTab === "mobile") renderMobileTab();
  else if (activeTab === "theme") renderThemeTab();
  else if (activeTab === "display") renderDisplayTab();
  else if (activeTab === "connections" || activeTab === "secrets" || activeTab === "computers") {
    // Like Setup, these act on the server Setup is configuring.
    bodyEl.innerHTML = "";
    const section = el("div", "setup-section");
    bodyEl.appendChild(section);
    const draw = activeTab === "connections" ? renderConnectionsTab : activeTab === "secrets" ? renderSecretsTab : renderComputersTab;
    draw(section, setupScope());
  }
  else renderSetup();
}

// Display: the web app's Display section, the parts a desktop chat has.
function renderDisplayTab(): void {
  bodyEl.innerHTML = "";
  const section = el("div", "setup-section");
  section.appendChild(el("h3", "setup-section-title", "Display"));
  const body = el("div", "setup-section-body");
  section.appendChild(body);
  bodyEl.appendChild(section);

  const choice = <T extends string>(label: string, hint: string, name: string, options: [T, string][], current: T, set: (v: T) => void) => {
    body.appendChild(el("div", "theme-label", label));
    const row = el("div", "theme-modes");
    for (const [id, text] of options) {
      const b = el("button", `theme-mode${current === id ? " active" : ""}`, text) as HTMLButtonElement;
      b.dataset.testid = `display-${name}-${id}`;
      b.addEventListener("click", () => { set(id); renderDisplayTab(); });
      row.appendChild(b);
    }
    body.appendChild(row);
    body.appendChild(el("div", "display-hint", hint));
  };
  choice("Message width", "How wide a conversation runs in a large window.", "width", WIDTHS, getMessageWidth(), setMessageWidth);
  choice("Density", "How much space sits between messages.", "density", DENSITIES, getDensity(), setDensity);

  body.appendChild(el("div", "theme-label", "Tool calls"));
  const lab = el("label", "display-check");
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = getToolCallsExpanded();
  box.dataset.testid = "display-tools-expanded";
  box.addEventListener("change", () => setToolCallsExpanded(box.checked));
  lab.appendChild(box);
  lab.appendChild(el("span", "", "Expand by default"));
  body.appendChild(lab);
  body.appendChild(el("div", "display-hint", "List every tool call in a reply without a click. Applies to messages drawn from now on."));
}

// Theme: the web app's Theme section (mode + color preset), same presets.
function renderThemeTab(): void {
  bodyEl.innerHTML = "";
  const section = el("div", "setup-section");
  section.appendChild(el("h3", "setup-section-title", "Theme"));
  const body = el("div", "setup-section-body");
  section.appendChild(body);
  bodyEl.appendChild(section);

  body.appendChild(el("div", "theme-label", "Mode"));
  const modes = el("div", "theme-modes");
  for (const [id, label] of [["light", "☀  Light"], ["dark", "☾  Dark"]] as [ThemeMode, string][]) {
    const b = el("button", `theme-mode${getMode() === id ? " active" : ""}`, label) as HTMLButtonElement;
    b.dataset.testid = `theme-mode-${id}`;
    b.addEventListener("click", () => { setMode(id); renderThemeTab(); });
    modes.appendChild(b);
  }
  body.appendChild(modes);

  body.appendChild(el("div", "theme-label", "Color preset"));
  const grid = el("div", "theme-presets");
  const mode = getMode();
  const tile = (id: ColorPreset | null, name: string, colors: string[]) => {
    const t = el("button", `theme-preset${getPreset() === id ? " active" : ""}`) as HTMLButtonElement;
    t.dataset.testid = `theme-preset-${id || "default"}`;
    const sw = el("div", "theme-swatch");
    sw.style.background = colors[0];
    for (const c of colors.slice(1)) { const dot = el("span", "theme-dot"); dot.style.background = c; sw.appendChild(dot); }
    t.appendChild(sw);
    t.appendChild(el("div", "theme-preset-name", name));
    t.addEventListener("click", () => { setPreset(id); renderThemeTab(); });
    grid.appendChild(t);
  };
  tile(null, "Default", mode === "dark" ? ["#282c34", "#abb2bf", "#61afef", "#21252b"] : ["#fafafa", "#383a42", "#4078f2", "#f0f0f0"]);
  for (const [id, name] of PRESET_NAMES) {
    const c = COLOR_PRESETS[mode][id];
    tile(id, name, [c.bg, c.text, c.primary, c.card]);
  }
  body.appendChild(grid);
}

function renderMobileTab(): void {
  bodyEl.innerHTML = "";
  const section = el("div", "setup-section");
  section.appendChild(el("h3", "setup-section-title", "Mobile"));
  const root = el("div", "setup-section-body");
  section.appendChild(root);
  bodyEl.appendChild(section);
  renderMobilePairing(root);
}

/** Panel dispose — closing the tab commits the "done configuring" moment. */
export function disposeSettingsPanel(): void {
  const cb = onCloseCb;
  onCloseCb = null;
  cb?.();
}

let bodyEl: HTMLElement;
let navEl: HTMLElement | null = null;
let connRoot: HTMLElement;   // content container for the Connections section
let agentRoot: HTMLElement;  // content container for the Agents section
let modelsRoot: HTMLElement | null = null;
let modelsStatusEl: HTMLElement | null = null;
// Section-header status chips (webapp Setup's checklist semantics: each
// section says at a glance whether it's done or what's missing).
let connStatusEl: HTMLElement;
let agentStatusEl: HTMLElement;
let serversStatusEl: HTMLElement;

// Single Setup screen: Connections and Agents stacked as two sections, so Agents
// is never hidden behind a tab (mirrors the web app's Setup wizard, where users
// kept missing that they still needed to create an agent).
function renderSetup(): void {
  if (activeTab !== "setup") { activeTab = "setup"; renderTabs(); }
  bodyEl.innerHTML = "";
  const connSection = el("div", "setup-section");
  const connTitle = el("h3", "setup-section-title", "Credentials");
  connStatusEl = el("span", "section-status", "");
  connTitle.appendChild(connStatusEl);
  connSection.appendChild(connTitle);
  connRoot = el("div", "setup-section-body");
  connSection.appendChild(connRoot);

  const agentSection = el("div", "setup-section");
  const agentTitle = el("h3", "setup-section-title", "Agents");
  agentStatusEl = el("span", "section-status", "");
  agentTitle.appendChild(agentStatusEl);
  agentSection.appendChild(agentTitle);
  agentSection.appendChild(
    el("p", "settings-intro", "The model here is the agent's default — override it per channel from the channel's model selector."),
  );
  agentRoot = el("div", "setup-section-body");
  agentSection.appendChild(agentRoot);

  // No tools section: Setup is host-scoped infrastructure (credentials, agents,
  // servers) — the minimum path to "usable". Tool connectors are team-scoped
  // apps, reached from a place (Ctrl+K → "Open app: …"), so the connection you
  // make is unambiguous about whose data it touches (see the 2026-07-23
  // tools-scoping discussion: capability follows agent, authority follows team).

  const serversSection = el("div", "setup-section");
  const serversTitle = el("h3", "setup-section-title", "Servers");
  serversStatusEl = el("span", "section-status", "");
  serversTitle.appendChild(serversStatusEl);
  serversSection.appendChild(serversTitle);
  serversRoot = el("div", "setup-section-body");
  serversSection.appendChild(serversRoot);

  // Models — the read-only derived noun: credentials unlock models.
  // Collapsible, collapsed by default (webapp parity): the list is reference
  // material, not a step — the count in the header tells the setup story.
  const modelsSection = el("div", "setup-section");
  const modelsTitle = el("h3", "setup-section-title collapsible collapsed", "Models");
  modelsStatusEl = el("span", "section-status", "");
  modelsTitle.appendChild(modelsStatusEl);
  const chevron = el("span", "collapse-chevron", "▸");
  modelsTitle.insertBefore(chevron, modelsTitle.firstChild);
  modelsSection.appendChild(modelsTitle);
  const modelsIntro = el("p", "settings-intro", "Unlocked by your credentials. Pick one for an agent below, or per channel from the channel's model selector.");
  modelsSection.appendChild(modelsIntro);
  modelsRoot = el("div", "setup-section-body");
  modelsRoot.style.display = "none";
  modelsIntro.style.display = "none";
  modelsSection.appendChild(modelsRoot);
  modelsTitle.addEventListener("click", () => {
    const open = modelsRoot!.style.display !== "none";
    modelsRoot!.style.display = open ? "none" : "";
    modelsIntro.style.display = open ? "none" : "";
    chevron.textContent = open ? "▸" : "▾";
    modelsTitle.classList.toggle("collapsed", open);
  });

  // The loud root label: which node the chain below configures.
  const scopeConn = setupScope().connection;
  const banner = el("div", `setup-scope-banner${scopeConn.id === "local" ? "" : " remote"}`);
  banner.append(
    el("span", "scope-banner-label", "Configuring "),
    el("span", "scope-banner-name", scopeConn.name),
  );
  if (scopeConn.id !== "local") {
    // Team picker: a multi-user server keeps credentials, agents and models per team.
    const teamSel = document.createElement("select");
    teamSel.className = "settings-input";
    teamSel.style.width = "auto";
    teamSel.style.marginLeft = "8px";
    const current = setupScope().team;
    if (!setupTeams.length) {
      const o = document.createElement("option"); o.value = current; o.textContent = current; teamSel.appendChild(o);
    }
    for (const t of setupTeams) {
      const slug = t.slug || t.name;
      const o = document.createElement("option");
      o.value = slug; o.textContent = t.name || slug; o.selected = slug === current;
      teamSel.appendChild(o);
    }
    teamSel.addEventListener("change", () => { setupTeam = teamSel.value; poolCache = []; renderSetup(); });
    banner.append(el("span", "scope-banner-label", " · team "), teamSel);
  }
  banner.append(
    el("span", "scope-banner-note",
      scopeConn.id === "local"
        ? " — the credentials, models, and agents below live on this computer. Select a server above to configure it instead."
        : " — the credentials, models, and agents below live on this server, in that team. Select a server above to configure a different one."),
  );

  // Sessions — one recovery action: end every live CLI session on this server
  // (a wedged bridge, a CLI update to pick up). Collapsed like Models: it's a
  // tool, not a setup step.
  const sessionsSection = el("div", "setup-section");
  const sessionsTitle = el("h3", "setup-section-title collapsible collapsed", "Sessions");
  const sessionsChevron = el("span", "collapse-chevron", "▸");
  sessionsTitle.insertBefore(sessionsChevron, sessionsTitle.firstChild);
  sessionsSection.appendChild(sessionsTitle);
  const sessionsRoot = el("div", "setup-section-body");
  sessionsRoot.style.display = "none";
  sessionsRoot.appendChild(
    el("p", "settings-intro", "Ends every running session for your agents. Conversations resume on their next message."),
  );
  const restartRow = el("div", "sessions-restart-row");
  const restartBtn = el("button", "settings-mini-btn", "Restart All Sessions") as HTMLButtonElement;
  const restartStatus = el("span", "section-status", "");
  restartRow.append(restartBtn, restartStatus);
  sessionsRoot.appendChild(restartRow);
  sessionsSection.appendChild(sessionsRoot);
  sessionsTitle.addEventListener("click", () => {
    const open = sessionsRoot.style.display !== "none";
    sessionsRoot.style.display = open ? "none" : "";
    sessionsChevron.textContent = open ? "▸" : "▾";
    sessionsTitle.classList.toggle("collapsed", open);
  });
  restartBtn.addEventListener("click", () => void restartAllSessionsFromSetup(restartBtn, restartStatus));

  bodyEl.append(serversSection, banner, connSection, modelsSection, agentSection, sessionsSection);
  renderConnections();
  renderModelsLens();
  renderAgents();
  renderServers();
}



/** "Restart All Sessions" — acts on the server the Setup screen is configuring. */
async function restartAllSessionsFromSetup(btn: HTMLButtonElement, status: HTMLElement): Promise<void> {
  const ok = await ask("Ends every running session for your agents. Conversations resume on their next message.",
                       { title: "Restart All Sessions", kind: "warning", okLabel: "Restart all", cancelLabel: "Cancel" });
  if (!ok) return;
  btn.disabled = true;
  status.className = "section-status";
  status.textContent = " restarting…";
  try {
    const r = await restartAllSessions(setupScope());
    const n = r.killed ?? 0;
    status.className = "section-status ok";
    status.textContent = ` Restarted ${n} session${n === 1 ? "" : "s"}`;
  } catch (e) {
    status.className = "section-status warn";
    status.textContent = ` failed: ${e instanceof Error ? e.message : e}`;
  } finally {
    btn.disabled = false;
    setTimeout(() => { if (status.className !== "section-status warn") status.textContent = ""; }, 6000);
  }
}

async function renderModelsLens(): Promise<void> {
  if (!modelsRoot) return;
  await refreshPool();
  modelsRoot.innerHTML = "";
  const count = poolCache.reduce((n, g) => n + g.models.length, 0);
  if (modelsStatusEl) modelsStatusEl.textContent = count ? `${count} available` : "";
  if (!count) {
    modelsRoot.appendChild(el("p", "settings-intro muted", "No models yet — add a credential above."));
    return;
  }
  for (const g of poolCache) {
    const head = el("div", "pool-provider-label", g.provider);
    modelsRoot.appendChild(head);
    for (const m of g.models) {
      const row = el("div", "pool-model-row");
      const mode = m.credentialMode
        ? ` (${m.credentialMode === "subscription" ? "subscription" : "per-token"})` : "";
      const name = el("span", "pool-model-name", m.displayName);
      const cred = el("span", "pool-cred", ` · ${m.credentialName || "local"}${mode}`);
      row.append(name, cred);
      modelsRoot.appendChild(row);
    }
  }
}

// ---- Mobile access (LAN pairing) ----
// The sidecar mints the pairing payload; we just show it. Loopback-only on
// the backend, so this card is the sole place the token becomes visible.
async function renderMobilePairing(root: HTMLElement): Promise<void> {
  root.innerHTML = "";
  const base = "http://127.0.0.1:5000/mux";
  try {
    const res = await fetch(`${base}/pairing`);
    if (!res.ok) throw new Error(String(res.status));
    const info = (await res.json()) as { url: string; token: string };
    root.appendChild(
      el("p", "settings-intro",
        "Scan from the LIT mobile app (phone on the same wifi) to see your channels there."),
    );
    const img = document.createElement("img");
    img.src = `${base}/pairing/qr.svg`;
    img.alt = "Mobile pairing QR";
    img.style.cssText =
      "width:240px;height:240px;background:#fff;padding:12px;border-radius:8px;display:block;margin:8px 0;";
    root.appendChild(img);
    const manual = el("p", "settings-intro",
      `Manual entry — URL: ${info.url}  ·  Token: ${info.token}`);
    manual.style.userSelect = "text";
    root.appendChild(manual);
  } catch {
    root.appendChild(
      el("p", "settings-intro",
        "Pairing unavailable — backend not running with a LAN token (restart via start.sh, or this build predates mobile access)."),
    );
  }
}

// ---- Servers (connections to LIT hosts) ----
// A connection makes a remote host's teams/channels/agents reachable — the
// desktop stays a client; agents run on the host you're connected to
// (docs/plans/address-model.md). Local is always present and needs no auth.

let serversRoot: HTMLElement;

/** What the "Link this computer" toggle last reported, per connection — survives the
 *  re-render that follows every attempt. */
const linkStatusByConn = new Map<string, { text: string; error: boolean }>();

function renderServers(): void {
  serversRoot.innerHTML = "";
  const active = getActiveConnection();

  const remotes = getConnections().filter((c) => c.id !== "local").length;
  serversStatusEl.textContent = remotes ? `local + ${remotes} remote` : "local only";
  serversStatusEl.className = "section-status ok";

  serversRoot.appendChild(
    el("p", "settings-intro", "A server is a LIT server this app can reach. This computer is built in; add a server to work on a remote one too."),
  );

  const list = el("div", "cred-list");
  for (const c of getConnections()) {
    // Same card grammar as credentials and agents: name + badges left,
    // status + actions right.
    const card = el("div", "cred-card");
    const isSetupRoot = (setupConn?.id ?? "local") === c.id;
    if (isSetupRoot) card.classList.add("setup-root");
    if (setupConnSelectable(c)) {
      card.classList.add("selectable");
      card.title = isSetupRoot ? "" : `Configure ${c.name}'s credentials and agents`;
      card.addEventListener("click", () => selectSetupConn(c));
    }
    const head = el("div", "cred-head conn-head");
    const left = el("div", "cred-head-left");
    left.append(
      el("span", "cred-name", c.name),
      el("span", "cred-badge", c.url),
    );
    if (isSetupRoot) left.appendChild(el("span", "cred-badge setup-root-chip", "Configuring"));
    if (c.auth === "keycloak") {
      const user = signedInUser(c);
      if (c.refreshToken && user) left.appendChild(el("span", "cred-badge mode-subscription", user));
    }
    const right = el("div", "conn-head-right");
    if (c.auth === "keycloak" && !(c.refreshToken && signedInUser(c))) {
      const signIn = el("button", "settings-mini-btn", "Sign in") as HTMLButtonElement;
      signIn.addEventListener("click", (e) => { e.stopPropagation(); deviceSignIn(c, head, signIn); });
      right.appendChild(signIn);
    }
    if (c.id === active.id) {
      right.appendChild(el("span", "cred-status ok", "Connected"));
    } else {
      const use = el("button", "settings-mini-btn", "Connect") as HTMLButtonElement;
      use.addEventListener("click", (e) => {
        e.stopPropagation();
        const activate = () => {
          setActiveConnectionId(c.id);
          // Same precedent as team flips (and VS Code remotes): the whole
          // workspace scopes to the place — a reload swaps it cleanly.
          window.location.reload();
        };
        // Connect means the whole motion: authenticate if needed, then switch.
        // (Users read "Connect" as "get me onto this server" — honor that.)
        if (c.auth === "keycloak" && !(c.refreshToken && signedInUser(c))) {
          void deviceSignIn(c, head, use, activate);
        } else {
          activate();
        }
      });
      right.appendChild(use);
    }
    if (c.id !== "local") {
      const rm = el("button", "settings-mini-btn ghost", "Remove") as HTMLButtonElement;
      rm.addEventListener("click", (e) => {
        e.stopPropagation();
        removeConnection(c.id);
        renderServers();
      });
      right.appendChild(rm);
    }
    head.append(left, right);
    card.appendChild(head);
    // Presence v1: offer this desktop to the server's web portal. Only
    // meaningful on signed-in keycloak connections (the pipe reuses that
    // identity). The desktop dials out; toggling off closes the pipe now.
    if (c.id !== "local" && c.auth === "keycloak" && c.refreshToken && signedInUser(c)) {
      // The card itself selects the configured connection on click and re-renders
      // the list. A click on a checkbox inside it would bubble there, the input
      // would be replaced mid-click, and the browser drops the change event of a
      // disconnected input — the toggle ticked, unticked and did nothing (porch VM,
      // 2.5.19/2.5.20, 2026-10-28). Clicks on these rows stay in the rows.
      const raRow = el("div", "conn-remote-row");
      raRow.addEventListener("click", (e) => e.stopPropagation());
      const raLabel = el("label", "conn-remote-label");
      const raBox = document.createElement("input");
      raBox.type = "checkbox";
      raBox.checked = !!c.remoteAccess;
      raBox.addEventListener("change", () => {
        setRemoteAccess(c.id, raBox.checked);
      });
      raLabel.append(raBox, document.createTextNode(
        ` Remote access — let me open this desktop's channels from ${c.name}'s web portal`));
      raRow.appendChild(raLabel);
      card.appendChild(raRow);

      // Host affinity: lend this computer's hands to channels that live on the
      // server. The toggle runs `lit link` / `lit unlink` through the sidecar;
      // the link outlives the app (always-on user services).
      const lkRow = el("div", "conn-remote-row");
      lkRow.addEventListener("click", (e) => e.stopPropagation());
      const lkLabel = el("label", "conn-remote-label");
      const lkBox = document.createElement("input");
      lkBox.type = "checkbox";
      lkBox.checked = !!c.linked;
      const lkText = document.createTextNode(c.linked
        ? ` Link this computer — channels on ${c.name} can run here (linked as "${c.linked.name}")`
        : ` Link this computer — let channels on ${c.name} run with this computer's files and tools`);
      // The toggle reports in the card, never in a dialog: the first Windows test
      // (2.5.19, 2026-10-28) ticked, failed and unticked in under a second with
      // nothing on screen — the dialog never appeared and the error was lost.
      const lkStatus = el("div", "conn-link-status");
      const st = linkStatusByConn.get(c.id);
      const showStatus = (text: string, error: boolean, busy: boolean) => {
        lkStatus.textContent = text;
        lkStatus.hidden = !text;
        lkStatus.classList.toggle("is-error", error);
        lkStatus.classList.toggle("is-busy", busy);
      };
      showStatus(st?.text || "", !!st?.error, false);
      lkBox.addEventListener("change", async () => {
        lkBox.disabled = true;
        const linking = lkBox.checked;
        linkStatusByConn.set(c.id, { text: linking ? "Linking… installing the hands service on this computer (about half a minute)." : "Unlinking…", error: false });
        showStatus(linkStatusByConn.get(c.id)!.text, false, true);
        try {
          if (linking) await linkThisComputer(c); else await unlinkThisComputer(c);
          const now = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
          linkStatusByConn.set(c.id, { text: linking ? `Linked at ${now}. Channels on ${c.name} can now run here.` : `Unlinked at ${now}.`, error: false });
        } catch (e: any) {
          const msg = (e && (e.message || (typeof e === "string" ? e : JSON.stringify(e)))) || "unknown error";
          linkStatusByConn.set(c.id, { text: `${linking ? "Link" : "Unlink"} failed: ${msg}`, error: true });
        }
        renderServers();
      });
      lkLabel.append(lkBox, lkText);
      lkRow.appendChild(lkLabel);
      card.appendChild(lkRow);
      card.appendChild(lkStatus);   // always in the card: the first build only attached it when it already had text, so "Linking…" never showed
    }
    list.appendChild(card);
  }
  serversRoot.appendChild(list);

  // Add-server form. Auth server + realm are only needed until servers expose
  // auth discovery; leaving them blank means "no auth" (e.g. a LAN box).
  // Add-flow opens a focused screen with a Back return — the same pattern as
  // the credential wizard and the agent form. One flow, one screen.
  const reveal = el("button", "settings-primary-btn", "+ Add server") as HTMLButtonElement;
  reveal.addEventListener("click", () => openAddConnection());
  serversRoot.appendChild(reveal);
}

/** Focused add-connection screen. ONE field: the server URL. The server's
 *  /mux/connect-info answers with its name and sign-in details (auth server,
 *  realm), so nobody types a realm. A server that does not answer (older, or an
 *  open LAN box) falls back to the manual fields. */
function openAddConnection(): void {
  bodyEl.innerHTML = "";
  const back = el("button", "settings-mini-btn ghost", "← Back to setup");
  back.addEventListener("click", () => renderSetup());
  bodyEl.appendChild(back);

  const panel = el("div", "cred-wizard");
  panel.appendChild(el("div", "wizard-step-label", "Add a server"));
  panel.appendChild(el("p", "settings-intro", "Paste the server's address — https://app.jov.ai, or http://192.168.1.20:8080 for a box on your network. The server tells the app how to sign in."));

  const mkInput = (placeholder: string): HTMLInputElement => {
    const i = document.createElement("input");
    i.className = "settings-input wide";
    i.placeholder = placeholder;
    return i;
  };
  const urlInput = mkInput("Server URL (https://app.jov.ai)");
  const found = el("div", "settings-hint");
  found.style.display = "none";
  const manual = el("div");
  manual.style.display = "none";
  const nameInput = mkInput("Name (e.g. JovAI)");
  const authInput = mkInput("Auth server (https://auth.lit.ai) — optional");
  const realmInput = mkInput("Realm (JOV-AI) — optional");
  manual.append(el("p", "settings-intro", "This server did not describe itself — fill these in by hand (blank auth = open LAN box)."), nameInput, authInput, realmInput);

  const add = el("button", "settings-primary-btn", "Add server") as HTMLButtonElement;
  const err = el("div", "settings-error");
  err.style.display = "none";

  // What the server says about itself, once the URL is in.
  let info: { name?: string; auth?: { type?: string; server?: string; realm?: string } } | null = null;
  let discovering = false;
  const discover = async (): Promise<void> => {
    const rawUrl = urlInput.value.trim().replace(/\/+$/, "");
    if (!/^https?:\/\//.test(rawUrl) || discovering) return;
    discovering = true;
    found.textContent = "Asking the server…";
    found.style.display = "";
    try {
      const res = await hostFetch(`${rawUrl}/mux/connect-info`, { method: "GET" });
      info = res.ok ? await res.json() : null;
    } catch {
      info = null;
    }
    discovering = false;
    if (info && info.name) {
      const a = info.auth || {};
      found.textContent = a.type === "keycloak"
        ? `${info.name} — sign-in via ${a.server} (${a.realm})`
        : `${info.name} — no sign-in (single-user server)`;
      manual.style.display = "none";
    } else {
      found.textContent = "";
      found.style.display = "none";
      manual.style.display = "";
    }
  };
  urlInput.addEventListener("change", () => { void discover(); });
  urlInput.addEventListener("blur", () => { void discover(); });

  add.addEventListener("click", async () => {
    const rawUrl = urlInput.value.trim().replace(/\/+$/, "");
    if (!rawUrl) {
      err.textContent = "A server URL is required.";
      err.style.display = "";
      return;
    }
    if (!info && manual.style.display === "none") await discover();
    const a = info?.auth || {};
    const name = (info?.name || nameInput.value.trim() || rawUrl.replace(/^https?:\/\//, ""));
    const authUrl = (a.type === "keycloak" && a.server ? a.server : authInput.value.trim()).replace(/\/+$/, "");
    const realm = a.type === "keycloak" && a.realm ? a.realm : (realmInput.value.trim() || undefined);
    const conn: Connection = {
      id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || `srv-${Date.now()}`,
      name,
      url: rawUrl,
      auth: authUrl ? "keycloak" : "none",
      authUrl: authUrl || undefined,
      realm,
    };
    saveConnection(conn);
    renderSetup();
  });

  panel.append(urlInput, found, manual, add, err);
  bodyEl.appendChild(panel);
}

/** Device-flow sign-in: open the browser to the verification URL, show the
 *  code, poll until approved. One sign-in lasts the Keycloak SSO session —
 *  the 5-minute access tokens refresh themselves from then on. */
async function deviceSignIn(
  conn: Connection,
  row: HTMLElement,
  btn: HTMLButtonElement,
  onSuccess?: () => void,
): Promise<void> {
  btn.disabled = true;
  const status = el("span", "settings-empty", " starting…");
  row.appendChild(status);
  try {
    const start = await startDeviceAuth(conn);
    status.textContent = ` code ${start.user_code} — approve in the browser…`;
    await openExternal(start.verification_uri_complete);
    const deadline = Date.now() + start.expires_in * 1000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.max(start.interval, 5) * 1000));
      if (await pollDeviceToken(conn, start.device_code)) {
        // The place catalog (palette "Open workspace tab: …", starred places)
        // skipped this connection at boot because it was signed out; tell the
        // shell so its teams appear now, not after a restart (2026-11-02).
        window.dispatchEvent(new CustomEvent("lit-connection-signed-in", { detail: { connectionId: conn.id } }));
        if (onSuccess) onSuccess();
        else renderServers();
        return;
      }
    }
    status.textContent = " sign-in timed out — try again";
    btn.disabled = false;
  } catch (e) {
    status.textContent = ` sign-in failed: ${e instanceof Error ? e.message : e}`;
    btn.disabled = false;
  }
}

// --- Connections tab -------------------------------------------------------

/** Settings restored at launch asks before the engine answers (it takes up to a
 *  minute on a cold Windows start); the sections then said "Failed to load" until
 *  the tab was closed and reopened. Keep asking for a while before saying so. */
async function untilEngineAnswers<T>(load: () => Promise<T>, stillWanted: () => boolean): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await load(); }
    catch (e) {
      if (i >= 30 || !stillWanted() || String(e).includes("AUTH_REQUIRED")) throw e;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function renderConnections(): Promise<void> {
  const root = connRoot;
  root.innerHTML = "";
  root.appendChild(el("div", "settings-loading", "Loading…"));
  let creds: Credential[] = [];
  try {
    creds = await untilEngineAnswers(() => listCredentials(setupScope().team, setupScope()), () => root.isConnected);
  } catch (e) {
    root.innerHTML = "";
    root.appendChild(el("div", "settings-error", "Failed to load credentials."));
    return;
  }
  root.innerHTML = "";

  const connected = creds.filter((c) => statusMeta(c.status).cls === "ok").length;
  if (creds.length === 0) {
    connStatusEl.textContent = "none yet";
    connStatusEl.className = "section-status warn";
  } else if (connected === creds.length) {
    connStatusEl.textContent = `${connected} connected`;
    connStatusEl.className = "section-status ok";
  } else {
    connStatusEl.textContent = `${connected} of ${creds.length} connected`;
    connStatusEl.className = "section-status warn";
  }

  const intro = el("p", "settings-intro", "A Credential is a subscription login or a metered API key that you bind to agents.");
  root.appendChild(intro);

  if (creds.length === 0) {
    const empty = el("div", "settings-empty");
    empty.append(
      el("p", undefined, "No credentials yet."),
      el("p", "muted", "Add your Claude subscription or an API key to get started."),
      el("p", "muted", "Using local models (Ollama)? No credential needed — skip straight to creating an agent."),
    );
    root.appendChild(empty);
  }

  const list = el("div", "cred-list");
  for (const c of creds) list.appendChild(credCard(c));
  root.appendChild(list);

  const add = el("button", "settings-primary-btn", "+ New credential");
  add.addEventListener("click", () => openCreateWizard());
  root.appendChild(add);
}

function credCard(c: Credential): HTMLElement {
  const card = el("div", "cred-card");
  const head = el("div", "cred-head");
  const sm = statusMeta(c.status);

  const left = el("div", "cred-head-left");
  left.append(
    el("span", "cred-name", c.name || c.id || "Default"),
    el("span", "cred-badge vendor", vendorMeta(c.vendor).label),
    el("span", `cred-badge mode mode-${c.mode}`, modeLabel(c.vendor, c.mode)),
  );
  const status = el("span", `cred-status ${sm.cls}`, sm.label);
  head.append(left, status);
  card.appendChild(head);

  const detail = el("div", "cred-detail");
  detail.style.display = "none";
  card.appendChild(detail);

  head.addEventListener("click", () => {
    const open = detail.style.display !== "none";
    detail.style.display = open ? "none" : "";
    if (!open) renderCredDetail(detail, c);
  });
  return card;
}

async function renderCredDetail(detail: HTMLElement, c: Credential): Promise<void> {
  detail.innerHTML = "";
  detail.appendChild(el("div", "cred-detail-line muted", "Loading status…"));
  const backend = backendForVendorMode(c.vendor, c.mode);
  let st;
  try {
    st = await fetchBackendStatus(backend, c.id || undefined, setupScope());
  } catch {
    st = null;
  }
  detail.innerHTML = "";

  // Status
  const sm = statusMeta(st?.auth_status || c.status);
  const statusRow = el("div", "cred-detail-line");
  statusRow.append(el("span", "k", "Status"), el("span", `v ${sm.cls}`, sm.label));
  detail.appendChild(statusRow);

  if (st?.token_details?.expires_in) {
    const r = el("div", "cred-detail-line");
    r.append(el("span", "k", "Expires"), el("span", "v", st.token_details.expires_in));
    detail.appendChild(r);
  }
  if (st?.token_details?.scopes?.length) {
    const r = el("div", "cred-detail-line");
    const chips = el("span", "v scopes");
    for (const s of st.token_details.scopes) chips.appendChild(el("span", "scope-chip", s));
    r.append(el("span", "k", "Scopes"), chips);
    detail.appendChild(r);
  }

  if (!c.is_default && c.id) {
    // Rename
    const renameRow = el("div", "cred-action-row");
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.value = c.name;
    nameInput.className = "settings-input";
    const renameBtn = el("button", "settings-mini-btn", "Rename");
    renameBtn.addEventListener("click", async () => {
      renameBtn.textContent = "…";
      try {
        await updateCredential(c.id!, { name: nameInput.value.trim() }, setupScope().team, setupScope());
        c.name = nameInput.value.trim();
        renderConnections();
      } catch { renameBtn.textContent = "Failed"; }
    });
    renameRow.append(nameInput, renameBtn);
    detail.appendChild(renameRow);

    // Rotate API key (metered)
    if (c.mode === "api_key") {
      const vm = vendorMeta(c.vendor);
      const keyRow = el("div", "cred-action-row");
      const keyInput = document.createElement("input");
      keyInput.type = "password";
      keyInput.placeholder = vm.keyPlaceholder;
      keyInput.className = "settings-input";
      const keyBtn = el("button", "settings-mini-btn", "Update key");
      keyBtn.addEventListener("click", async () => {
        if (!keyInput.value.trim()) return;
        keyBtn.textContent = "…";
        try {
          await setCredentialApiKey(c.id!, keyInput.value.trim());
          keyInput.value = "";
          renderCredDetail(detail, c);
        } catch { keyBtn.textContent = "Failed"; }
      });
      keyRow.append(keyInput, keyBtn);
      detail.appendChild(keyRow);
      const link = el("a", "settings-link", "Get an API key →");
      (link as HTMLAnchorElement).href = "#";
      link.addEventListener("click", (e) => { e.preventDefault(); openExternal(vm.keyUrl); });
      detail.appendChild(link);
    }

    // Re-auth (subscription)
    if (c.mode === "subscription") {
      const reauth = el("button", "settings-mini-btn", sm.cls === "ok" ? "Re-authenticate" : "Connect");
      reauth.addEventListener("click", () => runOAuth(detail, c, undefined, undefined, setupScope()));
      detail.appendChild(reauth);
    }

    // Delete
    const del = el("button", "settings-danger-link", "Delete credential");
    del.addEventListener("click", async () => {
      if (!confirm(`Delete credential "${c.name}"?`)) return;
      try { await deleteCredential(c.id!, setupScope().team, setupScope()); renderConnections(); } catch {}
    });
    detail.appendChild(del);
  }
}

// --- Create wizard ---------------------------------------------------------

function openCreateWizard(): void {
  const state: { vendor?: Vendor; mode?: CredMode; name?: string } = {};
  const panel = el("div", "cred-wizard");
  const render = () => {
    panel.innerHTML = "";
    if (!state.vendor) return stepVendor();
    if (!state.mode) return stepMode();
    return stepName();
  };

  const stepVendor = () => {
    panel.appendChild(el("div", "wizard-step-label", "Step 1 · Choose a provider"));
    const grid = el("div", "wizard-grid");
    for (const v of VENDORS) {
      const cardBtn = el("button", "wizard-card");
      cardBtn.append(el("div", "wizard-card-title", v.label), el("div", "wizard-card-blurb", v.blurb));
      cardBtn.addEventListener("click", () => { state.vendor = v.id; state.mode = undefined; render(); });
      grid.appendChild(cardBtn);
    }
    panel.appendChild(grid);
  };

  const stepMode = () => {
    const vm = vendorMeta(state.vendor!);
    panel.appendChild(el("div", "wizard-step-label", `Step 2 · ${vm.label}: how do you pay?`));
    const grid = el("div", "wizard-grid");
    for (const m of vm.modes) {
      const cardBtn = el("button", "wizard-card");
      const blurb = m === "subscription"
        ? "Use an existing plan. Flat cost; sign in once."
        : "Metered API key. Pay only for what you use.";
      cardBtn.append(el("div", "wizard-card-title", modeLabel(state.vendor!, m)), el("div", "wizard-card-blurb", blurb));
      cardBtn.addEventListener("click", () => { state.mode = m; render(); });
      grid.appendChild(cardBtn);
    }
    const back = el("button", "settings-mini-btn ghost", "← Back");
    back.addEventListener("click", () => { state.vendor = undefined; render(); });
    panel.append(grid, back);
  };

  const stepName = () => {
    const vm = vendorMeta(state.vendor!);
    panel.appendChild(el("div", "wizard-step-label", "Step 3 · Name this credential"));
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "settings-input wide";
    nameInput.placeholder = state.mode === "subscription" ? "e.g. My Claude Max" : "e.g. Metered key";
    panel.appendChild(nameInput);

    const isKey = state.mode === "api_key";
    let keyInput: HTMLInputElement | null = null;
    if (isKey) {
      keyInput = document.createElement("input");
      keyInput.type = "password";
      keyInput.className = "settings-input wide";
      keyInput.placeholder = vm.keyPlaceholder;
      panel.appendChild(keyInput);
    }

    const go = el("button", "settings-primary-btn", isKey ? "Create & connect" : "Create & sign in");
    const err = el("div", "settings-error");
    err.style.display = "none";
    go.addEventListener("click", async () => {
      const name = nameInput.value.trim();
      if (!name) { nameInput.focus(); return; }
      if (isKey && !keyInput!.value.trim()) { keyInput!.focus(); return; }
      go.textContent = "Working…";
      go.setAttribute("disabled", "true");
      err.style.display = "none";
      try {
        if (isKey) {
          const refused = await apiKeyRefusal(state.vendor!, keyInput!.value.trim(), setupScope());
          if (refused) throw new Error(refused);
        }
        // The provider's own program has to be on the machine before its sign-in,
        // or its first message, can work.
        const toolHost = el("div", "fr-work");
        panel.appendChild(toolHost);
        const ready = await ensureTool(toolHost, state.vendor!, state.mode!, setupScope(), () => { toolHost.remove(); go.click(); });
        if (!ready) { go.textContent = isKey ? "Create & connect" : "Create & sign in"; go.removeAttribute("disabled"); return; }
        toolHost.remove();
        const cred = await createCredential({ id: slug(name), name, vendor: state.vendor!, mode: state.mode! }, setupScope().team, setupScope());
        // First-run funnel: with zero agents, the only sensible next step after
        // connecting is creating the agent — go straight to that form with the
        // fresh credential preselected instead of dropping back to Setup.
        const funnelToAgent = async () => {
          const agents = await fetchFullAgents(setupScope().team, setupScope()).catch(() => [] as FullAgent[]);
          if (agents.length === 0) {
            pendingAgentId = "new";
            pendingCredentialId = cred.id ?? null;
          }
          renderSetup();
        };
        if (isKey) {
          if (state.vendor === "openai") await codexLoginApiKey(keyInput!.value.trim(), cred.id!, setupScope());
          else await setCredentialApiKey(cred.id!, keyInput!.value.trim(), setupScope().team, setupScope());
          await funnelToAgent();
        } else {
          // subscription → OAuth
          const host = el("div");
          panel.innerHTML = "";
          panel.appendChild(host);
          runOAuth(host, cred, () => void funnelToAgent(), undefined, setupScope());
        }
      } catch (e) {
        go.textContent = isKey ? "Create & connect" : "Create & sign in";
        go.removeAttribute("disabled");
        const why = (e as Error)?.message || "";
        err.textContent = why && !why.startsWith("API ") && !why.startsWith("AUTH_") ? why : "Could not create the credential.";
        err.style.display = "";
      }
    });
    const back = el("button", "settings-mini-btn ghost", "← Back");
    back.addEventListener("click", () => { state.mode = undefined; render(); });
    panel.append(go, err, back);
  };

  // Focused screen: add-flows take over the page with a Back return. Tried
  // inline (2026-07-23) — a half-completed wizard sandwiched between live
  // sections read as three simultaneous states. One flow, one screen.
  bodyEl.innerHTML = "";
  const cancel = el("button", "settings-mini-btn ghost", "← Back to setup");
  cancel.addEventListener("click", () => renderSetup());
  bodyEl.append(cancel, panel);
  render();
}

// OAuth paste-code / device flow, rendered into `host`. Exported so the chat
// panel's inline re-auth card can run the exact same flow in the chat area.
// `onCancel` lets non-settings hosts recover their own UI (default: re-render
// the settings setup screen, the original in-settings behavior).
export async function runOAuth(host: HTMLElement, c: Credential, done?: () => void, onCancel?: () => void, scope: Scope = activeScope()): Promise<void> {
  // Scope determines WHICH SERVER gets authenticated. A chat tab standing on a
  // remote connection must pass its own scope — defaulting to the app-active
  // scope there signs in the wrong machine while the banner keeps telling the
  // truth about the remote one.
  const backend = backendForVendorMode(c.vendor, c.mode);
  host.innerHTML = "";
  host.appendChild(el("div", "cred-detail-line muted", "Starting sign-in…"));
  let session;
  try {
    session = await startOAuth(backend, c.id || undefined, scope);
  } catch {
    host.innerHTML = "";
    host.appendChild(el("div", "settings-error", "Could not start sign-in."));
    const back = el("button", "settings-mini-btn ghost", "← Back");
    back.addEventListener("click", () => (onCancel || renderSetup)());
    host.appendChild(back);
    return;
  }
  host.innerHTML = "";
  const url = session.oauth_url || session.device_url;
  const box = el("div", "oauth-box");
  // The page is opened here. The step used to say "the browser tab that opened"
  // while nothing opened one (Windows newcomer run, 2026-12-07).
  if (url) void openExternal(url);
  box.appendChild(el("div", "oauth-step", url ? "Step 1 — sign in on the page that just opened in your browser." : "Step 1 — sign in in your browser."));
  if (url) {
    const link = el("a", "settings-link", "Page didn't open? Open the sign-in page →");
    (link as HTMLAnchorElement).href = "#";
    link.addEventListener("click", (e) => { e.preventDefault(); openExternal(url); });
    box.appendChild(link);
  }
  if (session.device_code) {
    box.appendChild(el("div", "oauth-step", "Step 2 — enter this code, then approve:"));
    box.appendChild(el("div", "oauth-device-code", session.device_code));
    // Device flow: poll for completion
    box.appendChild(el("div", "oauth-poll muted", "Waiting for approval…"));
    let stopped = false;
    const stop = el("button", "settings-mini-btn ghost", "Cancel");
    stop.addEventListener("click", () => { stopped = true; cancelOAuth(backend, session!.session_id, scope); (onCancel || renderSetup)(); });
    box.appendChild(stop);
    host.appendChild(box);
    const poll = async () => {
      if (stopped || !box.isConnected) return;
      try {
        const s = await oauthStatus(backend, session!.session_id, scope);
        if (s.status === "authenticated") { if (done) done(); return; }
        if (s.status === "failed" || s.status === "cancelled") {
          box.appendChild(el("div", "settings-error", "Sign-in failed."));
          return;
        }
      } catch {}
      setTimeout(poll, 2500);
    };
    setTimeout(poll, 2500);
    return;
  }
  // Paste-code flow
  box.appendChild(el("div", "oauth-step", "Step 2 — paste the authentication code:"));
  const codeInput = document.createElement("input");
  codeInput.type = "text";
  codeInput.className = "settings-input wide";
  codeInput.placeholder = "Paste code here";
  box.appendChild(codeInput);
  const submit = el("button", "settings-primary-btn", "Submit code");
  const err = el("div", "settings-error");
  err.style.display = "none";
  submit.addEventListener("click", async () => {
    if (!codeInput.value.trim()) return;
    submit.textContent = "Verifying…";
    submit.setAttribute("disabled", "true");
    try {
      const r = await submitOAuthCode(backend, session!.session_id, codeInput.value.trim(), scope);
      if (r.status === "authenticated" || !r.error) { if (done) done(); else (onCancel || renderSetup)(); }
      else throw new Error(r.error || "failed");
    } catch {
      submit.textContent = "Submit code";
      submit.removeAttribute("disabled");
      err.textContent = "That code didn't work. Try again.";
      err.style.display = "";
    }
  });
  const cancel = el("button", "settings-mini-btn ghost", "Cancel");
  cancel.addEventListener("click", () => { cancelOAuth(backend, session!.session_id, scope); (onCancel || renderSetup)(); });
  box.append(submit, err, cancel);
  host.appendChild(box);
}

// --- Agents tab ------------------------------------------------------------

let credCache: Credential[] = [];
let poolCache: PoolGroup[] = [];

async function refreshPool(): Promise<void> {
  try { poolCache = await buildModelPool(setupScope()); } catch { poolCache = []; }
}

/** ONE control for the (model, credential) tuple — LITERALLY the same
 *  filtered picker as the channel model menu: a button showing the current
 *  tuple, opening a popup with type-to-filter + provider groups. */
function poolSelect(
  current: { backend?: string; model?: string; credentials_id?: string | null },
  onPick: (e: PoolEntry) => void,
  wide = false,
): HTMLElement {
  const twin = (x: string) => x === "claude-cli" || x === "claude-interactive";
  const findCurrent = (): PoolEntry | null => {
    let fallback: PoolEntry | null = null;
    for (const g of poolCache) {
      for (const m of g.models) {
        const backendMatch = m.backend === current.backend ||
          (twin(m.backend) && twin(current.backend || ""));
        if (backendMatch && m.model === current.model) {
          if ((m.credentialId || "") === (current.credentials_id || "")) return m;
          if (!fallback) fallback = m;
        }
      }
    }
    return fallback;
  };

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `settings-select pool-picker-btn${wide ? " wide" : ""}`;
  const setLabel = () => {
    const cur = findCurrent();
    btn.textContent = cur ? tupleLabel(cur) : (current.model || "Pick a model…");
  };
  setLabel();

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    document.querySelectorAll(".pool-picker-menu").forEach((x) => x.remove());
    const menu = document.createElement("div");
    menu.className = "context-menu model-menu pool-picker-menu";
    const close = () => menu.remove();
    attachPoolMenuContent(menu, poolCache, findCurrent()?.key ?? null, (m) => {
      close();
      current.backend = m.backend;
      current.model = m.model;
      current.credentials_id = m.credentialId;
      setLabel();
      onPick(m);
    });
    document.body.appendChild(menu);
    const rect = btn.getBoundingClientRect();
    menu.style.position = "fixed";
    menu.style.zIndex = "10000";
    void menu.offsetHeight;
    const mw = menu.getBoundingClientRect().width;
    menu.style.left = Math.min(rect.left, window.innerWidth - mw - 8) + "px";
    const spaceBelow = window.innerHeight - rect.bottom - 8;
    const mh = Math.min(menu.getBoundingClientRect().height, spaceBelow >= 200 ? spaceBelow : window.innerHeight - 16);
    menu.style.maxHeight = mh + "px";
    menu.style.overflowY = "auto";
    menu.style.top = (spaceBelow >= 200 ? rect.bottom + 4 : Math.max(8, rect.top - menu.getBoundingClientRect().height - 4)) + "px";
    setTimeout(() => document.addEventListener("click", close, { once: true }), 0);
  });
  return btn;
}

function credFor(id?: string | null): Credential | undefined {
  if (!id) return undefined;
  return credCache.find((c) => c.id === id);
}


async function renderAgents(): Promise<void> {
  const root = agentRoot;
  root.innerHTML = "";
  root.appendChild(el("div", "settings-loading", "Loading…"));
  let agents: FullAgent[] = [];
  try {
    const [a, creds] = await untilEngineAnswers(
      () => Promise.all([fetchFullAgents(setupScope().team, setupScope()), listCredentials(setupScope().team, setupScope())]),
      () => root.isConnected);
    agents = a;
    credCache = creds;
    if (!poolCache.length) await refreshPool();
  } catch {
    root.innerHTML = "";
    root.appendChild(el("div", "settings-error", "Failed to load agents."));
    return;
  }
  root.innerHTML = "";

  if (agents.length === 0) {
    agentStatusEl.textContent = "none yet — create one to start chatting";
    agentStatusEl.className = "section-status warn";
  } else {
    const listening = agents.filter((a) => (a as any).heartbeat_enabled).length;
    agentStatusEl.textContent = `${agents.length} agent${agents.length === 1 ? "" : "s"} · ${listening} listening`;
    agentStatusEl.className = `section-status ${listening > 0 ? "ok" : "warn"}`;
  }
  // Opened via the + button or a per-agent gear → jump straight to the form
  // (a focused, full-screen flow that returns to the Setup screen).
  if (pendingAgentId) {
    const id = pendingAgentId;
    pendingAgentId = null;
    openAgentForm(id === "new" ? null : id);
    return;
  }

  if (agents.length === 0) {
    root.appendChild(el("div", "settings-empty", "No agents yet — create one to start chatting."));
  }

  const list = el("div", "agent-rows");
  for (const a of agents) list.appendChild(agentRow(a));
  root.appendChild(list);

  const add = el("button", "settings-primary-btn", "+ New agent");
  add.addEventListener("click", () => openAgentForm(null));
  root.appendChild(add);
}

function agentRow(a: FullAgent): HTMLElement {
  const row = el("div", "agent-row");

  const info = el("div", "agent-row-info");
  info.append(el("span", "agent-row-name", a.name || a.id));
  const c = credFor(a.credentials_id);
  const badge = c ? modeLabel(c.vendor, c.mode) : "No credential";
  info.append(el("span", `agent-row-badge ${c ? "" : "muted"}`, badge));
  row.appendChild(info);

  const controls = el("div", "agent-row-controls");

  // ONE dropdown: the (model, credential) tuple — backend + credential derived.
  const modelSel = poolSelect(a, async (e) => {
    await patchAgent(a.id, {
      backend: e.backend, model: e.model, credentials_id: e.credentialId,
    });
    renderAgents();
  });

  const edit = el("button", "settings-mini-btn", "Edit");
  edit.addEventListener("click", () => openAgentForm(a.id));
  const del = el("button", "settings-danger-link", "Delete");
  del.addEventListener("click", async () => {
    if (!confirm(`Delete agent "${a.name || a.id}"?`)) return;
    try { await deleteAgent(a.id, false, setupScope()); renderAgents(); } catch {}
  });

  controls.append(modelSel, edit, del);
  row.appendChild(controls);
  return row;
}

// Full-config round-trip: never send partial updates.
async function patchAgent(agentId: string, changes: Partial<FullAgent>): Promise<void> {
  const full = await getAgent(agentId, setupScope());
  if (!full) return;
  await saveAgent({ ...(full as any), ...changes, id: agentId, name: full.name }, setupScope());
}

async function openAgentForm(agentId: string | null): Promise<void> {
  bodyEl.innerHTML = "";
  const back = el("button", "settings-mini-btn ghost", "← Back to setup");
  back.addEventListener("click", () => renderSetup());
  bodyEl.appendChild(back);

  const form = el("div", "agent-form");
  bodyEl.appendChild(form);

  let existing: FullAgent | null = null;
  if (agentId) {
    existing = await getAgent(agentId, setupScope());
  }

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.className = "settings-input wide";
  nameInput.placeholder = "Agent name";
  nameInput.value = existing?.name || "";

  // ONE dropdown for (model, credential) — backend derived from the pick.
  // A fresh-credential deep link preselects that credential's first tuple.
  const picked = {
    backend: existing?.backend || "claude-cli",
    model: existing?.model || "",
    credentials_id: existing?.credentials_id ?? pendingCredentialId ?? null,
  };
  pendingCredentialId = null;
  const modelSel = poolSelect(picked, (e) => {
    picked.backend = e.backend;
    picked.model = e.model;
    picked.credentials_id = e.credentialId;
  }, true);

  // Role — system prompt (defaults to the backend's default for new agents).
  const promptInput = document.createElement("textarea");
  promptInput.className = "settings-input wide";
  promptInput.rows = 7;
  promptInput.value = existing?.system_prompt || "";
  if (!existing) fetchDefaultPrompt("claude", setupScope()).then((p) => { if (!promptInput.value) promptInput.value = p; });

  // Advanced — temperature + reasoning effort.
  const tempInput = document.createElement("input");
  tempInput.type = "number"; tempInput.min = "0"; tempInput.max = "1"; tempInput.step = "0.1";
  tempInput.className = "settings-input wide";
  tempInput.value = String(existing?.temperature ?? 0.7);

  const effortSel = document.createElement("select");
  effortSel.className = "settings-select wide";
  for (const e of ["", "low", "medium", "high", "xhigh", "max"]) {
    const o = document.createElement("option");
    o.value = e; o.textContent = e || "(default)";
    if ((existing?.effort || "") === e) o.selected = true;
    effortSel.appendChild(o);
  }

  // Heartbeat — whether the agent listens and responds to channel messages.
  // Durable config for the old composer heart button (new agents: on).
  const listenWrap = el("label", "form-check");
  const listenInput = document.createElement("input");
  listenInput.type = "checkbox";
  listenInput.checked = existing ? Boolean((existing as any).heartbeat_enabled) : true;
  listenWrap.append(listenInput, document.createTextNode(" Listening — responds to channel messages"));

  const field = (label: string, control: HTMLElement) => {
    const f = el("div", "form-field");
    f.append(el("label", "form-label", label), control);
    return f;
  };

  form.append(
    field("Name", nameInput),
    field("Model", modelSel),
    listenWrap,
    el("div", "form-section-label", "Role"),
    field("System prompt", promptInput),
    el("div", "form-section-label", "Advanced"),
    field("Temperature", tempInput),
    field("Reasoning effort", effortSel),
  );

  const save = el("button", "settings-primary-btn", agentId ? "Save agent" : "Create agent");
  const err = el("div", "settings-error");
  err.style.display = "none";
  save.addEventListener("click", async () => {
    const name = nameInput.value.trim();
    if (!name) { nameInput.focus(); return; }
    save.textContent = "Saving…";
    save.setAttribute("disabled", "true");
    err.style.display = "none";
    try {
      const id = agentId || slug(name);
      const base: any = existing ? { ...existing } : {};
      await saveAgent({
        ...base,
        id,
        name,
        backend: picked.backend,
        model: picked.model,
        credentials_id: picked.credentials_id,
        system_prompt: promptInput.value,
        temperature: parseFloat(tempInput.value) || 0.7,
        effort: effortSel.value || null,
        // An agent that can't hear the channel is indistinguishable from a
        // broken install (Spuds, 2026-07-23). New agents listen by default.
        heartbeat_enabled: listenInput.checked,
      }, setupScope());
      renderSetup();
    } catch {
      save.textContent = agentId ? "Save agent" : "Create agent";
      save.removeAttribute("disabled");
      err.textContent = "Could not save the agent.";
      err.style.display = "";
    }
  });
  form.append(save, err);
}
