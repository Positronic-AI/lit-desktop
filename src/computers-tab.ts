// Settings → Computers: the web app's section. The computers linked to the
// server Setup is configuring, whether each is awake, and removing one. The
// switch that links THIS computer stays on the server's row under System.

import { type Scope, type LinkedHost, listHosts, removeHost, createDeviceLink } from "./api";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
const when = (iso?: string) => iso
  ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";

function state(h: LinkedHost): string {
  if (h.alive) return h.last_hello ? `awake since ${when(h.last_hello)}` : "reachable";
  const last = h.last_closed || h.last_hello;
  return last ? `asleep since ${when(last)}` : "offline";
}

export function renderComputersTab(host: HTMLElement, scope: Scope): void {
  const local = scope.connection.id === "local";
  let hosts: LinkedHost[] = [];
  let home = "";
  let loading = true;
  let note = "";
  let command = "";
  let minting = false;

  async function load(): Promise<void> {
    try { const r = await listHosts(scope); hosts = r.hosts || []; home = r.home || ""; }
    catch (e) { note = `The list could not be loaded. ${e instanceof Error ? e.message : e}`; }
    loading = false;
    if (host.isConnected) draw();
  }

  function draw(): void {
    host.innerHTML = "";
    const head = el("div", "acct-head");
    const lead = el("div", "");
    lead.appendChild(el("h3", "setup-section-title", "Computers"));
    lead.appendChild(el("p", "settings-intro",
      "A linked computer can run a channel's turns with its own files and tools, while the conversation, history and memory stay at the home. " +
      "Pick it in a channel's affinity selector. When it is off, the home answers instead and says so."));
    head.appendChild(lead);
    const actions = el("div", "acct-head-actions");
    const refresh = el("button", "settings-mini-btn", "Refresh");
    refresh.addEventListener("click", () => { loading = true; draw(); void load(); });
    actions.appendChild(refresh);
    head.appendChild(actions);
    host.appendChild(head);

    host.appendChild(el("div", "acct-meta", local
      ? "Showing this computer. To see the computers linked to a server, select that server under System."
      : `Showing ${scope.connection.name}.`));
    if (note) host.appendChild(el("div", "acct-note", note));
    if (loading) { host.appendChild(el("div", "acct-empty", "Loading…")); return; }
    if (!hosts.length) {
      const empty = el("div", "acct-empty", `No computers linked yet. The home is ${home || (local ? "this computer" : "this server")}.`);
      empty.dataset.testid = "computers-empty";
      host.appendChild(empty);
    }
    for (const h of hosts) {
      const row = el("div", "acct-row");
      row.dataset.testid = `computer-${h.name}`;
      const dot = el("span", "acct-glyph", "●"); dot.dataset.status = h.alive ? "authed" : "none"; row.appendChild(dot);
      const body = el("div", "acct-body");
      const line = el("div", "acct-line");
      line.appendChild(el("span", "acct-provider", h.name));
      line.appendChild(el("span", "acct-account", state(h)));
      line.appendChild(el("span", "acct-status", h.linked ? `linked ${when(h.linked_at)}` : "provided by this node"));
      if (h.linked) {
        const rm = el("button", "settings-mini-btn ghost", "Remove");
        rm.addEventListener("click", async () => {
          const msg = `Remove ${h.name}? Channels with affinity for it will run at the home until you link it again.`;
          let ok: boolean;
          try { ok = await (await import("@tauri-apps/plugin-dialog")).ask(msg, { title: "Remove computer", kind: "warning" }); }
          catch { ok = window.confirm(msg); }
          if (!ok) return;
          try { await removeHost(h.name, scope); await load(); }
          catch (e) { note = `Could not remove it. ${e instanceof Error ? e.message : e}`; draw(); }
        });
        line.appendChild(rm);
      }
      body.appendChild(line);
      row.appendChild(body);
      host.appendChild(row);
    }

    // This computer's own engine is not a home other computers link to (and has no
    // sign-in to mint a link token against): say where linking happens instead.
    if (local) {
      host.appendChild(el("div", "theme-label", "Link this computer"));
      host.appendChild(el("p", "settings-intro",
        "Computers link to a server, not to this app. Add a server under System and turn on Link this computer on its row; channels on that server can then run here."));
      return;
    }
    host.appendChild(el("div", "theme-label", "Link a computer"));
    host.appendChild(el("p", "settings-intro",
      "On the computer, install this app, add this server under System, and turn on Link this computer on its row. " +
      "The link keeps working when the app is closed; turn it off there to disconnect, or remove the computer from the list above."));
    const det = el("details", "computers-cli");
    det.appendChild(el("summary", "", "Command line (servers and administrators)"));
    det.appendChild(el("p", "settings-intro",
      "On a machine without the desktop app, generate a link command and run it there once. " +
      "It needs an ssh server, sshfs and a user session that stays up. To undo it there: lit unlink."));
    const gen = el("button", "settings-primary-btn", minting ? "Generating…" : command ? "Generate a new command" : "Generate link command");
    gen.disabled = minting;
    gen.addEventListener("click", async () => {
      minting = true; draw();
      try { const p = await createDeviceLink(scope); command = `lit link ${scope.connection.url.replace(/\/+$/, "")} ${p.token}`; }
      catch (e) { note = `Could not create a link token. ${e instanceof Error ? e.message : e}`; }
      minting = false; draw();
      (host.querySelector(".computers-cli") as HTMLDetailsElement | null)?.setAttribute("open", "");
    });
    det.appendChild(gen);
    if (command) {
      det.appendChild(el("pre", "fr-output", command));
      const copy = el("button", "settings-mini-btn", "Copy");
      copy.addEventListener("click", () => { void navigator.clipboard.writeText(command); copy.textContent = "Copied"; });
      det.appendChild(copy);
      det.appendChild(el("span", "acct-meta", "  The token is a credential for your account; treat it like a password."));
    }
    host.appendChild(det);
  }

  draw();
  void load();
}
