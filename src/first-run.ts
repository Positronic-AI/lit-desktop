// First run: connect an AI and land in a channel that answers.
//
// The same welcome a `pip install` gets in the browser (lit-server
// first-run.component + credential-pool in its first-run mode): provider → how
// you pay → sign in or paste a key. No names to invent, no model list, no agent
// form. The provider's own program (Claude Code, Codex, …) is fetched by the
// engine when it is missing; before this the desktop accepted a credential and
// then failed on the first message with no word about why (Windows newcomer
// run, 2026-12-07).

import {
  Scope, Vendor, CredMode, Credential, SetupTool,
  fetchSetupTools, installSetupTool, apiKeyRefusal, codexLoginApiKey,
  listCredentials, createCredential, setCredentialApiKey,
  fetchModelsWithConstraints, fetchFullAgents, saveAgent,
  OllamaStatus, fetchOllama, installOllama, pullOllamaModel,
} from "./api";
import { brand } from "./brand";
import { runOAuth, openExternal, openSettings } from "./settings";

export const FIRST_AGENT_ID = "assistant";

interface VendorCard {
  id: Vendor; product: string; maker: string; blurb: string; modes: CredMode[];
  keyUrl: string; keyHint: string;
}

const VENDORS: VendorCard[] = [
  { id: "anthropic", product: "Claude", maker: "Anthropic", blurb: "From Anthropic. A Max or Pro subscription, or a pay-per-token API key.", modes: ["subscription", "api_key"], keyUrl: "https://console.anthropic.com/settings/keys", keyHint: "sk-ant-…" },
  { id: "google", product: "Gemini", maker: "Google", blurb: "From Google. An Antigravity sign-in, or an AI Studio API key.", modes: ["subscription", "api_key"], keyUrl: "https://aistudio.google.com/apikey", keyHint: "AIza…" },
  { id: "openai", product: "ChatGPT", maker: "OpenAI", blurb: "From OpenAI. A ChatGPT plan (through Codex), or an API key.", modes: ["subscription", "api_key"], keyUrl: "https://platform.openai.com/api-keys", keyHint: "sk-…" },
];

/** The backends a credential's vendor and mode can run on (first with models wins),
 *  and the model a first agent gets: one every plan or key of that kind can use.
 *  The picks are the web app's, measured there (first-run.component.ts). */
const ROUTES: Record<string, { backends: string[]; pick: (m: string[]) => string | undefined }> = {
  "anthropic/subscription": { backends: ["claude-interactive", "claude-cli"], pick: (m) => m.find((x) => x.includes("sonnet")) },
  "anthropic/api_key": { backends: ["claude-interactive", "claude-cli"], pick: (m) => m.find((x) => x.includes("sonnet")) },
  "openai/subscription": { backends: ["chatgpt"], pick: (m) => m.find((x) => x.includes("luna")) },
  "openai/api_key": { backends: ["chatgpt"], pick: () => undefined },
  "google/subscription": { backends: ["antigravity"], pick: () => undefined },
  "google/api_key": { backends: ["gemini"], pick: (m) => m.find((x) => x.includes("3.1-flash-lite")) || m.find((x) => x.includes("flash")) },
};

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function toolIdFor(vendor: Vendor, mode: CredMode): SetupTool["id"] {
  return vendor === "anthropic" ? "claude" : vendor === "openai" ? "codex"
    : mode === "subscription" ? "antigravity" : "gemini";
}

/** Said on the pay card before the click: what choosing it will put on the machine. */
function toolNote(t: SetupTool | undefined): string {
  if (!t || t.installed) return "";
  return t.can_install
    ? `Downloads ${t.tool}, a free program from ${t.maker}, into your home folder. No administrator password.`
    : `Needs ${t.tool}, a free program from ${t.maker}, which is not installed yet.`;
}

/**
 * True when the program this vendor and mode run through is on the machine,
 * fetching it first where the engine can. While it works, and when it cannot,
 * `host` says what is happening; `retry` is what "Check again" does.
 * An engine with no /setup/tools (before 2.8.0) knows nothing: carry on.
 */
export async function ensureTool(host: HTMLElement, vendor: Vendor, mode: CredMode, scope: Scope, retry: () => void): Promise<boolean> {
  const id = toolIdFor(vendor, mode);
  const find = async () => (await fetchSetupTools(scope)).find((x) => x.id === id);
  let t = await find();
  if (!t || t.installed) return true;

  host.innerHTML = "";
  const note = el("p", "fr-hint");
  host.appendChild(note);

  const fail = (text: string, output: string) => {
    host.innerHTML = "";
    host.appendChild(el("p", "fr-hint", text));
    if (t?.command) {
      const row = el("div", "fr-command");
      row.appendChild(el("code", "fr-cmd", t.command));
      const copy = el("button", "settings-mini-btn ghost", "Copy");
      copy.addEventListener("click", () => { navigator.clipboard.writeText(t!.command || "").catch(() => {}); copy.textContent = "Copied"; });
      row.appendChild(copy);
      host.appendChild(row);
    }
    if (output.trim()) host.appendChild(el("pre", "fr-output", output.trim()));
    const again = el("button", "settings-primary-btn", "Check again");
    again.addEventListener("click", retry);
    host.appendChild(again);
  };

  if (!t.can_install) {
    fail(`${t.tool}, a free program from ${t.maker}, is not installed yet. Install it with this command, then press Check again:`, "");
    return false;
  }

  note.textContent = `Getting ${t.tool} from ${t.maker}…`;
  const bar = el("div", "fr-progress");
  bar.appendChild(el("div", "fr-progress-bar"));
  const line = el("p", "fr-hint fr-line", "Starting…");
  host.append(bar, line);
  let output = "";
  try {
    await installSetupTool(id, scope);
    do {
      await new Promise((r) => setTimeout(r, 1500));
      const now = await find();
      if (!now) break;
      t = now;
      output = t.install.output || "";
      const lines = output.split("\n").map((l) => l.trim()).filter(Boolean);
      if (lines.length) line.textContent = lines[lines.length - 1];
    } while (t.install.state === "running");
  } catch { /* said below */ }
  if (t.installed) return true;
  fail(`${t.tool} could not be downloaded. You can install it yourself with this command, then press Check again:`, output);
  return false;
}

/** Render the welcome into `host`. `onReady` runs once an agent exists and can answer. */
export function mountFirstRun(host: HTMLElement, scope: Scope, onReady: () => void): void {
  const team = scope.team || "local";
  let tools: SetupTool[] = [];
  let vendor: VendorCard | null = null;
  let mode: CredMode | null = null;
  let busy = false;
  let ollama: OllamaStatus | null = null;
  let localTimer: number | undefined;

  host.innerHTML = "";
  const root = el("div", "first-run");
  const head = el("div", "fr-head");
  if (brand.logo) {
    const img = document.createElement("img");
    img.className = "fr-mark";
    img.src = brand.logo;
    img.alt = "";
    head.appendChild(img);
  }
  const headText = el("div");
  headText.append(
    el("h2", "", `Welcome to ${brand.displayName}`),
    el("p", "fr-lead", "Connect an AI to get started. One is enough, and you can add others later."),
  );
  head.appendChild(headText);
  const connectedEl = el("div");
  const body = el("div", "fr-body");
  const errorEl = el("div", "fr-error");
  errorEl.style.display = "none";
  const other = el("div", "fr-other", "Using something else? ");
  const otherLink = el("button", "fr-link", "Set it up in Settings");
  otherLink.addEventListener("click", () => openSettings(onReady));
  other.appendChild(otherLink);
  root.append(head, connectedEl, body, errorEl, other);
  host.appendChild(root);

  const say = (text: string) => { errorEl.textContent = text; errorEl.style.display = text ? "" : "none"; };

  const title = (text: string, back?: () => void) => {
    const row = el("div", "fr-step-head");
    if (back) {
      const b = el("button", "fr-link fr-back", "‹ Back");
      b.addEventListener("click", () => { if (!busy) { say(""); back(); } });
      row.appendChild(b);
    }
    row.appendChild(el("span", "fr-step-title", text));
    body.appendChild(row);
  };

  const card = (titleText: string, blurb: string, note: string, onClick: () => void, badge?: string) => {
    const c = el("button", "wizard-card fr-card");
    const h = el("div", "wizard-card-title", titleText);
    if (badge) h.appendChild(el("span", "fr-badge", badge));
    c.append(h, el("div", "wizard-card-blurb", blurb));
    if (note) c.appendChild(el("div", "wizard-card-blurb fr-tool-note", note));
    c.addEventListener("click", onClick);
    return c;
  };

  const stepVendor = () => {
    vendor = null; mode = null;
    body.innerHTML = "";
    title("Choose a provider");
    const grid = el("div", "wizard-grid");
    for (const v of VENDORS) grid.appendChild(card(v.product, v.blurb, "", () => { vendor = v; stepMode(); }));
    if (ollama) grid.appendChild(card("Local model", "Runs on this computer through Ollama. No subscription, and nothing leaves the machine.", "", () => void stepLocal()));
    body.appendChild(grid);
  };

  // ---- a local model (Ollama): no credential; a program to have and a model to download ----

  const machineLine = (o: OllamaStatus) =>
    o.machine.vram_gb ? `This computer has a graphics card with ${o.machine.vram_gb} GB of memory.`
      : o.machine.ram_gb ? `This computer has ${o.machine.ram_gb} GB of memory and no graphics card ${brand.displayName} can see, so answers will be slower.`
      : "";
  const gb = (bytes: number | null) => ((bytes || 0) / 1e9).toFixed(1);
  const progress = (percent?: number) => {
    const bar = el("div", "fr-progress");
    const fill = el("div", percent === undefined ? "fr-progress-bar" : "fr-progress-fill");
    if (percent !== undefined) fill.style.width = `${percent}%`;
    bar.appendChild(fill);
    return bar;
  };

  /** One screen for wherever Ollama is: not here, not running, no model, ready. */
  const stepLocal = async (refresh = true): Promise<void> => {
    window.clearTimeout(localTimer);
    if (refresh) ollama = (await fetchOllama(scope)) ?? ollama;
    const o = ollama;
    if (!o || !body.isConnected) return;
    body.innerHTML = "";
    title("Local model", () => { window.clearTimeout(localTimer); stepVendor(); });
    const again = (label = "Check again") => {
      const b = el("button", "settings-primary-btn", label);
      b.addEventListener("click", () => void stepLocal());
      return b;
    };
    const later = (ms = 1500) => { localTimer = window.setTimeout(() => void stepLocal(), ms); };

    if (o.install?.state === "running") {
      const lines = (o.install.output || "").split("\n").map((l) => l.trim()).filter(Boolean);
      body.append(el("p", "fr-hint", "Getting Ollama…"), progress(), el("p", "fr-hint fr-line", lines[lines.length - 1] || "Starting…"));
      return later();
    }
    if (!o.installed) {
      body.appendChild(el("p", "fr-state", `Runs on this computer through Ollama, a free program, which is not here yet. ${machineLine(o)}`));
      if (o.can_install) {
        body.appendChild(el("p", "fr-hint", `${brand.displayName} can download it into your home folder. No administrator password.`));
        const get = el("button", "settings-primary-btn", "Get Ollama");
        get.addEventListener("click", async () => {
          say("");
          try { ollama = await installOllama(scope); } catch { say("Ollama could not be installed here."); }
          void stepLocal(false);
        });
        body.appendChild(get);
        if (o.install?.state === "failed") say("Ollama could not be installed here. Install it from ollama.com, then press Check again.");
      } else {
        const row = el("div", "fr-actions");
        if (/Linux/.test(navigator.userAgent) && o.command) {
          // Linux without the unpacking tools: Ollama's own installer, which asks for a password.
          body.appendChild(el("p", "fr-hint", "Ollama's installer asks for your administrator password, so it has to run in a terminal. Paste this there, then press Check again:"));
          const cmd = el("div", "fr-command");
          cmd.appendChild(el("code", "fr-cmd", o.command));
          const copy = el("button", "settings-mini-btn ghost", "Copy");
          copy.addEventListener("click", () => { navigator.clipboard.writeText(o.command).catch(() => {}); copy.textContent = "Copied"; });
          cmd.appendChild(copy);
          body.appendChild(cmd);
          row.appendChild(again());
        } else {
          // Windows and macOS: Ollama is an ordinary app with its own installer.
          body.appendChild(el("p", "fr-hint", "Install it from ollama.com (a normal installer, a couple of minutes), then come back and press Check again."));
          const get = el("button", "settings-primary-btn", "Open ollama.com/download ↗");
          get.addEventListener("click", () => void openExternal("https://ollama.com/download"));
          const check = again();
          check.className = "settings-mini-btn";
          row.append(get, check);
        }
        body.appendChild(row);
      }
      return;
    }
    if (!o.running) {
      body.append(el("p", "fr-state", "Ollama is installed but not running. Open the Ollama app, then press Check again."), again());
      return;
    }
    if (o.pull.state === "running") {
      const pct = o.pull.total ? Math.round(100 * (o.pull.completed || 0) / o.pull.total) : 0;
      body.append(el("p", "fr-hint", `Downloading ${o.pull.model}… ${gb(o.pull.completed)} of ${gb(o.pull.total)} GB`), progress(pct));
      return later();
    }
    if (o.models.length === 0) {
      body.appendChild(el("p", "fr-state", `✓ Ollama is running. No model downloaded yet. ${machineLine(o)}`));
      if (o.pull.state === "failed") say(o.pull.error || "The download failed.");
      let choice = o.suggestions.find((m) => m.recommended)?.name || o.suggestions[0]?.name || "";
      const go = el("button", "settings-primary-btn");
      const label = () => { const m = o.suggestions.find((x) => x.name === choice); go.textContent = m ? `Download ${m.name} · ${m.size_gb} GB` : "Download"; };
      const list = el("div", "fr-models");
      for (const m of o.suggestions) {
        const row = el("label", `fr-model${m.fits === false ? " unfit" : ""}`);
        const radio = document.createElement("input");
        radio.type = "radio"; radio.name = "fr-ollama-model"; radio.checked = m.name === choice;
        radio.addEventListener("change", () => { choice = m.name; label(); });
        row.append(radio, el("span", "", `${m.label || ""} · ${m.name} · ${m.size_gb} GB download`));
        if (m.recommended) row.appendChild(el("span", "fr-badge ok", "fits this computer best"));
        if (m.fits === false) row.appendChild(el("span", "fr-badge warn", "more than this computer's memory"));
        list.appendChild(row);
      }
      label();
      go.addEventListener("click", async () => {
        if (!choice) return;
        say("");
        try { ollama = await pullOllamaModel(choice, scope); } catch { say("The download could not be started."); }
        void stepLocal(false);
      });
      body.append(list, go);
      return;
    }
    const more = o.models.length > 1 ? ` and ${o.models.length - 1} more` : "";
    body.appendChild(el("p", "fr-state", `✓ Ollama is running with ${o.models[0].name}${more}.`));
    const go = el("button", "settings-primary-btn", "Start chatting");
    go.addEventListener("click", () => void startLocal(o.models[0].name));
    body.appendChild(go);
  };

  /** A model is here: make the first agent on it and hand over to the channel. */
  const startLocal = async (model: string): Promise<void> => {
    if (busy) return;
    busy = true;
    say("");
    body.innerHTML = "";
    body.appendChild(el("p", "fr-hint", "Setting up your assistant…"));
    try {
      if ((await fetchFullAgents(team, scope)).length === 0) {
        await saveAgent({ id: FIRST_AGENT_ID, name: "Assistant", backend: "ollama", model, temperature: 1.0, heartbeat_enabled: true, mcp_servers: [] }, scope);
      }
      busy = false;
      onReady();
    } catch {
      busy = false;
      say("Your assistant could not be created. Try again.");
      void stepLocal();
    }
  };

  const modeTitle = (v: VendorCard, m: CredMode) =>
    v.id === "google" ? (m === "api_key" ? "Google AI Studio" : "Google Antigravity")
      : v.id === "openai" ? (m === "api_key" ? "OpenAI API key" : "ChatGPT plan")
      : (m === "api_key" ? "Pay-per-token" : "Subscription");
  const modeBlurb = (v: VendorCard, m: CredMode) =>
    v.id === "google" ? (m === "api_key" ? "Gemini with a pay-per-token API key from AI Studio." : "Sign in with your Google account.")
      : v.id === "openai" ? (m === "api_key" ? "Pay-per-token with an OpenAI API key." : "Use your ChatGPT plan. Sign in once.")
      : (m === "api_key" ? "An API key. Pay only for what you use." : "Use your Max or Pro plan. Flat monthly cost; sign in once.");

  const stepMode = () => {
    const v = vendor!;
    mode = null;
    body.innerHTML = "";
    title("How do you want to pay?", stepVendor);
    const grid = el("div", "wizard-grid");
    for (const m of v.modes) {
      const t = tools.find((x) => x.id === toolIdFor(v.id, m));
      grid.appendChild(card(modeTitle(v, m), modeBlurb(v, m), toolNote(t), () => {
        mode = m;
        if (m === "api_key") stepKey(); else void connect("");
      }, m === "api_key" ? "Metered" : "Flat"));
    }
    body.appendChild(grid);
    body.appendChild(el("p", "fr-hint", "A subscription uses your personal plan under the provider's terms. An API key is billed and governed by your organization's agreement with the provider."));
  };

  const stepKey = () => {
    const v = vendor!;
    body.innerHTML = "";
    title("Paste your API key", stepMode);
    const input = document.createElement("input");
    input.type = "password";
    input.className = "settings-input wide";
    input.placeholder = v.keyHint;
    input.autocomplete = "off";
    input.spellcheck = false;
    const get = el("p", "fr-hint", "Don't have one? ");
    const link = el("button", "fr-link", `Get an API key from ${v.maker} ↗`);
    link.addEventListener("click", () => void openExternal(v.keyUrl));
    get.appendChild(link);
    const go = el("button", "settings-primary-btn", "Connect");
    const submit = () => { if (input.value.trim() && !busy) void connect(input.value.trim(), go); };
    go.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
    body.append(input, get, go, el("p", "fr-hint", `Kept on this computer. Billed per token by ${v.maker}.`));
    input.focus();
  };

  /** Key checked → program on the machine → credential → sign-in or key stored → first agent. */
  const connect = async (apiKey: string, button?: HTMLElement): Promise<void> => {
    if (busy) return;
    const v = vendor!, m = mode!;
    busy = true;
    say("");
    const label = button?.textContent || "";
    if (button) { button.textContent = "Connecting…"; button.setAttribute("disabled", "true"); }
    const release = () => { busy = false; if (button?.isConnected) { button.textContent = label; button.removeAttribute("disabled"); } };
    try {
      // A wrong key fails here, not in the first message sent with it.
      if (m === "api_key") {
        const refused = await apiKeyRefusal(v.id, apiKey, scope);
        if (refused) { say(refused); release(); return; }
      }
      body.innerHTML = "";
      title(`${v.product} · ${modeTitle(v, m)}`, m === "api_key" ? stepKey : stepMode);
      const work = el("div", "fr-work");
      work.appendChild(el("p", "fr-hint", "Connecting…"));
      body.appendChild(work);
      const retry = () => { busy = false; void connect(apiKey); };
      if (!await ensureTool(work, v.id, m, scope, retry)) { busy = false; return; }
      tools = await fetchSetupTools(scope);

      const name = m === "api_key" ? `${v.product} API key` : v.product;
      const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      // A sign-in that was started and left is picked up again, not refused as a taken name.
      const mine = (await listCredentials(team, scope).catch(() => [] as Credential[])).find((c) => c.id === id && c.vendor === v.id);
      const cred = mine ?? await createCredential({ id, name, vendor: v.id, mode: m }, team, scope);
      if (m === "api_key") {
        if (v.id === "openai") await codexLoginApiKey(apiKey, cred.id!, scope);
        else await setCredentialApiKey(cred.id!, apiKey, team, scope);
        busy = false;
        await start(cred);
      } else {
        busy = false;
        work.innerHTML = "";
        void runOAuth(work, cred, () => void start(cred), stepMode, scope);
      }
    } catch {
      busy = false;
      say(`${v.product} could not be connected. Please try again.`);
      if (m === "api_key") stepKey(); else stepMode();
    }
  };

  /** A credential works: make the first agent on it and hand over to the channel. */
  const start = async (c: Credential): Promise<void> => {
    if (busy) return;
    busy = true;
    say("");
    connectedEl.innerHTML = "";
    body.innerHTML = "";
    body.appendChild(el("p", "fr-hint", "Setting up your assistant…"));
    try {
      if ((await fetchFullAgents(team, scope)).length === 0) {
        const route = ROUTES[`${c.vendor}/${c.mode}`];
        const catalogs = (await fetchModelsWithConstraints(scope)).models;
        const backend = route.backends.find((b) => (catalogs[b] || []).length > 0);
        const names = backend ? catalogs[backend].map((x) => x.name) : [];
        const model = route.pick(names) || names[0];
        if (!backend || !model) throw new Error("no-models");
        await saveAgent({
          id: FIRST_AGENT_ID, name: "Assistant", backend, model, credentials_id: c.id,
          temperature: 1.0, heartbeat_enabled: true, mcp_servers: [],
        }, scope);
      }
      busy = false;
      onReady();
    } catch (e) {
      busy = false;
      say((e as Error)?.message === "no-models"
        ? `${c.name} is connected, but it offers no models yet. Try again in a moment.`
        : `${c.name} is connected, but your assistant could not be created. Try again.`);
      void load();
    }
  };

  /** What is already connected (a sign-in that finished before its agent was made). */
  const load = async (): Promise<void> => {
    stepVendor();
    const [t, creds, o] = await Promise.all([
      fetchSetupTools(scope),
      listCredentials(team, scope).catch(() => [] as Credential[]),
      fetchOllama(scope),
    ]);
    tools = t;
    if (!root.isConnected) return;
    if (o && !ollama) { ollama = o; if (!vendor) stepVendor(); }
    connectedEl.innerHTML = "";
    for (const c of creds.filter((x) => !x.is_default && x.status === "authed" && ROUTES[`${x.vendor}/${x.mode}`])) {
      const row = el("div", "fr-connected");
      row.appendChild(el("span", "", `✓ ${c.name} is connected.`));
      const go = el("button", "settings-primary-btn", "Start chatting");
      go.addEventListener("click", () => void start(c));
      row.appendChild(go);
      connectedEl.appendChild(row);
    }
  };

  void load();
}
