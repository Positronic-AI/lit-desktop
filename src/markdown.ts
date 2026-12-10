import { Marked } from "marked";
import { markedHighlight } from "marked-highlight";
import hljs from "highlight.js";
import DOMPurify from "dompurify";
import { getServer } from "./api";

const marked = new Marked(
  markedHighlight({
    emptyLangClass: "hljs",
    langPrefix: "hljs language-",
    highlight(code, lang) {
      if (lang && hljs.getLanguage(lang)) {
        return hljs.highlight(code, { language: lang }).value;
      }
      return hljs.highlightAuto(code).value;
    },
  })
);

marked.setOptions({
  gfm: true,
  breaks: true,
  async: false,
});

/** `baseUrl`: the server the message lives on. A tab standing on app.lit.ai
 *  must resolve `/mux/channel-uploads/…` against app.lit.ai, not the app-active
 *  (local) connection — every image in a remote tab was broken (2026-11-01). */
export function renderMarkdown(text: string, baseUrl?: string): string {
  // Resolve relative image URLs to the server the message lives on
  const serverUrl = (baseUrl || getServer().url).replace(/\/+$/, "");
  const resolved = text.replace(
    /!\[([^\]]*)\]\((\/mux\/[^)]+)\)/g,
    (_, alt, path) => `![${alt}](${serverUrl}${path})`
  );

  const raw = marked.parse(resolved);
  if (typeof raw !== "string") return "";
  const clean = DOMPurify.sanitize(raw, {
    ADD_TAGS: ["code", "pre", "span", "img"],
    ADD_ATTR: ["class", "src", "alt"],
  });
  // A copy button on every code block, as in the web app. Added after sanitising,
  // from fixed markup; one listener (below) serves them all, so a re-render while a
  // reply streams needs nothing rebound.
  return clean.replace(/<pre>(?=<code)/g, `<pre class="has-code-copy">${COPY_BTN}`);
}

const COPY_SVG = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>`;
const DONE_SVG = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;
const COPY_BTN = `<button type="button" class="code-copy-btn" data-testid="code-copy" aria-label="Copy" title="Copy">${COPY_SVG}</button>`;

if (typeof document !== "undefined") {
  document.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement | null)?.closest?.(".code-copy-btn") as HTMLButtonElement | null;
    const code = btn?.parentElement?.querySelector(":scope > code");
    if (!btn || !code) return;
    e.preventDefault();
    e.stopPropagation();
    const text = (code.textContent || "").replace(/\n$/, "");
    navigator.clipboard.writeText(text).then(
      () => { btn.innerHTML = DONE_SVG; btn.title = "Copied"; },
      () => { btn.title = "Could not copy"; },
    ).finally(() => setTimeout(() => { btn.innerHTML = COPY_SVG; btn.title = "Copy"; }, 1500));
  }, true);
}
