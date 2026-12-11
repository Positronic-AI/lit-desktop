// "Link this computer" — host affinity from the desktop app.
//
// The server's Settings → Computers tells people to install this app and flip
// one switch. The switch does exactly what the command line does: it asks the
// server for a device token (the phone's credential, reused), then runs the
// sidecar as `lit hands <server> <token> --name <device>`, which installs the
// always-on hands service (systemd --user, launchd, or a Windows scheduled
// task) that dials the home over ONE outbound connection and serves turns
// here: no ssh server, no tunnel, no mounts — memory and channel stores are
// caches the home fills (docs/plans/hands-service-2026-10-26.md). Off runs
// `lit hands --uninstall <server>` and removes the host record on the home.
// Nothing in this window has to keep running afterwards; the service does.
import { Command as ShellCommand } from "@tauri-apps/plugin-shell";
import {
  Connection, authHeaders, ensureFreshToken, hostFetch, setConnectionLinked,
  getConnections, fetchTeams, fetchAgents, fetchSetupTools, installSetupTool,
} from "./api";
import { brand } from "./brand";
import { getDeviceName, hasDeviceName } from "./device";

async function runLit(args: string[]): Promise<string> {
  const cmd = ShellCommand.sidecar(`binaries/${brand.sidecarName}`, args);
  const out = await cmd.execute();
  if (out.code !== 0) {
    throw new Error((out.stderr || out.stdout || `lit ${args[0]} failed (${out.code})`).trim());
  }
  return out.stdout;
}

function homeUrl(conn: Connection): string {
  return conn.url.replace(/\/mux\/?$/, "").replace(/\/$/, "");
}

/** Does this server have an assistant whose turns can run on a linked computer?
 *  Only Claude Code sessions do today (backend claude-interactive). When the
 *  server cannot be asked, say yes: a link with nothing to run its turns is the
 *  failure this exists to prevent. */
async function serverRunsClaudeHere(conn: Connection): Promise<boolean> {
  try {
    const teams = await fetchTeams({ connection: conn, team: "" });
    const lists = await Promise.all(teams.map((t) => fetchAgents({ connection: conn, team: t.slug }).catch(() => [])));
    return lists.some((agents) => agents.some((a) => a.backend === "claude-interactive"));
  } catch {
    return true;
  }
}

/**
 * A channel's turn on this computer is a Claude Code session started here, so
 * Claude Code has to be here. Someone who installed the app only to link never
 * passed the welcome step that fetches it, and their first reply was a raw
 * "spawn failed … not found in PATH" (2026-12-11). Fetch it before linking, so
 * the hands service starts with it in place. Throws with words for the card
 * when it cannot be fetched.
 */
async function ensureClaudeCode(conn: Connection, say: (text: string) => void): Promise<void> {
  if (!await serverRunsClaudeHere(conn)) return;
  const local = { connection: getConnections().find((c) => c.id === "local")!, team: "local" };
  const find = async () => (await fetchSetupTools(local)).find((x) => x.id === "claude");
  let t = await find();
  if (!t || t.installed) return;    // an engine before 2.8.0 knows nothing: carry on
  if (!t.can_install) {
    throw new Error(`${t.tool}, a free program from ${t.maker}, is not on this computer and the assistants on ${conn.name} run through it. ` +
      `Install it${t.command ? ` with: ${t.command}` : ""}, then turn the switch on again.`);
  }
  say(`Getting ${t.tool} from ${t.maker}: the assistants on ${conn.name} run through it…`);
  await installSetupTool("claude", local);
  for (let i = 0; i < 400; i++) {             // ten minutes; a slow Windows machine took three
    await new Promise((r) => setTimeout(r, 1500));
    const now = await find();
    if (!now) break;
    t = now;
    if (t.install.state !== "running") break;
    const last = (t.install.output || "").split("\n").map((l) => l.trim()).filter(Boolean).pop();
    if (last) say(`Getting ${t.tool} from ${t.maker}… ${last}`);
  }
  if (!t.installed) {
    const tail = (t.install.output || "").trim().split("\n").slice(-3).join(" ");
    throw new Error(`${t.tool} could not be fetched${tail ? `: ${tail}` : ""}. ` +
      `${t.command ? `Install it with: ${t.command}, then` : "Then"} turn the switch on again.`);
  }
}

export async function linkThisComputer(conn: Connection, say: (text: string) => void = () => {}): Promise<void> {
  await ensureFreshToken(conn);
  await ensureClaudeCode(conn, say);
  say("Linking… installing the link service on this computer (about half a minute).");
  await ensureFreshToken(conn);
  // hostFetch, not the webview's fetch: a packaged webview cannot reach a remote
  // server directly (2026-10-28, Windows 2.5.18: "Failed to fetch" on the toggle).
  const r = await hostFetch(`${homeUrl(conn)}/mux/device-link`, {
    method: "POST", headers: { ...authHeaders(conn), "Content-Type": "application/json" },
    body: JSON.stringify({ name: "computer" }),
  });
  if (!r.ok) throw new Error(`The server would not issue a link token (${r.status}). Sign in again and retry.`);
  const { token } = await r.json();
  // The host's name on the home: the device name the person set, else the machine's
  // own hostname (the sidecar's default). The app's display label ("LIT desktop") is
  // not a name — every Windows desktop would link as "lit-desktop" (porch VM, 2.5.22).
  const args = ["hands", homeUrl(conn), token];
  if (hasDeviceName()) {
    const custom = getDeviceName().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
    if (custom) args.push("--name", custom);
  }
  await runLit(args);
  const home = homeUrl(conn);
  const st = await linkStatus().catch(() => null);
  const name = st?.homes?.find((h) => h.url.replace(/\/$/, "") === home)?.name || home.replace(/^https?:\/\//, "");
  setConnectionLinked(conn.id, { name, home: conn.name, at: new Date().toISOString() });
}

export async function unlinkThisComputer(conn: Connection): Promise<void> {
  const name = conn.linked?.name;
  try {
    await runLit(["hands", "--uninstall", homeUrl(conn)]);  // this home only; other homes keep their service
    // The host record on the home outlives the service (Settings → Computers would
    // still list this computer, offline). Drop it too; best effort.
    if (name) {
      try {
        await ensureFreshToken(conn);
        await hostFetch(`${homeUrl(conn)}/mux/hosts/${encodeURIComponent(name)}`, { method: "DELETE", headers: authHeaders(conn) });
      } catch { /* the service is gone either way */ }
    }
  } finally {
    setConnectionLinked(conn.id, null);
  }
}

/** The sidecar's own view (`lit hands --status`): every home this computer serves, and whether the service runs. */
export async function linkStatus(): Promise<{ platform: string; homes: { url: string; name: string; linked_at: string; slug: string; service: string; running: boolean }[] } | null> {
  try {
    return JSON.parse(await runLit(["hands", "--status"]));
  } catch {
    return null;
  }
}
