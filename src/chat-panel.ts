// ChatPanel — the componentized chat view (stage 2b-i of the refactor).
//
// Everything that used to live as module-level globals in main.ts (channel
// sidebar, messages area, streaming render, agent tabs/controls, send/upload,
// WS lifecycle) now lives on this class. One instance exists today (main.ts's
// `chatPanel`, constructed with the app-active scope); the class boundary is
// what a future multi-instance UI builds on. The DOM comes from the
// <template id="chat-panel-template"> in index.html — mount() clones it into
// the dockview panel host, and every element lookup is per-instance
// (root.querySelector on classes, never document.getElementById).

import { getToolCallsExpanded } from "./display";
import {
  hostFetch,
  fetchMe,
  signOutConnection,
  signedInUser,
  fetchAgents,
  fetchChannels,
  fetchChannelMessages,
  fetchMessagesAround,
  postChannelMessage,
  createChannelWebSocket,
  markChannelRead,
  openFolder,
  createChannel,
  setChannelAgent,
  getChannelConfig,
  getChannelModelOverride,
  setChannelModelOverride,
  fetchModels,
  updateAgent,
  setHeartbeatEnabled,
  setSafeMode,
  getSafeMode,
  setInterrupt,
  clearInterrupt,
  getInterrupt,
  fetchUsage,
  toggleChannelReaction,
  pinChannelMessage,
  unpinChannelMessage,
  fetchChannelPins,
  createTelemetryWebSocket,
  type Reaction,
  fetchBackendStatus,
  getAgent,
  listCredentials,
  type Credential,
  stopReply,
  restartChannelSession,
  uploadImage,
  uploadFile,
  uploadPath,
  authHeaders,
  type Scope,
  type Agent,
  type Channel,
  type BackendModel,
  type UsageReport,
  type ThrottleState,
} from "./api";
import { PoolGroup, buildModelPool, tupleLabel, findActiveEntry, backendsEquivalent, attachPoolMenuContent } from "./model-pool";
import { open } from "@tauri-apps/plugin-dialog";
import { markBusy, clearBusy, watchOrchestration } from "./busy";
import { renderMarkdown } from "./markdown";
import { openSettings, runOAuth } from "./settings";
import { mountFirstRun } from "./first-run";
import { openTerminal, isTerminalOpen, fitToGrid } from "./terminal";
import { mi } from "./icons";
import { getMode, setMode } from "./theme";
import { brand } from "./brand";
import { getWidgetContexts } from "./widget-context";

// --- Shared helpers (module-level: no per-instance state) ---

export function escapeHtml(text: string): string {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

function autoResize(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 200) + "px";
}

function mergeChannels(local: Channel[], remote: Channel[]): Channel[] {
  const map = new Map<string, Channel>();
  for (const ch of local) map.set(ch.id, ch);
  for (const ch of remote) map.set(ch.id, ch);
  return Array.from(map.values());
}


// --- Tool call parsing ---

interface ToolCall {
  name: string;
  iconSvg: string;
  paramPreview: string;
  params: { key: string; value: string }[];
  result?: string;
  /** The model's own one-line description of the call (Bash/Agent `description`) —
   *  what the CLI prints as the row header. Absent for tools without one. */
  title?: string;
}

/** Collapsed label for a finished tool group: the tool mix, the way the CLI
 *  folds a run ("Ran 11 shell commands, wrote 2 files"). Same rules as the
 *  webapp's tool-message component. */
export function toolMixLabel(tools: ToolCall[]): string {
  const counts = new Map<string, number>();
  for (const t of tools) counts.set(t.name, (counts.get(t.name) || 0) + 1);
  const clauses: { n: number; text: string }[] = [];
  const take = (names: string[], one: string, many: string) => {
    let n = 0;
    for (const nm of names) { n += counts.get(nm) || 0; counts.delete(nm); }
    if (n) clauses.push({ n, text: n === 1 ? one : many.replace("#", String(n)) });
  };
  take(["Bash"], "ran 1 shell command", "ran # shell commands");
  take(["Write"], "wrote 1 file", "wrote # files");
  take(["Edit", "MultiEdit", "NotebookEdit"], "edited 1 file", "edited # files");
  take(["Read"], "read 1 file", "read # files");
  take(["Grep", "Glob"], "ran 1 search", "ran # searches");
  take(["WebFetch", "WebSearch"], "looked up 1 page", "looked up # pages");
  take(["Agent", "Task"], "ran 1 agent", "ran # agents");
  take(["ScheduleWakeup"], "scheduled a wakeup", "scheduled # wakeups");
  let rest = 0;
  for (const n of counts.values()) rest += n;
  if (rest) clauses.push({ n: rest, text: rest === 1 ? "used 1 tool" : `used ${rest} tools` });
  clauses.sort((a, b) => b.n - a.n);
  const out = clauses.map((c) => c.text).join(", ");
  return out ? out.charAt(0).toUpperCase() + out.slice(1) : "";
}

/** Header line for a call that is still running: its own description, else
 *  name + argument — the line the CLI shows above the command. */
export function toolTitle(tool: ToolCall): string {
  return tool.title || `${tool.name}${tool.paramPreview}`;
}

interface ToolGroup {
  tools: ToolCall[];
}

interface AskOption {
  label: string;
  description?: string | null;
}

interface AskQuestion {
  header?: string;
  question: string;
  /** Dialog body above the question (a permission prompt's command + guard reason). */
  context?: string;
  options: AskOption[];
  multiSelect?: boolean;
}

interface ContentPart {
  type: "text" | "tool" | "tool-group" | "thinking" | "ask";
  content?: string;
  tool?: ToolCall;
  toolGroup?: ToolGroup;
  ask?: AskQuestion[];
}

interface ParsedContent {
  parts: ContentPart[];
  links: string[];
}

const TOOL_ICONS: Record<string, string> = {
  Read: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M19 2H6c-1.206 0-3 .799-3 3v14c0 2.201 1.794 3 3 3h15v-2H6.012C5.55 19.988 5 19.806 5 19s.55-.988 1.012-1H21V4c0-1.103-.897-2-2-2zm0 14H5V5c0-.806.55-.988 1-1h13v12z"/></svg>',
  Write: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M20.71 7.04c.39-.39.39-1.04 0-1.41l-2.34-2.34c-.37-.39-1.02-.39-1.41 0l-1.84 1.83 3.75 3.75M3 17.25V21h3.75L17.81 9.93l-3.75-3.75L3 17.25z"/></svg>',
  Edit: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M20.71 7.04c.39-.39.39-1.04 0-1.41l-2.34-2.34c-.37-.39-1.02-.39-1.41 0l-1.84 1.83 3.75 3.75M3 17.25V21h3.75L17.81 9.93l-3.75-3.75L3 17.25z"/></svg>',
  Bash: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M20 19V7H4v12h16m0-16a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h16m-7 14v-2h5v2h-5m-3.42-4L5.57 9H8.4l3.3 3.3c.39.39.39 1.03 0 1.42L8.42 17H5.59l4-4z"/></svg>',
  Grep: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>',
  Glob: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>',
  WebFetch: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"/></svg>',
  WebSearch: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>',
  Task: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M12 2a2 2 0 0 1 2 2c0 .74-.4 1.39-1 1.73V7h1a7 7 0 0 1 7 7h1a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-1v1a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-1H2a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1h1a7 7 0 0 1 7-7h1V5.73c-.6-.34-1-.99-1-1.73a2 2 0 0 1 2-2M7.5 13A2.5 2.5 0 0 0 5 15.5 2.5 2.5 0 0 0 7.5 18a2.5 2.5 0 0 0 2.5-2.5A2.5 2.5 0 0 0 7.5 13zm9 0a2.5 2.5 0 0 0-2.5 2.5 2.5 2.5 0 0 0 2.5 2.5 2.5 2.5 0 0 0 2.5-2.5 2.5 2.5 0 0 0-2.5-2.5z"/></svg>',
  TodoWrite: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-9 14l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/></svg>',
  LSP: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/></svg>',
  AskUserQuestion: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 17h-2v-2h2v2zm2.07-7.75l-.9.92C13.45 12.9 13 13.5 13 15h-2v-.5c0-1.1.45-2.1 1.17-2.83l1.24-1.26c.37-.36.59-.86.59-1.41 0-1.1-.9-2-2-2s-2 .9-2 2H8c0-2.21 1.79-4 4-4s4 1.79 4 4c0 .88-.36 1.68-.93 2.25z"/></svg>',
  ScheduleWakeup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z"/></svg>',
  Skill: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M7 5h10v2h2V3c0-1.1-.9-2-2-2H7c-1.1 0-2 .9-2 2v4h2V5zm8.41 11.59L20 12l-4.59-4.59L14 8.83 17.17 12 14 15.17l1.41 1.42zM10 15.17L6.83 12 10 8.83 8.59 7.41 4 12l4.59 4.59L10 15.17zM17 19H7v-2H5v4c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2v-4h-2v2z"/></svg>',
  default: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M22.7 19l-9.1-9.1c.9-2.3.4-5-1.5-6.9-2-2-5-2.4-7.4-1.3L9 6 6 9 1.6 4.7C.4 7.1.9 10.1 2.9 12.1c1.9 1.9 4.6 2.4 6.9 1.5l9.1 9.1c.4.4 1 .4 1.4 0l2.3-2.3c.5-.4.5-1.1.1-1.4z"/></svg>',
};

function getToolIcon(name: string): string {
  return TOOL_ICONS[name] || TOOL_ICONS.default;
}

function getParamPreview(name: string, input: Record<string, unknown>): string {
  if (name === "ScheduleWakeup") {
    const delay = (input.delaySeconds || input.delay_seconds) as number;
    const reason = (input.reason || "") as string;
    if (delay) {
      const fireAt = new Date(Date.now() + delay * 1000);
      const timeStr = fireAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      const mins = Math.round(delay / 60);
      return `: waking at ${timeStr} (in ${mins}m)${reason ? " — " + reason : ""}`;
    }
  }
  const primaryKeys = ["description", "file_path", "command", "pattern", "prompt", "content", "query"];
  for (const key of primaryKeys) {
    if (input[key]) {
      const val = typeof input[key] === "string" ? input[key] as string : JSON.stringify(input[key]);
      return `: ${val.length > 60 ? val.substring(0, 60) + "…" : val}`;
    }
  }
  return "";
}

const LEGACY_TOOL_RE = /(?<!`)\[TOOL_START\]🔧 Tool:/g;

function hasToolDelimiters(content: string): boolean {
  if (content.includes("\x02TOOLJSON")) return true;
  if (content.includes("[THINKING]")) return true;
  if (/(?<!`)\[TOOL_START\]🔧 Tool:/.test(content)) return true;
  return false;
}

function parseMessageContent(raw: string): ParsedContent {
  const links: string[] = [];

  // Extract LINKS line
  const linksMatch = raw.match(/^LINKS:\s*(.+)$/m);
  if (linksMatch) {
    const linkRefs = linksMatch[1].match(/\[\[([^\]]+)\]\]/g) || [];
    for (const ref of linkRefs) {
      links.push(ref.replace(/\[\[|\]\]/g, ""));
    }
  }

  // Remove heartbeat artifacts and context envelopes
  let content = raw
    .replace(/<context>[\s\S]*?<\/context>\s*/g, "")
    .replace(/^SLEEP_MODE.*$/gm, "")
    .replace(/^REACT:.*$/gm, "")
    .replace(/^ACK:.*$/gm, "")
    .replace(/^LINKS:.*$/gm, "")
    .trim();

  // Normalize STX/ETX tool-result delimiters (\x02RESULT\x03 … \x02/RESULT\x03)
  // to the bracket form the tool-parser walks below. Without this the result
  // leaks as raw text AND its tool call never resolves (spinner spins forever).
  content = content
    .replace(/\x02RESULT\x03/g, "[TOOL_RESULT]")
    .replace(/\x02\/RESULT\x03/g, "[/TOOL_RESULT]");

  if (!hasToolDelimiters(content)) {
    // Strip thinking for non-tool messages
    content = content
      .replace(/\[THINKING\][\s\S]*?\[\/THINKING\]/g, "")
      .replace(/\[\/?THINKING\]/g, "")
      .trim();
    const parts: ContentPart[] = content ? [{ type: "text", content }] : [];
    return { parts, links };
  }

  // Walk content character-by-character, extracting tool calls, results, thinking
  const rawParts: ContentPart[] = [];
  let currentPos = 0;
  // FIFO of tool calls awaiting a result. Parallel tool calls arrive as N
  // calls THEN N results (one assistant message with N tool_use blocks, then
  // one user message with N tool_result blocks), so a single "last call"
  // pointer attached only the last call's result and dropped the rest —
  // leaving those tools with no .result, so the group's spinner spun forever
  // even though the turn was done (Katie/TCF #13, "13 actions" on a finished
  // Susan G. Komen report). Attach each result to the OLDEST unresulted call.
  const pendingToolCalls: ToolCall[] = [];

  while (currentPos < content.length) {
    const jsonStart = content.indexOf("\x02TOOLJSON", currentPos);
    const resultStart = content.indexOf("[TOOL_RESULT]", currentPos);
    const thinkingStart = content.indexOf("[THINKING]", currentPos);
    // The older marker, still written by the Gemini and Claude-API backends:
    // [TOOL_START]🔧 Tool: name\n   key: value[TOOL_END]. Shown as raw text until 12/10.
    LEGACY_TOOL_RE.lastIndex = currentPos;
    const legacyMatch = LEGACY_TOOL_RE.exec(content);
    const legacyStart = legacyMatch ? legacyMatch.index : -1;

    const candidates = [
      { pos: jsonStart, type: "json" as const },
      { pos: resultStart, type: "result" as const },
      { pos: thinkingStart, type: "thinking" as const },
      { pos: legacyStart, type: "legacy" as const },
    ].filter((c) => c.pos !== -1).sort((a, b) => a.pos - b.pos);

    if (candidates.length === 0) {
      const remaining = content.slice(currentPos).trim();
      if (remaining) rawParts.push({ type: "text", content: remaining });
      break;
    }

    const next = candidates[0];

    if (next.pos > currentPos) {
      const textContent = content.slice(currentPos, next.pos).trim();
      if (textContent) rawParts.push({ type: "text", content: textContent });
    }

    if (next.type === "json") {
      const startTag = "\x02TOOLJSON";
      const jsonEnd = content.indexOf("\x03", next.pos);
      if (jsonEnd === -1) break;

      const jsonStr = content.slice(next.pos + startTag.length, jsonEnd).trim();
      if (jsonStr) {
        try {
          const data = JSON.parse(jsonStr);
          const toolName: string = data.name || "Unknown";
          const toolInput: Record<string, unknown> = data.input || {};

          if (toolName === "AskUserQuestion" && (toolInput as any).questions) {
            // Interactive question card (agent AskUserQuestion, or a CLI modal
            // dialog the mux relays in the same shape) — not a collapsed tool row.
            const rawQ = (toolInput as any).questions;
            const questions: AskQuestion[] = (Array.isArray(rawQ) ? rawQ : [rawQ]).map((q: any) => ({
              header: q.header,
              question: q.question,
              context: q.context,
              options: (q.options || []).map((o: any) => ({
                label: o.label,
                description: o.description,
              })),
              multiSelect: q.multiSelect,
            }));
            rawParts.push({ type: "ask", ask: questions });
          } else {
            const params: { key: string; value: string }[] = [];
            for (const [key, value] of Object.entries(toolInput)) {
              params.push({
                key,
                value: typeof value === "string" ? value : JSON.stringify(value),
              });
            }

            const description = typeof toolInput.description === "string" ? toolInput.description.trim() : "";
            const tool: ToolCall = {
              name: toolName,
              iconSvg: getToolIcon(toolName),
              paramPreview: getParamPreview(toolName, toolInput),
              params,
              title: description || undefined,
            };
            pendingToolCalls.push(tool);
            rawParts.push({ type: "tool", tool });
          }
        } catch {
          // malformed JSON — skip
        }
      }
      currentPos = jsonEnd + 1;
    } else if (next.type === "legacy") {
      const bodyStart = next.pos + "[TOOL_START]".length;
      const end = content.indexOf("[TOOL_END]", bodyStart);
      if (end === -1) break;
      const lines = content.slice(bodyStart, end).split("\n");
      const toolName = lines[0].replace(/^🔧 Tool:\s*/, "").trim() || "Unknown";
      const toolInput: Record<string, unknown> = {};
      let lastKey = "";
      for (const line of lines.slice(1)) {
        const m = /^ {1,4}([A-Za-z_][\w-]*): ?(.*)$/.exec(line);
        if (m) { lastKey = m[1]; toolInput[lastKey] = m[2]; }
        else if (lastKey) toolInput[lastKey] = `${toolInput[lastKey]}\n${line}`;   // a value that ran over lines
      }
      const description = typeof toolInput.description === "string" ? toolInput.description.trim() : "";
      const tool: ToolCall = {
        name: toolName,
        iconSvg: getToolIcon(toolName),
        paramPreview: getParamPreview(toolName, toolInput),
        params: Object.entries(toolInput).map(([key, value]) => ({ key, value: String(value) })),
        title: description || undefined,
      };
      pendingToolCalls.push(tool);
      rawParts.push({ type: "tool", tool });
      currentPos = end + "[TOOL_END]".length;
    } else if (next.type === "result") {
      const resultEnd = content.indexOf("[/TOOL_RESULT]", next.pos + "[TOOL_RESULT]".length);
      if (resultEnd === -1) break;

      const resultContent = content.slice(next.pos + "[TOOL_RESULT]".length, resultEnd).trim();
      const awaiting = pendingToolCalls.shift();
      if (awaiting) {
        awaiting.result = resultContent;
      }
      currentPos = resultEnd + "[/TOOL_RESULT]".length;
    } else if (next.type === "thinking") {
      const thinkingEnd = content.indexOf("[/THINKING]", next.pos + "[THINKING]".length);
      if (thinkingEnd === -1) break;

      const thinkingContent = content.slice(next.pos + "[THINKING]".length, thinkingEnd).trim();
      if (thinkingContent) rawParts.push({ type: "thinking", content: thinkingContent });
      currentPos = thinkingEnd + "[/THINKING]".length;
    }
  }

  // One card per question: a turn can transiently carry the same AskUserQuestion
  // twice — the mux-synthesized card plus the reflow's own frame once the
  // answered call enters the transcript. Keep the LAST occurrence (canonical
  // tool input).
  // Only ADJACENT identical cards are one question seen twice. Two distinct
  // permission prompts in one turn both read "Do you want to proceed?"; a
  // turn-wide dedupe kept only the last and the second went unanswered
  // (2026-09-11). Anything but blank text between them means a new question.
  const askKey = (p: { ask?: { question: string; context?: string }[] }) =>
    (p.ask || []).map((q) => `${q.context || ""}\n${q.question}`).join("\n");
  for (let idx = rawParts.length - 1; idx >= 1; idx--) {
    const p = rawParts[idx];
    if (p.type !== "ask" || !p.ask) continue;
    let j = idx - 1;
    while (j >= 0 && rawParts[j].type === "text" && !String((rawParts[j] as any).content || "").trim()) j--;
    if (j >= 0 && rawParts[j].type === "ask" && askKey(rawParts[j] as any) === askKey(p)) {
      rawParts.splice(j, 1);
    }
  }

  // Second pass: group consecutive tool parts into tool-groups
  const grouped: ContentPart[] = [];
  let i = 0;
  while (i < rawParts.length) {
    if (rawParts[i].type === "tool") {
      const tools: ToolCall[] = [];
      while (i < rawParts.length && rawParts[i].type === "tool") {
        tools.push(rawParts[i].tool!);
        i++;
      }
      grouped.push({ type: "tool-group", toolGroup: { tools } });
    } else {
      grouped.push(rawParts[i]);
      i++;
    }
  }

  return { parts: grouped, links };
}

function hasVisibleContent(parsed: ParsedContent): boolean {
  return parsed.parts.some((p) => {
    if (p.type === "text") return (p.content || "").length > 0;
    return true;
  });
}

// --- Tool rendering ---

const CHEVRON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6-1.41-1.41z"/></svg>';

function renderToolCallEl(tool: ToolCall): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "tool-call";

  const summary = document.createElement("div");
  summary.className = "tool-summary";
  const spinnerHtml = !tool.result ? `<span class="tool-spinner"></span>` : "";
  summary.innerHTML = `<span class="tool-icon">${tool.iconSvg}</span><span class="tool-name">${escapeHtml(tool.name)}</span><span class="tool-param-preview">${escapeHtml(tool.paramPreview)}</span>${spinnerHtml}<span class="tool-expand-icon">${CHEVRON_SVG}</span>`;
  el.appendChild(summary);

  const details = document.createElement("div");
  details.className = "tool-details";
  details.style.display = "none";

  if (tool.params.length > 0) {
    const paramsSection = document.createElement("div");
    paramsSection.className = "tool-params-section";
    paramsSection.innerHTML = "<strong>Parameters:</strong>";
    for (const param of tool.params) {
      const paramEl = document.createElement("div");
      paramEl.className = "tool-param";
      paramEl.innerHTML = `<span class="param-key">${escapeHtml(param.key)}:</span> <span class="param-value">${escapeHtml(param.value)}</span>`;
      linkifyFilePaths(paramEl);
      paramsSection.appendChild(paramEl);
    }
    details.appendChild(paramsSection);
  }

  const resultSection = document.createElement("div");
  resultSection.className = "tool-result-section";
  resultSection.innerHTML = "<strong>Result:</strong>";
  const resultContent = document.createElement("div");
  resultContent.className = "tool-result-content";
  if (tool.result) {
    resultContent.innerHTML = `<pre>${escapeHtml(tool.result)}</pre>`;
    linkifyFilePaths(resultContent, { includePre: true });
  } else {
    resultContent.innerHTML = "<em>No result</em>";
  }
  resultSection.appendChild(resultContent);
  details.appendChild(resultSection);

  el.appendChild(details);

  summary.addEventListener("click", () => {
    const isOpen = details.style.display !== "none";
    details.style.display = isOpen ? "none" : "";
    el.classList.toggle("open", !isOpen);
    el.querySelector(".tool-expand-icon")?.classList.toggle("rotated", !isOpen);
  });

  return el;
}

function renderToolGroupEl(group: ToolGroup): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "tool-group";

  const header = document.createElement("div");
  header.className = "tool-group-header";

  const iconsSpan = document.createElement("span");
  iconsSpan.className = "tool-group-icons";
  // Texture, not information: a long run shows the first few icons and a "+N"
  // chip so the label keeps the row (seventy icons once squeezed it to a
  // five-character column — games, 2026-09-17).
  const ICON_CAP = 12;
  for (const tool of group.tools.slice(0, ICON_CAP)) {
    const icon = document.createElement("span");
    icon.className = "tool-group-icon";
    icon.innerHTML = tool.iconSvg;
    icon.title = tool.name;
    iconsSpan.appendChild(icon);
  }
  if (group.tools.length > ICON_CAP) {
    const more = document.createElement("span");
    more.className = "tool-group-more";
    more.textContent = `+${group.tools.length - ICON_CAP}`;
    more.title = `${group.tools.length - ICON_CAP} more`;
    iconsSpan.appendChild(more);
  }
  header.appendChild(iconsSpan);

  const hasPending = group.tools.some(t => !t.result);

  const label = document.createElement("span");
  label.className = "tool-group-label";
  label.textContent = toolMixLabel(group.tools);
  header.appendChild(label);

  if (hasPending) {
    const spinner = document.createElement("span");
    spinner.className = "tool-spinner";
    header.appendChild(spinner);
  }

  const toggle = document.createElement("span");
  toggle.className = "tool-group-toggle";
  toggle.innerHTML = CHEVRON_SVG;
  header.appendChild(toggle);

  el.appendChild(header);

  const body = document.createElement("div");
  body.className = "tool-group-body";
  body.style.display = "none";
  for (const tool of group.tools) {
    body.appendChild(renderToolCallEl(tool));
  }
  el.appendChild(body);

  const flip = () => {
    const isOpen = body.style.display !== "none";
    body.style.display = isOpen ? "none" : "";
    toggle.classList.toggle("open", !isOpen);
    iconsSpan.style.display = isOpen ? "" : "none";
    // Closing restores the mix label; while the group is still working the
    // streaming path owns the label text and re-stamps it on the next tick.
    label.textContent = isOpen && !label.dataset.startedAt ? toolMixLabel(group.tools) : (isOpen ? label.textContent : "");
  };
  header.addEventListener("click", flip);
  // Settings → Display → "Expand by default": the group starts open, each call
  // listed, as in the web app. A group still working stays shut (the streaming
  // path owns its label).
  if (!hasPending && getToolCallsExpanded()) flip();

  return el;
}

// Absolute unix paths (or ~/paths) with a file extension become clickable
// buttons that open the file in the viewer panel — same behavior as the
// webapp's markdown-extensions directive, same regex. Buttons carry the path
// in data-path; the click is handled by ChatPanel's delegated listener so the
// open routes through the panel's own scope (local vs remote server).
const FILE_PATH_REGEX = /(?<![:/\w])((?:\/[\w.@+-]+)+\.\w+|~(?:\/[\w.@+-]+)+\.\w+)/g;

export function linkifyFilePaths(container: HTMLElement, opts?: { includePre?: boolean }): void {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(".md-path-btn") || parent.closest("a")) {
        return NodeFilter.FILTER_REJECT;
      }
      // Markdown code fences stay plain; tool results opt in via includePre.
      if (!opts?.includePre && parent.closest("pre")) {
        return NodeFilter.FILTER_REJECT;
      }
      FILE_PATH_REGEX.lastIndex = 0;
      return FILE_PATH_REGEX.test(node.textContent || "")
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT;
    },
  });

  const textNodes: Text[] = [];
  let node: Node | null;
  while ((node = walker.nextNode())) textNodes.push(node as Text);

  for (const textNode of textNodes) {
    const text = textNode.textContent || "";
    const parent = textNode.parentElement;
    if (!parent) continue;

    const frag = document.createDocumentFragment();
    let lastEnd = 0;
    let match: RegExpExecArray | null;
    FILE_PATH_REGEX.lastIndex = 0;
    while ((match = FILE_PATH_REGEX.exec(text)) !== null) {
      if (match.index > lastEnd) frag.appendChild(document.createTextNode(text.slice(lastEnd, match.index)));
      const btn = document.createElement("button");
      btn.className = "md-path-btn";
      btn.textContent = match[1];
      btn.dataset.path = match[1];
      btn.title = "Open file";
      frag.appendChild(btn);
      lastEnd = match.index + match[0].length;
    }
    if (lastEnd === 0) continue;
    if (lastEnd < text.length) frag.appendChild(document.createTextNode(text.slice(lastEnd)));

    // Replace a wrapping <code> entirely so the button isn't styled as code.
    if (parent.tagName === "CODE" && parent.parentElement) {
      parent.parentElement.replaceChild(frag, parent);
    } else {
      parent.replaceChild(frag, textNode);
    }
  }
}

function renderContentParts(parent: HTMLElement, parts: ContentPart[], role: string, baseUrl?: string) {
  for (const part of parts) {
    if (part.type === "text") {
      const content = document.createElement("div");
      content.className = "message-content";
      if (role === "user" && !(part.content || "").includes("![")) {
        // Attachment links ([name](url) markdown from the attach/drop flow)
        // render as file chips — raw markdown URLs read like debug output.
        const raw = part.content || "";
        const links: { name: string; url: string }[] = [];
        const text = raw
          .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, name, url) => {
            links.push({ name, url });
            return "";
          })
          .replace(/\n{3,}/g, "\n\n")
          .trim();
        content.innerHTML = `<p>${escapeHtml(text).replace(/\n/g, "<br>")}</p>`;
        if (links.length) {
          const chipRow = document.createElement("div");
          chipRow.className = "attachment-chips";
          for (const l of links) {
            const a = document.createElement("a");
            a.className = "attachment-chip";
            a.href = l.url;
            a.target = "_blank";
            a.rel = "noopener";
            const bare = l.url.split("?")[0];
            const isImg = INAPP_IMAGE_RE.test(bare);
            // Types our own viewers handle bypass the app-level external-link
            // interception (capture phase) via data-in-app; the rest (PDF,
            // unknown binaries) keep the system-handler default.
            if (isImg || INAPP_TEXT_RE.test(bare)) a.dataset.inApp = "1";
            a.innerHTML = `<span class="attachment-icon">${isImg ? "🖼" : "📄"}</span><span class="attachment-name"></span>`;
            (a.querySelector(".attachment-name") as HTMLElement).textContent = l.name;
            chipRow.appendChild(a);
          }
          content.appendChild(chipRow);
        }
      } else {
        content.innerHTML = renderMarkdown(part.content || "", baseUrl);
      }
      linkifyFilePaths(content);
      parent.appendChild(content);
    } else if (part.type === "tool-group" && part.toolGroup) {
      parent.appendChild(renderToolGroupEl(part.toolGroup));
    } else if (part.type === "tool" && part.tool) {
      parent.appendChild(renderToolCallEl(part.tool));
    } else if (part.type === "thinking") {
      // Narration line: Fable's per-step summary relayed by the bridge (the
      // CLI's "· summarized" bullets), or another backend's reasoning.
      const el = document.createElement("div");
      el.className = "thinking-content";
      el.innerHTML = renderMarkdown(part.content || "", baseUrl);
      parent.appendChild(el);
    } else if (part.type === "ask" && part.ask) {
      parent.appendChild(renderAskCardEl(part.ask));
    }
  }
}

/** Chosen answers by question text — consulted at render time so the selected
 *  state survives streaming re-renders (renderStreamingText wipes the DOM every
 *  frame) and reloads (populated from persisted dialog-answer messages). */
const cardAnswers = new Map<string, string>();

/** Interactive question card: the question with its options as buttons.
 *  Clicks are delegated (`.ask-option-btn`) — the panel posts the chosen label
 *  tagged `source: dialog-answer`; the mux routes it to the waiting question.
 *  No chat bubble: the card itself renders the selection. */
function renderAskCardEl(questions: AskQuestion[]): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "ask-card";
  for (const q of questions) {
    const answer = cardAnswers.get(q.question || "");
    const qEl = document.createElement("div");
    qEl.className = "ask-question";
    if (q.header) {
      const head = document.createElement("div");
      head.className = "ask-header";
      head.textContent = q.header;
      qEl.appendChild(head);
    }
    if (q.context) {
      const ctx = document.createElement("pre");
      ctx.className = "ask-question-context";
      ctx.textContent = q.context;
      qEl.appendChild(ctx);
    }
    const title = document.createElement("div");
    title.className = "ask-question-text";
    title.textContent = q.question || "";
    qEl.appendChild(title);
    const opts = document.createElement("div");
    opts.className = "ask-options";
    for (const o of q.options || []) {
      const btn = document.createElement("button");
      btn.className = "ask-option-btn";
      btn.dataset.answer = o.label;
      btn.textContent = o.label;
      if (o.description) btn.title = o.description;
      if (answer === o.label) btn.classList.add("chosen");
      opts.appendChild(btn);
    }
    if (answer) el.classList.add("answered");
    qEl.appendChild(opts);
    el.appendChild(qEl);
  }
  return el;
}

// --- Context menu (kebab) ---

interface MenuItem {
  label: string;
  action: () => void;
  type?: "action" | "info" | "danger" | "separator";
}

function showContextMenu(event: MouseEvent, items: MenuItem[]) {
  closeContextMenu();
  const menu = document.createElement("div");
  menu.className = "context-menu";

  for (const item of items) {
    if (item.type === "separator") {
      const sep = document.createElement("div");
      sep.className = "context-menu-divider";
      menu.appendChild(sep);
      continue;
    }
    const row = document.createElement("div");
    row.className = "context-menu-item";
    if (item.type === "info") row.classList.add("info");
    if (item.type === "danger") row.classList.add("danger");
    row.textContent = item.label;
    row.addEventListener("click", (e) => {
      e.stopPropagation();
      closeContextMenu();
      item.action();
    });
    menu.appendChild(row);
  }

  document.body.appendChild(menu);

  const menuWidth = 220;
  const x = Math.min(event.clientX, window.innerWidth - menuWidth);
  const y = Math.min(event.clientY, window.innerHeight - items.length * 32 - 8);
  menu.style.left = x + "px";
  menu.style.top = y + "px";

  setTimeout(() => {
    document.addEventListener("click", closeContextMenu, { once: true });
  }, 0);
}

function closeContextMenu() {
  document.querySelectorAll(".context-menu").forEach((el) => el.remove());
}

function positionMenuNear(menu: HTMLElement, event: MouseEvent) {
  const btn = (event.currentTarget || event.target) as HTMLElement;
  const rect = btn.getBoundingClientRect();
  const maxH = window.innerHeight - 16;
  menu.style.maxHeight = maxH + "px";
  menu.style.overflowY = "auto";
  void menu.offsetHeight;
  const menuRect = menu.getBoundingClientRect();
  const x = Math.min(rect.left, window.innerWidth - menuRect.width - 8);
  const spaceBelow = window.innerHeight - rect.bottom - 8;
  const y = spaceBelow >= menuRect.height
    ? rect.bottom + 4
    : Math.max(8, rect.top - menuRect.height - 4);
  menu.style.left = x + "px";
  menu.style.top = y + "px";
}

// --- Message header item system (favorites + reorder, matching web app) ---

interface RenderableMessage {
  role: string;
  content: string;
  id?: string;
  from?: string;
  timestamp?: string;
  file_path?: string;
  metadata?: Record<string, unknown>;
  reactions?: Reaction[];
  pinned?: boolean;
}

// Attachment types our own surfaces render: images → lightbox, text-family →
// viewer panel. Everything else (PDF, unknown binaries) opens via the OS until
// the PreviewWidget port lands. Tested against the URL with query stripped.
const INAPP_IMAGE_RE = /\.(png|jpe?g|gif|webp|heic)$/i;
const INAPP_TEXT_RE = /\.(txt|md|markdown|csv|tsv|json|jsonl|yaml|yml|toml|xml|html|css|log|py|js|ts|sh|sql|ini|conf|rs|go|java|c|h|cpp)$/i;

// Same set + meanings as the webapp's chat-screen REACTION_EMOJIS.
const REACTION_EMOJIS = ["👍", "👎", "🎯", "🔥", "😕", "❤️", "🙏", "💯", "🤣", "🤔", "👀", "🚀"];
const REACTION_TOOLTIPS: Record<string, string> = {
  "👍": "agree", "👎": "disagree", "🎯": "exactly right", "🔥": "great work",
  "😕": "confusing", "❤️": "love it", "🙏": "thank you", "💯": "fully agree",
  "🤣": "funny", "🤔": "thinking", "👀": "looking at this", "🚀": "shipped",
};

const HEADER_ITEMS_DEFAULT_ORDER = ["timestamp", "duration", "copy", "pin", "path", "session", "delete"];
const HEADER_ITEMS_DEFAULT_FAVS = ["timestamp"];

const HEADER_ITEM_LABELS: Record<string, string> = {
  timestamp: "Timestamp", duration: "Response time", copy: "Copy content", pin: "Pin",
  path: "Copy path", session: "Copy session ID", delete: "Delete",
};

const HEADER_ITEM_ICONS: Record<string, string> = {
  timestamp: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z"/></svg>',
  duration: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M15 1H9v2h6V1zm-4 13h2V8h-2v6zm8.03-6.61l1.42-1.42c-.43-.51-.9-.99-1.41-1.41l-1.42 1.42A8.962 8.962 0 0 0 12 4c-4.97 0-9 4.03-9 9s4.03 9 9 9 9-4.03 9-9c0-2.12-.74-4.07-1.97-5.61zM12 20c-3.87 0-7-3.13-7-7s3.13-7 7-7 7 3.13 7 7-3.13 7-7 7z"/></svg>',
  copy: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>',
  path: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>',
  session: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M21 10.12h-6.78l2.74-2.82c-2.73-2.7-7.15-2.8-9.88-.1-2.73 2.71-2.73 7.08 0 9.79s7.15 2.71 9.88 0A6.954 6.954 0 0 0 19 12.53h2c0 1.55-.44 3.03-1.25 4.35-2.39 3.9-7.46 5.14-11.33 2.76S3.28 12.17 5.67 8.28c2.39-3.9 7.46-5.14 11.33-2.76l.11.08 2.47-2.53V10.12z"/></svg>',
  pin: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z"/></svg>',
  delete: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>',
};

function loadHeaderFavorites(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem("lit-desktop-header-favs") || "null") || HEADER_ITEMS_DEFAULT_FAVS);
  } catch { return new Set(HEADER_ITEMS_DEFAULT_FAVS); }
}

function loadHeaderOrder(): string[] {
  try {
    const stored: string[] = JSON.parse(localStorage.getItem("lit-desktop-header-order") || "null");
    if (stored) {
      const missing = HEADER_ITEMS_DEFAULT_ORDER.filter((id) => !stored.includes(id));
      return [...stored, ...missing];
    }
  } catch { /* use default */ }
  return [...HEADER_ITEMS_DEFAULT_ORDER];
}

function isItemVisible(id: string, msg: RenderableMessage): boolean {
  const meta = msg.metadata || {};
  switch (id) {
    case "timestamp": return !!msg.timestamp;
    case "duration": return !!meta.total_ms;
    case "copy": return true;
    case "path": return !!msg.file_path;
    case "session": return !!meta.session_id;
    case "pin": return !!msg.id;
    case "delete": return !!msg.id;
    default: return false;
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  return `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

/** When, the way a person would say it (the web app's format): "11:17 AM" today, "Oct 15, 11:17 AM" otherwise. */
function shortTimestamp(timestamp: string): string {
  const date = new Date(timestamp);
  if (isNaN(date.getTime())) return timestamp;
  const now = new Date();
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === now.toDateString()) return time;
  const day = date.toLocaleDateString([], date.getFullYear() === now.getFullYear()
    ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
  return `${day}, ${time}`;
}

function getItemBadgeHtml(id: string, msg: RenderableMessage): string {
  const meta = msg.metadata || {};
  const icon = HEADER_ITEM_ICONS[id] || "";
  switch (id) {
    case "timestamp":
      return msg.timestamp ? escapeHtml(shortTimestamp(msg.timestamp)) : "";
    case "duration": {
      const total = formatDuration(Number(meta.total_ms));
      const ttfb = meta.ttfb_ms ? ` (TTFB ${formatDuration(Number(meta.ttfb_ms))})` : "";
      return `${icon} ${escapeHtml(total + ttfb)}`;
    }
    case "copy": return icon;
    case "pin": return msg.pinned ? `<span class="pin-active">${icon}</span>` : icon;
    case "path": return icon;
    case "session": return `${icon} ${escapeHtml(String(meta.session_id || "").substring(0, 8))}`;
    case "delete": return icon;
    default: return "";
  }
}

function getItemMenuLabel(id: string, msg: RenderableMessage): string {
  const meta = msg.metadata || {};
  switch (id) {
    case "timestamp":
      return msg.timestamp ? `Timestamp: ${new Date(msg.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Timestamp";
    case "duration": {
      const total = formatDuration(Number(meta.total_ms));
      const ttfb = meta.ttfb_ms ? ` (TTFB ${formatDuration(Number(meta.ttfb_ms))})` : "";
      return `Response: ${total}${ttfb}`;
    }
    case "session": return `Session: ${String(meta.session_id || "").substring(0, 8)}`;
    case "pin": return msg.pinned ? "Unpin" : "Pin";
    default: return HEADER_ITEM_LABELS[id] || id;
  }
}

// --- Agent control constants ---

const THROTTLE_SVG: Record<ThrottleState, string> = {
  disabled: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 21C12 21 4 15 4 9.5a4.5 4.5 0 019-1 4.5 4.5 0 019 1C22 15 12 21 12 21z"/></svg>`,
  enabled: `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" stroke="none"><path d="M12 21C12 21 4 15 4 9.5a4.5 4.5 0 019-1 4.5 4.5 0 019 1C22 15 12 21 12 21z"/></svg>`,
  safe: `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" stroke="none"><path d="M12 2L4 5v6.09c0 5.05 3.41 9.76 8 10.91 4.59-1.15 8-5.86 8-10.91V5l-8-3z"/></svg>`,
  stopped: `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" stroke="none"><circle cx="12" cy="12" r="10"/><rect x="9" y="8" width="2" height="8" rx="1"/><rect x="13" y="8" width="2" height="8" rx="1"/></svg>`,
};

const THROTTLE_COLOR: Record<ThrottleState, string> = {
  disabled: "var(--text-muted)",
  enabled: "#4caf50",
  safe: "#ff9800",
  stopped: "#e06c75",
};

const THROTTLE_LABEL: Record<ThrottleState, string> = {
  disabled: "Disabled",
  enabled: "Enabled",
  safe: "Safe mode",
  stopped: "Paused",
};

const EFFORT_LEVELS = [
  { value: "", label: "Default" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
];

// Knowledge-graph footer: full `type/name` tags, right-aligned, colored by
// type — the webapp chat-screen's links-row (the desktop used to clip each
// tag to its last segment and paint them all the same blue; Ben, 2026-11-01).
const LINK_TAG_CLASS: Record<string, string> = {
  concepts: "concept-tag", products: "product-tag", people: "people-tag",
  tickets: "ticket-tag", channels: "channel-tag", backlog: "backlog-tag",
};

function renderLinksRow(links: string[]): HTMLElement {
  const row = document.createElement("div");
  row.className = "links-row";
  for (const link of links) {
    const tag = document.createElement("span");
    const prefix = link.includes("/") ? link.split("/")[0] : link;
    tag.className = `link-tag ${LINK_TAG_CLASS[prefix] || ""}`.trim();
    // As on the web: "supply chain risk" for concepts/supply-chain-risk; the whole tag is the tooltip.
    tag.textContent = link.slice(link.indexOf("/") + 1).replace(/-/g, " ");
    tag.title = link;
    row.appendChild(tag);
  }
  return row;
}

// --- The component ---

export class ChatPanel {
  /** The (server, team) this view stands in. Every API call threads it. */
  readonly scope: Scope;

  // --- Cross-panel touch points main.ts wires up ---
  /** Search button in the channel header was clicked. */
  onOpenSearch: ((tab?: string) => void) | null = null;
  /** Terminal toggle button in the channel header was clicked. */
  onToggleTerminal: (() => void) | null = null;
  /** The app's version, for the name menu's Release Notes line (main.ts fills it in). */
  appVersion = "";
  /** "Reload everything" (settings closed, onboarding CTA) — main.ts's loadInitialData. */
  onReload: (() => void) | null = null;
  /** An image inside a message was clicked (main.ts opens the lightbox). */
  onImageClick: ((src: string) => void) | null = null;
  onOpenFile: ((path: string) => void) | null = null;
  onOpenAttachment: ((url: string, name: string) => void) | null = null;

  // --- Chat state (former main.ts module globals) ---
  currentChannel: Channel | null = null;
  currentAgent: Agent | null = null;
  private authBannerEl: HTMLElement | null = null;
  // Per-(channel, currentAgent) model override — null means "follow the agent's default".
  // Reloaded whenever the open channel or its bound agent changes.
  private channelModelOverride: string | null = null;
  agents: Agent[] = [];
  private channelWs: WebSocket | null = null;
  private telemetryWs: WebSocket | null = null;
  /** Bumped per connectWebSocket; a mint that loses the race closes its socket. */
  private wsGen = 0;
  private knownMessageIds = new Set<string>();
  private reactionsByMessage = new Map<string, Reaction[]>();
  private hiddenAgents = new Set<string>();
  // file: bytes from the picker/HTML5 drop; path: Tauri native drag-drop
  // (local-mode ingest — the backend reads the path itself).
  private pendingFiles: { file?: File; path?: string; name: string; size: number }[] = [];
  private dropOverlay: HTMLElement | null = null;
  private static readonly MAX_FILE_SIZE = 25 * 1024 * 1024; // 25MB, webapp parity
  private localChannels: Channel[] = [];
  private channelListCache: Channel[] = [];
  private userIsScrolledUp = false;
  private streamingChannels = new Set<string>();
  private activeStreamId: string | null = null;
  private lastStreamEndContent = "";
  private lastStreamEndAt = 0;
  private streamAgentId: string | null = null;   // whose reply is in flight here (stream_start says)

  // Agent control state
  private backendModels: Record<string, BackendModel[]> = {};
  private poolGroups: PoolGroup[] = [];
  private agentThrottles: Record<string, ThrottleState> = {};
  private usageReports: Record<string, UsageReport> = {};

  // Sidebar state
  // Per-place prefs — loaded in the constructor once scope exists.
  private sidebarWidth = 240;
  private sidebarOpen = true;

  // WS reconnect state
  private wsReconnectAttempt = 0;
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;

  // Streaming render state
  private streamingEl: HTMLElement | null = null;
  /** First-seen time per tool ordinal in the live message — the bubble is
   *  re-rendered from scratch on every chunk, so the clocks live here. */
  private streamToolStart = new Map<number, number>();
  private streamTicker: ReturnType<typeof setInterval> | null = null;
  private streamingText = "";
  // Timestamp of the last stream_end that carried content — used to suppress the
  // duplicate persisted assistant message that arrives just after (webapp parity).
  private lastStreamEndTime = 0;
  // The bubble the last stream rendered into: it adopts the persisted
  // message's id (header toolbar, reactions, pin) when that arrives.
  private lastStreamedEl: HTMLElement | null = null;
  private pinnedCount = 0;

  // Pending pasted images
  private pendingImageFiles: File[] = [];
  private pendingImageDataUrls: string[] = [];

  // Header favorites (promoted message-header items)
  private headerFavorites = loadHeaderFavorites();
  private headerItemOrder = loadHeaderOrder();
  // Store msg data per element so we can re-render headers after pref changes
  private msgDataMap = new WeakMap<HTMLElement, { msg: RenderableMessage; parsed: ParsedContent }>();

  // Input area resize state

  // Refresh intervals (started on mount, stopped on dispose)
  private sidebarRefreshInterval: ReturnType<typeof setInterval> | null = null;
  private agentsRefreshInterval: ReturnType<typeof setInterval> | null = null;

  private disposed = false;

  // --- DOM (cloned from #chat-panel-template on mount) ---
  private root: HTMLElement | null = null;
  private messageInput!: HTMLTextAreaElement;
  private sendBtn!: HTMLButtonElement;
  private messagesEl!: HTMLDivElement;
  private channelList!: HTMLDivElement;
  private channelTitle!: HTMLHeadingElement;
  private channelActionsEl!: HTMLDivElement;
  private agentInfoEl!: HTMLDivElement;
  private sidebarEl!: HTMLElement;
  private sidebarResizeHandle!: HTMLDivElement;
  private sidebarExpandBtn!: HTMLButtonElement;
  private cancelStreamBtn!: HTMLButtonElement;
  private inputArea!: HTMLDivElement;
  private scrollBtn!: HTMLElement;
  private contentHeader!: HTMLElement;
  private inputRow!: HTMLDivElement;
  /** Terminal toggle lives in the composer row now (re-rendered with it). */
  private terminalToggleBtn: HTMLButtonElement | null = null;
  private terminalActive = false;
  private terminalViewEl!: HTMLDivElement;
  private messagesWrapperEl!: HTMLDivElement;
  private meBtn!: HTMLButtonElement;

  private readonly visibilityHandler = () => {
    if (document.visibilityState === "visible" && this.currentChannel) {
      markChannelRead(this.currentChannel.id, this.scope).catch(() => {});
      if (this.channelWs?.readyState !== WebSocket.OPEN) {
        this.connectWebSocket(this.currentChannel.id);
      }
    }
  };

  constructor(scope: Scope) {
    this.scope = scope;
    this.localChannels = this.loadLocalChannels();
    // Nav width/visibility are per-place layout prefs (a jovai tab and a local
    // tab can differ); legacy unscoped values seed the local place.
    const width = localStorage.getItem(this.scopedKey("lit-sidebar-width"))
      ?? (this.scope.connection.id === "local" ? localStorage.getItem("lit-sidebar-width") : null);
    this.sidebarWidth = parseInt(width || "240");
    const openPref = localStorage.getItem(this.scopedKey("lit-sidebar-open"))
      ?? (this.scope.connection.id === "local" ? localStorage.getItem("lit-sidebar-open") : null);
    this.sidebarOpen = openPref !== "false";
    // An auth card renders once at agent-select and would otherwise persist
    // stale — if the credential is repaired elsewhere (webapp/mobile wizard)
    // while the app sits open, re-verify whenever the user comes back to it.
    window.addEventListener("focus", () => {
      if (this.authBannerEl) void this.checkAgentAuth();
    });
  }

  /** Per-place localStorage key — each (server, team) keeps its own channel
   *  memory, so a remote tab can never prune another place's channels. */
  private scopedKey(base: string): string {
    return `${base}:${this.scope.connection.id}:${this.scope.team}`;
  }

  private loadLocalChannels(): Channel[] {
    try {
      const raw = localStorage.getItem(this.scopedKey("lit-desktop-channels"))
        // Legacy unscoped key — pre-multi-tab data, local connection only.
        ?? (this.scope.connection.id === "local" ? localStorage.getItem("lit-desktop-channels") : null);
      return JSON.parse(raw || "[]");
    } catch { return []; }
  }

  // --- Lifecycle ---

  mount(host: HTMLElement): void {
    if (!this.root) {
      const tpl = document.getElementById("chat-panel-template") as HTMLTemplateElement;
      const frag = tpl.content.cloneNode(true) as DocumentFragment;
      this.root = frag.firstElementChild as HTMLElement;
      this.grabElements();
      this.wireEvents();
      this.initSidebar();
    }
    host.appendChild(this.root);
    if (!this.sidebarRefreshInterval) {
      this.sidebarRefreshInterval = setInterval(() => this.refreshSidebar(), 15000);
    }
    if (!this.agentsRefreshInterval) {
      this.agentsRefreshInterval = setInterval(() => this.refreshAgents(), 30000);
    }
    document.addEventListener("visibilitychange", this.visibilityHandler);
  }

  dispose(): void {
    this.disposed = true;
    if (this.channelWs) { this.channelWs.close(); this.channelWs = null; }
    if (this.telemetryWs) { this.telemetryWs.close(); this.telemetryWs = null; }
    if (this.wsReconnectTimer) { clearTimeout(this.wsReconnectTimer); this.wsReconnectTimer = null; }
    if (this.sidebarRefreshInterval) { clearInterval(this.sidebarRefreshInterval); this.sidebarRefreshInterval = null; }
    if (this.agentsRefreshInterval) { clearInterval(this.agentsRefreshInterval); this.agentsRefreshInterval = null; }
    document.removeEventListener("visibilitychange", this.visibilityHandler);
    this.root?.remove();
    this.root = null;
  }

  private grabElements(): void {
    const root = this.root!;
    const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T;
    this.messageInput = q<HTMLTextAreaElement>(".message-input");
    this.sendBtn = q<HTMLButtonElement>(".send-btn");
    this.messagesEl = q<HTMLDivElement>(".messages");
    this.channelList = q<HTMLDivElement>(".channel-list");
    this.channelTitle = q<HTMLHeadingElement>(".channel-title");
    this.channelActionsEl = q<HTMLDivElement>(".channel-actions");
    this.agentInfoEl = q<HTMLDivElement>(".agent-info");
    this.sidebarEl = q<HTMLElement>(".sidebar");
    this.sidebarResizeHandle = q<HTMLDivElement>(".sidebar-resize-handle");
    this.sidebarExpandBtn = q<HTMLButtonElement>(".sidebar-expand-btn");
    this.cancelStreamBtn = q<HTMLButtonElement>(".cancel-stream-btn");
    this.inputArea = q<HTMLDivElement>(".input-area");
    this.scrollBtn = q<HTMLElement>(".scroll-to-bottom");
    this.contentHeader = q<HTMLElement>(".content-header");
    this.terminalViewEl = q<HTMLDivElement>(".terminal-view");
    this.messagesWrapperEl = q<HTMLDivElement>(".messages-wrapper");
    this.meBtn = q<HTMLButtonElement>(".nav-me");
    this.meBtn.querySelector(".nav-me-more")!.innerHTML = mi("unfold_more", 16);
    this.meBtn.addEventListener("click", (e) => { e.stopPropagation(); this.toggleMeMenu(); });
    this.inputRow = q<HTMLDivElement>(".input-row");
  }

  /** Pinned-to-bottom mode (2026-09-10). Anything that grows the transcript
   *  after the last programmatic scroll — markdown/tool sections laying out,
   *  images loading, the composer row appearing, the dock resizing — used to
   *  strand the view a little above the bottom on first load, and casual users
   *  never found the ↓ button. Now every message element and the container are
   *  observed; while the user hasn't scrolled up, any height change re-pins. */
  private pinObserver: ResizeObserver | null = null;

  private observeForPin(el: Element): void {
    this.pinObserver?.observe(el);
  }

  private lastScrollTop = 0;

  private wireEvents(): void {
    // Only an UPWARD scroll can unpin. A programmatic scroll-to-bottom fires
    // the same event, and on first load it arrived while later bubbles were
    // still growing the transcript, so the handler measured a gap and flipped
    // userIsScrolledUp — after which nothing re-pinned (Ben, 2026-09-10).
    this.messagesEl.addEventListener("scroll", () => {
      const top = this.messagesEl.scrollTop;
      const movedUp = top < this.lastScrollTop - 1;
      this.lastScrollTop = top;
      if (movedUp) {
        this.userIsScrolledUp = !this.isNearBottom();
      } else if (this.isNearBottom()) {
        this.userIsScrolledUp = false;
      }
      this.updateScrollButton();
    });
    if (typeof ResizeObserver !== "undefined") {
      this.pinObserver = new ResizeObserver(() => {
        if (!this.userIsScrolledUp) {
          this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
          this.lastScrollTop = this.messagesEl.scrollTop;
        }
      });
      this.pinObserver.observe(this.messagesEl);
    }
    // Images finish loading after their bubble was measured — `load` doesn't
    // bubble, so catch it in the capture phase.
    this.messagesEl.addEventListener("load", () => {
      if (!this.userIsScrolledUp) this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
    }, true);

    this.scrollBtn.addEventListener("click", () => this.scrollToBottom());

    // Header button whose behavior lives outside the panel (search dock panel)
    // — main.ts provides the handler. The terminal toggle moved into the
    // composer row (see renderAgentInfo).
    (this.root!.querySelector(".search-toggle-btn") as HTMLElement)
      .addEventListener("click", () => this.onOpenSearch?.());

    // With the nav hidden, the channel title doubles as the channel selector.
    this.channelTitle.addEventListener("click", (e) => {
      if (!this.sidebarOpen) this.showChannelTitleMenu(e);
    });

    // Image lightbox trigger — the lightbox itself stays app-level in main.ts.
    this.messagesEl.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      if (target.tagName === "IMG" && target.closest(".message-content")) {
        this.onImageClick?.((target as HTMLImageElement).src);
      }
      const pathBtn = target.closest(".md-path-btn") as HTMLElement | null;
      if (pathBtn?.dataset.path) {
        e.preventDefault();
        this.onOpenFile?.(pathBtn.dataset.path);
      }
      // Attachment chips open INSIDE the app: images in the lightbox, text
      // files in the viewer panel. PDFs and other binaries fall through to the
      // anchor default (system handler) until the PreviewWidget port lands.
      const chip = target.closest(".attachment-chip") as HTMLAnchorElement | null;
      if (chip?.href) {
        const name = chip.querySelector(".attachment-name")?.textContent || "file";
        const bare = chip.href.split("?")[0];
        if (INAPP_IMAGE_RE.test(bare)) {
          e.preventDefault();
          this.onImageClick?.(chip.href);
        } else if (INAPP_TEXT_RE.test(bare)) {
          e.preventDefault();
          this.onOpenAttachment?.(chip.href, name);
        }
      }
      // Question-card answer: post the chosen label tagged dialog-answer; the
      // mux matches it against the pending question and answers the dialog.
      // Recording by question text keeps the selection through streaming
      // re-renders — no chat bubble, the card renders the choice.
      const askBtn = target.closest(".ask-option-btn") as HTMLElement | null;
      if (askBtn?.dataset.answer) {
        const card = askBtn.closest(".ask-card");
        if (card && !card.classList.contains("answered")) {
          card.classList.add("answered");
          askBtn.classList.add("chosen");
          const qText = askBtn.closest(".ask-question")?.querySelector(".ask-question-text")?.textContent || "";
          if (qText) cardAnswers.set(qText, askBtn.dataset.answer);
          this.sendAnswer(askBtn.dataset.answer);
        }
      }
    });

    // Send
    this.messageInput.addEventListener("input", () => autoResize(this.messageInput));
    this.messageInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.handleSend();
      }
    });
    this.sendBtn.addEventListener("click", () => this.handleSend());

    this.cancelStreamBtn.addEventListener("click", async () => {
      const ch = this.currentChannel;
      const agentId = this.streamAgentId || this.currentAgent?.id;
      if (!ch || !agentId || this.cancelStreamBtn.disabled) return;
      this.cancelStreamBtn.disabled = true;
      let asked = true;
      try {
        await stopReply(agentId, ch.id, this.scope);
      } catch { asked = false; }
      // The server ends the reply and says so on the socket (stream_end), which puts the
      // screen right. If the request failed, or no end arrives, stop showing a reply here.
      const tidy = (): void => {
        if (this.currentChannel?.id !== ch.id || !this.streamingChannels.has(ch.id) || !this.cancelStreamBtn.disabled) return;
        this.activeStreamId = null;
        this.cancelStreamBtn.style.display = "none";
        this.cancelStreamBtn.disabled = false;
        this.finalizeStream();
        this.streamingChannels.delete(ch.id);
        clearBusy(`stream:${ch.id}`);
        this.renderSidebarIndicators();
      };
      if (asked) setTimeout(tidy, 10000); else tidy();
    });

    // Image paste
    this.messageInput.addEventListener("paste", (e) => this.handlePaste(e));

    // File attach: picker button + drag-drop anywhere on the panel.
    const attachBtn = this.root?.querySelector(".attach-btn") as HTMLButtonElement | null;
    if (attachBtn) {
      const fileInput = document.createElement("input");
      fileInput.type = "file";
      fileInput.multiple = true;
      fileInput.style.display = "none";
      this.root?.appendChild(fileInput);
      attachBtn.addEventListener("click", () => fileInput.click());
      fileInput.addEventListener("change", () => {
        if (fileInput.files) this.stageFiles(Array.from(fileInput.files));
        fileInput.value = "";
      });
    }
    // Image picker: same staging as a pasted image (preview chip, sent inline).
    const imageBtn = this.root?.querySelector(".image-btn") as HTMLButtonElement | null;
    if (imageBtn) {
      const imageInput = document.createElement("input");
      imageInput.type = "file";
      imageInput.accept = "image/*";
      imageInput.multiple = true;
      imageInput.style.display = "none";
      this.root?.appendChild(imageInput);
      imageBtn.addEventListener("click", () => imageInput.click());
      imageInput.addEventListener("change", () => {
        if (imageInput.files) this.stageFiles(Array.from(imageInput.files));
        imageInput.value = "";
      });
    }

    // The composer sizes itself to its text, as in the web app. The old drag-to-resize
    // height is no longer applied: in the new layout it only left dead space under the
    // controls (a height saved before 2.6.10 did exactly that, 12/17).
  }

  // --- Sidebar ---

  private initSidebar(): void {
    this.sidebarEl.style.width = this.sidebarWidth + "px";
    this.sidebarEl.style.minWidth = this.sidebarWidth + "px";
    if (!this.sidebarOpen) this.collapseSidebar();

    this.sidebarExpandBtn.addEventListener("click", () => this.expandSidebar());

    // Resize drag
    this.sidebarResizeHandle.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = this.sidebarWidth;

      const onMove = (ev: MouseEvent) => {
        const newW = Math.max(160, Math.min(400, startW + ev.clientX - startX));
        this.sidebarWidth = newW;
        this.sidebarEl.style.width = newW + "px";
        this.sidebarEl.style.minWidth = newW + "px";
      };

      const onUp = () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        localStorage.setItem(this.scopedKey("lit-sidebar-width"), String(this.sidebarWidth));
      };

      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
  }

  private collapseSidebar(): void {
    this.sidebarOpen = false;
    this.sidebarEl.classList.add("collapsed");
    this.sidebarResizeHandle.style.display = "none";
    this.sidebarExpandBtn.style.display = "";
    // Webapp parity: with the nav hidden, the channel title becomes the
    // channel selector (dropdown), so switching never requires re-showing it.
    this.channelTitle.classList.add("channel-title-menu");
    localStorage.setItem(this.scopedKey("lit-sidebar-open"), "false");
  }

  private expandSidebar(): void {
    this.sidebarOpen = true;
    this.sidebarEl.classList.remove("collapsed");
    this.sidebarResizeHandle.style.display = "";
    this.sidebarExpandBtn.style.display = "none";
    this.channelTitle.classList.remove("channel-title-menu");
    localStorage.setItem(this.scopedKey("lit-sidebar-open"), "true");
  }

  /** Channel dropdown on the title while the nav is hidden (webapp parity). */
  private showChannelTitleMenu(e: MouseEvent): void {
    const items: MenuItem[] = this.getChannels().map((ch) => ({
      label: `${this.currentChannel?.id === ch.id ? "✓ " : "  "}# ${ch.name}`,
      action: () => { void this.openChannel(ch); },
    }));
    items.push({ label: "", action: () => {}, type: "separator" });
    items.push({ label: "Open Folder…", action: () => this.handleOpenFolder() });
    items.push({ label: "Show navigation", action: () => this.expandSidebar() });
    showContextMenu(e, items);
  }

  toggleSidebar(): void {
    this.sidebarOpen ? this.collapseSidebar() : this.expandSidebar();
  }

  /** Merged local + server channel list (used by the command palette). */
  getChannels(): Channel[] {
    return mergeChannels(this.localChannels, this.channelListCache);
  }

  /** Active-state for the terminal toggle button in this panel's composer row. */
  setTerminalButtonActive(active: boolean): void {
    this.terminalActive = active;
    this.paintTerminalButton();
  }

  /** The web app's switch: a terminal icon that becomes a chat icon while the terminal is up. */
  private paintTerminalButton(): void {
    const b = this.terminalToggleBtn;
    if (!b) return;
    b.classList.toggle("active", this.terminalActive);
    b.innerHTML = mi(this.terminalActive ? "chat" : "terminal", 18);
    b.title = this.terminalActive ? "Switch to chat view" : "Open terminal";
  }

  /** Put the live terminal where the messages are (or the messages back). Returns the element
   *  the terminal draws into. The channel list, the header and the text box stay as they are. */
  showTerminalView(on: boolean): HTMLDivElement {
    this.terminalViewEl.style.display = on ? "" : "none";
    this.messagesWrapperEl.style.display = on ? "none" : "";
    this.setTerminalButtonActive(on);
    return this.terminalViewEl;
  }

  // ---- The name at the foot of the channel list, and the menu behind it ----

  /** Read who this workspace's server knows the person as. A server that is not signed in
   *  shows "Sign in" there, so the way back is in the same place. */
  private async refreshMe(): Promise<void> {
    const conn = this.scope.connection;
    const signedOut = conn.auth === "keycloak" && !(conn.refreshToken && signedInUser(conn));
    const name = signedOut ? "" : ((await fetchMe(this.scope)) || signedInUser(conn) || "");
    const label = name || (signedOut ? "Sign in" : "");
    this.meBtn.style.display = label ? "" : "none";
    this.meBtn.querySelector(".nav-me-initial")!.textContent = name ? name.charAt(0) : "?";
    this.meBtn.querySelector(".nav-me-name")!.textContent = label;
  }

  private meMenuDismiss: ((ev: Event) => void) | null = null;

  private closeMeMenu(): void {
    document.querySelector(".me-menu")?.remove();
    if (this.meMenuDismiss) {
      document.removeEventListener("mousedown", this.meMenuDismiss, true);
      document.removeEventListener("keydown", this.meMenuDismiss, true);
      this.meMenuDismiss = null;
    }
    this.meBtn.setAttribute("aria-expanded", "false");
  }

  private toggleMeMenu(): void {
    if (document.querySelector(".me-menu")) { this.closeMeMenu(); return; }
    const conn = this.scope.connection;
    const remote = conn.auth === "keycloak";
    const signedIn = remote && !!(conn.refreshToken && signedInUser(conn));
    const dark = getMode() === "dark";
    const menu = document.createElement("div");
    menu.className = "me-menu";
    menu.setAttribute("role", "menu");
    const item = (icon: string, label: string, action: () => void) => {
      const b = document.createElement("button");
      b.className = "me-menu-item";
      b.setAttribute("role", "menuitem");
      b.innerHTML = mi(icon, 17);
      b.appendChild(Object.assign(document.createElement("span"), { textContent: label }));
      b.addEventListener("click", () => { this.closeMeMenu(); action(); });
      menu.appendChild(b);
    };
    const rule = () => menu.appendChild(Object.assign(document.createElement("div"), { className: "me-menu-rule" }));
    item("settings", "Settings", () => openSettings(() => this.onReload?.()));
    item("new_releases", `Release Notes${this.appVersion ? ` (${this.appVersion})` : ""}`, () => {
      const url = "https://docs.lit.ai/reference/changelog/";
      import("@tauri-apps/plugin-opener").then((m) => m.openUrl(url)).catch(() => window.open(url, "_blank"));
    });
    rule();
    item(dark ? "light_mode" : "dark_mode", dark ? "Light mode" : "Dark mode", () => setMode(dark ? "light" : "dark"));
    if (remote && signedIn) {
      item("exit_to_app", `Sign out of ${conn.name}`, () => {
        void signOutConnection(conn).then(() => window.location.reload());
      });
    } else if (remote) {
      item("login", `Sign in to ${conn.name}`, () => openSettings(() => this.onReload?.()));
    }
    document.body.appendChild(menu);
    // Above the name, left edges aligned, as the web app opens it.
    const r = this.meBtn.getBoundingClientRect();
    menu.style.left = `${Math.max(8, r.left)}px`;
    menu.style.bottom = `${window.innerHeight - r.top + 6}px`;
    this.meBtn.setAttribute("aria-expanded", "true");
    const dismiss = (ev: Event) => {
      const t = ev.target as Node;
      if (ev instanceof KeyboardEvent ? ev.key === "Escape" : !menu.contains(t) && !this.meBtn.contains(t)) {
        this.closeMeMenu();
      }
    };
    this.meMenuDismiss = dismiss;
    document.addEventListener("mousedown", dismiss, true);
    document.addEventListener("keydown", dismiss, true);
  }

  private saveLocalChannels(): void {
    localStorage.setItem(this.scopedKey("lit-desktop-channels"), JSON.stringify(this.localChannels));
  }

  // --- Scroll management ---

  private isNearBottom(): boolean {
    const threshold = 80;
    return this.messagesEl.scrollHeight - this.messagesEl.scrollTop - this.messagesEl.clientHeight < threshold;
  }

  scrollToBottom(): void {
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
    this.lastScrollTop = this.messagesEl.scrollTop;
    this.userIsScrolledUp = false;
    this.updateScrollButton();
  }

  private updateScrollButton(): void {
    if (!this.scrollBtn) return;
    if (this.userIsScrolledUp) {
      this.scrollBtn.classList.add("visible");
    } else {
      this.scrollBtn.classList.remove("visible");
    }
  }

  // --- Jump / history ---

  /** Jump to a message. If it's already loaded, scroll + flash. If it's back in
   *  history, load a window centered on it (seekable timeline), re-render, then
   *  snap to it — same model as the webapp. */
  async jumpToMessage(id?: string): Promise<void> {
    if (!id || !this.currentChannel) return;
    const sel = `[data-message-id="${CSS.escape(id)}"]`;
    let el = this.messagesEl.querySelector(sel) as HTMLElement | null;

    if (!el) {
      try {
        const { messages, hasNewer } = await fetchMessagesAround(this.currentChannel.id, id, 50, this.scope);
        if (messages.length) {
          this.clearMessages();
          if (hasNewer) this.renderHistoryBanner(this.currentChannel);
          for (const msg of messages) {
            this.knownMessageIds.add(msg.id);
            if (msg.metadata?.source === "reaction") continue;
            this.renderMessage({
              role: msg.direction === "in" ? "user" : "assistant",
              content: msg.content,
              id: msg.id,
              from: msg.from,
              timestamp: msg.timestamp,
              file_path: msg.file_path,
              metadata: msg.metadata,
              reactions: msg.reactions,
              pinned: msg.pinned,
            });
          }
          el = this.messagesEl.querySelector(sel);
        }
      } catch {
        /* leave the current view as-is on failure */
      }
    }

    if (el) {
      const target = el;
      // instant, not smooth — the list was fully replaced, so animating is disorienting
      target.scrollIntoView({ behavior: "auto", block: "center" });
      target.classList.add("message-flash");
      setTimeout(() => target.classList.remove("message-flash"), 1600);
    }
  }

  /** Banner shown atop the message list when it's showing history (not the live
   *  tail). Clicking returns to the latest messages. */
  private renderHistoryBanner(channel: Channel): void {
    const banner = document.createElement("div");
    banner.className = "history-banner";
    banner.innerHTML =
      `<span>Viewing history</span>` +
      `<button class="history-latest-btn" type="button">Jump to latest &#8595;</button>`;
    banner.querySelector(".history-latest-btn")!.addEventListener("click", () => this.openChannel(channel));
    this.messagesEl.appendChild(banner);
  }

  // --- Header favorites ---

  private saveHeaderPrefs(): void {
    localStorage.setItem("lit-desktop-header-favs", JSON.stringify([...this.headerFavorites]));
    localStorage.setItem("lit-desktop-header-order", JSON.stringify(this.headerItemOrder));
  }

  private executeItemAction(id: string, msg: RenderableMessage, el: HTMLElement, parsed: ParsedContent): void {
    switch (id) {
      case "timestamp":
        if (msg.timestamp) navigator.clipboard.writeText(msg.timestamp).catch(() => {});
        break;
      case "copy": {
        const textParts = parsed.parts.filter((s) => s.type === "text").map((s) => s.content || "");
        navigator.clipboard.writeText(textParts.join("\n")).catch(() => {});
        break;
      }
      case "path":
        if (msg.file_path) navigator.clipboard.writeText(msg.file_path).catch(() => {});
        break;
      case "pin":
        void this.togglePin(msg, el);
        break;
      case "session": {
        const sid = String((msg.metadata || {}).session_id || "");
        if (sid) navigator.clipboard.writeText(sid).catch(() => {});
        break;
      }
      case "delete":
        if (this.currentChannel && msg.id) this.deleteMessage(this.currentChannel.id, msg.id, el);
        break;
    }
  }

  private renderHeaderFavorites(header: HTMLElement, msg: RenderableMessage, el: HTMLElement, parsed: ParsedContent): void {
    // Remove existing favorites and kebab (keep author + spacer)
    header.querySelectorAll(".header-fav, .kebab-btn").forEach((n) => n.remove());

    const kebabBtn = document.createElement("button");
    kebabBtn.className = "kebab-btn";
    kebabBtn.title = "More";
    kebabBtn.innerHTML = "&#8942;";
    kebabBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.showHeaderMenu(e as MouseEvent, msg, el, parsed);
    });

    for (const itemId of this.headerItemOrder) {
      if (!this.headerFavorites.has(itemId) || !isItemVisible(itemId, msg)) continue;
      const badge = document.createElement("span");
      badge.className = `header-fav fav-${itemId}`;
      badge.innerHTML = getItemBadgeHtml(itemId, msg);
      badge.title = HEADER_ITEM_LABELS[itemId] || itemId;
      badge.addEventListener("click", (e) => {
        e.stopPropagation();
        this.executeItemAction(itemId, msg, el, parsed);
      });
      header.insertBefore(badge, null);
    }

    // A pinned message always shows its pin, favorite or not (webapp parity).
    if (msg.pinned && !this.headerFavorites.has("pin")) {
      const badge = document.createElement("span");
      badge.className = "header-fav fav-pin";
      badge.innerHTML = getItemBadgeHtml("pin", msg);
      badge.title = "Unpin";
      badge.addEventListener("click", (e) => { e.stopPropagation(); void this.togglePin(msg, el); });
      header.appendChild(badge);
    }

    // The kebab is always the outermost control.
    header.appendChild(kebabBtn);
  }

  private async togglePin(msg: RenderableMessage, el: HTMLElement): Promise<void> {
    const ch = this.currentChannel;
    if (!ch || !msg.id) return;
    try {
      if (msg.pinned) await unpinChannelMessage(ch.id, msg.id, this.scope);
      else await pinChannelMessage(ch.id, msg.id, this.scope);
    } catch {
      return;
    }
    msg.pinned = !msg.pinned;
    const data = this.msgDataMap.get(el);
    if (data) data.msg.pinned = msg.pinned;
    const header = el.querySelector(".message-header") as HTMLElement | null;
    if (header && data) this.renderHeaderFavorites(header, data.msg, el, data.parsed);
    this.pinnedCount = Math.max(0, this.pinnedCount + (msg.pinned ? 1 : -1));
    this.renderPinCount();
    window.dispatchEvent(new CustomEvent("lit-pins-changed", { detail: { channelId: ch.id } }));
  }

  /** The Pinned tab unpinned a message: drop its badge here too. */
  noteUnpinned(messageId: string): void {
    const el = this.messagesEl.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`) as HTMLElement | null;
    const data = el ? this.msgDataMap.get(el) : undefined;
    if (el && data) {
      data.msg.pinned = false;
      const header = el.querySelector(".message-header") as HTMLElement | null;
      if (header) this.renderHeaderFavorites(header, data.msg, el, data.parsed);
    }
    this.pinnedCount = Math.max(0, this.pinnedCount - 1);
    this.renderPinCount();
  }

  /** Header chip: "📌 n", shown only when the channel has pins; opens the Pinned tab. */
  private renderPinCount(): void {
    const chip = this.channelActionsEl.querySelector(".pin-count-chip") as HTMLElement | null;
    if (!chip) return;
    chip.hidden = this.pinnedCount <= 0;
    (chip.querySelector(".pin-count") as HTMLElement).textContent = String(this.pinnedCount);
    chip.title = `${this.pinnedCount} pinned message${this.pinnedCount === 1 ? "" : "s"}`;
  }

  private async refreshPinCount(): Promise<void> {
    const ch = this.currentChannel;
    if (!ch) return;
    try {
      const pins = await fetchChannelPins(ch.id, this.scope);
      if (this.currentChannel?.id !== ch.id) return;
      this.pinnedCount = pins.length;
    } catch {
      this.pinnedCount = 0;
    }
    this.renderPinCount();
  }

  /** The persisted copy of a message this panel just streamed: the bubble
   *  keeps its rendering and takes the server id, so it gets the header
   *  toolbar (kebab outermost), reactions and pin without a reload. Before
   *  this the streamed bubble had none of those until the channel reopened
   *  (Ben, 2026-11-01: "kebab… incorrect in desktop app"). */
  private adoptStreamedMessage(raw: { id: string; content: string; from?: string; timestamp?: string;
    file_path?: string; metadata?: Record<string, unknown>; reactions?: Reaction[]; pinned?: boolean }): void {
    const el = this.lastStreamedEl;
    if (!el || !el.isConnected || el.dataset.messageId) return;
    this.lastStreamedEl = null;
    el.dataset.messageId = raw.id;
    this.reactionsByMessage.set(raw.id, raw.reactions || []);
    const msg: RenderableMessage = {
      role: "assistant", content: raw.content, id: raw.id, from: raw.from, timestamp: raw.timestamp,
      file_path: raw.file_path, metadata: raw.metadata, reactions: raw.reactions, pinned: raw.pinned,
    };
    const parsed = parseMessageContent(raw.content);
    const header = el.querySelector(".message-header") as HTMLElement | null;
    if (header) {
      header.querySelector(".message-time")?.remove();
      if (!header.querySelector(".header-spacer")) {
        const spacer = document.createElement("span");
        spacer.className = "header-spacer";
        header.appendChild(spacer);
      }
      this.msgDataMap.set(el, { msg, parsed });
      this.renderHeaderFavorites(header, msg, el, parsed);
    }
    this.renderReactionsRow(el, raw.id);
  }

  private refreshAllHeaders(): void {
    this.messagesEl.querySelectorAll(".message").forEach((msgEl) => {
      const data = this.msgDataMap.get(msgEl as HTMLElement);
      if (!data) return;
      const header = msgEl.querySelector(".message-header") as HTMLElement;
      if (header) this.renderHeaderFavorites(header, data.msg, msgEl as HTMLElement, data.parsed);
    });
  }

  private showHeaderMenu(event: MouseEvent, msg: RenderableMessage, msgEl: HTMLElement, parsed: ParsedContent): void {
    closeContextMenu();
    const menu = document.createElement("div");
    menu.className = "context-menu header-menu";

    for (let i = 0; i < this.headerItemOrder.length; i++) {
      const itemId = this.headerItemOrder[i];
      if (!isItemVisible(itemId, msg)) continue;

      const row = document.createElement("div");
      row.className = "context-menu-item header-menu-item";
      if (itemId === "delete") row.classList.add("danger");

      const label = document.createElement("span");
      label.className = "hmi-label";
      const iconHtml = HEADER_ITEM_ICONS[itemId] || "";
      label.innerHTML = `${iconHtml} ${escapeHtml(getItemMenuLabel(itemId, msg))}`;
      row.appendChild(label);

      const controls = document.createElement("span");
      controls.className = "hmi-controls";

      // Reorder up
      const upBtn = document.createElement("span");
      upBtn.className = `reorder-arrow${i === 0 ? " disabled" : ""}`;
      upBtn.textContent = "▲";
      upBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = this.headerItemOrder.indexOf(itemId);
        if (idx > 0) {
          [this.headerItemOrder[idx], this.headerItemOrder[idx - 1]] = [this.headerItemOrder[idx - 1], this.headerItemOrder[idx]];
          this.saveHeaderPrefs();
          this.refreshAllHeaders();
          this.showHeaderMenu(event, msg, msgEl, parsed);
        }
      });
      controls.appendChild(upBtn);

      // Reorder down
      const downBtn = document.createElement("span");
      downBtn.className = `reorder-arrow${i === this.headerItemOrder.length - 1 ? " disabled" : ""}`;
      downBtn.textContent = "▼";
      downBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = this.headerItemOrder.indexOf(itemId);
        if (idx < this.headerItemOrder.length - 1) {
          [this.headerItemOrder[idx], this.headerItemOrder[idx + 1]] = [this.headerItemOrder[idx + 1], this.headerItemOrder[idx]];
          this.saveHeaderPrefs();
          this.refreshAllHeaders();
          this.showHeaderMenu(event, msg, msgEl, parsed);
        }
      });
      controls.appendChild(downBtn);

      // Star toggle
      const star = document.createElement("span");
      star.className = "fav-star";
      star.textContent = this.headerFavorites.has(itemId) ? "★" : "☆";
      star.addEventListener("click", (e) => {
        e.stopPropagation();
        if (this.headerFavorites.has(itemId)) {
          this.headerFavorites.delete(itemId);
        } else {
          this.headerFavorites.add(itemId);
        }
        this.saveHeaderPrefs();
        this.refreshAllHeaders();
        this.showHeaderMenu(event, msg, msgEl, parsed);
      });
      controls.appendChild(star);

      row.appendChild(controls);

      // Click the row to execute the action
      row.addEventListener("click", () => {
        closeContextMenu();
        this.executeItemAction(itemId, msg, msgEl, parsed);
      });

      menu.appendChild(row);
    }

    document.body.appendChild(menu);
    const menuWidth = 280;
    const x = Math.min(event.clientX, window.innerWidth - menuWidth);
    const y = Math.min(event.clientY, window.innerHeight - this.headerItemOrder.length * 36 - 8);
    menu.style.left = x + "px";
    menu.style.top = y + "px";

    setTimeout(() => {
      document.addEventListener("click", closeContextMenu, { once: true });
    }, 0);
  }

  // --- Message rendering ---

  renderMessage(msg: RenderableMessage): HTMLElement | null {
    if (!this.root) return null; // not mounted (never the case in practice)
    // Dialog answers render inside the question card (selected state), not as
    // bubbles. Single interception covers history load and both WS paths.
    if ((msg.metadata as any)?.source === "dialog-answer") {
      this.applyDialogAnswer(msg.content);
      return null;
    }
    const parsed = parseMessageContent(msg.content);
    if (!hasVisibleContent(parsed)) return null;

    const el = document.createElement("div");
    el.className = `message ${msg.role}`;
    if (msg.id) {
      el.dataset.messageId = msg.id;
      this.reactionsByMessage.set(msg.id, msg.reactions || []);
    }

    // Header
    const header = document.createElement("div");
    header.className = "message-header";
    // A reply is signed with the assistant's name, not its id.
    const who = msg.role === "user" ? "You"
      : this.agentDisplayName(msg.from);

    const authorSpan = document.createElement("span");
    authorSpan.className = "message-author";
    authorSpan.textContent = who;
    header.appendChild(authorSpan);

    const spacer = document.createElement("span");
    spacer.className = "header-spacer";
    header.appendChild(spacer);

    // Render promoted favorites + kebab, and store data for live refresh
    if (msg.role !== "system" && msg.id) {
      this.msgDataMap.set(el, { msg, parsed });
      this.renderHeaderFavorites(header, msg, el, parsed);
    }

    el.appendChild(header);

    // Content parts
    renderContentParts(el, parsed.parts, msg.role, this.scope.connection.url);

    // Knowledge graph links
    if (parsed.links.length > 0) el.appendChild(renderLinksRow(parsed.links));

    if (msg.id) this.renderReactionsRow(el, msg.id);

    this.messagesEl.appendChild(el);
    this.observeForPin(el);
    // Keep the auth card pinned below the newest message (like streamingEl).
    if (this.authBannerEl) this.messagesEl.appendChild(this.authBannerEl);

    if (!this.userIsScrolledUp) {
      this.scrollToBottom();
    } else {
      this.updateScrollButton();
    }

    return el;
  }

  // --- Reactions (webapp chat-screen parity; events over /ws/telemetry) ---

  /** Build (or rebuild) a message's reaction pills + add button. */
  private renderReactionsRow(messageEl: HTMLElement, messageId: string): void {
    messageEl.querySelector(".reactions-row")?.remove();
    const reactions = this.reactionsByMessage.get(messageId) || [];

    const row = document.createElement("div");
    row.className = "reactions-row";

    const groups = new Map<string, { count: number; mine: boolean; reactors: string[] }>();
    for (const r of reactions) {
      const g = groups.get(r.emoji) || { count: 0, mine: false, reactors: [] };
      g.count++;
      g.reactors.push(r.reactor);
      if (r.reactor === "user") g.mine = true;
      groups.set(r.emoji, g);
    }

    for (const [emoji, g] of groups) {
      const pill = document.createElement("button");
      pill.className = "reaction-pill" + (g.mine ? " mine" : "");
      pill.innerHTML = `<span>${emoji}</span>${g.count > 1 ? `<span class="reaction-count">${g.count}</span>` : ""}`;
      const meaning = REACTION_TOOLTIPS[emoji] ? ` — ${REACTION_TOOLTIPS[emoji]}` : "";
      pill.title = `${g.reactors.join(", ")}${meaning}`;
      pill.addEventListener("click", () => void this.toggleReaction(messageId, emoji));
      row.appendChild(pill);
    }

    const add = document.createElement("button");
    add.className = "add-reaction-btn";
    add.textContent = "☺+";
    add.title = "Add reaction";
    add.addEventListener("click", (e) => {
      e.stopPropagation();
      this.showReactionPicker(e, messageId);
    });
    row.appendChild(add);

    // Empty rows stay in the DOM (hidden add button appears on message hover)
    // so an incoming reaction has a row to land in without a re-render.
    messageEl.appendChild(row);
  }

  private showReactionPicker(event: MouseEvent, messageId: string): void {
    closeContextMenu();
    const menu = document.createElement("div");
    menu.className = "context-menu reaction-picker-menu";
    const mine = new Set(
      (this.reactionsByMessage.get(messageId) || [])
        .filter((r) => r.reactor === "user")
        .map((r) => r.emoji),
    );
    for (const emoji of REACTION_EMOJIS) {
      const btn = document.createElement("button");
      btn.className = "picker-emoji" + (mine.has(emoji) ? " selected" : "");
      btn.textContent = emoji;
      btn.title = REACTION_TOOLTIPS[emoji] || "";
      btn.addEventListener("click", () => {
        closeContextMenu();
        void this.toggleReaction(messageId, emoji);
      });
      menu.appendChild(btn);
    }
    document.body.appendChild(menu);
    positionMenuNear(menu, event);
    setTimeout(() => document.addEventListener("click", closeContextMenu, { once: true }), 0);
  }

  private async toggleReaction(messageId: string, emoji: string): Promise<void> {
    if (!this.currentChannel) return;
    const previous = this.reactionsByMessage.get(messageId) || [];
    // Optimistic toggle; server response reconciles, error rolls back.
    const idx = previous.findIndex((r) => r.emoji === emoji && r.reactor === "user");
    const optimistic = idx >= 0
      ? previous.filter((_, i) => i !== idx)
      : [...previous, { emoji, reactor: "user", timestamp: new Date().toISOString() }];
    this.updateMessageReactions(messageId, optimistic);
    try {
      const updated = await toggleChannelReaction(this.currentChannel.id, messageId, emoji, this.scope);
      this.updateMessageReactions(messageId, updated);
    } catch {
      this.updateMessageReactions(messageId, previous);
    }
  }

  private updateMessageReactions(messageId: string, reactions: Reaction[]): void {
    this.reactionsByMessage.set(messageId, reactions);
    const el = this.messagesEl.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`) as HTMLElement | null;
    if (el) this.renderReactionsRow(el, messageId);
  }

  /** Reaction events arrive on the telemetry socket, not the channel WS —
   *  same split as the webapp. One socket per panel, lazy reconnect. */
  private async connectTelemetry(): Promise<void> {
    this.telemetryWs?.close();
    try {
      const ws = await createTelemetryWebSocket(this.scope);
      if (this.disposed) { ws.close(); return; }
      this.telemetryWs = ws;
    } catch {
      return;
    }
    this.telemetryWs.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data as string);
        if (data.type !== "telemetry_batch" || !Array.isArray(data.events)) return;
        for (const evt of data.events) {
          if (evt.type === "reaction" && evt.channel_id === this.currentChannel?.id && evt.message_id) {
            this.updateMessageReactions(evt.message_id, evt.reactions || []);
          }
          // Pause or Resume, pressed here, in another window or in the web app.
          if (evt.event === "agent_pause" && typeof evt.agent_id === "string") {
            const was = this.agentThrottles[evt.agent_id];
            if (evt.paused === true && was && was !== "disabled") {
              this.agentThrottles[evt.agent_id] = "stopped";
              this.renderAgentTabs();
            } else if (evt.paused !== true && was === "stopped") {
              const agent = this.agents.find((a) => a.id === evt.agent_id);
              if (agent) void this.loadAgentThrottle(agent).then(() => this.renderAgentTabs());
            }
          }
        }
      } catch { /* non-JSON frame */ }
    };
    this.telemetryWs.onclose = () => {
      this.telemetryWs = null;
      if (!this.disposed) {
        setTimeout(() => {
          if (!this.disposed && !this.telemetryWs) this.connectTelemetry();
        }, 5000);
      }
    };
    this.telemetryWs.onerror = () => {};
  }

  /** Mark the question card a persisted dialog answer belongs to: the nearest
   *  preceding card (scanning back) that actually has the label as an option.
   *  Records into cardAnswers so later re-renders keep the selection. */
  private applyDialogAnswer(content: string): void {
    const label = (content || "").replace(/<context>[\s\S]*?<\/context>\s*/, "").trim();
    if (!label) return;
    const cards = this.messagesEl.querySelectorAll(".ask-card");
    for (let i = cards.length - 1; i >= 0; i--) {
      const card = cards[i];
      const btn = Array.from(card.querySelectorAll<HTMLElement>(".ask-option-btn"))
        .find((b) => b.dataset.answer === label);
      if (!btn) continue;
      card.classList.add("answered");
      btn.classList.add("chosen");
      const qText = btn.closest(".ask-question")?.querySelector(".ask-question-text")?.textContent || "";
      if (qText) cardAnswers.set(qText, label);
      return;
    }
  }

  clearMessages(): void {
    if (!this.root) return; // not mounted (never the case in practice)
    this.messagesEl.innerHTML = "";
    this.inputArea.style.display = "";   // the welcome hides it (renderOnboarding)
    this.knownMessageIds.clear();
    this.reactionsByMessage.clear();
    this.userIsScrolledUp = false;
    cardAnswers.clear();
    this.updateScrollButton();
  }

  /** A remote workspace with no agents: the credential/agent setup lives on
   *  that server, not in this app's Settings. */
  private renderEmptyRemote(): void {
    this.clearMessages();
    const wrap = document.createElement("div");
    wrap.className = "message system";
    const content = document.createElement("div");
    content.className = "message-content";
    content.innerHTML =
      `<p><strong>No agents in ${escapeHtml(this.scope.team)} on ${escapeHtml(this.scope.connection.name)} yet.</strong></p>` +
      "<p>Agents for a workspace are set up on that server (Settings → Agents there). Open another workspace from the + menu.</p>";
    wrap.appendChild(content);
    this.messagesEl.appendChild(wrap);
  }

  /** No agent on this computer yet: the welcome (connect an AI, get an assistant). */
  private renderOnboarding(): void {
    this.clearMessages();
    const wrap = document.createElement("div");
    wrap.className = "first-run-host";
    this.messagesEl.appendChild(wrap);
    // Nothing can answer yet: no composer to type into until an assistant exists.
    this.inputArea.style.display = "none";
    mountFirstRun(wrap, this.scope, () => this.onReload?.());
  }

  // --- Addressee ("To:") control ---

  private getPresenceClass(agent: Agent): string {
    const throttle = this.agentThrottles[agent.id];
    if (throttle === "disabled") return "offline";
    if (throttle === "stopped") return "stopped";
    if (agent.status === "busy") return "busy";
    return "idle";
  }

  /**
   * The agent tab strip is retired (2026-09-10): the addressee is now the
   * "To:" pill at the head of the composer row, rendered by renderAgentInfo.
   * Kept as an alias so the existing call sites re-render the row unchanged.
   */
  private pausedBannerEl: HTMLDivElement | null = null;

  /** The assistant this chat talks to is paused: say so above the composer, with the
   *  way out, as the web app does. A paused assistant otherwise only looks silent. */
  private renderPausedBanner(): void {
    const agent = this.currentAgent;
    const paused = !!agent && this.agentThrottles[agent.id] === "stopped";
    const name = agent ? agent.name || agent.id : "";
    this.messageInput.placeholder = paused
      ? `${name} is paused. Your message will wait until you resume it.`
      : "Type your message here...";
    if (!paused || !agent) {
      this.pausedBannerEl?.remove();
      this.pausedBannerEl = null;
      return;
    }
    if (!this.pausedBannerEl) {
      const el = document.createElement("div");
      el.className = "auth-banner warn paused-banner";
      el.dataset.testid = "agent-paused-banner";
      el.innerHTML = `<span class="auth-banner-text"></span><button class="auth-banner-btn" data-testid="agent-resume">Resume</button>`;
      this.inputArea.parentElement?.insertBefore(el, this.inputArea);
      this.pausedBannerEl = el;
    }
    this.pausedBannerEl.querySelector(".auth-banner-text")!.textContent =
      `${name} is paused. Messages you send will wait until you resume it.`;
    (this.pausedBannerEl.querySelector(".auth-banner-btn") as HTMLButtonElement).onclick =
      () => void this.applyThrottle(agent, "enabled");
  }

  private renderAgentTabs(): void {
    this.renderPausedBanner();
    this.renderAgentInfo();
  }

  /** Agents offered in this place: hidden ones stay out, the active one always shows. */
  private visibleAgents(): Agent[] {
    return this.agents.filter((a) => !this.hiddenAgents.has(a.id) || this.currentAgent?.id === a.id);
  }

  private renderToControl(agent: Agent): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.className = "to-pill";
    btn.title = "Addressee";
    btn.innerHTML =
      `<span class="to-label">To:</span>` +
      `<span class="status-indicator ${this.getPresenceClass(agent)}"></span>` +
      `<span class="to-name">${escapeHtml(agent.name)}</span>` +
      `<svg class="model-chevron" viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M7 10l5 5 5-5z"></path></svg>`;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.showAddresseeMenu(e);
    });
    return btn;
  }

  private showAddresseeMenu(event: MouseEvent): void {
    closeContextMenu();
    const menu = document.createElement("div");
    menu.className = "context-menu to-menu";

    for (const agent of this.visibleAgents()) {
      const row = document.createElement("div");
      row.className = "context-menu-item to-menu-row";
      const isCurrent = this.currentAgent?.id === agent.id;
      if (isCurrent) row.classList.add("active");
      row.innerHTML =
        `<span class="status-indicator ${this.getPresenceClass(agent)}"></span>` +
        `<span class="to-menu-name">${escapeHtml(agent.name)}</span>` +
        (isCurrent ? `<span class="menu-check">✓</span>` : "");
      row.addEventListener("click", (e) => {
        e.stopPropagation();
        closeContextMenu();
        this.selectAgent(agent);
      });
      menu.appendChild(row);
    }

    const divider = () => {
      const sep = document.createElement("div");
      sep.className = "context-menu-divider";
      menu.appendChild(sep);
    };
    const item = (label: string, action: () => void) => {
      const row = document.createElement("div");
      row.className = "context-menu-item to-menu-action";
      row.textContent = label;
      row.addEventListener("click", (e) => {
        e.stopPropagation();
        closeContextMenu();
        action();
      });
      menu.appendChild(row);
    };

    divider();
    // Star-to-hide state is kept (webapp parity); the ☆ menu is gone, so the
    // way back is a single "show them all" action.
    if (this.hiddenAgents.size > 0) {
      item("Show hidden agents", () => {
        this.hiddenAgents.clear();
        this.saveAgentVisibility();
        this.renderAgentInfo();
      });
      divider();
    }
    item("New agent…", () => openSettings(() => this.onReload?.(), { tab: "agents", agentId: "new" }));

    document.body.appendChild(menu);
    positionMenuNear(menu, event);
    setTimeout(() => document.addEventListener("click", closeContextMenu, { once: true }), 0);
  }

  // --- Agent visibility (star-to-hide, per place — webapp parity) ---

  private agentVisKey(): string {
    return `lit-agent-vis-${this.scope.connection.id}-${this.scope.team}`;
  }

  private loadAgentVisibility(): void {
    try {
      const raw = localStorage.getItem(this.agentVisKey());
      this.hiddenAgents = new Set(raw ? (JSON.parse(raw) as string[]) : []);
    } catch {
      this.hiddenAgents = new Set();
    }
  }

  private saveAgentVisibility(): void {
    localStorage.setItem(this.agentVisKey(), JSON.stringify([...this.hiddenAgents]));
  }

  private renderAgentInfo(): void {
    if (!this.currentAgent) {
      this.agentInfoEl.innerHTML = "";
      return;
    }

    const agent = this.currentAgent;
    const throttle = this.agentThrottles[agent.id] || "disabled";
    const models = this.backendModels[agent.backend] || [];
    const usage = this.usageReports[agent.id];

    this.agentInfoEl.innerHTML = "";
    this.terminalToggleBtn = null;

    // Composer controls row (2026-09-10), left to right:
    //   To: ● agent ▾ · model ▾ · usage bars (flex) · caps chips | >_ · ⚙
    // The addressee pill replaces the old agent tab strip.
    this.agentInfoEl.appendChild(this.renderToControl(agent));

    // Model selector button (flat text + chevron, opens dropdown)
    // In a channel, a per-channel override (if set) takes effect instead of the agent default.
    const effectiveModel = (this.currentChannel && this.channelModelOverride) || agent.model;
    const modelBtn = document.createElement("button");
    modelBtn.className = "agent-model-btn";
    const displayName = this.getModelDisplayName(effectiveModel);
    const effortHtml = agent.effort ? `<span class="effort-badge">${escapeHtml(agent.effort)}</span>` : "";
    modelBtn.innerHTML = `<span class="model-label">${escapeHtml(displayName)}</span>${effortHtml}<svg class="model-chevron" viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M7 10l5 5 5-5z"/></svg>`;
    if (models.length > 1 || this.poolGroups.length > 0 || agent.backend === "claude-cli") {
      modelBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.showModelMenu(e, agent, models, effectiveModel);
      });
    } else {
      modelBtn.style.cursor = "default";
    }
    this.agentInfoEl.appendChild(modelBtn);

    // Usage bars. Session + Weekly are plan-wide; a model-scoped weekly limit
    // ("Fable", "Opus", "Sonnet") shows only when the selected model is that model.
    if (usage?.available && usage.quotas.length > 0) {
      const modelLc = String(effectiveModel || "").toLowerCase();
      const claudeBackend = String(agent.backend || "claude-cli").startsWith("claude");
      const relevantQuotas = usage.quotas.filter((q) => {
        if (!claudeBackend) return true;
        const n = q.name.toLowerCase();
        return n === "session" || n === "weekly" || modelLc.includes(n);
      });
      if (relevantQuotas.length > 0) {
        const tooltipLines = relevantQuotas.map((q) => `${q.name}: ${Math.round(q.used * 100)}%`).join("\n");
        const barsDiv = document.createElement("div");
        barsDiv.className = "usage-bars-inline";
        barsDiv.title = tooltipLines;
        for (const quota of relevantQuotas) {
          const pct = Math.round(quota.used * 100);
          const usageClass = pct > 80 ? "usage-critical" : pct > 50 ? "usage-warning" : "usage-normal";
          barsDiv.innerHTML += `<div class="usage-bar-strip"><div class="usage-bar-fill ${usageClass}" style="width: ${pct}%"></div></div>`;
        }
        this.agentInfoEl.appendChild(barsDiv);
      }
    }

    // Capability chips (skills/tools counts) were removed from the composer on
    // 2026-09-10: jargon to a casual user; the list lives in agent settings.

    // Power trio, behind a thin rule: live terminal + the agent menu (settings,
    // heartbeat modes, restart session). Both used to live elsewhere — the
    // terminal in the channel header, the heartbeat menu on a tab right-click.
    const divider = document.createElement("div");
    divider.className = "power-divider";
    this.agentInfoEl.appendChild(divider);

    const termBtn = document.createElement("button");
    termBtn.className = "agent-ctrl-btn power-btn terminal-toggle-btn";
    termBtn.addEventListener("click", () => this.onToggleTerminal?.());
    this.agentInfoEl.appendChild(termBtn);
    this.terminalToggleBtn = termBtn;
    this.paintTerminalButton();

    const settingsBtn = document.createElement("button");
    settingsBtn.className = "agent-ctrl-btn power-btn settings-btn";
    settingsBtn.title = "Agent menu";
    settingsBtn.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>`;
    settingsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.showAgentMenu(e, agent, throttle);
    });
    this.agentInfoEl.appendChild(settingsBtn);
  }


  /**
   * The gear menu: agent settings, the runtime heartbeat modes (formerly the
   * tab right-click "throttle" menu), and Restart Session.
   */
  private showAgentMenu(event: MouseEvent, agent: Agent, current: ThrottleState): void {
    closeContextMenu();
    const menu = document.createElement("div");
    menu.className = "context-menu throttle-menu agent-menu";

    const divider = () => {
      const sep = document.createElement("div");
      sep.className = "context-menu-divider";
      menu.appendChild(sep);
    };

    const settings = document.createElement("div");
    settings.className = "context-menu-item";
    settings.textContent = "Agent settings…";
    settings.addEventListener("click", (e) => {
      e.stopPropagation();
      closeContextMenu();
      openSettings(() => this.onReload?.(), { tab: "agents", agentId: agent.id });
    });
    menu.appendChild(settings);
    divider();

    const states: ThrottleState[] = ["disabled", "enabled", "safe", "stopped"];
    for (const state of states) {
      const row = document.createElement("div");
      row.className = "context-menu-item throttle-menu-item";
      if (state === current) row.classList.add("active");
      row.innerHTML = `<span class="throttle-menu-icon" style="color:${THROTTLE_COLOR[state]}">${THROTTLE_SVG[state]}</span><span>${THROTTLE_LABEL[state]}</span>` +
        (state === current ? `<span class="menu-check">✓</span>` : "");
      row.addEventListener("click", (e) => {
        e.stopPropagation();
        closeContextMenu();
        this.applyThrottle(agent, state);
      });
      menu.appendChild(row);
    }

    // "Restart Session" acts on the current channel's live CLI session (the
    // one this agent answers in).
    divider();
    const restart = document.createElement("div");
    restart.className = "context-menu-item";
    restart.textContent = "Restart Session";
    restart.addEventListener("click", (e) => {
      e.stopPropagation();
      closeContextMenu();
      void this.restartCurrentSession();
    });
    menu.appendChild(restart);

    document.body.appendChild(menu);
    positionMenuNear(menu, event);
    setTimeout(() => document.addEventListener("click", closeContextMenu, { once: true }), 0);
  }

  /**
   * "Restart Session" (2026-09-10): end the current channel's live CLI session
   * so the next message spawns a fresh Claude Code and the conversation
   * continues from its resume id. The server refuses (409) mid-reply; we check
   * our own stream state first so the common case never round-trips. The
   * server writes a system note into the channel — normal message delivery
   * renders it, nothing to do here.
   */
  private async restartCurrentSession(): Promise<void> {
    const ch = this.currentChannel;
    if (!ch) return;
    if (this.streamingChannels.has(ch.id) || this.activeStreamId) {
      this.showToast("Wait for the reply, then restart", "warn");
      return;
    }
    // No confirmation: the action destroys nothing (resume id is stashed), and
    // the channel shows a system line saying what happened (Ben, 2026-09-10).
    try {
      const r = await restartChannelSession(ch.id, this.scope);
      if (r.status === "restarted") {
        this.showToast("Session restarted — it resumes on your next message");
      } else {
        this.showToast(r.detail || "No live session to restart", "warn");
      }
    } catch (err: any) {
      this.showToast(err?.message || "Restart failed", "warn");
    }
  }

  /** Transient notice in the channel header (same slot as the reconnect pill). */
  private showToast(text: string, kind: "info" | "warn" = "info"): void {
    this.root?.querySelector(".chat-toast")?.remove();
    const t = document.createElement("div");
    t.className = `chat-toast${kind === "warn" ? " warn" : ""}`;
    t.textContent = text;
    this.contentHeader.appendChild(t);
    setTimeout(() => t.remove(), kind === "warn" ? 8000 : 5000);
  }

  private showModelMenu(event: MouseEvent, agent: Agent, models: BackendModel[], effectiveModel: string): void {
    closeContextMenu();
    const menu = document.createElement("div");
    menu.className = "context-menu model-menu";

    // Model section — the POOL grammar (credentials unlock models): provider
    // groups of "Model · credential" tuples, same as the webapp pickers. In a
    // channel every provider is offered (override routes cross-provider);
    // outside a channel only the agent's own provider (a default never crosses
    // backends). Falls back to the bare own-backend list if the pool is empty.
    const inChannel = !!this.currentChannel;
    const knownBackends = new Set(Object.keys(this.backendModels));
    const activeEntry = findActiveEntry(this.poolGroups, effectiveModel,
      agent.backend, agent.credentials_id || null, knownBackends);
    const visibleGroups = this.poolGroups
      .map((g) => ({
        provider: g.provider,
        models: g.models.filter((m) => inChannel || backendsEquivalent(m.backend, agent.backend)),
      }))
      .filter((g) => g.models.length > 0);

    if (visibleGroups.length > 0) {
      attachPoolMenuContent(menu, visibleGroups, activeEntry?.key ?? null, (m) => {
        closeContextMenu();
        // Own backend keeps plain-model override semantics; cross-provider
        // picks store the "backend:model" wire format.
        const value = backendsEquivalent(m.backend, agent.backend) ? m.model : m.overrideValue;
        this.changeModel(agent, value);
      });
    } else if (models.length > 1) {
      const label = document.createElement("div");
      label.className = "context-menu-item info menu-section-label";
      label.textContent = "Model";
      menu.appendChild(label);

      for (const m of models) {
        const row = document.createElement("div");
        row.className = "context-menu-item model-menu-item";
        if (m.name === effectiveModel) row.classList.add("active");
        row.innerHTML = `<span>${escapeHtml(m.display_name)}</span>${m.name === effectiveModel ? '<svg class="check-icon" viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>' : ""}`;
        row.addEventListener("click", (e) => {
          e.stopPropagation();
          closeContextMenu();
          this.changeModel(agent, m.name);
        });
        menu.appendChild(row);
      }
    }

    // Effort section (only for claude-cli)
    if (agent.backend === "claude-cli") {
      const sep = document.createElement("div");
      sep.className = "context-menu-divider";
      menu.appendChild(sep);

      const label = document.createElement("div");
      label.className = "context-menu-item info menu-section-label";
      label.textContent = "Effort";
      menu.appendChild(label);

      for (const e of EFFORT_LEVELS) {
        const row = document.createElement("div");
        row.className = "context-menu-item model-menu-item";
        if ((agent.effort || "") === e.value) row.classList.add("active");
        row.innerHTML = `<span>${escapeHtml(e.label)}</span>${(agent.effort || "") === e.value ? '<svg class="check-icon" viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>' : ""}`;
        row.addEventListener("click", (ev) => {
          ev.stopPropagation();
          closeContextMenu();
          this.changeEffort(agent, e.value);
        });
        menu.appendChild(row);
      }
    }

    document.body.appendChild(menu);
    positionMenuNear(menu, event);
    setTimeout(() => document.addEventListener("click", closeContextMenu, { once: true }), 0);
  }

  private async changeEffort(agent: Agent, effort: string): Promise<void> {
    try {
      await updateAgent(agent.id, { effort: effort || null } as Partial<Agent>, this.scope);
      agent.effort = effort || null;
      this.renderAgentInfo();
    } catch (err) {
      console.error("Failed to change effort:", err);
    }
  }

  private getModelDisplayName(model: string): string {
    if (!model) return "?";
    // Pool tuple first: the trigger reads "Model · credential" when the value
    // matches a pool entry (checked against the current agent's credential).
    const agent = this.currentAgent;
    if (agent && this.poolGroups.length) {
      const e = findActiveEntry(this.poolGroups, model, agent.backend,
        agent.credentials_id || null, new Set(Object.keys(this.backendModels)));
      if (e) return tupleLabel(e);
    }
    // "backend:model" override values — prefix only counts when it names a
    // known backend (ollama model names contain colons: "qwen3.5:9b").
    const idx = model.indexOf(":");
    if (idx > 0 && this.backendModels[model.slice(0, idx)]) {
      const rest = model.slice(idx + 1);
      const found = (this.backendModels[model.slice(0, idx)] || []).find((m) => m.name === rest);
      if (found) return found.display_name;
    }
    for (const models of Object.values(this.backendModels)) {
      const found = models.find((m) => m.name === model);
      if (found) return found.display_name;
    }
    return model;
  }

  private async applyThrottle(agent: Agent, state: ThrottleState): Promise<void> {
    const prev = this.agentThrottles[agent.id] || "disabled";
    try {
      // Tear down previous state
      if (prev === "stopped") await clearInterrupt(agent.id, this.scope);
      if (prev === "safe") await setSafeMode(agent.id, false, this.scope);

      // Enable/disable transitions
      const wasEnabled = prev !== "disabled";
      const willEnable = state !== "disabled";
      if (!wasEnabled && willEnable) {
        await setHeartbeatEnabled(agent.id, true, this.scope);
        agent.heartbeat_enabled = true;
      } else if (wasEnabled && !willEnable) {
        await setHeartbeatEnabled(agent.id, false, this.scope);
        agent.heartbeat_enabled = false;
      }

      // Set up new state
      if (state === "safe") await setSafeMode(agent.id, true, this.scope);
      if (state === "stopped") await setInterrupt(agent.id, "User paused from desktop app", this.scope);

      this.agentThrottles[agent.id] = state;
    } catch (err) {
      console.error("Failed to set throttle:", err);
    }
    this.renderAgentTabs();
    this.renderAgentInfo();
  }

  private async changeModel(agent: Agent, model: string): Promise<void> {
    // In a channel: set a per-(channel, agent) override (persists for THIS channel only).
    // Picking the agent's default clears the override. Outside a channel: change the
    // agent's default model (all channels without an override follow it).
    try {
      if (this.currentChannel) {
        const clearing = model === agent.model;
        await setChannelModelOverride(this.currentChannel.id, agent.id, clearing ? "" : model, this.scope);
        this.channelModelOverride = clearing ? null : model;
      } else {
        await updateAgent(agent.id, { model }, this.scope);
        agent.model = model;
      }
      this.renderAgentInfo();
    } catch (err) {
      console.error("Failed to change model:", err);
    }
  }

  /** The name a reply is signed with. A channel's own assistant on a team server is
   *  filed as "<assistant>:<channel>" (claude:big-think); the web app shows "claude". */
  private agentDisplayName(from?: string | null): string {
    if (!from) return this.currentAgent?.name || "Agent";
    const exact = this.agents.find((a) => a.id === from);
    if (exact) return exact.name;
    const base = from.split(":")[0];
    return this.agents.find((a) => a.id === base)?.name || base;
  }

  /** Empty-channel onboarding card. Adapts to what's actually wired up so a
   *  fresh install tells the user the one thing they need next, instead of a
   *  bare "type something" against an unknown void. */
  private async renderWelcome(): Promise<void> {
    const agent = this.currentAgent;
    const card = document.createElement("div");
    card.className = "welcome-card";

    let authState: string | null = null;
    if (agent) {
      try {
        // Probe with the agent's bound credential — without credentials_id the
        // backend checks the legacy CLI login location and reports a freshly
        // connected wizard credential as signed out.
        const full = await getAgent(agent.id, this.scope);
        const st = await fetchBackendStatus(agent.backend, full?.credentials_id ?? undefined, this.scope);
        authState = st.auth_status;
      } catch {
        authState = null;
      }
    }

    const server = this.scope.connection.id === "local"
      ? "this machine"
      : this.scope.connection.name;
    const title = `<div class="welcome-title">Welcome to ${escapeHtml(brand.displayName)}</div>`;

    if (agent && authState === "authenticated") {
      card.innerHTML =
        title +
        `<p><strong>${escapeHtml(agent.name)}</strong> is on duty in this channel — ` +
        `${escapeHtml(agent.model)} on ${escapeHtml(server)}, signed in and ready. ` +
        `It can run commands, read and edit files, and work alongside you here.</p>` +
        `<p>Type below to say hello.</p>`;
    } else if (agent && this.scope.connection.id !== "local" && authState !== "token_expired") {
      // On a team server the AI sign-in is the server's business (a shared team
      // key answers "not signed in" for the member's own name), and Settings on
      // this computer is not where it would be fixed. Say what is true.
      card.innerHTML =
        title +
        `<p><strong>${escapeHtml(agent.name)}</strong> is in this channel, running ` +
        `${escapeHtml(agent.model)} on ${escapeHtml(server)}.</p>` +
        `<p>Type below to say hello.</p>`;
    } else if (agent) {
      const why =
        authState === "token_expired" ? "its AI sign-in has expired" :
        authState === "not_installed" ? "no AI backend is installed yet" :
        "no AI is signed in yet";
      card.innerHTML =
        title +
        `<p><strong>${escapeHtml(agent.name)}</strong> is bound to this channel, but ${why}.</p>` +
        `<p>Open Settings and add a credential under <em>Credentials</em>, then come back and say hello.</p>`;
      const btn = document.createElement("button");
      btn.className = "welcome-settings-btn";
      btn.textContent = "Open Settings";
      btn.addEventListener("click", () => openSettings(() => this.onReload?.()));
      card.appendChild(btn);
    } else {
      card.innerHTML =
        title +
        `<p>This channel has no agent yet. Open Settings to create one and connect an AI credential.</p>`;
      const btn = document.createElement("button");
      btn.className = "welcome-settings-btn";
      btn.textContent = "Open Settings";
      btn.addEventListener("click", () => openSettings(() => this.onReload?.()));
      card.appendChild(btn);
    }

    const hints = document.createElement("div");
    hints.className = "welcome-hints";
    hints.textContent = "Settings: your name, bottom left · live terminal: the button under the text box · 🔍 search";
    card.appendChild(hints);
    this.messagesEl.appendChild(card);
  }

  private async loadChannelModelOverride(channelId: string, agentId: string): Promise<void> {
    try {
      this.channelModelOverride = await getChannelModelOverride(channelId, agentId, this.scope);
    } catch {
      this.channelModelOverride = null;
    }
  }

  private async loadAgentThrottle(agent: Agent): Promise<void> {
    if (!agent.heartbeat_enabled) {
      this.agentThrottles[agent.id] = "disabled";
      return;
    }
    try {
      const [safeResp, intResp] = await Promise.all([
        getSafeMode(agent.id, this.scope),
        getInterrupt(agent.id, this.scope),
      ]);
      const safe = safeResp?.safe_mode ?? false;
      const interrupted = intResp?.interrupt_requested ?? false;
      this.agentThrottles[agent.id] = interrupted ? "stopped" : safe ? "safe" : "enabled";
    } catch {
      this.agentThrottles[agent.id] = "enabled";
    }
  }

  /** Per-channel memory of the chosen addressee (scope + channel). */
  private agentMemoryKey(channelId: string): string {
    return this.scopedKey(`lit-desktop-agent:${channelId}`);
  }

  async selectAgent(agent: Agent): Promise<void> {
    this.currentAgent = agent;
    localStorage.setItem("lit-desktop-agent", agent.id);
    if (this.currentChannel) localStorage.setItem(this.agentMemoryKey(this.currentChannel.id), agent.id);
    await this.loadAgentThrottle(agent);
    void this.checkAgentAuth();
    if (!this.usageReports[agent.id]) void this.refreshCurrentUsage();

    if (this.currentChannel) {
      try {
        await setChannelAgent(this.currentChannel.id, agent.id, this.scope);
      } catch {
        // Non-critical
      }
      await this.loadChannelModelOverride(this.currentChannel.id, agent.id);
    } else {
      this.channelModelOverride = null;
    }

    this.renderAgentTabs();
    this.renderAgentInfo();
  }

  /** Pre-emptive credential check: verify the agent's Claude login BEFORE the
   *  user types — an expired refresh token means every message will bounce with
   *  "Login expired", so surface it as a banner with a one-click path to the
   *  terminal /login flow instead. Best-effort: never blocks chat. */
  /** An agent reply that IS the auth failure ("Error: OAuth token expired…" /
   *  "Error: Couldn't refresh the Claude login…") should surface the re-auth
   *  card right under it instead of reading like any other reply (Ben,
   *  2026-09-11). The card only renders when the status endpoint confirms the
   *  login is dead, so transient refresh failures stay text-only. */
  private static readonly AUTH_ERROR_RE = /^\s*Error: (OAuth token expired|Couldn't refresh the Claude login)/;

  /** Credential named by the server's structured `auth_required` on the last
   *  auth-failure reply — the one the failing turn actually used, which wins
   *  over the agent's configured credential when the two differ. */
  private authRequiredCredentialId: string | null | undefined = undefined;
  private pendingStreamAuthRequired: any = null;

  private limitBannerEl: HTMLElement | null = null;
  private pendingStreamLimitHit: any = null;

  /** The provider refused the reply for want of allowance or money: say which
   *  credential, and what to do, above the composer (the web app's limit card,
   *  without its one-click switch: the model picker is right below). */
  private renderLimitBanner(lim: { credentials_id?: string | null; resets?: string | null; reason?: string } | null): void {
    this.limitBannerEl?.remove();
    this.limitBannerEl = null;
    if (!lim) return;
    const who = this.currentAgent?.name || "This assistant";
    const where = lim.credentials_id ? `credential "${lim.credentials_id}"` : "its credential";
    const el = document.createElement("div");
    el.className = "auth-banner warn limit-banner";
    el.setAttribute("data-testid", "limit-banner");
    el.innerHTML = `<span class="auth-banner-text"></span><button class="auth-banner-btn" data-testid="limit-banner-dismiss">Dismiss</button>`;
    el.querySelector(".auth-banner-text")!.textContent = lim.reason === "out_of_credit"
      ? `${who} is on ${where}, which is out of credit. Add credit with the provider, or choose another model below.`
      : `${who} is on ${where}, which has hit its usage limit${lim.resets ? ` (resets ${lim.resets})` : ""}. Choose another model below, or wait for the reset.`;
    (el.querySelector(".auth-banner-btn") as HTMLButtonElement).onclick = () => this.renderLimitBanner(null);
    this.inputArea.parentElement?.insertBefore(el, this.inputArea);
    this.limitBannerEl = el;
  }

  private maybeAuthRecheck(content: string | undefined | null, meta?: any): void {
    const req = meta?.auth_required;
    if (req && typeof req === "object") {
      this.showAuthRequired(req);
      return;
    }
    const lim = meta?.limit_hit;
    if (lim && typeof lim === "object") { this.renderLimitBanner(lim); return; }
    if (content && ChatPanel.AUTH_ERROR_RE.test(content)) void this.checkAgentAuth(true);
  }

  private showAuthRequired(req: { credentials_id?: string | null }): void {
    const cid = req.credentials_id ?? null;
    this.authRequiredCredentialId = cid;
    const who = this.currentAgent?.name || "this agent";
    this.renderAuthBanner({
      kind: "error",
      text: cid
        ? `Claude login for credential "${cid}" expired — re-authenticate to reconnect ${who}.`
        : `${who} has no Claude credential bound — sign in to bind one.`,
    });
  }

  private async checkAgentAuth(fromErrorReply = false): Promise<void> {
    const agent = this.currentAgent;
    this.renderAuthBanner(null);
    this.authRequiredCredentialId = undefined;
    if (!agent) return;
    const backend = (agent.backend || "").toLowerCase();
    if (backend !== "claude-interactive" && backend !== "claude-cli") return;
    try {
      const full = await getAgent(agent.id, this.scope);
      const status = await fetchBackendStatus(backend, full?.credentials_id || undefined, this.scope);
      if (this.currentAgent?.id !== agent.id) return; // user switched agents mid-check
      if (status.auth_status === "token_expired") {
        this.renderAuthBanner({
          kind: "error",
          text: "Claude login expired — re-authenticate to reconnect this agent.",
        });
      } else if (fromErrorReply) {
        // The reply said the login is dead; believe it even when the probe of
        // this credential is green (the turn may have used another one).
        this.renderAuthBanner({
          kind: "error",
          text: `${agent.name || agent.id} reported an expired Claude login — re-authenticate to reconnect it.`,
        });
      } else if (status.warning) {
        this.renderAuthBanner({ kind: "warn", text: status.warning });
      }
    } catch {
      // Status is advisory only — an unreachable check must never block chat.
    }
  }

  /** The auth state renders as a CARD IN THE CHAT AREA (not a strip above the
   *  composer) — clicking Re-authenticate expands the OAuth flow inline right
   *  there, using the conversation's real estate. Success clears the card. */
  private renderAuthBanner(banner: { kind: "warn" | "error"; text: string } | null): void {
    this.authBannerEl?.remove();
    this.authBannerEl = null;
    if (!banner) return;
    const card = document.createElement("div");
    card.className = `auth-card ${banner.kind}`;
    const row = document.createElement("div");
    row.className = "auth-card-row";
    const span = document.createElement("span");
    span.className = "auth-card-text";
    span.textContent = banner.text;
    row.appendChild(span);
    if (banner.kind === "error") {
      const btn = document.createElement("button");
      btn.className = "auth-banner-btn";
      btn.textContent = "Re-authenticate";
      btn.addEventListener("click", () => void this.beginInlineReauth(card));
      row.appendChild(btn);
    }
    card.appendChild(row);
    this.messagesEl.appendChild(card);
    this.authBannerEl = card;
    this.scrollToBottom();
  }

  /** Expand the in-chat auth card into the live OAuth flow (same runOAuth the
   *  settings screen uses). In-app authentication — never a terminal. */
  private async beginInlineReauth(card: HTMLElement): Promise<void> {
    card.innerHTML = "";
    card.classList.add("expanded");
    const host = document.createElement("div");
    host.textContent = "Starting sign-in…";
    card.appendChild(host);
    try {
      const agent = this.currentAgent;
      const full = agent ? await getAgent(agent.id, this.scope) : null;
      const creds = await listCredentials(this.scope.team, this.scope);
      const wanted = this.authRequiredCredentialId !== undefined ? this.authRequiredCredentialId : full?.credentials_id;
      const cred: Credential | undefined =
        creds.find((c) => c.id && c.id === wanted) ||
        creds.find((c) => c.id && c.id === full?.credentials_id) ||
        creds.find((c) => c.vendor === "anthropic" && c.is_default) ||
        creds.find((c) => c.vendor === "anthropic");
      if (!cred) {
        host.textContent = "No Claude credential found — add one in Settings.";
        return;
      }
      host.textContent = "";
      await runOAuth(
        host,
        cred,
        () => {
          card.innerHTML = "";
          card.className = "auth-card ok";
          card.textContent = "✓ Re-authenticated — this agent is reconnected.";
          setTimeout(() => {
            card.remove();
            if (this.authBannerEl === card) this.authBannerEl = null;
          }, 5000);
        },
        () => void this.checkAgentAuth(), // cancel → back to the collapsed card
        this.scope, // authenticate THIS tab's server, not the app-active one
      );
      this.scrollToBottom();
    } catch {
      host.textContent = "Could not start sign-in — try again from Settings.";
    }
  }

  private async loadChannelAgent(channelId: string): Promise<void> {
    this.channelModelOverride = null;
    // The web app shows the addressee you last chose in this channel (its own
    // localStorage) over the record's binding; remember the same way so both
    // clients open a channel on the same To: (2026-11-02: the record said
    // chatgpt, the web said claude-rs, the desktop said chatgpt).
    const remembered = this.agentMemoryKey(channelId) ? localStorage.getItem(this.agentMemoryKey(channelId)) : null;
    const rememberedAgent = remembered ? this.agents.find((a) => a.id === remembered) : undefined;
    if (rememberedAgent) {
      this.currentAgent = rememberedAgent;
      localStorage.setItem("lit-desktop-agent", rememberedAgent.id);
      await this.loadChannelModelOverride(channelId, rememberedAgent.id);
      this.renderAgentTabs();
      this.renderAgentInfo();
      return;
    }
    let configRead = false;
    try {
      const config = await getChannelConfig(channelId, this.scope);
      configRead = true;
      const agentId = config.agent_id as string | null;
      if (agentId) {
        const agent = this.agents.find((a) => a.id === agentId);
        if (agent) {
          this.currentAgent = agent;
          localStorage.setItem("lit-desktop-agent", agent.id);
          await this.loadChannelModelOverride(channelId, agent.id);
          this.renderAgentTabs();
          this.renderAgentInfo();
          return;
        }
      }
    } catch {
      // Config read FAILED — we know nothing about this channel's binding.
    }

    if (this.agents.length > 0 && !this.currentAgent) {
      this.currentAgent = this.agents[0];
    }
    if (this.currentAgent) {
      // The channel genuinely has no binding (or binds a dead agent) — persist
      // the agent we're about to DISPLAY as selected, so the UI never shows a
      // watcher that isn't really watching (jovai #general, 2026-07-22).
      // ONLY when the config was successfully read: stamping after a FAILED
      // read clobbered real bindings with whatever agent the previous channel
      // had selected — how Ben's fitness channel got bound to the abodoo agent
      // twice on 2026-07-30. On a failed read, display without persisting.
      if (configRead) {
        setChannelAgent(channelId, this.currentAgent.id, this.scope).catch(() => {});
      }
      await this.loadChannelModelOverride(channelId, this.currentAgent.id);
    }
    this.renderAgentTabs();
    this.renderAgentInfo();
  }

  // --- Adding a channel ---

  /** Text of the channel name being typed in the sidebar (a team server's "+"),
   *  or null when no name is being asked for. Kept here, not in the DOM: the
   *  sidebar is redrawn every 15 s and the half-typed name must survive that. */
  private newChannelDraft: string | null = null;

  /** "+" in the sidebar, and the palette's command. On this computer a channel
   *  is a folder, so it asks for one. On a team server the channel lives on the
   *  server: a folder of THIS computer means nothing there (until 2.6.14 the
   *  button opened this computer's folder picker all the same), so it asks for
   *  a name, as the web app does. */
  async handleAddChannel(): Promise<void> {
    if (this.scope.connection.id === "local") return this.handleOpenFolder();
    if (this.newChannelDraft === null) this.newChannelDraft = "";
    this.expandSidebarForNaming();
    this.renderSidebar(mergeChannels(this.localChannels, this.channelListCache));
  }

  private expandSidebarForNaming(): void {
    const sb = this.root?.querySelector(".sidebar") as HTMLElement | null;
    if (sb?.classList.contains("collapsed")) sb.classList.remove("collapsed");
  }

  private async createNamedChannel(raw: string): Promise<void> {
    const name = raw.trim();
    this.newChannelDraft = null;
    if (!name) { this.renderSidebar(mergeChannels(this.localChannels, this.channelListCache)); return; }
    try {
      const made = await createChannel(name, this.scope);
      const remote = await fetchChannels(this.scope);
      this.channelListCache = remote;
      this.renderSidebar(mergeChannels(this.localChannels, remote));
      const ch = remote.find((c) => c.id === made.id) ?? { id: made.id, name, unreadCount: 0 };
      await this.openChannel(ch);
    } catch (err) {
      this.renderSidebar(mergeChannels(this.localChannels, this.channelListCache));
      this.renderMessage({ role: "system", content: `Could not create the channel: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  private renderNewChannelRow(): void {
    if (this.newChannelDraft === null) return;
    const row = document.createElement("div");
    row.className = "channel-item new-channel-row";
    row.innerHTML = `<span class="channel-icon">#</span><input class="new-channel-input" type="text" maxlength="60" placeholder="Channel name" spellcheck="false">`;
    const input = row.querySelector("input") as HTMLInputElement;
    input.value = this.newChannelDraft;
    input.addEventListener("input", () => { this.newChannelDraft = input.value; });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); void this.createNamedChannel(input.value); }
      else if (e.key === "Escape") {
        e.preventDefault(); e.stopPropagation();
        this.newChannelDraft = null;
        this.renderSidebar(mergeChannels(this.localChannels, this.channelListCache));
      }
    });
    this.channelList.appendChild(row);
    // Redraws land here too: keep the caret at the end of what was typed.
    requestAnimationFrame(() => { input.focus(); input.setSelectionRange(input.value.length, input.value.length); });
  }

  async handleOpenFolder(): Promise<void> {
    const selected = await open({ directory: true, title: "Open project folder" });
    if (!selected) return;

    const folderPath = typeof selected === "string" ? selected : selected;
    try {
      const result = await openFolder(folderPath, undefined, this.scope);
      const newChannel: Channel = {
        id: result.id || result.name,
        name: result.name,
        unreadCount: 0,
      };
      if (!this.localChannels.find((c) => c.id === newChannel.id)) {
        this.localChannels.push(newChannel);
        this.saveLocalChannels();
      }
      this.renderSidebar(mergeChannels(this.localChannels, await fetchChannels(this.scope)));
      await this.openChannel(newChannel);
    } catch (err) {
      this.renderMessage({ role: "system", content: `Failed to open folder: ${err}` });
    }
  }

  // --- Sidebar rendering ---

  private renderSidebar(channels: Channel[]): void {
    this.channelList.innerHTML = "";

    // Section header with add menu
    const header = document.createElement("div");
    header.className = "section-header";
    const onServer = this.scope.connection.id !== "local";
    header.innerHTML = `<span class="section-label">Channels</span><button class="icon-btn section-add-btn" title="${onServer ? "New channel" : "Open folder"}">+</button><button class="icon-btn section-hide-btn" title="Hide navigation">&times;</button>`;
    header.querySelector(".section-add-btn")!.addEventListener("click", () => void this.handleAddChannel());
    header.querySelector(".section-hide-btn")!.addEventListener("click", () => this.collapseSidebar());
    this.channelList.appendChild(header);
    this.renderNewChannelRow();

    // Nesting (webapp parity): a child channel sits under its parent with a ↳,
    // in the parent's slot; a child whose parent isn't listed stays top-level.
    const ids = new Set(channels.map((c) => c.id));
    const isChild = (c: Channel) => !!c.parentChannelId && ids.has(c.parentChannelId);
    const ordered: Array<{ ch: Channel; child: boolean }> = [];
    for (const ch of channels) {
      if (isChild(ch)) continue;
      ordered.push({ ch, child: false });
      for (const kid of channels) {
        if (kid.parentChannelId === ch.id) ordered.push({ ch: kid, child: true });
      }
    }

    for (const { ch, child } of ordered) {
      const item = document.createElement("div");
      item.className = child ? "channel-item child" : "channel-item";
      item.dataset.channelId = ch.id;
      if (this.currentChannel?.id === ch.id) item.classList.add("active");

      const isStreaming = this.streamingChannels.has(ch.id);
      const hasUnread = ch.unreadCount > 0 && this.currentChannel?.id !== ch.id;

      let indicators = "";
      if (isStreaming) {
        indicators += `<span class="channel-dot streaming" title="Streaming"></span>`;
      } else if (hasUnread) {
        indicators += `<span class="channel-dot unread" title="${ch.unreadCount} unread"></span>`;
      }

      const badge = hasUnread ? `<span class="unread-badge">${ch.unreadCount}</span>` : "";
      item.innerHTML = `<span class="channel-icon">${child ? "&#8627;" : "#"}</span><span class="channel-name">${escapeHtml(ch.name)}</span>${indicators}${badge}`;
      item.addEventListener("click", () => this.openChannel(ch));
      this.channelList.appendChild(item);
    }

    if (channels.length === 0 && this.newChannelDraft === null) {
      const empty = document.createElement("div");
      empty.className = "sidebar-empty";
      empty.textContent = "No channels yet";
      this.channelList.appendChild(empty);
    }
  }

  private renderSidebarIndicators(): void {
    const items = this.channelList.querySelectorAll(".channel-item[data-channel-id]");
    items.forEach((item) => {
      const el = item as HTMLElement;
      const chId = el.dataset.channelId || "";
      let dot = el.querySelector(".channel-dot");
      const isStreaming = this.streamingChannels.has(chId);
      if (isStreaming) {
        if (!dot) {
          dot = document.createElement("span");
          dot.className = "channel-dot streaming";
          el.appendChild(dot);
        } else {
          dot.className = "channel-dot streaming";
        }
      } else if (dot) {
        dot.remove();
      }
    });
  }

  // --- Channel header actions ---

  private async archiveCurrentChannel(): Promise<void> {
    if (!this.currentChannel) return;
    const archived = this.currentChannel;
    // Archive is PATCH /channels/{id} (folder channels: removes the symlink so it
    // drops from navigation). Await it before refreshing, or the refresh races the
    // archive and the channel reappears.
    try {
      await hostFetch(`${this.scope.connection.url}/mux/channels/${archived.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...authHeaders(this.scope.connection) },
        body: JSON.stringify({ team: this.scope.team }),
      });
    } catch { /* offline / already gone */ }

    this.localChannels = this.localChannels.filter((c) => c.id !== archived.id);
    this.saveLocalChannels();
    localStorage.removeItem(this.scopedKey("lit-desktop-channel"));
    this.currentChannel = null;
    this.channelTitle.textContent = "Welcome";
    this.channelActionsEl.innerHTML = "";
    this.clearMessages();
    if (this.channelWs) { this.channelWs.close(); this.channelWs = null; }
    await this.refreshSidebar();
  }

  private renderChannelHeader(): void {
    if (!this.currentChannel) {
      this.channelActionsEl.innerHTML = "";
      return;
    }

    this.channelActionsEl.innerHTML =
      `<span class="header-fav pin-count-chip" hidden>${HEADER_ITEM_ICONS.pin}<span class="pin-count"></span></span>` +
      `<button class="kebab-btn header-btn" title="More">&#8942;</button>`;
    this.channelActionsEl.querySelector(".pin-count-chip")?.addEventListener("click", () => this.onOpenSearch?.("pinned"));
    this.pinnedCount = 0;
    void this.refreshPinCount();

    this.channelActionsEl.querySelector(".kebab-btn")?.addEventListener("click", (e) => {
      showContextMenu(e as MouseEvent, [
        { label: "Copy path", action: () => {
          // Folder-backed channels have a real filesystem path; plain channels
          // only have their id, which is the most useful thing we can offer.
          const ch = this.currentChannel;
          if (ch) navigator.clipboard.writeText(ch.folderPath || ch.id).catch(() => {});
        }},
        { label: "Archive channel", action: () => this.archiveCurrentChannel() },
      ]);
    });
  }

  // --- Channel ---

  async openChannel(channel: Channel): Promise<void> {
    // Leaving a channel whose assistant is mid-reply: this panel hears a reply start and
    // end only on the open channel's socket, which is about to close. Without this the
    // Stop button stayed up over the next channel and the channel left behind kept its
    // "replying" dot for good (Ben, 2026-12-17: Stop shown in #big-think while the live
    // reply was in #it-support). The channel being opened announces its own reply.
    const left = this.currentChannel;
    if (left && left.id !== channel.id && this.streamingChannels.delete(left.id)) clearBusy(`stream:${left.id}`);
    this.activeStreamId = null;
    this.streamAgentId = null;
    this.cancelStreamBtn.style.display = "none";
    this.cancelStreamBtn.disabled = false;
    this.currentChannel = channel;
    this.renderSidebarIndicators();
    // Batches can be started outside chat (the app's own UI, or a direct POST —
    // how the TCF resumes were driven), so a chat-action hook alone would miss
    // them. Checking on open costs one request and exits immediately if idle.
    if (this.scope.connection.id === "local") watchOrchestration(this.scope.connection, channel.id);
    this.channelTitle.textContent = channel.name;
    localStorage.setItem(this.scopedKey("lit-desktop-channel"), JSON.stringify({ id: channel.id, name: channel.name }));
    this.renderChannelHeader();
    // If the terminal is open, re-attach it to the newly-opened channel.
    if (this.terminalActive && isTerminalOpen()) {
      openTerminal(this.terminalViewEl, channel.id, this.scope.connection);
      setTimeout(fitToGrid, 60);
    }
    this.clearMessages();

    if (this.channelWs) {
      this.channelWs.close();
      this.channelWs = null;
    }

    await this.loadChannelAgent(channel.id);
    void this.checkAgentAuth();

    try {
      const messages = await fetchChannelMessages(channel.id, 50, this.scope);

      if (messages.length === 0) {
        void this.renderWelcome();
      } else {
        for (const msg of messages) {
          this.knownMessageIds.add(msg.id);
          // Reaction notifications are agent-facing inbox items, not chat
          // content — the webapp filters them too.
          if (msg.metadata?.source === "reaction") continue;
          this.renderMessage({
            role: msg.direction === "in" ? "user" : "assistant",
            content: msg.content,
            id: msg.id,
            from: msg.from,
            timestamp: msg.timestamp,
            file_path: msg.file_path,
            metadata: msg.metadata,
            reactions: msg.reactions,
          });
        }
      }

      // Land at the true bottom once layout has settled (fonts, code blocks,
      // the composer row) — the observers keep it there afterwards.
      this.scrollToBottom();
      requestAnimationFrame(() => requestAnimationFrame(() => this.scrollToBottom()));
      // Non-fatal: a mark-read failure must not masquerade as a load failure.
      markChannelRead(channel.id, this.scope).catch(() => {});
      this.connectWebSocket(channel.id);
    } catch (err) {
      this.renderMessage({ role: "system", content: `Failed to load messages: ${err}` });
    }

    this.refreshSidebar();
    this.messageInput.focus();
  }

  // --- WebSocket ---

  private async connectWebSocket(channelId: string): Promise<void> {
    // The ticket mint is a round trip; a channel switch during it wins.
    const gen = ++this.wsGen;
    const ws = await createChannelWebSocket(channelId, this.scope);
    if (gen !== this.wsGen || this.disposed) { ws.close(); return; }
    this.channelWs = ws;
    if (!this.telemetryWs) void this.connectTelemetry();

    this.channelWs.onopen = () => {
      this.wsReconnectAttempt = 0;
      if (this.wsReconnectTimer) { clearTimeout(this.wsReconnectTimer); this.wsReconnectTimer = null; }
      this.showConnectionStatus("connected");
    };

    this.channelWs.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        // This socket belongs to ONE channel. After a switch its close is
        // asynchronous (the native shim disconnects once its connect settles),
        // so frames can still land here — and they used to paint into whatever
        // channel was on screen (2026-11-02, Windows: #lit-platform's live turn
        // rendered under #test's history). Never render another channel's frames.
        if (channelId !== this.currentChannel?.id) return;
        if (typeof data.channel_id === "string" && data.channel_id && data.channel_id !== channelId) return;

        // Suppress an outbound (assistant) message that lands right after
        // stream_end — the live stream already rendered its content. Matches the
        // webapp's 5s window. Only active when the stream actually had content, so
        // a failed/empty stream never hides the authoritative persisted message.
        const suppressAfterStream = (direction?: string) =>
          direction !== "in" && this.lastStreamEndTime > 0 && Date.now() - this.lastStreamEndTime < 5000;

        if (data.type === "new_messages" && Array.isArray(data.messages)) {
          let added = false;
          for (const msg of data.messages) {
            if (this.knownMessageIds.has(msg.id)) continue;
            this.knownMessageIds.add(msg.id);
            if (msg.metadata?.source === "reaction") continue;
            if (suppressAfterStream(msg.direction)) { this.adoptStreamedMessage(msg); continue; }
            added = true;
            this.renderMessage({
              role: msg.direction === "in" ? "user" : "assistant",
              content: msg.content,
              id: msg.id,
              from: msg.from,
              timestamp: msg.timestamp,
              file_path: msg.file_path,
              metadata: msg.metadata,
              reactions: msg.reactions,
              pinned: msg.pinned,
            });
          }
          if (added && document.visibilityState === "visible") {
            markChannelRead(channelId, this.scope).catch(() => {});
          }
        } else if (data.id && data.content && data.direction) {
          if (!this.knownMessageIds.has(data.id)) {
            this.knownMessageIds.add(data.id);
            if (data.direction !== "in") this.maybeAuthRecheck(data.content, data.metadata);
            if (data.metadata?.source !== "reaction" && suppressAfterStream(data.direction)) {
              this.adoptStreamedMessage(data);
            } else if (data.metadata?.source !== "reaction") {
              this.renderMessage({
                role: data.direction === "in" ? "user" : "assistant",
                content: data.content,
                id: data.id,
                from: data.from,
                timestamp: data.timestamp,
                file_path: data.file_path,
                metadata: data.metadata,
                reactions: data.reactions,
                pinned: data.pinned,
              });
              if (this.streamingEl && data.direction === "in") {
                this.messagesEl.appendChild(this.streamingEl);
      this.observeForPin(this.streamingEl);
              }
            }
            if (document.visibilityState === "visible") {
              markChannelRead(channelId, this.scope).catch(() => {});
            }
          }
        } else if (data.type === "thinking") {
          // Agent is connecting — show the streaming bubble early so a missed
          // stream_start never causes the first content frames to be dropped.
          if (!this.streamingEl) this.showTypingIndicator();
          if (typeof data.text === "string" && data.text.trim()) this.showSpinnerLine(data.text);
        } else if (data.type === "stream_start") {
          this.renderLimitBanner(null);   // a new reply: it says again if the credential is still dry
          this.streamingChannels.add(channelId);
          // Only work on this computer's own engine stops when the app closes; a reply on a
          // team server carries on there, so it is not something to warn about at close.
          if (this.scope.connection.id === "local") markBusy(`stream:${channelId}`, `${this.currentChannel?.name || channelId} — agent is replying`);
          this.activeStreamId = data.stream_id || null;
          this.streamAgentId = typeof data.agent_id === "string" && data.agent_id ? data.agent_id : null;
          this.renderSidebarIndicators();
          this.showTypingIndicator(data.agent_id);
          this.cancelStreamBtn.disabled = false;
          this.cancelStreamBtn.style.display = "";
        } else if (data.type === "stream_chunk" && data.content) {
          this.appendStreamToken(data.content);
        } else if (data.type === "stream_replace") {
          // Full content each frame (JSONL-sourced bridge + replay). Previously
          // ignored by the desktop, so those frames never rendered live.
          this.setStreamContent(data.content || "");
        } else if (data.type === "action" && data.action) {
          this.handleChatAction(data);
        } else if (data.type === "stream_end") {
          this.pendingStreamAuthRequired = data.auth_required || null;
          // The end is announced twice (the relay's own bare frame follows): keep what the first said.
          if (data.limit_hit) this.pendingStreamLimitHit = data.limit_hit;
          this.streamingChannels.delete(channelId);
          clearBusy(`stream:${channelId}`);
          this.activeStreamId = null;
          this.renderSidebarIndicators();
          // Prefer the authoritative content carried on stream_end (JSONL-sourced)
          // over the accumulated chunks — this recovers the full response even if
          // some live chunks were missed in transit.
          // A stopped reply's end arrives twice WITH its text both times; the second would
          // open a new, empty-looking bubble under the reply already closed.
          const repeat = !this.streamingEl && typeof data.content === "string" && !!data.content
            && data.content === this.lastStreamEndContent && Date.now() - this.lastStreamEndAt < 5000;
          this.lastStreamEndContent = typeof data.content === "string" ? data.content : "";
          this.lastStreamEndAt = Date.now();
          if (repeat) { this.cancelStreamBtn.style.display = "none"; this.cancelStreamBtn.disabled = false; return; }
          if (typeof data.content === "string" && data.content) {
            this.setStreamContent(data.content);
          }
          const hadContent = !!this.streamingText.trim();
          this.finalizeStream();
          this.lastStreamEndTime = hadContent ? Date.now() : 0;
          this.cancelStreamBtn.style.display = "none";
          this.cancelStreamBtn.disabled = false;
        }
      } catch {
        // Non-JSON message, ignore
      }
    };

    this.channelWs.onerror = () => {};
    this.channelWs.onclose = () => {
      if (!this.disposed && this.currentChannel?.id === channelId) {
        this.wsReconnect(channelId);
      }
    };
  }

  // --- Agent-driven chat UI actions ---

  // Orchestrations the channel agent may start via a chat `start_orchestration`
  // action. Same allowlist as the webapp's heartbeat-widget — the actions
  // endpoint is unauthenticated, so the frontend gates what actually runs.
  private static readonly CHAT_STARTABLE_ORCHESTRATIONS = ["alms_guide_batch"];

  // Agents drive UI via POST /channels/{id}/actions, relayed here over the
  // channel WS. Mirrors the webapp handler: do the work, then ack with an
  // `action_result` frame so the endpoint's 3s wait gets a real answer
  // instead of a timeout. Before this handler the desktop dropped every chat
  // action on the floor (2026-07-28 TCF batch QA).
  private handleChatAction(data: any): void {
    const ack = (payload: Record<string, unknown>) => {
      if (this.channelWs?.readyState === WebSocket.OPEN && data.action_id) {
        this.channelWs.send(JSON.stringify({
          type: "action_result",
          action_id: data.action_id,
          action: data.action,
          ...payload,
        }));
      }
    };
    if (data.action === "open_app" && data.app_id) {
      // App panels belong to the shell (main.ts owns the app catalog and the
      // dock) — hand off via a DOM event carrying the ack closure.
      window.dispatchEvent(new CustomEvent("lit-open-app", {
        detail: { appId: data.app_id, layout: data.layout, ack },
      }));
    } else if (data.action === "start_orchestration" && data.slug) {
      void this.startOrchestrationFromAction(data, ack);
    } else {
      ack({ success: false, message: `Unsupported action: ${data.action}` });
    }
  }

  // The agent emits the action through the unauthenticated actions endpoint;
  // the real start runs here under the connection's auth, gated by the
  // allowlist — and with params nested the way the start endpoint expects
  // ({team, params}), which the agent's own fallback curl got wrong.
  private async startOrchestrationFromAction(
    data: any,
    ack: (p: Record<string, unknown>) => void,
  ): Promise<void> {
    const slug: string = data.slug;
    const channelId: string | undefined = data.channel_id || this.currentChannel?.id;
    if (!ChatPanel.CHAT_STARTABLE_ORCHESTRATIONS.includes(slug)) {
      ack({ success: false, message: `Orchestration '${slug}' is not allowed to start from chat` });
      return;
    }
    if (!channelId) {
      ack({ success: false, message: "No channel to start the orchestration in" });
      return;
    }
    try {
      const team = data.team || this.scope.team;
      const res = await hostFetch(
        `${this.scope.connection.url}/mux/channels/${channelId}/orchestrations/${encodeURIComponent(slug)}/start`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...authHeaders(this.scope.connection) },
          body: JSON.stringify({ team, params: data.params || {} }),
        },
      );
      const body = await res.json().catch(() => ({} as any));
      if (!res.ok) throw new Error(body?.detail || `HTTP ${res.status}`);
      // Hold a busy marker for as long as it runs, so closing the window
      // mid-batch asks first (a vetting batch is 20+ minutes of work).
      if (this.scope.connection.id === "local") watchOrchestration(this.scope.connection, channelId);
      ack({ success: true, name: body?.name, state: body?.state });
    } catch (e: any) {
      ack({ success: false, message: e?.message || "Failed to start orchestration" });
    }
  }

  private wsReconnect(channelId: string): void {
    if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
    this.wsReconnectAttempt++;
    const delay = Math.min(1000 * Math.pow(1.5, this.wsReconnectAttempt - 1), 15000);
    this.showConnectionStatus("reconnecting");
    this.wsReconnectTimer = setTimeout(() => {
      if (this.currentChannel?.id === channelId) {
        this.connectWebSocket(channelId);
      }
    }, delay);
  }

  private showConnectionStatus(status: "connected" | "reconnecting"): void {
    let indicator = this.root?.querySelector(".connection-status") as HTMLElement | null;
    if (status === "connected") {
      indicator?.remove();
      return;
    }
    if (!indicator) {
      indicator = document.createElement("div");
      indicator.className = "connection-status";
      this.contentHeader.appendChild(indicator);
    }
    indicator.textContent = `Reconnecting...`;
  }

  // --- Streaming ---

  private showTypingIndicator(agentId?: string): void {
    this.removeTypingIndicator();
    this.streamingText = "";
    const el = document.createElement("div");
    el.className = "message assistant streaming";
    // The bubble belongs to the agent whose turn this is (stream_start carries
    // agent_id), not to whoever the composer is addressed to — the two differ
    // the moment you switch To: while another agent is mid-reply (2026-11-02).
    const streaming = agentId ? this.agents.find((a) => a.id === agentId) : undefined;
    const who = streaming?.name || this.currentAgent?.name || "Agent";
    el.innerHTML = `<div class="message-header"><span class="message-author">${escapeHtml(who)}</span><span class="message-time">now</span><span class="header-spacer"></span></div><div class="message-content"><span class="typing-dots"><span class="dot"></span><span class="dot"></span><span class="dot"></span></span></div>`;
    this.messagesEl.appendChild(el);
    this.observeForPin(el);
    if (!this.userIsScrolledUp) this.scrollToBottom();
    this.streamingEl = el;
  }

  /** The terminal's live spinner line ("Compacting conversation… (45s · ↓ 1.3k
   *  tokens)", "Connecting…") carried on `thinking` events — shown where the
   *  dots are until content arrives, as the webapp does. The desktop used to
   *  drop the text, so a compaction looked like a stalled reply. */
  private showSpinnerLine(text: string): void {
    if (!this.streamingEl || this.streamingText) return;
    const content = this.streamingEl.querySelector(".message-content") as HTMLElement | null;
    if (!content) return;
    let line = content.querySelector(".spinner-line") as HTMLElement | null;
    if (!line) {
      content.innerHTML = "";
      line = document.createElement("span");
      line.className = "spinner-line";
      content.appendChild(line);
    }
    line.textContent = text.trim();
    if (!this.userIsScrolledUp) this.scrollToBottom();
  }

  // stream_chunk carries a delta (append); stream_replace carries the full
  // content each frame (the JSONL-sourced bridge emits these). The webapp's
  // channel view handles both — the desktop previously only handled append,
  // so replace frames rendered nothing live.
  private appendStreamToken(token: string): void {
    this.streamingText += token;
    this.renderStreamingText();
  }

  private setStreamContent(full: string): void {
    this.streamingText = full;
    this.renderStreamingText();
  }

  private renderStreamingText(): void {
    if (!this.streamingEl) this.showTypingIndicator();

    // During streaming, do a live parse and re-render parts
    const header = this.streamingEl!.querySelector(".message-header");
    this.streamingEl!.innerHTML = "";
    if (header) this.streamingEl!.appendChild(header);

    const parsed = parseMessageContent(this.streamingText);
    renderContentParts(this.streamingEl!, parsed.parts, "assistant", this.scope.connection.url);

    // A group with a call still awaiting its result is "working": its header
    // shows that call's own description (or name + argument) with elapsed
    // seconds — the line the CLI prints above the running command.
    this.stampWorkingGroup(parsed.parts);

    if (!this.userIsScrolledUp) this.scrollToBottom();
  }

  private stampWorkingGroup(parts: ContentPart[]): void {
    if (!this.streamingEl) return;
    const now = Date.now();
    const groupEls = this.streamingEl.querySelectorAll(".tool-group");
    let ordinal = 0;
    let groupIdx = 0;
    let stamped = false;
    for (const part of parts) {
      if (part.type === "tool" && part.tool) { ordinal++; continue; }
      if (part.type !== "tool-group" || !part.toolGroup) continue;
      const el = groupEls[groupIdx++];
      let running: ToolCall | null = null;
      let startedAt = now;
      for (const t of part.toolGroup.tools) {
        if (!this.streamToolStart.has(ordinal)) this.streamToolStart.set(ordinal, now);
        if (!running && !t.result) { running = t; startedAt = this.streamToolStart.get(ordinal)!; }
        ordinal++;
      }
      const label = el?.querySelector(".tool-group-label") as HTMLElement | null;
      if (!label || !running) continue;
      label.dataset.base = toolTitle(running);
      label.dataset.startedAt = String(startedAt);
      label.style.fontStyle = "italic";
      this.tickWorkingLabel(label, now);
      stamped = true;
    }
    if (stamped && !this.streamTicker) {
      this.streamTicker = setInterval(() => {
        if (!this.streamingEl) return;
        const now2 = Date.now();
        this.streamingEl.querySelectorAll<HTMLElement>(".tool-group-label[data-started-at]")
          .forEach((l) => this.tickWorkingLabel(l, now2));
      }, 1000);
    }
  }

  private tickWorkingLabel(label: HTMLElement, now: number): void {
    const started = Number(label.dataset.startedAt || now);
    const secs = Math.max(0, Math.floor((now - started) / 1000));
    label.textContent = `${label.dataset.base || "Working…"} · ${secs}s`;
  }

  private finalizeStream(): void {
    this.streamToolStart.clear();
    if (this.streamTicker) { clearInterval(this.streamTicker); this.streamTicker = null; }
    // A completed stream is living proof the login works — a "login expired"
    // card rendered before a credential was repaired elsewhere (e.g. the
    // mobile wizard) must not outlive the evidence. Re-check, don't just
    // clear: the stream may also have surfaced a NEW auth failure.
    if (this.authBannerEl) void this.checkAgentAuth();
    else this.maybeAuthRecheck(this.streamingText, this.pendingStreamAuthRequired ? { auth_required: this.pendingStreamAuthRequired }
      : this.pendingStreamLimitHit ? { limit_hit: this.pendingStreamLimitHit } : undefined);
    this.pendingStreamAuthRequired = null;
    this.pendingStreamLimitHit = null;
    if (this.streamingEl && this.streamingText) {
      // Re-render with full parsing (tool calls become collapsible sections)
      const parsed = parseMessageContent(this.streamingText);

      // Pure-sleep turns (SLEEP_MODE / REACT markers only) parse to nothing and
      // aren't persisted to disk — drop the empty bubble like the webapp does.
      if (parsed.parts.length === 0) {
        this.streamingEl.remove();
        this.streamingEl = null;
        this.streamingText = "";
        this.removeTypingIndicator();
        return;
      }
      const contentParent = this.streamingEl;

      // Remove old content and header, rebuild
      const header = contentParent.querySelector(".message-header");
      contentParent.innerHTML = "";
      if (header) contentParent.appendChild(header);

      renderContentParts(contentParent, parsed.parts, "assistant", this.scope.connection.url);

      if (parsed.links.length > 0) contentParent.appendChild(renderLinksRow(parsed.links));

      this.streamingEl.classList.remove("streaming");
      this.lastStreamedEl = this.streamingEl;

      // Re-pin to the bottom. This final rebuild swaps the streamed scrape for
      // the clean JSONL content and adds collapsible tool sections + the links
      // row, which changes the bubble's height — the streaming path kept us at
      // the bottom, but without this the height shift on the last frame strands
      // the view above it (worse with lots of output → more tool sections).
      // Katie/Ben, 2026-08-21: "have to press down / scroll to the bottom." The
      // rAF pass catches the height after layout settles.
      if (!this.userIsScrolledUp) {
        this.scrollToBottom();
        requestAnimationFrame(() => {
          if (!this.userIsScrolledUp) this.scrollToBottom();
        });
      }
    }
    this.streamingEl = null;
    this.streamingText = "";
    this.removeTypingIndicator();
  }

  private removeTypingIndicator(): void {
    // The progress line takes the dots' place while a reply is thought about; a reply that
    // ends with no text (stopped before its first word) must not leave that line behind,
    // frozen at its last count (Windows test, 2026-12-19: "Percolating… (41s)" stayed).
    const dots = this.messagesEl.querySelector(".typing-dots, .spinner-line");
    if (dots) {
      const msg = dots.closest(".message");
      if (msg && !this.streamingText) msg.remove();
    }
  }

  // --- Message actions ---

  private async deleteMessage(channelId: string, messageId: string, el: HTMLElement): Promise<void> {
    try {
      await hostFetch(`${this.scope.connection.url}/mux/channels/${channelId}/messages/${messageId}`, {
        method: "DELETE",
        headers: authHeaders(this.scope.connection),
      });
      el.remove();
      this.knownMessageIds.delete(messageId);
    } catch (err) {
      console.error("Failed to delete message:", err);
    }
  }

  // --- Image paste/upload ---

  private static readonly MAX_PENDING_IMAGES = 3;

  // --- File attachments (webapp chat-input parity) ---

  /** Route incoming files: images join the paste-preview flow (3 max), the
   *  rest become attachment chips; oversized files are refused loudly. */
  stageFiles(files: File[]): void {
    const refused: string[] = [];
    for (const file of files) {
      if (file.size > ChatPanel.MAX_FILE_SIZE) {
        refused.push(`${file.name} (over 25MB)`);
        continue;
      }
      if (file.type.startsWith("image/") && this.pendingImageFiles.length < ChatPanel.MAX_PENDING_IMAGES) {
        this.pendingImageFiles.push(file);
        const reader = new FileReader();
        reader.onload = () => {
          this.pendingImageDataUrls.push(reader.result as string);
          this.renderPendingImages();
        };
        reader.readAsDataURL(file);
      } else {
        this.pendingFiles.push({ file, name: file.name, size: file.size });
      }
    }
    this.renderPendingFiles();
    if (refused.length) {
      this.renderMessage({ role: "system", content: `Not attached:\n${refused.map((f) => `- ${f}`).join("\n")}` });
    }
  }

  private renderPendingFiles(): void {
    let row = this.root?.querySelector(".pending-files-row") as HTMLElement | null;
    if (this.pendingFiles.length === 0) {
      row?.remove();
      return;
    }
    if (!row) {
      row = document.createElement("div");
      row.className = "pending-files-row";
      this.inputRow.parentElement!.insertBefore(row, this.inputRow);
    }
    row.innerHTML = "";
    this.pendingFiles.forEach((pf, i) => {
      const chip = document.createElement("div");
      chip.className = "pending-file-chip";
      const size = pf.size === 0 ? "" : pf.size < 1024 * 1024 ? `${Math.round(pf.size / 1024)} KB` : `${(pf.size / (1024 * 1024)).toFixed(1)} MB`;
      chip.innerHTML = `<span class="pending-file-name"></span><span class="pending-file-size">${size}</span><button class="pending-file-remove" title="Remove">&times;</button>`;
      (chip.querySelector(".pending-file-name") as HTMLElement).textContent = pf.name;
      chip.querySelector("button")!.addEventListener("click", () => {
        this.pendingFiles.splice(i, 1);
        this.renderPendingFiles();
      });
      row!.appendChild(chip);
    });
  }

  /** Show/hide the "Drop files to attach" overlay. Driven by Tauri's native
   *  drag events (main.ts) — OS drags never reach the DOM as HTML5 events
   *  under Tauri's interception (and WebKitGTK doesn't deliver them reliably
   *  even with interception off; learned 2026-07-30). */
  showDropOverlay(show: boolean): void {
    const root = this.root;
    if (!root) return;
    if (show && !this.dropOverlay) {
      this.dropOverlay = document.createElement("div");
      this.dropOverlay.className = "drop-overlay";
      this.dropOverlay.innerHTML = `<div class="drop-overlay-text">Drop files to attach</div>`;
      root.appendChild(this.dropOverlay);
    } else if (!show && this.dropOverlay) {
      this.dropOverlay.remove();
      this.dropOverlay = null;
    }
  }

  /** Native drag-drop delivers PATHS. Local scope: stage for backend-side
   *  ingest. Remote scope: the remote backend can't read this disk — point at
   *  the picker, which carries bytes. */
  stageDroppedPaths(paths: string[]): void {
    this.showDropOverlay(false);
    if (!paths.length) return;
    if (this.scope.connection.id !== "local") {
      this.renderMessage({
        role: "system",
        content: "Drag-drop attaches local files to local places — for this remote place use the 📎 button instead.",
      });
      return;
    }
    for (const p of paths) {
      const name = p.split(/[\\/]/).pop() || "file";
      this.pendingFiles.push({ path: p, name, size: 0 });
    }
    this.renderPendingFiles();
  }

  private renderPendingImages(): void {
    let row = this.root?.querySelector(".pending-images-row") as HTMLElement | null;
    if (this.pendingImageDataUrls.length === 0) {
      row?.remove();
      return;
    }
    if (!row) {
      row = document.createElement("div");
      row.className = "pending-images-row";
      this.inputRow.parentElement!.insertBefore(row, this.inputRow);
    }
    row.innerHTML = "";
    for (let i = 0; i < this.pendingImageDataUrls.length; i++) {
      const wrap = document.createElement("div");
      wrap.className = "pending-image-preview";
      wrap.innerHTML = `<img src="${this.pendingImageDataUrls[i]}" /><button class="pending-image-remove" title="Remove">&times;</button>`;
      wrap.querySelector("button")!.addEventListener("click", () => {
        this.pendingImageFiles.splice(i, 1);
        this.pendingImageDataUrls.splice(i, 1);
        this.renderPendingImages();
      });
      row.appendChild(wrap);
    }
  }

  private async handlePaste(e: ClipboardEvent): Promise<void> {
    // Try legacy clipboardData.items first (works in Chromium-based webviews)
    const items = e.clipboardData?.items;
    let foundImage = false;
    if (items) {
      for (let i = 0; i < items.length; i++) {
        if (this.pendingImageFiles.length >= ChatPanel.MAX_PENDING_IMAGES) break;
        const item = items[i];
        if (item.type.startsWith("image/")) {
          e.preventDefault();
          foundImage = true;
          const file = item.getAsFile();
          if (!file) continue;
          this.pendingImageFiles.push(file);
          const reader = new FileReader();
          reader.onload = () => {
            this.pendingImageDataUrls.push(reader.result as string);
            this.renderPendingImages();
          };
          reader.readAsDataURL(file);
        }
      }
    }

    // Fallback: use Clipboard API (needed for WebKit2GTK / Tauri on Linux)
    if (!foundImage && navigator.clipboard?.read) {
      try {
        const clipItems = await navigator.clipboard.read();
        for (const clipItem of clipItems) {
          if (this.pendingImageFiles.length >= ChatPanel.MAX_PENDING_IMAGES) break;
          const imageType = clipItem.types.find(t => t.startsWith("image/"));
          if (imageType) {
            e.preventDefault();
            const blob = await clipItem.getType(imageType);
            const file = new File([blob], `clipboard-${Date.now()}.png`, { type: imageType });
            this.pendingImageFiles.push(file);
            const reader = new FileReader();
            reader.onload = () => {
              this.pendingImageDataUrls.push(reader.result as string);
              this.renderPendingImages();
            };
            reader.readAsDataURL(file);
          }
        }
      } catch {
        // Clipboard read not available or denied
      }
    }
  }

  // --- Send ---

  private async handleSend(): Promise<void> {
    const text = this.messageInput.value.trim();
    if (!text && this.pendingImageFiles.length === 0) return;
    if (!this.currentChannel) return;

    this.messageInput.value = "";
    autoResize(this.messageInput);

    let content = text;

    // Upload pending images
    if (this.pendingImageFiles.length > 0) {
      const files = [...this.pendingImageFiles];
      this.pendingImageFiles = [];
      this.pendingImageDataUrls = [];
      this.renderPendingImages();

      const imageMarkdowns: string[] = [];
      const imageNames: string[] = [];
      for (const file of files) {
        try {
          const result = await uploadImage(file, this.currentChannel.id, this.scope);
          imageMarkdowns.push(`![Pasted image](${result.url})`);
          imageNames.push(result.filename);
        } catch (err) {
          console.error("Failed to upload image:", err);
        }
      }
      if (imageMarkdowns.length > 0) {
        const imagesBlock = imageMarkdowns.join("\n\n");
        const namesNote = imageNames.map((n) => `(Image: ${n})`).join(" ");
        content = content
          ? `${imagesBlock}\n\n${content}\n\n${namesNote}`
          : `${imagesBlock}\n\nPlease look at ${imageNames.length > 1 ? "these images" : "this image"}: ${namesNote}`;
      }
    }

    // Upload non-image attachments → [name](url) markdown, webapp parity.
    if (this.pendingFiles.length > 0 && this.currentChannel) {
      const staged = [...this.pendingFiles];
      this.pendingFiles = [];
      this.renderPendingFiles();
      const fileMarkdowns: string[] = [];
      const failed: string[] = [];
      for (const pf of staged) {
        try {
          const up = pf.file
            ? await uploadFile(pf.file, this.currentChannel.id, this.scope)
            : await uploadPath(pf.path!, this.currentChannel.id, this.scope);
          fileMarkdowns.push(`[${up.name}](${up.url})`);
        } catch (err: any) {
          failed.push(err?.message ? `${pf.name} (${err.message})` : pf.name);
        }
      }
      if (fileMarkdowns.length > 0) {
        const filesBlock = fileMarkdowns.join("\n\n");
        content = content
          ? `${content}\n\n${filesBlock}`
          : `${filesBlock}\n\nPlease review ${fileMarkdowns.length > 1 ? "these files" : "this file"}.`;
      }
      if (failed.length > 0) {
        content = `${content ? content + "\n\n" : ""}> **Upload failed:**\n${failed.map((f) => `- ${f}`).join("\n")}`;
      }
    }

    const echo = this.renderMessage({ role: "user", content, timestamp: new Date().toISOString() });
    if (this.streamingEl) {
      this.messagesEl.appendChild(this.streamingEl);
      this.observeForPin(this.streamingEl);
    }

    try {
      // Client-built context envelope, same shape as the webapp's
      // _buildChannelContextEnvelope: tells the agent what the user is
      // currently looking at (open browser panel, etc.). Only added when a
      // panel has registered context — plain messages stay plain. The local
      // echo above renders the clean text; the renderer strips <context>
      // blocks from history on reload, so the envelope is agent-facing only.
      // The selected agent tab is the ADDRESSEE: stamp target_agent_id so the
      // stimulus layer wakes only that participant (shared rooms — addressed
      // stimulus, docs/plans/org-policy.md). The webapp has always sent it;
      // the desktop didn't, which is one reason multi-agent channels stormed.
      let outgoing = content;
      const widgets = getWidgetContexts();
      const targetAgentId = this.currentAgent?.id || null;
      if (widgets.length > 0 || targetAgentId) {
        const envelope: Record<string, any> = {
          trigger: {
            type: "user_message",
            channel_id: this.currentChannel.id,
            ...(targetAgentId ? { target_agent_id: targetAgentId } : {}),
          },
        };
        if (widgets.length > 0) envelope.widgets = widgets;
        outgoing = `<context>\n${JSON.stringify(envelope, null, 2)}\n</context>\n\n${content}`;
      }
      const posted = await postChannelMessage(this.currentChannel.id, outgoing, this.scope);
      // The echo gets the server's id: a reaction on this message (the agent's
      // 👍 on "Test message from the desktop app", 2026-11-01) arrived over
      // telemetry before any element carried the id and only showed on reload.
      const id = posted?.message_id;
      if (id && echo && !echo.dataset.messageId) {
        echo.dataset.messageId = id;
        this.knownMessageIds.add(id);
        if (this.reactionsByMessage.get(id)?.length) this.renderReactionsRow(echo, id);
      }
    } catch (err) {
      this.renderMessage({ role: "system", content: `Failed to send: ${err}` });
    }
  }

  /** Post a question-card answer tagged `source: dialog-answer`. No chat
   *  bubble — the card itself renders the selection (chosen/answered state). */
  private async sendAnswer(answer: string): Promise<void> {
    if (!this.currentChannel) return;
    try {
      await postChannelMessage(this.currentChannel.id, answer, this.scope, "dialog-answer");
    } catch (err) {
      this.renderMessage({ role: "system", content: `Failed to send: ${err}` });
    }
  }

  // --- Refresh ---

  private async refreshSidebar(): Promise<void> {
    try {
      const remote = await fetchChannels(this.scope);
      this.channelListCache = remote;
      this.renderSidebar(mergeChannels(this.localChannels, remote));
    } catch {
      // Not critical
    }
  }

  private usagePollTimer: number | null = null;

  /** Keep the current agent's usage meter fresh (the server caches; this just
   *  re-reads it). Previously the desktop only fetched usage at startup and on
   *  agent reload, so a meter that started empty stayed empty. */
  private startUsagePolling(): void {
    if (this.usagePollTimer !== null) return;
    this.usagePollTimer = window.setInterval(() => void this.refreshCurrentUsage(), 5 * 60 * 1000);
  }

  private async refreshCurrentUsage(): Promise<void> {
    const agent = this.currentAgent;
    if (!agent) return;
    try {
      this.usageReports[agent.id] = await fetchUsage(agent.backend, agent.id, this.scope);
      if (this.currentAgent?.id === agent.id) this.renderAgentInfo();
    } catch { /* non-critical */ }
  }

  private async refreshAgents(): Promise<void> {
    try {
      this.agents = await fetchAgents(this.scope);
      // Refresh throttle state for current agent
      if (this.currentAgent) {
        await this.loadAgentThrottle(this.currentAgent);
      }
      // Refresh usage for current agent's backend
      if (this.currentAgent) {
        try {
          this.usageReports[this.currentAgent.id] = await fetchUsage(this.currentAgent.backend, this.currentAgent.id, this.scope);
        } catch { /* non-critical */ }
      }
      this.renderAgentTabs();
      this.renderAgentInfo();
    } catch {
      // Not critical
    }
  }

  // --- Initial data load (chat's share of app startup) ---

  async loadInitialData(): Promise<void> {
    void this.refreshMe();
    try {
      // Fetch agents, models, and channels in parallel
      const [agentsData, modelsData, remote] = await Promise.all([
        fetchAgents(this.scope),
        fetchModels(this.scope).catch(() => ({})),
        fetchChannels(this.scope),
      ]);

      this.agents = agentsData;
      this.loadAgentVisibility();
      this.backendModels = modelsData;
      // Model pool (credentials unlock models) — non-blocking; the menu
      // falls back to the own-backend list until it lands.
      buildModelPool(this.scope).then((g) => { this.poolGroups = g; }).catch(() => {});

      if (this.agents.length > 0) {
        const savedAgentId = localStorage.getItem("lit-desktop-agent");
        this.currentAgent = (savedAgentId && this.agents.find(a => a.id === savedAgentId))
          || this.agents.find((a) => !this.hiddenAgents.has(a.id))
          || this.agents[0];
        // Load throttle state for all agents in parallel
        await Promise.all(this.agents.map((a) => this.loadAgentThrottle(a)));
        // Load usage per agent (each agent may sit on a different credential)
        await Promise.all(
          this.agents.map(async (a) => {
            try {
              this.usageReports[a.id] = await fetchUsage(a.backend, a.id, this.scope);
            } catch {
              // Usage may not be available for every agent
            }
          })
        );
        this.startUsagePolling();
      }

      this.renderAgentTabs();
      this.renderAgentInfo();

      this.channelListCache = remote;
      // Reconcile: drop local channels the server no longer recognizes (stale
      // cross-backend ghosts). Open-Folder registers server-side and appears in
      // navigation, so real channels survive; only ghosts (which 404 on send) go.
      const remoteIds = new Set(remote.map((c) => c.id));
      const ghosts = this.localChannels.filter((c) => !remoteIds.has(c.id));
      if (ghosts.length) {
        this.localChannels = this.localChannels.filter((c) => remoteIds.has(c.id));
        this.saveLocalChannels();
        console.log("[channels] pruned stale local channels:", ghosts.map((c) => c.id));
      }
      const all = mergeChannels(this.localChannels, remote);
      this.renderSidebar(all);

      if (this.agents.length === 0) {
        if (this.scope.connection.id === "local") this.renderOnboarding();
        else this.renderEmptyRemote();
        return;
      }

      // Restore last active channel, or fall back to first
      let target = all[0] || null;
      try {
        const rawSaved = localStorage.getItem(this.scopedKey("lit-desktop-channel"))
          ?? (this.scope.connection.id === "local" ? localStorage.getItem("lit-desktop-channel") : null);
        const saved = JSON.parse(rawSaved || "");
        if (saved?.id) {
          const match = all.find((c) => c.id === saved.id);
          if (match) target = match;
        }
      } catch { /* no saved channel */ }

      if (target) {
        await this.openChannel(target);
      } else {
        this.clearMessages();
        this.renderMessage({ role: "system", content: this.scope.connection.id === "local"
          ? "Open a project folder to get started. Click \"+\" beside Channels in the sidebar."
          : `No channels on ${this.scope.connection.name} yet. Click \"+\" beside Channels in the sidebar to create one.` });
      }
    } catch (err) {
      // The start-up placeholder must not outlive a failed load: it kept saying
      // "Starting the local backend…" beside the error (2026-12-19).
      this.clearMessages();
      if (this.scope.connection.id !== "local" && String(err).includes("AUTH_REQUIRED")) {
        this.renderSignedOutCard();
      } else {
        this.renderMessage({ role: "system", content: `Failed to load data: ${err}` });
      }
    }
  }

  /** A team server whose sign-in has run out: say so, with the way back. Until
   *  2.6.14 this was "Failed to load data: Error: AUTH_REQUIRED: 401 from …". */
  private renderSignedOutCard(): void {
    const name = this.scope.connection.name;
    const card = document.createElement("div");
    card.className = "welcome-card";
    card.innerHTML =
      `<div class="welcome-title">Sign in to ${escapeHtml(name)}</div>` +
      `<p>Your sign-in to ${escapeHtml(name)} has ended, so its channels cannot be shown. ` +
      `Nothing on the server is lost.</p>`;
    const btn = document.createElement("button");
    btn.className = "welcome-settings-btn";
    btn.textContent = "Sign in";
    btn.addEventListener("click", () => openSettings(() => this.onReload?.()));
    card.appendChild(btn);
    this.messagesEl.appendChild(card);
  }
}
