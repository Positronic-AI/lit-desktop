import {
  checkConnection,
  checkConnectionNative,
  setForceNativeLocal,
  isForceNativeLocal,
  backendVersion,
  fetchCalendarDates,
  fetchCalendarDay,
  fetchMessageContent,
  fetchChannelPins,
  unpinChannelMessage,
  type CalendarDayMessage,
  fetchApps,
  type AppWidget,
  readServerFile,
  hostFetch,
  authHeaders,
  writeServerFile,
  searchChannelMessages,
  fetchTeams,
  createTeam,
  getConnections,
  getActiveTeam,
  getActiveConnection,
  ensureFreshToken,
  activeScope,
  type Scope,
  type TeamInfo,
} from "./api";
import { open, ask } from "@tauri-apps/plugin-dialog";
import { busyLabels } from "./busy";
import { homeDir, join } from "@tauri-apps/api/path";
import { invoke } from "@tauri-apps/api/core";
import { Command as ShellCommand, type Child } from "@tauri-apps/plugin-shell";
import { renderMarkdown } from "./markdown";
import { openSettings, registerSettingsOpener, mountSettingsPanel, disposeSettingsPanel } from "./settings";
import { openTerminal, closeTerminal, isTerminalOpen, fitToGrid } from "./terminal";
import { brand } from "./brand";
import { openSupportLogDialog, supportLogAvailable } from "./support-log";
import { desktopLog } from "./desktop-log";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { WindowManager } from "./window-manager";
import { registerPanel } from "./panel-host";
import { mountGraphView } from "./graph-view";
import { ChatPanel, escapeHtml } from "./chat-panel";
import "./store-panel";
import "./browser-panel";
import { applyTheme, getMode, onThemeChange, setMode } from "./theme";
import { applyDisplay } from "./display";
import "dockview-core/dist/styles/dockview.css";

// --- Docking shell (Step 1: chat becomes a dockview panel) ---
const wm = new WindowManager();
const DOCK_LAYOUT_KEY = "lit-desktop-dock-layout";

// All live chat panels by dockview panel id, plus which one the user last
// touched. Shell surfaces (search, calendar, terminal, palette, shortcuts) act
// on the focused panel, so they follow you between places. There is no special
// primary panel — every chat view is a place tab; setupDock guarantees at
// least one exists before anything calls activeChat().
const chatPanels = new Map<string, ChatPanel>();
let focusedChat: ChatPanel | null = null;
// Gates mount-time data loads: tabs created before the backend is up are
// loaded by init()'s loadInitialData() instead, so boot doesn't flash errors.
let bootComplete = false;

function activeChat(): ChatPanel {
  if (focusedChat) return focusedChat;
  const first = chatPanels.values().next();
  if (first.done) throw new Error("no chat panel mounted");
  return first.value;
}

// External http(s) links anywhere in the app open in the system browser —
// clicking one must never navigate the webview away from the app. Capture
// phase so no inner handler (or the default navigation) runs first. When an
// in-app browser exists it takes over here.
document.addEventListener(
  "click",
  (e) => {
    const a = (e.target as HTMLElement).closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a) return;
    // Anchors marked in-app (attachment chips for types our viewers render)
    // are handled by their own bubbling handler — don't intercept.
    if (a.dataset.inApp) return;
    const href = a.getAttribute("href") || "";
    if (!/^https?:\/\//i.test(href)) return;
    e.preventDefault();
    e.stopPropagation();
    import("@tauri-apps/plugin-opener")
      .then((m) => m.openUrl(href))
      .catch(() => window.open(href, "_blank"));
  },
  { capture: true },
);

/** Hooks every chat panel needs into app-level surfaces. */
function wireChatHooks(p: ChatPanel): void {
  p.onOpenSearch = openSearch;
  p.onToggleTerminal = toggleTerminalPanel;
  p.onReload = () => loadInitialData();
  p.onImageClick = openLightbox;
  // A path clicked in a message opens on the machine that message lives on —
  // the panel's own scope, not whichever place happens to be focused.
  p.onOpenFile = (path) => openViewer(path, p.scope);
  p.onOpenAttachment = (url, name) => openViewerUrl(url, name, p.scope);
}

// A chat tab: its own ChatPanel standing in (connectionId, team) — possibly a
// different team on a different server than its neighbors. Params persist in
// the dockview layout, so tabs restore across restarts; missing params (the
// legacy "chat" anchor panel) or a since-removed connection fall back to the
// active scope.
function chatPanelMount(fixedId?: string) {
  let p: ChatPanel | null = null;
  let panelId = "";
  return {
    mount(host: HTMLElement, params: Record<string, any>) {
      panelId = fixedId ?? String(params.id || `chat:${params.connectionId}:${params.team}`);
      const conn = params.connectionId
        ? getConnections().find((c) => c.id === params.connectionId)
        : undefined;
      const scope = conn
        ? { connection: conn, team: String(params.team || "local") }
        : activeScope();
      if (conn && conn.id !== "local" && scope.team === "local") {
        // A restored tab standing in "local" on a remote server (a layout
        // saved before Settings learned teams, 2026-11-02): "local" is the
        // laptop's own root, not one of the server's teams, so the tab showed
        // the local onboarding card. Re-stand it in the server's first team.
        void fetchTeams({ connection: conn, team: "local" })
          .then((list) => {
            const first = list?.[0];
            if (!first) return;
            wm.removePanel(panelId);
            openChatTab(conn.id, first.slug || first.name);
          })
          .catch(() => { /* signed out or unreachable — the tab stays until the next boot */ });
      }
      p = new ChatPanel(scope);
      wireChatHooks(p);
      chatPanels.set(panelId, p);
      if (!focusedChat) focusedChat = p;
      p.mount(host);
      host.addEventListener("pointerdown", () => { if (p) focusedChat = p; }, true);
      if (bootComplete) void p.loadInitialData();
    },
    dispose() {
      p?.dispose();
      chatPanels.delete(panelId);
      if (p && focusedChat === p) focusedChat = null;
      p = null;
    },
  };
}

registerPanel("chat", () => chatPanelMount("chat")); // legacy saved layouts
registerPanel("chat-tab", () => chatPanelMount());

// Settings is a dock tab like everything else — one container paradigm.
registerPanel("settings", () => ({
  mount(host: HTMLElement) {
    mountSettingsPanel(host);
  },
  dispose() {
    disposeSettingsPanel();
  },
}));
registerSettingsOpener(() => {
  if (!wm.hasPanel("settings")) {
    wm.addPanel({ id: "settings", component: "settings", title: "Settings" });
  }
  wm.focusPanel("settings");
});

/** Focus-or-open a chat tab standing in (connectionId, team). One tab per
 *  place via the panel id (focus-or-open); open the same place twice via the
 *  palette? The existing tab focuses — side-by-side same-team views can still
 *  be arranged by dragging a second place's tab next to it. */
function openChatTab(connectionId: string, team: string): void {
  const id = `chat:${connectionId}:${team}`;
  if (!wm.hasPanel(id)) {
    const conn = getConnections().find((c) => c.id === connectionId);
    const server = !conn || conn.id === "local" ? "⌂" : conn.name;
    wm.addPanel({
      id,
      component: "chat-tab",
      title: `${team} · ${server}`,
      persistent: true,
      params: { id, connectionId, team },
    });
  }
  wm.focusPanel(id);
}

// The viewer panel renders a file's text beside the chat — markdown rendered,
// other files syntax-highlighted in a code block, with a plain-text edit mode
// saved back through the same scope the file was opened from. A Monaco
// editor/diff comes later.
registerPanel("viewer", () => ({
  mount(host: HTMLElement, params: Record<string, any>) {
    // Two modes: a server file PATH (editable, read via commander), or a URL
    // (read-only — channel-upload attachments opened from chat chips).
    const url = String(params.url || "");
    const path = url ? String(params.title || url.split("/").pop() || "") : String(params.path || "");
    // Resolve the scope the panel was opened with (survives layout restore via
    // params). A vanished connection falls back to the active scope.
    const conn = getConnections().find((c) => c.id === params.connectionId);
    const scope: Scope = conn ? { connection: conn, team: String(params.team || "everyone") } : activeScope();

    const toolbar = document.createElement("div");
    toolbar.className = "viewer-toolbar";
    const pathLabel = document.createElement("span");
    pathLabel.className = "viewer-path";
    pathLabel.textContent = conn && conn.id !== "local" ? `${conn.name}:${path}` : path;
    const editBtn = document.createElement("button");
    editBtn.className = "viewer-btn";
    editBtn.textContent = "Edit";
    toolbar.append(pathLabel, editBtn);

    const body = document.createElement("div");
    body.className = "viewer-body";
    body.textContent = `Loading ${path}…`;
    host.append(toolbar, body);

    let raw = "";
    const renderView = () => {
      const isMd = /\.(md|markdown)$/i.test(path);
      const ext = (path.split(".").pop() || "").toLowerCase();
      body.innerHTML = renderMarkdown(isMd ? raw : "```" + ext + "\n" + raw + "\n```");
    };

    const enterEdit = () => {
      const ta = document.createElement("textarea");
      ta.className = "viewer-edit";
      ta.value = raw;
      ta.spellcheck = false;
      const save = async () => {
        try {
          await writeServerFile(path, ta.value, scope);
          raw = ta.value;
          exitEdit();
        } catch (e: any) {
          pathLabel.textContent = `Save failed: ${e?.message || e}`;
        }
      };
      const exitEdit = () => {
        editBtn.textContent = "Edit";
        editBtn.onclick = enterEdit;
        renderView();
      };
      ta.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "s") {
          e.preventDefault();
          void save();
        }
      });
      editBtn.textContent = "Save";
      editBtn.onclick = () => void save();
      body.replaceChildren(ta);
      ta.focus();
    };
    editBtn.onclick = enterEdit;

    if (url) {
      editBtn.style.display = "none"; // URL mode is read-only
      hostFetch(url, { headers: authHeaders(scope.connection) })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.text();
        })
        .then((content) => {
          raw = content;
          renderView();
        })
        .catch((e) => {
          body.classList.add("viewer-error");
          body.textContent = `Couldn't open ${path}: ${e?.message || e}`;
        });
    } else {
      readServerFile(path, scope)
        .then((content) => {
          raw = content;
          renderView();
        })
        .catch((e) => {
          body.classList.add("viewer-error");
          body.textContent = `Couldn't open ${path}: ${e?.message || e}`;
        });
    }
  },
}));

// A team app (published from /data/{team}/apps or the shared everyone catalog)
// rendered as an iframe — the desktop's counterpart to the webapp's team-apps
// grid widget. Only 'iframe' apps render; other types aren't wired up yet.
registerPanel("app", () => {
  let onMessage: ((ev: MessageEvent) => void) | null = null;
  let onVisibility: (() => void) | null = null;
  let themeObserver: MutationObserver | null = null;
  let tokenTimer: ReturnType<typeof setInterval> | null = null;
  let aliveTimer: ReturnType<typeof setInterval> | null = null;
  let unlistenFailed: UnlistenFn | null = null;
  return {
    mount(host: HTMLElement, params: Record<string, any>) {
      const url = String(params.url || "");
      if (!url) {
        host.textContent = "This app has no URL to open.";
        return;
      }
      const src = url.startsWith("http") ? url : `${activeChat().scope.connection.url}${url}`;
      const label = String(params.title || params.name || url);
      host.style.position = "relative";
      let iframe: HTMLIFrameElement | null = null;

      // --- Dead-frame detection -------------------------------------------
      // The app runs in a cross-origin iframe, which WebView2 (and Chromium
      // generally) hosts in its OWN renderer process. When that process dies
      // the frame paints a grey sad face and nothing in it ever runs again —
      // the user's only recovery used to be relaunching the whole app (Katie,
      // 2026-09-23). Two signals mark a frame dead: the app-host page's
      // keepalive stopping (wheels ≥ 2.6.25; older hosts never send one, so
      // silence alone is never judged), and the Rust `webview-process-failed`
      // event naming this frame's URL (Windows). Either → overlay + Reload,
      // which rebuilds the iframe in place.
      const ALIVE_EVERY_MS = 3000; // what the shim sends
      const DEAD_AFTER_MS = 12000;
      let heardAlive = false;
      let lastAlive = 0;
      let overlay: HTMLElement | null = null;

      const clearOverlay = () => { overlay?.remove(); overlay = null; };
      const showDead = (why: string) => {
        if (overlay) return;
        desktopLog(`[app-panel] "${label}" frame is dead (${why}) — offering reload`);
        overlay = document.createElement("div");
        overlay.className = "app-panel-dead";
        overlay.style.cssText =
          "position:absolute;inset:0;display:flex;align-items:center;justify-content:center;" +
          "background:rgba(20,22,27,.92);color:#e6e6e6;z-index:5;font-size:14px;line-height:1.5;";
        overlay.innerHTML = `
          <div style="max-width:420px;padding:22px 24px;border:1px solid #3a3f4b;border-radius:12px;background:#1e2127;text-align:center;">
            <div style="font-size:17px;font-weight:600;margin-bottom:8px;">This app stopped responding</div>
            <div style="color:#b8bec9;margin-bottom:16px;">
              The <b>${escapeHtml(label)}</b> view crashed. Your data is safe — reload the view to keep working.
            </div>
            <button class="app-panel-reload" style="background:#4c6ef5;color:#fff;border:none;border-radius:8px;padding:8px 18px;cursor:pointer;font-weight:600;">Reload</button>
          </div>`;
        overlay.querySelector(".app-panel-reload")!.addEventListener("click", () => {
          desktopLog(`[app-panel] "${label}" reload clicked`);
          buildFrame();
        });
        host.appendChild(overlay);
      };

      const conn = getConnections().find((c) => c.id === params.connectionId);
      // Hosted apps follow the app theme, and their window.open (swallowed by
      // webviews) is forwarded as a lit-open-url message → system browser.
      // Connector apps rely on this for their OAuth flows.
      const postTheme = () => {
        const theme = document.documentElement.getAttribute("data-theme") || "dark";
        iframe?.contentWindow?.postMessage({ type: "lit-theme", theme }, "*");
      };
      // Remote app-host pages authenticate their commander calls with our
      // Bearer token, delivered by postMessage (an iframe navigation can't
      // carry headers). Origin-pinned so a page that navigated away can never
      // receive it; re-posted on an interval because access tokens are
      // short-lived (~5 min). Local connections have no token — nothing sent.
      const postToken = async () => {
        if (!conn?.token) return;
        try { await ensureFreshToken(conn); } catch { /* post the token we have */ }
        try {
          iframe?.contentWindow?.postMessage(
            { type: "lit-token", token: conn.token },
            new URL(conn.url).origin,
          );
        } catch { /* iframe gone or URL unparsable — interval retries */ }
      };

      const buildFrame = () => {
        clearOverlay();
        iframe?.remove();
        heardAlive = false;
        lastAlive = Date.now();
        iframe = document.createElement("iframe");
        iframe.className = "app-panel-iframe";
        iframe.src = src;
        iframe.addEventListener("load", () => { postTheme(); void postToken(); });
        host.appendChild(iframe);
      };
      buildFrame();
      desktopLog(`[app-panel] opened "${label}" → ${src}`);

      if (conn?.token) tokenTimer = setInterval(() => void postToken(), 4 * 60 * 1000);
      themeObserver = new MutationObserver(postTheme);
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      onMessage = (ev: MessageEvent) => {
        if (!iframe || ev.source !== iframe.contentWindow) return;
        if (ev.data?.type === "lit-app-alive") {
          heardAlive = true;
          lastAlive = Date.now();
        } else if (ev.data?.type === "lit-open-url") {
          import("@tauri-apps/plugin-opener")
            .then((m) => m.openUrl(ev.data.url))
            .catch(() => window.open(ev.data.url, "_blank"));
        }
      };
      window.addEventListener("message", onMessage);
      // Hidden windows get their timers throttled (Chromium: 1/min after 5 min
      // in the background), so a keepalive gap while hidden proves nothing —
      // judge only while visible, and restart the clock on coming back.
      onVisibility = () => { if (!document.hidden) lastAlive = Date.now(); };
      document.addEventListener("visibilitychange", onVisibility);
      aliveTimer = setInterval(() => {
        if (document.hidden || !heardAlive || overlay) return;
        const gap = Date.now() - lastAlive;
        if (gap > DEAD_AFTER_MS) showDead(`no keepalive for ${Math.round(gap / 1000)}s`);
      }, ALIVE_EVERY_MS + 1000);
      const frameBase = src.split("?")[0];
      listen<{ kind: string; reason: string; exit_code: number; frames: string[] }>(
        "webview-process-failed",
        (ev) => {
          const p = ev.payload;
          const mine = (p.frames || []).some((f) => typeof f === "string" && f.split("?")[0] === frameBase);
          if (mine) showDead(`${p.kind}: ${p.reason}, exit code ${p.exit_code}`);
        },
      ).then((un) => { unlistenFailed = un; }).catch(() => { /* not under Tauri */ });
    },
    dispose() {
      if (onMessage) window.removeEventListener("message", onMessage);
      if (onVisibility) document.removeEventListener("visibilitychange", onVisibility);
      themeObserver?.disconnect();
      if (tokenTimer) clearInterval(tokenTimer);
      if (aliveTimer) clearInterval(aliveTimer);
      unlistenFailed?.();
    },
  };
});

/** Open (or focus) a team app in its own panel.
 *
 *  Scope-aware: the app opens against the host the launching tab stands on
 *  (address model — an app is a viewer over that host's data). The URL is
 *  made absolute HERE, at open time, so a layout restore can't re-resolve it
 *  against whatever tab happens to be active later. Same app on two hosts =
 *  two panels (host in the panel id). */
function openApp(app: AppWidget): void {
  const scope = activeChat().scope;
  const conn = scope.connection;
  let url: string | null = null;
  if (app.type === "iframe" && app.url) {
    url = app.url;
  } else if (app.type === "component" && app.name) {
    // Component apps load via the owning backend's app-host page — a full
    // LitWidgetHost (files over the commander API, theme, watch) served from
    // that backend's own origin, so the app's relative /mux calls self-align.
    const team = scope.team;
    url = `${conn.url}/mux/app-host/${encodeURIComponent(team)}/${encodeURIComponent(app.name)}?operating_team=${encodeURIComponent(team)}`;
  }
  if (!url) {
    activeChat().renderMessage({ role: "system", content: `"${app.title}" isn't a supported app type in the desktop yet.` });
    return;
  }
  const remote = conn.id !== "local";
  const id = remote ? `app-${conn.id}-${app.id}` : `app-${app.id}`;
  if (!wm.hasPanel(id)) {
    wm.addPanel({
      id,
      component: "app",
      title: remote ? `${app.title} — ${conn.name}` : app.title,
      params: { url, connectionId: conn.id },
    });
  }
  wm.focusPanel(id);
}

// OS file drag-drop, via Tauri's NATIVE drag events. HTML5 drag events never
// fire for OS drags under Tauri's interception, and WebKitGTK doesn't deliver
// them reliably even with interception disabled (both learned 2026-07-30) —
// the native events are the one path that works on all three platforms. They
// deliver PATHS; the local backend ingests them (POST /api/upload-path).
void (async () => {
  try {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    await getCurrentWebview().onDragDropEvent((event) => {
      const t = event.payload.type;
      if (t === "enter" || t === "over") activeChat().showDropOverlay(true);
      else if (t === "leave") activeChat().showDropOverlay(false);
      else if (t === "drop") activeChat().stageDroppedPaths((event.payload as { paths: string[] }).paths || []);
    });
  } catch {
    // Not running under Tauri (plain-browser dev) — no native drags to hook.
  }
})();

// Windows only: the native interception above is switched off in the build
// (scripts/build-brand.sh, dragDropEnabled false), because WebView2 with it on
// delivers no HTML5 drag events at all and tabs could not be moved (Ben,
// 2026-12-08). With it off, an OS file drop arrives as an ordinary HTML5 drop
// carrying the files themselves. Where the native path is on, these never fire
// for OS drags, so a file is never staged twice.
{
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types || []).includes("Files");
  // The overlay lives only while dragover keeps arriving (the browser repeats
  // it for as long as a drag is over the page). A drag that ends with no
  // dragleave and no drop (released outside, cancelled, focus taken by another
  // window) used to leave the overlay up for good (Ben, Windows VM, 2026-12-10).
  let overlayTimer: number | undefined;
  let overlayChat: ReturnType<typeof activeChat> | null = null;
  const hideOverlay = () => {
    window.clearTimeout(overlayTimer);
    overlayChat?.showDropOverlay(false);
    overlayChat = null;
  };
  document.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    const chat = activeChat();
    if (overlayChat && overlayChat !== chat) overlayChat.showDropOverlay(false);
    overlayChat = chat;
    chat.showDropOverlay(true);
    window.clearTimeout(overlayTimer);
    overlayTimer = window.setTimeout(hideOverlay, 1200);
  });
  document.addEventListener("dragleave", (e) => {
    if (hasFiles(e) && !e.relatedTarget) hideOverlay();
  });
  document.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    hideOverlay();
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length) activeChat().stageFiles(files);
  });
}

// Shared browser panel (docs/plans/desktop-shared-browser.md): one panel,
// focus-or-open, session "default" — the same session the agent's playwright
// MCP drives via the CDP proxy.
function openBrowserPanel(initialUrl?: string): void {
  if (!wm.hasPanel("browser")) {
    wm.addPanel({
      id: "browser",
      component: "browser",
      title: "Browser",
      params: initialUrl ? { initialUrl } : {},
    });
  }
  wm.focusPanel("browser");
}

// Agent-driven app opens: a chat `open_app` action lands in chat-panel's WS,
// which hands off here (the shell owns the app catalog + dock). Matching by
// id OR name because agents send the app.yaml name (e.g. "alms-guide"), with
// one catalog refresh if it's not cached yet (fresh install, first action).
window.addEventListener("lit-open-app", (e: Event) => {
  const { appId, ack } = (e as CustomEvent).detail || {};
  void (async () => {
    // "Browser" is a built-in, not a catalog app — same agent vocabulary as
    // the webapp, where open_app("Browser") resolves through the widget
    // registry to BrowserWidget.
    if (typeof appId === "string" && appId.toLowerCase() === "browser") {
      openBrowserPanel();
      ack?.({ success: true, message: "Opened the shared browser" });
      return;
    }
    const find = () => appsCache.find((a) => a.id === appId || a.name === appId);
    let app = find();
    if (!app) {
      try { appsCache = await fetchApps(activeChat().scope); } catch { /* keep cache */ }
      app = find();
    }
    if (!app) {
      ack?.({ success: false, message: `Unknown app: ${appId}` });
      return;
    }
    openApp(app);
    ack?.({ success: true, message: `Opened ${app.title}` });
  })();
});

// Channel text search — a dock panel with a debounced search box + results.
// Backed by GET /channels/{id}/messages/search. Clicking a hit that's currently
// loaded scrolls to it and flashes it; older hits still show their excerpt.
registerPanel("search", () => {
  let textDebounce: ReturnType<typeof setTimeout> | undefined;
  let graphDispose: (() => void) | null = null;
  let pinsUnlisten: (() => void) | null = null;
  return {
    mount(host: HTMLElement) {
      host.innerHTML = `
        <div class="search-panel">
          <div class="search-tabs">
            <button class="search-tab active" data-tab="text" type="button">Text</button>
            <button class="search-tab" data-tab="calendar" type="button">Calendar</button>
            <button class="search-tab" data-tab="graph" type="button">Knowledge Graph</button>
            <button class="search-tab" data-tab="pinned" type="button">Pinned</button>
          </div>
          <div class="search-tab-body" data-body="text"></div>
          <div class="search-tab-body" data-body="calendar" hidden></div>
          <div class="search-tab-body" data-body="graph" hidden></div>
          <div class="search-tab-body" data-body="pinned" hidden></div>
        </div>`;
      const tabs = Array.from(host.querySelectorAll(".search-tab")) as HTMLElement[];
      const bodies = Array.from(host.querySelectorAll(".search-tab-body")) as HTMLElement[];
      const bodyFor = (n: string) => bodies.find((b) => b.dataset.body === n)!;
      let calendarLoaded = false;
      let graphLoaded = false;

      const select = (name: string) => {
        tabs.forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
        bodies.forEach((b) => (b.hidden = b.dataset.body !== name));
        if (name === "calendar" && !calendarLoaded) { calendarLoaded = true; mountCalendarView(bodyFor("calendar")); }
        if (name === "graph" && !graphLoaded && activeChat().currentChannel) {
          const cp = activeChat();
          graphLoaded = true;
          graphDispose = mountGraphView(bodyFor("graph"), {
            channelId: cp.currentChannel!.id,
            scope: cp.scope,
            jumpToMessage: (id?: string) => { void cp.jumpToMessage(id); },
            escapeHtml,
          });
        }
        if (name === "pinned") mountPinnedView(bodyFor("pinned"));
        if (name === "text") (host.querySelector(".search-input") as HTMLInputElement | null)?.focus();
      };
      tabs.forEach((t) => t.addEventListener("click", () => select(t.dataset.tab!)));
      (host as any).__selectSearchTab = select;
      const onPinsChanged = () => { if (!bodyFor("pinned").hidden) mountPinnedView(bodyFor("pinned")); };
      window.addEventListener("lit-pins-changed", onPinsChanged);
      pinsUnlisten = () => window.removeEventListener("lit-pins-changed", onPinsChanged);

      // --- Text tab ---
      bodyFor("text").innerHTML = `
        <div class="search-panel-head">
          <input type="text" class="search-input" placeholder="Search this channel…" spellcheck="false" />
          <label class="search-regex" title="Regular expression"><input type="checkbox" class="search-regex-cb" /> .*</label>
        </div>
        <div class="search-status"></div>
        <div class="search-results"></div>`;
      const input = bodyFor("text").querySelector(".search-input") as HTMLInputElement;
      const regexCb = bodyFor("text").querySelector(".search-regex-cb") as HTMLInputElement;
      const status = bodyFor("text").querySelector(".search-status") as HTMLElement;
      const list = bodyFor("text").querySelector(".search-results") as HTMLElement;

      const run = async () => {
        const q = input.value.trim();
        list.innerHTML = "";
        if (!q) { status.textContent = ""; return; }
        const cp = activeChat();
        const channel = cp.currentChannel;
        if (!channel) { status.textContent = "Open a channel to search."; return; }
        status.textContent = "Searching…";
        try {
          const results = await searchChannelMessages(channel.id, q, regexCb.checked, cp.scope);
          status.textContent = results.length
            ? `${results.length} result${results.length === 1 ? "" : "s"}`
            : "No matches";
          for (const r of results) {
            const date = r.ref.split("/")[1] || "";
            const row = document.createElement("div");
            row.className = "search-result";
            row.innerHTML =
              `<div class="search-result-date">${escapeHtml(date)}</div>` +
              `<div class="search-result-excerpt">${highlightMatch(escapeHtml(r.excerpt), q, regexCb.checked)}</div>`;
            row.addEventListener("click", () => { void cp.jumpToMessage(r.message_id); });
            list.appendChild(row);
          }
        } catch {
          status.textContent = "Search failed.";
        }
      };
      input.addEventListener("input", () => { clearTimeout(textDebounce); textDebounce = setTimeout(run, 400); });
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") { clearTimeout(textDebounce); run(); } });
      regexCb.addEventListener("change", run);
      setTimeout(() => input.focus(), 30);

      // --- Knowledge Graph tab: lazily mounted on first select (see `select`). ---
      bodyFor("graph").innerHTML =
        `<div class="search-placeholder">Open a channel to explore its knowledge graph.</div>`;
    },
    dispose() { clearTimeout(textDebounce); graphDispose?.(); pinsUnlisten?.(); },
  };
});

/** Calendar view: a month heatmap of activity; click a day to list its messages,
 *  click a message to jump to it (reuses the seekable-timeline jump). */
function mountCalendarView(host: HTMLElement): void {
  const cp = activeChat();
  const channel = cp.currentChannel;
  if (!channel) { host.innerHTML = `<div class="search-placeholder">Open a channel first.</div>`; return; }
  const channelId = channel.id;
  // Two views (master-detail): the picker (month → hour grid) and the results
  // list with a Back button. Same drill-down model as the webapp calendar.
  host.innerHTML = `
    <div class="cal-picker">
      <div class="cal-head">
        <button class="cal-nav cal-prev" type="button">&#8249;</button>
        <span class="cal-title"></span>
        <button class="cal-nav cal-next" type="button">&#8250;</button>
      </div>
      <div class="cal-dow"></div>
      <div class="cal-grid"><div class="search-status">Loading…</div></div>
      <div class="cal-hours-wrap"></div>
    </div>
    <div class="cal-results" hidden>
      <div class="cal-results-head">
        <button class="cal-back" type="button">&#8249; Back</button>
        <span class="cal-results-title"></span>
      </div>
      <div class="cal-msg-list"></div>
    </div>`;
  const pickerEl = host.querySelector(".cal-picker") as HTMLElement;
  const resultsEl = host.querySelector(".cal-results") as HTMLElement;
  const titleEl = host.querySelector(".cal-title") as HTMLElement;
  const dowEl = host.querySelector(".cal-dow") as HTMLElement;
  const gridEl = host.querySelector(".cal-grid") as HTMLElement;
  const hoursWrap = host.querySelector(".cal-hours-wrap") as HTMLElement;
  const resultsTitle = host.querySelector(".cal-results-title") as HTMLElement;
  const listEl = host.querySelector(".cal-msg-list") as HTMLElement;
  dowEl.innerHTML = ["S", "M", "T", "W", "T", "F", "S"].map((d) => `<span>${d}</span>`).join("");

  let dates: Record<string, number> = {};
  let view = new Date();
  let selectedDate = "";
  let dayMessages: CalendarDayMessage[] = [];
  let dayObserver: IntersectionObserver | null = null;

  const iso = (y: number, m: number, d: number) =>
    `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  // timestamps are ISO strings ("2026-07-13T16:01:09…"), so Date parses them directly.
  const hourOf = (ts: string): number | null => { const d = new Date(ts); return isNaN(d.getTime()) ? null : d.getHours(); };
  const timeOf = (ts: string): string => { const d = new Date(ts); return isNaN(d.getTime()) ? "" : d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }); };
  const hourLabel = (h: number) => `${(h % 12) || 12} ${h < 12 ? "AM" : "PM"}`;
  const formatDayLong = (d: string) => { const dt = new Date(d + "T00:00:00"); return isNaN(dt.getTime()) ? d : dt.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" }); };

  // --- Results view (detail) ---
  const renderList = (subset: CalendarDayMessage[]) => {
    dayObserver?.disconnect();
    listEl.innerHTML = subset.map((mm) => {
      const who = mm.direction === "in" ? "You" : (mm.from || "agent");
      const ref = `${channelId}/${selectedDate}/${mm.filename}`;
      return `<div class="cal-msg" data-id="${escapeHtml(mm.id)}" data-ref="${escapeHtml(ref)}">` +
        `<div class="cal-msg-head"><span class="cal-msg-time">${escapeHtml(timeOf(mm.timestamp))}</span><span class="cal-msg-who">${escapeHtml(who)}</span></div>` +
        `<div class="cal-msg-preview" data-preview></div></div>`;
    }).join("") || `<div class="search-status">No messages.</div>`;
    listEl.querySelectorAll(".cal-msg").forEach((r) =>
      r.addEventListener("click", () => { void cp.jumpToMessage((r as HTMLElement).dataset.id); }));
    dayObserver = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const el = e.target as HTMLElement;
        dayObserver!.unobserve(el);
        const pv = el.querySelector("[data-preview]") as HTMLElement;
        fetchMessageContent(el.dataset.ref!, cp.scope).then((raw) => { if (raw) pv.textContent = messagePreview(raw); }).catch(() => {});
      }
    }, { root: listEl, rootMargin: "150px" });
    listEl.querySelectorAll(".cal-msg").forEach((el) => dayObserver!.observe(el));
  };
  const showResults = (subset: CalendarDayMessage[], label: string) => {
    resultsTitle.textContent = `${formatDayLong(selectedDate)} · ${label}`;
    listEl.scrollTop = 0;
    pickerEl.hidden = true;
    resultsEl.hidden = false;
    renderList(subset);
  };
  const showPicker = () => { dayObserver?.disconnect(); resultsEl.hidden = true; pickerEl.hidden = false; };
  (host.querySelector(".cal-back") as HTMLElement).addEventListener("click", showPicker);

  // --- Picker view (master): month grid → the day's hour grid ---
  const renderHours = () => {
    const hourCounts = new Array(24).fill(0);
    for (const m of dayMessages) { const h = hourOf(m.timestamp); if (h !== null) hourCounts[h]++; }
    const hourCells = hourCounts.map((c, h) =>
      `<button class="cal-hour" data-hour="${h}" ${c ? "" : "disabled"} type="button">` +
        `<span class="cal-hour-label">${hourLabel(h)}</span>` +
        (c ? `<span class="cal-hour-count">${c}</span>` : "") +
      `</button>`).join("");
    hoursWrap.innerHTML =
      `<div class="cal-day-title"><span>${escapeHtml(formatDayLong(selectedDate))} · ${dayMessages.length} message${dayMessages.length === 1 ? "" : "s"}</span>` +
        `<button class="cal-viewall" type="button">View all</button></div>` +
      `<div class="cal-hours">${hourCells}</div>`;
    (hoursWrap.querySelector(".cal-viewall") as HTMLElement).addEventListener("click", () => showResults(dayMessages, "all day"));
    hoursWrap.querySelectorAll(".cal-hour").forEach((btn) => {
      if ((btn as HTMLButtonElement).disabled) return;
      btn.addEventListener("click", () => {
        const h = (btn as HTMLElement).dataset.hour!;
        showResults(dayMessages.filter((m) => String(hourOf(m.timestamp)) === h), hourLabel(Number(h)));
      });
    });
  };

  const loadDay = async (date: string) => {
    selectedDate = date;
    gridEl.querySelectorAll(".cal-cell").forEach((c) => c.classList.toggle("selected", (c as HTMLElement).dataset.date === date));
    hoursWrap.innerHTML = `<div class="search-status">Loading…</div>`;
    try { dayMessages = await fetchCalendarDay(channelId, date, cp.scope); }
    catch { hoursWrap.innerHTML = `<div class="search-status">Failed to load day.</div>`; return; }
    renderHours();
  };

  const renderGrid = () => {
    const y = view.getFullYear(), m = view.getMonth();
    titleEl.textContent = view.toLocaleString(undefined, { month: "long", year: "numeric" });
    const firstDow = new Date(y, m, 1).getDay();
    const days = new Date(y, m + 1, 0).getDate();
    const max = Math.max(1, ...Object.values(dates));
    let html = "";
    for (let i = 0; i < firstDow; i++) html += `<span class="cal-cell empty"></span>`;
    for (let d = 1; d <= days; d++) {
      const key = iso(y, m, d);
      const c = dates[key] || 0;
      const intensity = c ? (0.15 + 0.5 * Math.min(1, c / max)).toFixed(2) : "0";
      const style = c ? ` style="background:rgba(97,175,239,${intensity})" title="${c} messages"` : "";
      html += `<button class="cal-cell${c ? " active" : ""}${key === selectedDate ? " selected" : ""}" data-date="${key}"${style} type="button" ${c ? "" : "disabled"}>${d}</button>`;
    }
    gridEl.innerHTML = html;
    gridEl.querySelectorAll(".cal-cell.active").forEach((cell) =>
      cell.addEventListener("click", () => loadDay((cell as HTMLElement).dataset.date!)));
  };

  host.querySelector(".cal-prev")!.addEventListener("click", () => { view = new Date(view.getFullYear(), view.getMonth() - 1, 1); renderGrid(); });
  host.querySelector(".cal-next")!.addEventListener("click", () => { view = new Date(view.getFullYear(), view.getMonth() + 1, 1); renderGrid(); });

  fetchCalendarDates(channelId, cp.scope).then((d) => {
    dates = d;
    const keys = Object.keys(dates).sort();
    if (keys.length) {
      const [yy, mm] = keys[keys.length - 1].split("-").map(Number);
      view = new Date(yy, mm - 1, 1);
    }
    renderGrid();
  }).catch(() => { gridEl.innerHTML = `<div class="search-status">Failed to load calendar.</div>`; });
}

/** Open (or focus) the channel search panel on a tab (default: text search, input focused). */
function openSearch(tab?: string): void {
  if (!wm.hasPanel("search")) {
    wm.addPanel({ id: "search", component: "search", title: "Search" });
  }
  wm.focusPanel("search");
  setTimeout(() => {
    const host = (document.querySelector(".search-panel") as HTMLElement | null)?.parentElement as any;
    if (tab && host?.__selectSearchTab) host.__selectSearchTab(tab);
    else (document.querySelector(".search-input") as HTMLInputElement | null)?.focus();
  }, 40);
}

/** Pinned tab: the channel's pinned messages, newest last (conversation order),
 *  each a card that jumps to the message; the pin icon unpins. Mirrors the
 *  webapp's Pinned tab beside search (heartbeat-widget). */
function mountPinnedView(host: HTMLElement): void {
  const cp = activeChat();
  const channel = cp.currentChannel;
  if (!channel) { host.innerHTML = `<div class="search-placeholder">Open a channel first.</div>`; return; }
  host.innerHTML = `<div class="search-status">Loading…</div><div class="pins-list"></div>`;
  const status = host.querySelector(".search-status") as HTMLElement;
  const list = host.querySelector(".pins-list") as HTMLElement;
  fetchChannelPins(channel.id, cp.scope).then((pins) => {
    if (cp.currentChannel?.id !== channel.id) return;
    status.textContent = pins.length ? `${pins.length} pinned` : "";
    if (!pins.length) {
      list.innerHTML = `<div class="search-placeholder">Nothing pinned in this channel. Pin a message from its ⋮ menu.</div>`;
      return;
    }
    for (const pin of pins) {
      const card = document.createElement("div");
      card.className = "pin-card";
      const who = pin.direction === "in" || pin.role === "user" ? "You" : (pin.from || "agent");
      const when = new Date(pin.timestamp);
      const whenText = isNaN(when.getTime()) ? "" : when.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
      card.innerHTML =
        `<div class="pin-card-head"><span class="pin-card-who"></span><span class="pin-card-when"></span>` +
        `<span class="header-spacer"></span><button class="pin-unpin" type="button" title="Unpin">${PIN_ICON}</button></div>` +
        `<div class="pin-card-content"></div>`;
      (card.querySelector(".pin-card-who") as HTMLElement).textContent = who;
      (card.querySelector(".pin-card-when") as HTMLElement).textContent = whenText;
      (card.querySelector(".pin-card-content") as HTMLElement).innerHTML = renderMarkdown(messageBody(pin.content), cp.scope.connection.url);
      card.addEventListener("click", () => { void cp.jumpToMessage(pin.id); });
      (card.querySelector(".pin-unpin") as HTMLElement).addEventListener("click", async (e) => {
        e.stopPropagation();
        try { await unpinChannelMessage(channel.id, pin.id, cp.scope); } catch { return; }
        card.remove();
        cp.noteUnpinned(pin.id);
        const left = list.querySelectorAll(".pin-card").length;
        status.textContent = left ? `${left} pinned` : "";
        if (!left) list.innerHTML = `<div class="search-placeholder">Nothing pinned in this channel. Pin a message from its ⋮ menu.</div>`;
      });
      list.appendChild(card);
    }
  }).catch(() => { status.textContent = "Failed to load pins."; });
}

const PIN_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z"/></svg>';

/** A stored message's body: the ID/TIMESTAMP/FROM/DIRECTION header lines and
 *  the LINKS footer stripped, tool-call blocks reduced to a marker. */
function messageBody(raw: string): string {
  const lines = raw.split("\n");
  let i = 0;
  while (i < lines.length && (/^(ID|TIMESTAMP|FROM|DIRECTION|MODEL):/.test(lines[i]) || lines[i].trim() === "")) i++;
  let body = lines.slice(i).join("\n");
  const linkIdx = body.lastIndexOf("\nLINKS: ");
  if (linkIdx !== -1) body = body.slice(0, linkIdx);
  body = body.replace(/\x02TOOLJSON[\s\S]*?(?=\x03|$)/g, "⚙ tool call").replace(/\x03/g, "");
  return body.trim();
}

/** Wrap literal matches of the query in <mark> (skipped in regex mode). */
function highlightMatch(escapedText: string, q: string, isRegex: boolean): string {
  if (!q || isRegex) return escapedText;
  const escQ = escapeHtml(q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    return escapedText.replace(new RegExp(escQ, "ig"), (m) => `<mark>${m}</mark>`);
  } catch {
    return escapedText;
  }
}

/** Clean one-line preview from a raw message .md file — drop the header block
 *  (ID/TIMESTAMP/FROM/DIRECTION), the trailing LINKS: footer, and collapse space. */
function messagePreview(raw: string): string {
  const lines = raw.split("\n");
  let i = 0;
  while (i < lines.length && (/^(ID|TIMESTAMP|FROM|DIRECTION):/.test(lines[i]) || lines[i].trim() === "")) i++;
  let body = lines.slice(i).join("\n");
  const linkIdx = body.lastIndexOf("\nLINKS: ");
  if (linkIdx !== -1) body = body.slice(0, linkIdx);
  return body.replace(/\s+/g, " ").trim().slice(0, 160);
}

function currentThemeMode(): "light" | "dark" {
  return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

function setupDock(): void {
  const container = document.getElementById("dockview-container");
  if (!container) return;
  wm.setLayoutStorageKey(DOCK_LAYOUT_KEY);
  wm.init(container);
  wm.setTheme(currentThemeMode());
  // Restore a saved layout; otherwise open the chat panel fresh. Always guarantee
  // the chat panel exists (it's the shell's anchor).
  const restored = wm.restore();
  // Legacy-anchor cleanup: older layouts carried a scope-less "Chat" panel.
  // Once real place tabs exist it's a redundant third view — drop it so a
  // restart doesn't grow an extra tab. Alone, it stays (it IS the place tab).
  if (restored && wm.hasPanel("chat") && [...chatPanels.keys()].some((id) => id !== "chat")) {
    wm.removePanel("chat");
  } else if (wm.hasPanel("chat")) {
    // A surviving legacy anchor IS the active place's tab — title it as one
    // (no view without a visible address).
    const s = activeScope();
    const panel = wm.api?.getPanel("chat") as any;
    panel?.setTitle?.(`${s.team} · ${s.connection.id === "local" ? "⌂" : s.connection.name}`);
  }
  // Fresh boot (no layout): one tab standing in the active place.
  if (chatPanels.size === 0) {
    const s = activeScope();
    openChatTab(s.connection.id, s.team);
  }
  // Focus follows the active dockview panel when it's a chat panel; panels that
  // aren't chat (search, viewer, apps) leave the last chat focus in place.
  wm.api?.onDidActivePanelChange((e) => {
    const p = e?.id ? chatPanels.get(e.id) : undefined;
    if (p) focusedChat = p;
  });
}

// The app-level toolbar. A favorites rail (commands pinned from the F1 palette)
// plus the fixed global controls (settings, theme). It docks to a window edge and
// #content reflows around it — position is set via right-click, not drag, since
// it's a set-once preference. Same edge model as the webapp menubar.
const TOOLBAR_EDGE_KEY = "lit-desktop-toolbar-edge";
const TOOLBAR_FAV_KEY = "lit-desktop-toolbar-favorites";
type ToolbarEdge = "top" | "bottom" | "left" | "right";
const TOOLBAR_EDGES: ToolbarEdge[] = ["top", "bottom", "left", "right"];

function toolbarFavorites(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(TOOLBAR_FAV_KEY) || "[]");
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}
function isFavorite(id: string): boolean { return toolbarFavorites().includes(id); }
function toggleFavorite(id: string): void {
  const favs = toolbarFavorites();
  const i = favs.indexOf(id);
  if (i >= 0) favs.splice(i, 1); else favs.push(id);
  localStorage.setItem(TOOLBAR_FAV_KEY, JSON.stringify(favs));
  renderToolbarFavorites();
}
/** Render pinned commands as buttons in the toolbar. Stale ids (a channel/agent
 *  that no longer exists) silently drop since the command won't resolve. */
function renderToolbarFavorites(): void {
  const host = document.getElementById("toolbar-favorites");
  if (!host) return;
  host.innerHTML = "";
  const byId = new Map(getCommands().map((c) => [c.id, c]));
  for (const id of toolbarFavorites()) {
    const cmd = byId.get(id);
    if (!cmd) continue;
    const btn = document.createElement("button");
    btn.className = "icon-btn header-btn toolbar-fav";
    btn.title = cmd.label;
    btn.textContent = cmd.icon;
    btn.addEventListener("click", () => cmd.action());
    // Right-click a favorite to unpin it directly.
    btn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleFavorite(id);
    });
    host.appendChild(btn);
  }
}

function setToolbarEdge(edge: ToolbarEdge): void {
  document.getElementById("app")?.setAttribute("data-toolbar-edge", edge);
  localStorage.setItem(TOOLBAR_EDGE_KEY, edge);
}

/** Right-click menu on the toolbar: pick which edge it docks to. */
function showToolbarPositionMenu(x: number, y: number): void {
  document.getElementById("toolbar-ctx-menu")?.remove();
  const menu = document.createElement("div");
  menu.id = "toolbar-ctx-menu";
  menu.className = "ctx-menu";
  const label = document.createElement("div");
  label.className = "ctx-menu-label";
  label.textContent = "Toolbar position";
  menu.appendChild(label);
  const current = document.getElementById("app")?.getAttribute("data-toolbar-edge");
  for (const edge of TOOLBAR_EDGES) {
    const item = document.createElement("div");
    item.className = "ctx-menu-item" + (edge === current ? " active" : "");
    item.textContent = edge.charAt(0).toUpperCase() + edge.slice(1);
    item.addEventListener("click", () => { setToolbarEdge(edge); menu.remove(); });
    menu.appendChild(item);
  }
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 4)) + "px";
  menu.style.top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 4)) + "px";
  const dismiss = (ev: MouseEvent) => {
    if (!menu.contains(ev.target as Node)) {
      menu.remove();
      document.removeEventListener("mousedown", dismiss);
    }
  };
  setTimeout(() => document.addEventListener("mousedown", dismiss), 0);
}

function setupAppToolbar(): void {
  const app = document.getElementById("app");
  const bar = document.getElementById("app-toolbar");
  if (!app || !bar) return;

  const saved = localStorage.getItem(TOOLBAR_EDGE_KEY) as ToolbarEdge | null;
  app.setAttribute("data-toolbar-edge", saved && TOOLBAR_EDGES.includes(saved) ? saved : "top");

  const addBtn = document.getElementById("toolbar-add");
  if (addBtn) addBtn.addEventListener("click", () => openCommandPalette());

  bar.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    showToolbarPositionMenu(e.clientX, e.clientY);
  });

  renderToolbarFavorites();
}

/** Open a file in a viewer panel beside the chat (focus it if already open).
 *  The scope pins which machine the path lives on; the same path on two
 *  servers is two distinct panels. */
/** Open a channel-upload attachment (by URL) in the read-only viewer panel. */
function openViewerUrl(url: string, name: string, scope: Scope = activeScope()): void {
  const id = `viewer:url:${url.split("?")[0]}`;
  if (wm.hasPanel(id)) {
    wm.focusPanel(id);
    return;
  }
  wm.addPanel({
    id,
    component: "viewer",
    title: name,
    params: { url, title: name, connectionId: scope.connection.id, team: scope.team },
  });
}

function openViewer(path: string, scope: Scope = activeScope()): void {
  const id = `viewer:${scope.connection.id}:${path}`;
  if (wm.hasPanel(id)) {
    wm.focusPanel(id);
    return;
  }
  const name = path.split("/").pop() || path;
  const title = scope.connection.id === "local" ? name : `${name} · ${scope.connection.name}`;
  wm.addPanel({
    id,
    component: "viewer",
    title,
    params: { path, connectionId: scope.connection.id, team: scope.team },
  });
}

async function handleOpenFile(): Promise<void> {
  const sel = await open({ multiple: false, title: "Open a file" });
  if (typeof sel === "string") openViewer(sel);
}

let backendProcess: Child | null = null;
// Set by startBackend() when the backend fails to start, so the failure dialog
// can show the real reason (e.g. a Tauri spawn rejection) instead of only
// pointing at a log that's empty when the backend never ran.
let backendStartError: string | null = null;

// Where the backend tees its stdout/stderr (see lit-server-entry.py). Kept in
// sync with the _BASE path baked into the frozen backend.
async function backendLogPath(): Promise<string> {
  try {
    return await join(await homeDir(), ".local", "share", "lit-desktop", "logs", "backend.log");
  } catch {
    return "~/.local/share/lit-desktop/logs/backend.log";
  }
}

async function startBackend(): Promise<boolean> {
  backendStartError = null;
  // Probe the LOCAL connection explicitly — this function manages the local
  // sidecar. checkConnection()'s default is the app-ACTIVE scope, which can be
  // a remote place; with a dead remote session the probe fails 90 times while
  // the local backend is perfectly healthy, and the app blames the backend
  // ("did not become reachable") — Lais's macOS incident, 2026-07-30.
  const localScope = {
    connection: getConnections().find((c) => c.id === "local")!,
    team: getActiveTeam(),
  };
  if (await backendReachable(localScope)) {
    // Adopt-case handshake (Lais 2026-08-17): a healthy answer here can be a
    // WEEKS-old sidecar from a previous install — reinstalling the app never
    // fixed anything because we adopted the stale process. Compare the
    // backend's wheel version against the one this build bundled; on mismatch,
    // replace it — but only a process that is verifiably OUR sidecar binary.
    // A start.sh dev backend (python) is never touched, and dev app builds
    // (no VITE_LIB_VERSION baked in) never enforce.
    const expected = ((import.meta as any).env?.VITE_LIB_VERSION as string | undefined) || null;
    if (!expected) return true;
    const got = await backendVersion(localScope); // undefined = probe failed: don't judge
    if (got === undefined || got === expected) return true;
    console.warn(`[backend] adopted backend is stale (version ${got ?? "unreported"}, bundled ${expected}) — replacing if ours`);
    let reaped = false;
    try {
      const port = Number(new URL(localScope.connection.url).port || "5000");
      reaped = await invoke<boolean>("reap_backend_on_port", { port, expectedPrefix: brand.sidecarName });
    } catch (e) {
      console.warn("[backend] stale-backend reap failed:", e);
    }
    // Not ours (or unkillable): a stale backend still beats no backend.
    if (!reaped) return true;
    // Wait for the port to actually free before spawning our own.
    for (let i = 0; i < 10; i++) {
      if (!(await checkConnectionNative(localScope))) break;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  // Extract the onefile into app-owned storage instead of the OS temp dir —
  // macOS purges /var/folders entries untouched ~3 days, which guts a
  // long-running sidecar's lazy imports (Lais 2026-08-17, "Could not start
  // sign-in"; docs/bugs/macos-onefile-tmp-purge-breaks-lazy-imports.md). The
  // Rust command also sweeps _MEI* orphans left by hard kills. If prep fails
  // we spawn with inherited env — the old behavior, not a new failure.
  let tempEnv: Record<string, string> | undefined;
  try {
    const runtimeDir = await invoke<string>("prepare_backend_runtime");
    tempEnv = { TMPDIR: runtimeDir, TMP: runtimeDir, TEMP: runtimeDir };
  } catch (e) {
    console.warn("[backend] runtime dir prep failed, using OS temp:", e);
  }

  try {
    const cmd = ShellCommand.sidecar(`binaries/${brand.sidecarName}`, [], tempEnv ? { env: tempEnv } : undefined);
    cmd.on("close", (data) => {
      desktopLog(`[backend] exited with code ${data.code}`);
      backendProcess = null;
    });
    cmd.stdout.on("data", (line) => console.log(`[backend] ${line}`));
    cmd.stderr.on("data", (line) => console.warn(`[backend] ${line}`));
    backendProcess = await cmd.spawn();
    // Hand ownership to the Rust side, which reaps the whole tree on app exit.
    // Only a backend WE spawned is ever registered: attaching to one we didn't
    // launch must not make us kill it (on a dev box that's the start.sh sidecar
    // on :5000).
    try {
      await invoke("register_backend_pid", { pid: backendProcess.pid });
    } catch (e) {
      console.error("[backend] could not register pid for shutdown:", e);
    }
    desktopLog(`[backend] spawned pid ${backendProcess.pid}, waiting for health check...`);
  } catch (e) {
    // A spawn rejection (e.g. a shell-scope/capability denial) never writes to
    // the backend log — the backend never ran — so capture it for the UI.
    backendStartError = `Could not launch the backend process: ${String((e as any)?.message ?? e)}`;
    desktopLog(`[backend] failed to spawn sidecar: ${String((e as any)?.message ?? e)}`);
    return false;
  }

  // 90s, not 30s: a Windows first-run cold start extracts the onefile and
  // Defender scans every file, which can exceed 30s on the very first launch.
  for (let i = 0; i < 90; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (backendProcess === null) {
      // cmd.on("close") cleared it: the sidecar died. Say so instead of
      // waiting out the clock against a port nobody will ever open.
      backendStartError = "The backend process exited during startup (see the log below).";
      desktopLog("[backend] sidecar exited before becoming reachable");
      return false;
    }
    if (await backendReachable(localScope)) {
      console.log("[backend] ready");
      return true;
    }
  }
  backendStartError = "The backend started but did not become reachable within 90 seconds.";
  desktopLog("[backend] timed out waiting for server (90s)");
  return false;
}

/** Is the local backend up? The NATIVE client asks first, so the webview never
 *  touches the port while it is still refusing connections — on Lais's Mac
 *  (2026-09-30) WebKit's fetch stayed stuck for the whole page session after
 *  early refusals, and a page reload did not clear it. Once the native client
 *  has seen the backend, the webview gets one try; if that fails, this
 *  session's local traffic is routed through the native client instead.
 *  The webview probe stays as a fallback for a build where the native client
 *  cannot reach 127.0.0.1 (the 2.2.1 scope problem), so nothing regresses. */
async function backendReachable(localScope: { connection: any; team: any }): Promise<boolean> {
  if (isForceNativeLocal()) return await checkConnectionNative(localScope);
  if (await checkConnectionNative(localScope)) {
    if (await checkConnection(localScope)) return true;
    setForceNativeLocal(true);
    desktopLog("[backend] up for the native client but not for the webview's fetch — routing local traffic natively for this session");
    return true;
  }
  return await checkConnection(localScope);
}

// --- Places catalog ---
// Team lists per connection — the catalog of PLACES you can open a chat tab
// into (or star). Loaded in loadInitialData for every signed-in/no-auth
// connection. (The old teams rail is retired: switching teams = opening a
// place tab; its jobs live in the command palette now.)
const teamsByConn = new Map<string, TeamInfo[]>();

// A connection signed in from Settings: its teams were skipped at boot.
window.addEventListener("lit-connection-signed-in", () => refreshPlaceCatalog());

function refreshPlaceCatalog(): void {
  for (const c of getConnections()) {
    if (c.auth === "keycloak" && !c.refreshToken) continue; // not signed in
    fetchTeams({ connection: c, team: "local" })
      .then((list) => {
        teamsByConn.set(c.id, list);
        // Pinned place shortcuts resolve against the command list — re-render
        // the rail now that this connection's places exist, or boot-time pins
        // silently drop until the next manual re-star.
        renderToolbarFavorites();
      })
      .catch(() => { /* unreachable place — keep any previous list */ });
  }
}

function slugifyTeamName(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function showNewTeamPopover(x: number, y: number): void {
  document.getElementById("team-menu")?.remove();
  const menu = document.createElement("div");
  menu.id = "team-menu";
  menu.className = "ctx-menu";
  const label = document.createElement("div");
  label.className = "ctx-menu-label";
  label.textContent = "New team";
  menu.appendChild(label);
  menu.appendChild(buildNewTeamRow(menu));
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 4)) + "px";
  menu.style.top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 4)) + "px";
  const dismiss = (ev: MouseEvent) => {
    if (!menu.contains(ev.target as Node)) {
      menu.remove();
      document.removeEventListener("mousedown", dismiss);
    }
  };
  setTimeout(() => document.addEventListener("mousedown", dismiss), 0);
}

function buildNewTeamRow(menu: HTMLElement): HTMLElement {
  const row = document.createElement("div");
  row.className = "team-new-row";
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = "Team name";
  input.className = "team-new-input";
  const go = document.createElement("button");
  go.textContent = "Create";
  go.className = "team-new-create";
  const submit = async () => {
    const name = input.value.trim();
    if (!name) return;
    try {
      await createTeam(name, slugifyTeamName(name));
      menu.remove();
      // A new team is a new place: refresh the catalog and stand in it.
      refreshPlaceCatalog();
      openChatTab(getActiveConnection().id, slugifyTeamName(name));
    } catch (e) {
      input.style.borderColor = "#f7768e";
      console.error("create team failed", e);
    }
  };
  go.addEventListener("click", submit);
  input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") submit(); });
  row.appendChild(input);
  row.appendChild(go);
  setTimeout(() => input.focus(), 0);
  return row;
}

function setStatus(_state: "connected" | "disconnected" | "connecting") {
  // Connection state tracked internally; no visible status bar
}

// --- Terminal overlay ---

function toggleTerminalPanel() {
  setTerminalOpen(!isTerminalOpen());
}

function setTerminalOpen(open: boolean) {
  const panel = document.getElementById("terminal-panel");
  const host = document.getElementById("terminal-host");
  // The chat now lives in a dockview panel, so the terminal takes over by hiding
  // the whole dock (instead of the individual chat elements). A later step makes
  // the terminal a dockable panel of its own, so it can sit beside chat.
  const dock = document.getElementById("dockview-container");
  if (!panel || !host) return;
  const cp = activeChat();
  if (open && cp.currentChannel) {
    if (dock) dock.style.display = "none";
    panel.style.display = "flex";
    cp.setTerminalButtonActive(true);
    openTerminal(host, cp.currentChannel.id, cp.scope.connection);
    setTimeout(fitToGrid, 60);
  } else {
    panel.style.display = "none";
    if (dock) dock.style.display = "";
    cp.setTerminalButtonActive(false);
    closeTerminal();
  }
}

// --- Init ---

function initTheme() {
  const btn = document.getElementById("theme-toggle");
  onThemeChange((mode) => {
    if (btn) btn.textContent = mode === "dark" ? "☾" : "☀";
    wm.setTheme(mode);
  });
  applyTheme();
  applyDisplay();
  btn?.addEventListener("click", () => setMode(getMode() === "dark" ? "light" : "dark"));
}

async function init() {
  document.title = brand.windowTitle;
  // The NATIVE titlebar comes from tauri.conf.json's window title ("LIT") —
  // release builds override it via the brand config overlay, but dev mode
  // doesn't, so set it at runtime too (document.title doesn't propagate).
  import("@tauri-apps/api/window")
    .then((w) => w.getCurrentWindow().setTitle(brand.windowTitle))
    .catch(() => {});
  initTheme();
  setStatus("connecting");
  setupDock();
  setupAppToolbar();

  const settingsBtn = document.getElementById("settings-btn-global");
  if (settingsBtn) settingsBtn.addEventListener("click", () => openSettings(() => loadInitialData()));

  const terminalClose = document.getElementById("terminal-drawer-close");
  if (terminalClose) terminalClose.addEventListener("click", () => setTerminalOpen(false));
  window.addEventListener("resize", () => { if (isTerminalOpen()) fitToGrid(); });

  // Stamp the template's boot state with the real brand + version and a
  // truthful status line; the first real render replaces it wholesale.
  const version = await import("@tauri-apps/api/app")
    .then((m) => m.getVersion())
    .catch(() => "");
  document.querySelectorAll(".boot-brand-name").forEach((n) => (n.textContent = brand.displayName));
  document.querySelectorAll(".boot-version").forEach((n) => (n.textContent = version ? ` v${version}` : ""));
  document.querySelectorAll(".boot-text").forEach((n) => (n.textContent = "Starting the local backend…"));

  const connected = await startBackend();
  if (!connected) {
    setStatus("disconnected");
    activeChat().clearMessages();
    const logPath = await backendLogPath();
    activeChat().renderMessage({
      role: "system",
      content:
        "**Failed to start the LIT backend.**\n\n" +
        (backendStartError ? backendStartError + "\n\n" : "") +
        "The full startup log (including any error) was written to:\n\n" +
        "`" + logPath + "`",
    });
    // Keep looking for the LOCAL backend (not the active scope, which may be a
    // remote place) with the same two-client probe as startup: a slow sidecar
    // that comes up after the dialog opens the app on its own, and a backend
    // only the native client can see gets the one-time webview reload.
    const retryScope = {
      connection: getConnections().find((c) => c.id === "local")!,
      team: getActiveTeam(),
    };
    const retry = setInterval(async () => {
      setStatus("connecting");
      if (await backendReachable(retryScope)) {
        clearInterval(retry);
        desktopLog("[backend] became reachable after the startup dialog — opening the app");
        setStatus("connected");
        bootComplete = true;
        activeChat().clearMessages();
        await loadInitialData();
      } else {
        setStatus("disconnected");
      }
    }, 5000);
    return;
  }
  activeChat().clearMessages();

  setStatus("connected");
  bootComplete = true;
  await loadInitialData();
}

async function loadInitialData() {
  // The boot-time render races sidecar startup; re-render now that it's up.
  // Team apps for the command palette / app panels (non-critical).
  fetchApps(activeChat().scope)
    .then((apps) => { appsCache = apps; })
    .catch(() => { appsCache = []; });
  // Place catalog for "Open chat tab: …" commands and starred places.
  refreshPlaceCatalog();
  // Every open place tab (re)loads — restored tabs get their first real load
  // here, after the backend is up.
  await Promise.all([...chatPanels.values()].map((p) => p.loadInitialData()));
  // Channel/agent pins resolve against loaded data the same way place pins do.
  renderToolbarFavorites();
}

// --- Command palette ---

interface Command {
  id: string;
  label: string;
  icon: string;
  shortcut?: string;
  action: () => void;
}

function getCommands(): Command[] {
  const cmds: Command[] = [
    { id: "open-folder", label: "Open Folder", icon: "📂", action: () => activeChat().handleOpenFolder() },
    { id: "open-file", label: "Open File…", icon: "📄", shortcut: "Ctrl+O", action: handleOpenFile },
    { id: "search-channel", label: "Search in Channel…", icon: "🔍", shortcut: "Ctrl+F", action: openSearch },
    { id: "toggle-sidebar", label: "Toggle Sidebar", icon: "◧", shortcut: "Ctrl+\\", action: () => activeChat().toggleSidebar() },
    { id: "toggle-theme", label: "Toggle Theme", icon: "☾", action: () => document.getElementById("theme-toggle")?.click() },
    { id: "scroll-bottom", label: "Scroll to Bottom", icon: "↓", action: () => activeChat().scrollToBottom() },
  ];

  for (const ch of activeChat().getChannels()) {
    cmds.push({ id: `ch-${ch.id}`, label: `Switch to #${ch.name}`, icon: "#", action: () => activeChat().openChannel(ch) });
  }

  for (const agent of activeChat().agents) {
    cmds.push({ id: `agent-${agent.id}`, label: `Select agent: ${agent.name}`, icon: "🤖", action: () => activeChat().selectAgent(agent) });
  }

  cmds.push({
    id: "new-team", label: "New Team…", icon: "⊞", action: () => {
      const r = document.getElementById("toolbar-add")?.getBoundingClientRect();
      showNewTeamPopover(r ? r.left : 100, r ? r.bottom + 4 : 100);
    },
  });
  cmds.push({ id: "manage-servers", label: "Manage Servers…", icon: "🌐", action: () => openSettings(() => loadInitialData()) });
  cmds.push({
    id: "open-store", label: "App Store", icon: "🛍️",
    action: () => {
      if (!wm.hasPanel("store")) wm.addPanel({ id: "store", component: "store", title: "App Store" });
      wm.focusPanel("store");
    },
  });
  cmds.push({ id: "open-browser", label: "Open Browser", icon: "🌐", action: () => openBrowserPanel() });
  if (supportLogAvailable()) {
    cmds.push({
      id: "support-logs", label: "Send Logs to Support", icon: "🛟",
      action: () => openSupportLogDialog(),
    });
  }
  cmds.push({
    id: "reset-layout",
    label: "Reset Window Layout",
    icon: "🧹",
    action: () => {
      localStorage.removeItem(DOCK_LAYOUT_KEY);
      window.location.reload();
    },
  });

  // Places: open (or focus) a chat tab standing in a (server, team) — any team
  // on any connected server. Pinning one of these to the toolbar (the palette's
  // ☆) is exactly "starring a place": the pin becomes a sidebar shortcut whose
  // click is focus-or-open. Address model made chrome.
  for (const [connId, list] of teamsByConn) {
    const conn = getConnections().find((c) => c.id === connId);
    if (!conn) continue;
    const server = conn.id === "local" ? "⌂" : conn.name;
    for (const t of list) {
      const slug = t.slug || t.name;
      cmds.push({
        id: `place-${connId}-${slug}`,
        label: `Open workspace tab: ${t.name} · ${server}`,
        icon: (t.name || "?")[0].toUpperCase(),
        action: () => openChatTab(connId, slug),
      });
    }
  }

  for (const app of appsCache) {
    cmds.push({ id: `app-${app.id}`, label: `Open app: ${app.title}`, icon: "🧩", action: () => openApp(app) });
  }

  return cmds;
}

let appsCache: AppWidget[] = [];
let commandPaletteSelectedIndex = 0;

function openCommandPalette() {
  const overlay = document.getElementById("command-palette-overlay")!;
  const input = document.getElementById("command-input") as HTMLInputElement;
  const list = document.getElementById("command-list")!;

  overlay.classList.add("visible");
  input.value = "";
  commandPaletteSelectedIndex = 0;
  renderCommandList(getCommands(), list);
  input.focus();
}

function closeCommandPalette() {
  document.getElementById("command-palette-overlay")!.classList.remove("visible");
}

function renderCommandList(cmds: Command[], list: HTMLElement) {
  list.innerHTML = "";
  cmds.forEach((cmd, i) => {
    const item = document.createElement("div");
    item.className = "command-item" + (i === commandPaletteSelectedIndex ? " selected" : "");
    const pinned = isFavorite(cmd.id);
    item.innerHTML = `<span class="cmd-icon">${cmd.icon}</span><span class="cmd-label">${escapeHtml(cmd.label)}</span>${cmd.shortcut ? `<span class="cmd-shortcut">${cmd.shortcut}</span>` : ""}<span class="cmd-pin${pinned ? " pinned" : ""}" title="${pinned ? "Unpin from toolbar" : "Pin to toolbar"}">${pinned ? "★" : "☆"}</span>`;
    item.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      if (t.classList.contains("cmd-pin")) {
        // Toggle pin without running the command or closing the palette.
        e.stopPropagation();
        toggleFavorite(cmd.id);
        const nowPinned = t.classList.toggle("pinned");
        t.textContent = nowPinned ? "★" : "☆";
        t.title = nowPinned ? "Unpin from toolbar" : "Pin to toolbar";
        return;
      }
      closeCommandPalette();
      cmd.action();
    });
    item.addEventListener("mouseenter", () => {
      commandPaletteSelectedIndex = i;
      list.querySelectorAll(".command-item").forEach((el, j) => el.classList.toggle("selected", j === i));
    });
    list.appendChild(item);
  });
}

function filterCommands(query: string): Command[] {
  const q = query.toLowerCase();
  return getCommands().filter((c) => c.label.toLowerCase().includes(q));
}

// Command palette event wiring
document.getElementById("command-palette-overlay")!.addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeCommandPalette();
});

document.getElementById("command-input")!.addEventListener("input", (e) => {
  const input = e.target as HTMLInputElement;
  const list = document.getElementById("command-list")!;
  commandPaletteSelectedIndex = 0;
  renderCommandList(filterCommands(input.value), list);
});

document.getElementById("command-input")!.addEventListener("keydown", (e) => {
  const list = document.getElementById("command-list")!;
  const items = list.querySelectorAll(".command-item");

  if (e.key === "Escape") {
    closeCommandPalette();
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    commandPaletteSelectedIndex = Math.min(commandPaletteSelectedIndex + 1, items.length - 1);
    items.forEach((el, j) => el.classList.toggle("selected", j === commandPaletteSelectedIndex));
    items[commandPaletteSelectedIndex]?.scrollIntoView({ block: "nearest" });
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    commandPaletteSelectedIndex = Math.max(commandPaletteSelectedIndex - 1, 0);
    items.forEach((el, j) => el.classList.toggle("selected", j === commandPaletteSelectedIndex));
    items[commandPaletteSelectedIndex]?.scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter") {
    e.preventDefault();
    const selected = items[commandPaletteSelectedIndex] as HTMLElement;
    if (selected) selected.click();
  }
});

// --- Global keyboard shortcuts ---

document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "k") {
    e.preventDefault();
    openCommandPalette();
  }
  // VS Code muscle memory: Ctrl/Cmd+Shift+P and F1 also open the command palette.
  if (
    ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "p") ||
    e.key === "F1"
  ) {
    e.preventDefault();
    openCommandPalette();
  }
  if ((e.ctrlKey || e.metaKey) && e.key === "\\") {
    e.preventDefault();
    activeChat().toggleSidebar();
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") {
    e.preventDefault();
    handleOpenFile();
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    openSearch();
  }
});

// --- Image lightbox ---

const lightboxEl = document.getElementById("image-lightbox")!;
const lightboxImg = document.getElementById("lightbox-img") as HTMLImageElement;

let lightboxZoom = 1;
let lightboxPanX = 0;
let lightboxPanY = 0;
let lightboxDragging = false;
let lightboxDragStartX = 0;
let lightboxDragStartY = 0;

function updateLightboxTransform() {
  lightboxImg.style.transform = `translate(${lightboxPanX}px, ${lightboxPanY}px) scale(${lightboxZoom})`;
}

function closeLightbox() {
  lightboxEl.classList.remove("active");
  lightboxImg.src = "";
  lightboxZoom = 1;
  lightboxPanX = 0;
  lightboxPanY = 0;
  lightboxImg.style.transform = "";
}

/** Opened by the chat panel when a message image is clicked (onImageClick). */
function openLightbox(src: string) {
  lightboxImg.src = src;
  lightboxZoom = 1;
  lightboxPanX = 0;
  lightboxPanY = 0;
  lightboxImg.style.transform = "";
  lightboxEl.classList.add("active");
}

lightboxEl.addEventListener("click", (e) => {
  if (!lightboxDragging && (e.target as HTMLElement).tagName !== "IMG") {
    closeLightbox();
  }
});

lightboxImg.addEventListener("mousedown", (e) => {
  e.preventDefault();
  lightboxDragging = true;
  lightboxDragStartX = e.clientX - lightboxPanX;
  lightboxDragStartY = e.clientY - lightboxPanY;
  lightboxImg.style.cursor = "grabbing";
  lightboxImg.style.transition = "none";
});

document.addEventListener("mousemove", (e) => {
  if (!lightboxDragging) return;
  lightboxPanX = e.clientX - lightboxDragStartX;
  lightboxPanY = e.clientY - lightboxDragStartY;
  updateLightboxTransform();
});

document.addEventListener("mouseup", () => {
  if (lightboxDragging) {
    lightboxDragging = false;
    lightboxImg.style.cursor = "";
    lightboxImg.style.transition = "";
  }
});

lightboxEl.addEventListener("wheel", (e) => {
  if (!lightboxEl.classList.contains("active")) return;
  e.preventDefault();
  const delta = e.deltaY > 0 ? -0.1 : 0.1;
  lightboxZoom = Math.max(0.2, Math.min(10, lightboxZoom + delta));
  updateLightboxTransform();
}, { passive: false });

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && lightboxEl.classList.contains("active")) {
    closeLightbox();
  }
});

// Backend shutdown lives in Rust now (src-tauri/src/lib.rs, RunEvent::ExitRequested).
// The `beforeunload` handler that used to live here is deliberately gone: it did
// not fire reliably on window close, and when it DID fire it made things worse —
// killing the onefile bootloader first reparents the real server, bridge and
// claude CLIs to init, where the Rust reaper's ppid walk can no longer find them.
//
// What DOES belong here is the confirmation, because the "is work in flight?"
// state lives in the frontend. `onCloseRequested` is a Tauri event raised before
// teardown begins — unlike `beforeunload`, preventDefault() on it is honoured.
// The runtime still emits ExitRequested once the last window goes
// (tauri-runtime-wry lib.rs:4317-4323), so the reaper runs either way.
//
// EVERY path below must end with a closable window. The first cut of this did
// not: it called preventDefault() and then close/destroy, which `core:default`
// does NOT grant (it covers 28 window commands, `allow-title` among them, but
// neither `allow-close` nor `allow-destroy` — the same reason allow-set-title
// is listed explicitly). The denial rejected, the prevent stood, and the app
// could not be closed at all. Hence the capability grants AND the guard:
// once the user has confirmed, `closeConfirmed` makes every later close request
// pass straight through unprevented, so even if the programmatic close fails
// the next click on the X closes the app.
let closeConfirmed = false;
import("@tauri-apps/api/window")
  .then(({ getCurrentWindow }) => {
    const win = getCurrentWindow();
    void win.onCloseRequested(async (event) => {
      if (closeConfirmed) return;
      // Synchronous read by design — awaiting a backend call here would let a
      // wedged or offline backend make the app impossible to close.
      const busy = busyLabels();
      if (busy.length === 0) return;
      event.preventDefault();
      const detail = busy.length === 1 ? busy[0] : busy.map((b) => `• ${b}`).join("\n");
      const proceed = await ask(`${detail}\n\nClosing will stop it.`, {
        title: "Work is still running",
        kind: "warning",
        okLabel: "Close anyway",
        cancelLabel: "Keep working",
      }).catch(() => true); // a broken dialog must not trap the user either
      if (!proceed) return;
      closeConfirmed = true;
      try {
        await win.close();
      } catch {
        try {
          await win.destroy();
        } catch {
          /* both denied: the guard above means the next click closes it */
        }
      }
    });
  })
  .catch(() => {});

init();
