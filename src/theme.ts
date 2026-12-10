// Theme: light/dark mode plus a color preset. The presets are the web app's
// (lit-server services/settings.service.ts COLOR_PRESETS), five colors each;
// the desktop's stylesheet variables are derived from those five. No preset =
// the stylesheet's own palette, which is what the app has always looked like.

export type ThemeMode = "light" | "dark";
export type ColorPreset =
  | "solarized" | "dracula" | "nord" | "gruvbox" | "onedark"
  | "github" | "catppuccin" | "tokyonight" | "terminal";

export interface Five { bg: string; text: string; primary: string; card: string; code: string; userBubbleText?: string }

export const PRESET_NAMES: [ColorPreset, string][] = [
  ["solarized", "Solarized"], ["dracula", "Dracula"], ["nord", "Nord"], ["gruvbox", "Gruvbox"],
  ["onedark", "One Dark"], ["github", "GitHub"], ["catppuccin", "Catppuccin"],
  ["tokyonight", "Tokyo Night"], ["terminal", "Terminal"],
];

export const COLOR_PRESETS: Record<ThemeMode, Record<ColorPreset, Five>> = {
  light: {
    solarized:  { bg: "#fdf6e3", text: "#657b83", primary: "#2aa198", card: "#eee8d5", code: "#eee8d5" },
    dracula:    { bg: "#f8f8f2", text: "#282a36", primary: "#bd93f9", card: "#f0f0f0", code: "#e8e8e8" },
    nord:       { bg: "#eceff4", text: "#2e3440", primary: "#5e81ac", card: "#e5e9f0", code: "#d8dee9" },
    gruvbox:    { bg: "#fbf1c7", text: "#3c3836", primary: "#d65d0e", card: "#f2e5bc", code: "#ebdbb2" },
    terminal:   { bg: "#f0f0f0", text: "#1a1a1a", primary: "#00aa00", card: "#e8e8e8", code: "#1a1a1a" },
    onedark:    { bg: "#fafafa", text: "#383a42", primary: "#4078f2", card: "#f0f0f0", code: "#e5e5e6" },
    github:     { bg: "#ffffff", text: "#24292f", primary: "#0969da", card: "#f6f8fa", code: "#f6f8fa" },
    catppuccin: { bg: "#eff1f5", text: "#4c4f69", primary: "#8839ef", card: "#e6e9ef", code: "#dce0e8" },
    tokyonight: { bg: "#d5d6db", text: "#343b58", primary: "#34548a", card: "#c8c9ce", code: "#c0c1c6" },
  },
  dark: {
    solarized:  { bg: "#002b36", text: "#839496", primary: "#2aa198", card: "#073642", code: "#00121d" },
    dracula:    { bg: "#282a36", text: "#f8f8f2", primary: "#bd93f9", card: "#44475a", code: "#1e1f29" },
    nord:       { bg: "#2e3440", text: "#eceff4", primary: "#88c0d0", card: "#3b4252", code: "#242933" },
    gruvbox:    { bg: "#282828", text: "#ebdbb2", primary: "#fe8019", card: "#3c3836", code: "#1d2021" },
    terminal:   { bg: "#0a0a0a", text: "#33ff33", primary: "#33ff33", card: "#1a1a1a", code: "#0a0a0a" },
    onedark:    { bg: "#282c34", text: "#abb2bf", primary: "#61afef", card: "#21252b", code: "#1e2127" },
    github:     { bg: "#0d1117", text: "#c9d1d9", primary: "#58a6ff", card: "#161b22", code: "#0d1117" },
    catppuccin: { bg: "#1e1e2e", text: "#cdd6f4", primary: "#cba6f7", card: "#313244", code: "#181825" },
    tokyonight: { bg: "#1a1b26", text: "#c0caf5", primary: "#7aa2f7", card: "#24283b", code: "#16161e" },
  },
};

const MODE_KEY = "lit-theme";
const PRESET_KEY = "lit-color-preset";
const CUSTOM_KEY = "custom-colors";   // the web app's key and shape
const VARS = [
  "--bg-primary", "--bg-secondary", "--bg-tertiary", "--bg-input", "--text-primary", "--text-secondary",
  "--text-muted", "--accent", "--accent-hover", "--border", "--channel-active", "--message-bg", "--code-bg",
  "--scrollbar-thumb", "--user-bubble", "--user-bubble-text",
];

function rgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
/** `a` moved `t` of the way toward `b`. */
function mix(a: string, b: string, t: number): string {
  const [x, y] = [rgb(a), rgb(b)];
  return "#" + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, "0")).join("");
}
function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [l1, l2] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (l1 + 0.05) / (l2 + 0.05);
}

export function derive(c: Five): Record<string, string> {
  const [r, g, b] = rgb(c.primary);
  const border = mix(c.bg, c.text, 0.18);
  return {
    "--bg-primary": c.bg,
    "--bg-secondary": c.card,
    "--bg-tertiary": mix(c.card, c.text, 0.08),
    "--bg-input": c.bg,
    "--text-primary": c.text,
    "--text-secondary": mix(c.text, c.bg, 0.3),
    "--text-muted": mix(c.text, c.bg, 0.5),
    "--accent": c.primary,
    "--accent-hover": mix(c.primary, c.text, 0.2),
    "--border": border,
    "--channel-active": `rgba(${r}, ${g}, ${b}, 0.12)`,
    "--message-bg": c.card,
    // A preset whose code color would hide the text (Terminal, light) falls back to the card.
    "--code-bg": contrast(c.code, c.text) >= 3 ? c.code : c.card,
    "--scrollbar-thumb": border,
    "--user-bubble": c.primary,
    "--user-bubble-text": c.userBubbleText || (contrast(c.primary, "#ffffff") >= contrast(c.primary, "#111111") ? "#ffffff" : "#111111"),
  };
}

function read(key: string): string | null { try { return localStorage.getItem(key); } catch { return null; } }
function write(key: string, v: string | null): void {
  try { if (v === null) localStorage.removeItem(key); else localStorage.setItem(key, v); } catch { /* private window */ }
}

export function getMode(): ThemeMode {
  const saved = read(MODE_KEY);
  if (saved === "light" || saved === "dark") return saved;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}
export function getPreset(): ColorPreset | null {
  const p = read(PRESET_KEY);
  return p && p in COLOR_PRESETS.dark ? (p as ColorPreset) : null;
}

const HEX = /^#[0-9a-f]{6}$/i;
/** The person's own colors, when set. They take the place of a preset, as in the web app. */
export function getCustom(): Five | null {
  try {
    const c = JSON.parse(read(CUSTOM_KEY) || "null");
    if (!c || !["bg", "text", "primary", "card", "code"].every((k) => HEX.test(c[k] || ""))) return null;
    return { bg: c.bg, text: c.text, primary: c.primary, card: c.card, code: c.code,
             ...(HEX.test(c.userBubbleText || "") ? { userBubbleText: c.userBubbleText } : {}) };
  } catch { return null; }
}
/** The five colors now painted: custom, else the preset, else the Default tile's for this mode. */
export function activeColors(): Five {
  const mode = getMode(), preset = getPreset();
  return getCustom() || (preset ? COLOR_PRESETS[mode][preset] : DEFAULT_COLORS[mode]);
}
export const DEFAULT_COLORS: Record<ThemeMode, Five> = {
  light: { bg: "#fafafa", text: "#383a42", primary: "#4078f2", card: "#f0f0f0", code: "#e5e5e6" },
  dark: { bg: "#282c34", text: "#abb2bf", primary: "#61afef", card: "#21252b", code: "#1e2127" },
};
/** Change one color. Starts from what is on screen, and clears the preset. A value that is not #rrggbb is ignored. */
export function setCustomColor(key: keyof Five, value: string): boolean {
  const v = value.trim().toLowerCase();
  if (!HEX.test(v)) return false;
  const next = { ...activeColors(), [key]: v };
  write(PRESET_KEY, null);
  write(CUSTOM_KEY, JSON.stringify(next));
  applyTheme();
  return true;
}
export function clearCustom(): void { write(CUSTOM_KEY, null); applyTheme(); }

const listeners = new Set<(mode: ThemeMode) => void>();
/** Called after every change (mode or preset) with the mode now in force. */
export function onThemeChange(fn: (mode: ThemeMode) => void): void { listeners.add(fn); }

/** Paint the saved mode and preset onto the document. */
export function applyTheme(): void {
  const mode = getMode();
  const root = document.documentElement;
  root.setAttribute("data-theme", mode);
  const preset = getPreset();
  for (const v of VARS) root.style.removeProperty(v);
  const colors = getCustom() || (preset ? COLOR_PRESETS[mode][preset] : null);
  if (colors) for (const [k, v] of Object.entries(derive(colors))) root.style.setProperty(k, v);
  listeners.forEach((fn) => fn(mode));
}
export function setMode(mode: ThemeMode): void { write(MODE_KEY, mode); applyTheme(); }
export function setPreset(preset: ColorPreset | null): void { write(CUSTOM_KEY, null); write(PRESET_KEY, preset); applyTheme(); }
