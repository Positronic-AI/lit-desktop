// Display: how wide messages run, how tightly they are packed, and whether a
// tool call opens by default. The web app's Display section, same keys and
// values (lit-server services/settings.service.ts), saved on this computer.

export type MessageWidth = "narrow" | "medium" | "wide" | "full";
export type Density = "compact" | "default" | "comfortable";

export const WIDTHS: [MessageWidth, string][] = [["narrow", "Narrow"], ["medium", "Medium"], ["wide", "Wide"], ["full", "Full"]];
export const DENSITIES: [Density, string][] = [["compact", "Compact"], ["default", "Default"], ["comfortable", "Comfortable"]];

function read(key: string): string | null { try { return localStorage.getItem(key); } catch { return null; } }
function write(key: string, v: string): void { try { localStorage.setItem(key, v); } catch { /* private window */ } }

/** A reading column by default, as on the web (2026-12-17). Until then the desktop ran
 *  messages the full width of the panel; someone who chose a width keeps it. */
export function getMessageWidth(): MessageWidth {
  const v = read("message-width");
  return WIDTHS.some(([id]) => id === v) ? (v as MessageWidth) : "medium";
}
export function getDensity(): Density {
  const v = read("ui-density");
  return DENSITIES.some(([id]) => id === v) ? (v as Density) : "default";
}
export function getToolCallsExpanded(): boolean { return read("toolCallsExpanded") === "true"; }

export function applyDisplay(): void {
  const root = document.documentElement;
  root.setAttribute("data-message-width", getMessageWidth());
  root.setAttribute("data-density", getDensity());
}
export function setMessageWidth(v: MessageWidth): void { write("message-width", v); applyDisplay(); }
export function setDensity(v: Density): void { write("ui-density", v); applyDisplay(); }
/** Applies to tool calls drawn from now on; ones already on screen keep their state. */
export function setToolCallsExpanded(v: boolean): void { write("toolCallsExpanded", v ? "true" : "false"); }
