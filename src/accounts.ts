// Settings → Connections and Secrets: the web app's two sections
// (lit-server components/settings), same words, same routes, plain DOM.
//
// Connections: one row per account signed in to (Google and the like), which
// agents and channels may use it, with Scan, Check, Reconnect and Revoke.
// Secrets: the user's one secrets file, values masked until asked for.

import {
  type Scope, type ConnRow, type ConnProvider, type ConnStatus, type SecretEntry,
  listConnections, checkAccountConnection, checkAllConnections, revokeConnection, setConnectionBindings, connectionSignInUrl,
  listSecrets, getSecret, putSecret, renameSecret, deleteSecret, fetchAgents, fetchChannels,
} from "./api";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
function btn(label: string, cls: string, on: () => void, testid?: string): HTMLButtonElement {
  const b = el("button", cls, label);
  if (testid) b.dataset.testid = testid;
  b.addEventListener("click", on);
  return b;
}
async function confirmBox(message: string, title: string): Promise<boolean> {
  try {
    const { ask } = await import("@tauri-apps/plugin-dialog");
    return await ask(message, { title, kind: "warning" });
  } catch {
    return window.confirm(message);
  }
}
async function openUrl(url: string): Promise<void> {
  try { (await import("@tauri-apps/plugin-opener")).openUrl(url); } catch { window.open(url, "_blank"); }
}
function words(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.startsWith("AUTH_REQUIRED") ? "Sign in to this server again, then retry." : m;
}

const connected = (r: ConnRow) => r.status === "authed" || r.status === "expiring";
function glyph(status: ConnStatus | "none"): string {
  return status === "authed" ? "●" : status === "expiring" ? "◐" : status === "none" ? "○" : "✖";
}
function relTime(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.now() - new Date(iso).getTime();
  if (!isFinite(ms) || ms < 0) return "just now";
  const m = Math.floor(ms / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? "1 day ago" : `${d} days ago`;
}
function statusText(r: ConnRow): string {
  const when = relTime(r.checked);
  switch (r.status) {
    case "authed": return when ? `healthy · checked ${when}` : "healthy";
    case "expiring": return when ? `expiring · checked ${when}` : "expiring";
    case "expired": return when ? `expired ${when}` : "expired";
    case "revoked": return when ? `revoked ${when}` : "revoked";
    default: return when ? `missing · checked ${when}` : "missing";
  }
}
/** "gmail, drive, calendar" from scope URLs. */
function scopeSummary(r: ConnRow): string {
  const names = new Set<string>();
  for (const s of r.scopes || []) {
    const name = (s.split("/").pop() || s).split(".")[0];
    if (name && !["openid", "userinfo", "email", "profile"].includes(name)) names.add(name);
  }
  return [...names].slice(0, 6).join(", ");
}

// ---------------------------------------------------------------- Connections

export function renderConnectionsTab(host: HTMLElement, scope: Scope): void {
  let rows: ConnRow[] = [];
  let providers: ConnProvider[] = [];
  let agents: { id: string; name: string }[] = [];
  let channels: { id: string; name: string }[] = [];
  let loading = true;
  let error = "";
  let note = "";
  let scanning = false;
  let bindingsOpen: string | null = null;
  let draft = { agents: new Set<string>(), channels: {} as Record<string, "allow" | "deny"> };
  const busy = new Set<string>();
  let poll: ReturnType<typeof setTimeout> | undefined;

  const providerOf = (r: ConnRow) => providers.find((p) => p.id === r.provider);
  const titleOf = (r: ConnRow) => providerOf(r)?.title || r.name || r.provider;
  const chKey = (id: string) => `${scope.team}:${id}`;
  const chLabel = (key: string) => {
    const id = key.slice(key.indexOf(":") + 1);
    return "#" + (channels.find((c) => c.id === id)?.name || id);
  };

  async function load(): Promise<void> {
    try {
      const list = await listConnections(scope);
      rows = list.connections || [];
      providers = list.providers || [];
      error = "";
    } catch (e) {
      error = `Connections could not be loaded. ${words(e)}`;
    }
    loading = false;
    if (host.isConnected) draw();
  }
  function pollUntil(until: number): void {
    clearTimeout(poll);
    if (Date.now() > until || !host.isConnected) return;
    poll = setTimeout(async () => { await load(); pollUntil(until); }, 3000);
  }
  async function connect(p: ConnProvider, row?: ConnRow): Promise<void> {
    try {
      await openUrl(await connectionSignInUrl(p, scope, row?.account));
      note = "Sign-in opened in your browser. The connection appears here when it finishes.";
      pollUntil(Date.now() + 120000);
    } catch (e) {
      note = `Sign-in could not start. ${words(e)}`;
    }
    draw();
  }
  async function withBusy(r: ConnRow, work: () => Promise<void>): Promise<void> {
    busy.add(r.id); draw();
    try { await work(); } catch (e) { note = words(e); }
    busy.delete(r.id); draw();
  }

  function draw(): void {
    host.innerHTML = "";
    const head = el("div", "acct-head");
    const lead = el("div", "");
    lead.appendChild(el("h3", "setup-section-title", "Connections"));
    lead.appendChild(el("p", "settings-intro", "Accounts you have signed in to, and which agents and channels may use them."));
    head.appendChild(lead);
    const actions = el("div", "acct-head-actions");
    const scan = btn(scanning ? "Scanning…" : "Scan now", "settings-mini-btn", async () => {
      scanning = true; draw();
      try {
        const got = await checkAllConnections(scope);
        for (const r of got) { const i = rows.findIndex((c) => c.id === r.id); if (i >= 0) rows[i] = r; else rows.push(r); }
        const dead = got.filter((r) => !connected(r)).length;
        note = `Scanned ${got.length} connection${got.length === 1 ? "" : "s"}: ${got.length - dead} healthy, ${dead} need${dead === 1 ? "s" : ""} attention.`;
      } catch (e) { note = `Scan failed. ${words(e)}`; }
      scanning = false; draw();
    }, "conn-scan");
    scan.disabled = scanning || loading || rows.length === 0;
    actions.appendChild(scan);
    head.appendChild(actions);
    host.appendChild(head);

    if (note) host.appendChild(el("div", "acct-note", note));
    if (loading) { host.appendChild(el("div", "acct-empty", "Loading…")); return; }
    if (error) { host.appendChild(el("div", "acct-error", error)); return; }
    if (rows.length === 0 && providers.length === 0) {
      const empty = el("div", "acct-empty");
      empty.dataset.testid = "conn-empty";
      empty.textContent = "Nothing to connect yet. A connection comes with an app that uses an outside account, such as Google Workspace; once one is installed, its sign-in appears here.";
      host.appendChild(empty);
      return;
    }

    for (const r of rows) {
      const row = el("div", `acct-row${connected(r) ? "" : " broken"}${busy.has(r.id) ? " busy" : ""}`);
      row.dataset.testid = `conn-row-${r.id}`;
      const g = el("span", "acct-glyph", glyph(r.status)); g.dataset.status = r.status; row.appendChild(g);
      const body = el("div", "acct-body");
      const line = el("div", "acct-line");
      line.appendChild(el("span", "acct-provider", titleOf(r)));
      line.appendChild(el("span", "acct-account", r.account));
      line.appendChild(el("span", "acct-status", statusText(r)));
      body.appendChild(line);
      const sum = scopeSummary(r);
      body.appendChild(el("div", "acct-meta", `via ${r.app}${sum ? " · " + sum : ""}`));
      const names = (r.bindings?.agents || []).map((id) => agents.find((a) => a.id === id)?.name || id).join(", ");
      const bind = el("div", "acct-meta");
      bind.append("Agents: ", names ? el("b", "", names) : el("i", "", "none"));
      const ex = Object.entries(r.bindings?.channels || {});
      if (ex.length) {
        bind.append("  Channels: ");
        for (const [k, v] of ex) bind.appendChild(el("span", v === "deny" ? "acct-deny" : "acct-allow", (v === "deny" ? "–" : "+") + chLabel(k)));
      }
      body.appendChild(bind);
      if (!connected(r) && r.detail) body.appendChild(el("div", "acct-detail", r.detail));

      const acts = el("div", "acct-actions");
      const p = providerOf(r) || ({ id: r.provider, app: r.app, title: r.name, icon: "link", has_check: false } as ConnProvider);
      const add = (b: HTMLButtonElement) => { b.disabled = busy.has(r.id); acts.appendChild(b); return b; };
      if (connected(r)) {
        add(btn("Bindings", "settings-mini-btn", () => {
          if (bindingsOpen === r.id) bindingsOpen = null;
          else { bindingsOpen = r.id; draft = { agents: new Set(r.bindings?.agents || []), channels: { ...(r.bindings?.channels || {}) } }; }
          draw();
        }, `conn-bindings-${r.id}`));
        if (r.status === "expiring") add(btn("Reconnect", "settings-mini-btn", () => void connect(p, r)));
        const check = add(btn("Check now", "settings-mini-btn", () => void withBusy(r, async () => {
          const got = await checkAccountConnection(r.id, scope);
          const i = rows.findIndex((c) => c.id === r.id); if (i >= 0) rows[i] = got;
        })));
        if (!providerOf(r)?.has_check) { check.disabled = true; check.title = "This provider has no health check."; }
      } else {
        add(btn("Reconnect", "settings-primary-btn", () => void connect(p, r)));
      }
      add(btn("Revoke", "settings-mini-btn ghost", async () => {
        const ok = await confirmBox(
          `Revoke ${titleOf(r)} for ${r.account}? The sign-in is revoked at the provider, the credential is forgotten and every agent and channel binding is cleared.`,
          "Revoke connection");
        if (!ok) return;
        await withBusy(r, async () => {
          await revokeConnection(r.id, scope);
          rows = rows.filter((c) => c.id !== r.id);
          if (bindingsOpen === r.id) bindingsOpen = null;
        });
      }, `conn-revoke-${r.id}`));
      body.appendChild(acts);

      if (bindingsOpen === r.id) {
        const sheet = el("div", "acct-bindings");
        sheet.appendChild(el("div", "acct-bindings-title", `Bindings — ${titleOf(r)} · ${r.account}`));
        sheet.appendChild(el("div", "acct-bindings-section", "Agents that may use it by default"));
        const ag = el("div", "acct-bindings-agents");
        for (const a of agents) {
          const lab = el("label", "display-check");
          const box = el("input"); box.type = "checkbox"; box.checked = draft.agents.has(a.id);
          box.addEventListener("change", () => { if (box.checked) draft.agents.add(a.id); else draft.agents.delete(a.id); });
          lab.append(box, el("span", "", a.name));
          ag.appendChild(lab);
        }
        if (!agents.length) ag.appendChild(el("span", "acct-empty", "No agents yet."));
        sheet.appendChild(ag);
        sheet.appendChild(el("div", "acct-bindings-section", "Channel exceptions"));
        const table = el("div", "acct-bindings-channels");
        for (const ch of channels) {
          const line2 = el("div", "acct-ch");
          line2.appendChild(el("span", "acct-ch-name", "#" + ch.name));
          const sel = el("select", "acct-ch-select");
          for (const [v, t] of [["inherit", "inherit"], ["allow", "allowed"], ["deny", "denied"]]) {
            const o = el("option", "", t); o.value = v; sel.appendChild(o);
          }
          sel.value = draft.channels[chKey(ch.id)] || "inherit";
          sel.addEventListener("change", () => {
            if (sel.value === "allow" || sel.value === "deny") draft.channels[chKey(ch.id)] = sel.value;
            else delete draft.channels[chKey(ch.id)];
          });
          line2.appendChild(sel);
          table.appendChild(line2);
        }
        if (!channels.length) table.appendChild(el("span", "acct-empty", "No channels yet."));
        sheet.appendChild(table);
        const sa = el("div", "acct-actions");
        sa.appendChild(btn("Cancel", "settings-mini-btn ghost", () => { bindingsOpen = null; draw(); }));
        sa.appendChild(btn("Save", "settings-primary-btn", () => void withBusy(r, async () => {
          r.bindings = await setConnectionBindings(r.id, { agents: [...draft.agents], channels: { ...draft.channels } }, scope);
          bindingsOpen = null;
        }), `conn-bindings-save-${r.id}`));
        sheet.appendChild(sa);
        body.appendChild(sheet);
      }
      row.appendChild(body);
      host.appendChild(row);
    }

    for (const p of providers.filter((p) => !rows.some((c) => c.provider === p.id))) {
      const row = el("div", "acct-row unconnected");
      const g = el("span", "acct-glyph", glyph("none")); g.dataset.status = "none"; row.appendChild(g);
      const body = el("div", "acct-body");
      const line = el("div", "acct-line");
      line.appendChild(el("span", "acct-provider", p.title));
      line.appendChild(el("span", "acct-account muted", "not connected"));
      line.appendChild(el("span", "acct-status"));
      line.appendChild(btn("Connect", "settings-mini-btn", () => void connect(p), `conn-connect-${p.id}`));
      body.appendChild(line);
      row.appendChild(body);
      host.appendChild(row);
    }
  }

  draw();
  void load();
  fetchAgents(scope).then((a) => { agents = a.map((x) => ({ id: x.id, name: x.name })); if (host.isConnected) draw(); }).catch(() => {});
  fetchChannels(scope).then((c) => { channels = c.map((x) => ({ id: x.id, name: x.name })); if (host.isConnected) draw(); }).catch(() => {});
}

// -------------------------------------------------------------------- Secrets

export function renderSecretsTab(host: HTMLElement, scope: Scope): void {
  let secrets: SecretEntry[] = [];
  let path = "";
  let loading = true;
  let unavailable = false;
  let note = "";
  let editing: string | null = null;         // null = not editing; "" = adding; else the name
  let draft = { name: "", note: "", keys: [{ k: "", v: "" }] };
  let saving = false;
  const values: Record<string, Record<string, string>> = {};
  const shown = new Set<string>();

  async function load(): Promise<void> {
    try {
      const r = await listSecrets(scope);
      secrets = r.secrets || []; path = r.path || ""; unavailable = false;
    } catch { secrets = []; unavailable = true; }
    loading = false;
    if (host.isConnected) draw();
  }
  async function valueOf(s: SecretEntry, key: string): Promise<string> {
    if (values[s.name] === undefined) values[s.name] = (await getSecret(s.name, scope)).value ?? {};
    return values[s.name][key] ?? "";
  }
  function start(s?: SecretEntry): void {
    editing = s ? s.name : "";
    draft = s ? { name: s.name, note: s.note || "", keys: s.keys.map((k) => ({ k, v: "" })) } : { name: "", note: "", keys: [{ k: "", v: "" }] };
    note = "";
    draw();
  }
  async function save(): Promise<void> {
    const name = draft.name.trim().toLowerCase();
    if (!name) return;
    saving = true; draw();
    try {
      const was = editing;
      if (was && was !== name) await renameSecret(was, name, scope);
      const prev = was ? (await getSecret(name, scope)).value : undefined;
      const value: Record<string, string> = {};
      for (const row of draft.keys) {
        const k = row.k.trim();
        if (!k) continue;
        value[k] = row.v || (prev && prev[k]) || "";      // on edit, a key left blank keeps its old value
        if (!value[k]) throw new Error(`Key "${k}" needs a value.`);
      }
      if (!Object.keys(value).length) throw new Error("A secret needs at least one key.");
      await putSecret(name, value, draft.note.trim(), scope);
      delete values[name];
      if (was) delete values[was];
      editing = null;
      note = `Saved secret ${name}.`;
      await load();
    } catch (e) { note = words(e); }
    saving = false; draw();
  }

  function form(): HTMLElement {
    const f = el("div", "secret-form");
    const field = (label: string, value: string, ph: string, set: (v: string) => void, testid: string) => {
      const wrap = el("label", "secret-field");
      wrap.appendChild(el("span", "secret-field-label", label));
      const i = el("input", "settings-input"); i.value = value; i.placeholder = ph; i.autocomplete = "off"; i.dataset.testid = testid;
      i.addEventListener("input", () => set(i.value));
      wrap.appendChild(i);
      return wrap;
    };
    const top = el("div", "secret-form-top");
    top.appendChild(field("Name", draft.name, "jupiter-sudo", (v) => { draft.name = v; saveBtn.disabled = saving || !v.trim(); }, "secret-name"));
    top.appendChild(field("Note", draft.note, "what it is for", (v) => { draft.note = v; }, "secret-note"));
    f.appendChild(top);
    draft.keys.forEach((row, i) => {
      const kv = el("div", "secret-kv");
      const k = el("input", "settings-input secret-kv-k"); k.value = row.k; k.placeholder = "key, e.g. password"; k.autocomplete = "off"; k.dataset.testid = `secret-key-${i}`;
      k.addEventListener("input", () => { row.k = k.value; });
      const v = el("input", "settings-input secret-kv-v"); v.type = "password"; v.value = row.v; v.placeholder = editing ? "blank = keep" : "value"; v.autocomplete = "new-password"; v.dataset.testid = `secret-value-${i}`;
      v.addEventListener("input", () => { row.v = v.value; });
      kv.append(k, v, btn("×", "settings-mini-btn ghost", () => { draft.keys.splice(i, 1); draw(); }));
      f.appendChild(kv);
    });
    f.appendChild(btn("+ key", "settings-mini-btn ghost", () => { draft.keys.push({ k: "", v: "" }); draw(); }));
    const acts = el("div", "acct-actions");
    acts.appendChild(btn("Cancel", "settings-mini-btn ghost", () => { editing = null; draw(); }));
    const saveBtn = btn(saving ? "Saving…" : "Save", "settings-primary-btn", () => void save(), "secret-save");
    saveBtn.disabled = saving || !draft.name.trim();
    acts.appendChild(saveBtn);
    f.appendChild(acts);
    return f;
  }

  function draw(): void {
    host.innerHTML = "";
    const head = el("div", "acct-head");
    const lead = el("div", "");
    lead.appendChild(el("h3", "setup-section-title", "Secrets"));
    lead.appendChild(el("p", "settings-intro", `One file, readable only by you${path ? " — " + path : ""}. An agent reads it only when you ask it to use a secret.`));
    head.appendChild(lead);
    const actions = el("div", "acct-head-actions");
    const add = btn("+ Add secret", "settings-primary-btn", () => start(), "secret-add");
    add.disabled = editing !== null || unavailable;
    actions.appendChild(add);
    head.appendChild(actions);
    host.appendChild(head);

    if (note) host.appendChild(el("div", "acct-note", note));
    if (editing === "") { const r = el("div", "secret-row"); r.appendChild(form()); host.appendChild(r); }
    if (loading) { host.appendChild(el("div", "acct-empty", "Loading…")); return; }
    if (unavailable) { host.appendChild(el("div", "acct-empty", "This server does not offer secrets yet.")); return; }
    if (!secrets.length && editing === null) host.appendChild(el("div", "acct-empty", "No secrets yet."));

    for (const s of secrets) {
      const row = el("div", "secret-row");
      row.dataset.testid = `secret-row-${s.name}`;
      if (editing === s.name) { row.appendChild(form()); host.appendChild(row); continue; }
      const line = el("div", "secret-line");
      line.appendChild(el("span", "secret-name", s.name));
      if (s.note) line.appendChild(el("span", "secret-note", s.note));
      if (s.updated) line.appendChild(el("span", "secret-updated", new Date(s.updated).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })));
      row.appendChild(line);
      const vals = el("div", "secret-values");
      for (const key of s.keys) {
        const id = `${s.name}/${key}`;
        const v = el("div", "secret-value");
        v.appendChild(el("span", "secret-k", key));
        const isShown = shown.has(id);
        v.appendChild(el("code", `secret-v${isShown ? " shown" : ""}`, isShown ? (values[s.name]?.[key] ?? "…") : "••••••••••"));
        v.appendChild(btn(isShown ? "Hide" : "Show", "settings-mini-btn ghost", async () => {
          if (isShown) shown.delete(id);
          else { try { await valueOf(s, key); shown.add(id); } catch (e) { note = words(e); } }
          draw();
        }, `secret-show-${s.name}-${key}`));
        const copy = btn("Copy", "settings-mini-btn ghost", async () => {
          try {
            await navigator.clipboard.writeText(await valueOf(s, key));
            copy.textContent = "Copied";
            setTimeout(() => { copy.textContent = "Copy"; }, 1500);
          } catch (e) { note = words(e); draw(); }
        });
        v.appendChild(copy);
        vals.appendChild(v);
      }
      row.appendChild(vals);
      const acts = el("div", "acct-actions");
      const e1 = btn("Edit", "settings-mini-btn ghost", () => start(s)); e1.disabled = editing !== null; acts.appendChild(e1);
      const d1 = btn("Delete", "settings-mini-btn ghost", async () => {
        if (!(await confirmBox(`Delete the secret ${s.name}? This cannot be undone.`, "Delete secret"))) return;
        try { await deleteSecret(s.name, scope); delete values[s.name]; await load(); } catch (e) { note = words(e); draw(); }
      }, `secret-delete-${s.name}`);
      d1.disabled = editing !== null; acts.appendChild(d1);
      row.appendChild(acts);
      host.appendChild(row);
    }
  }

  draw();
  void load();
}
