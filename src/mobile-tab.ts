// Settings → Mobile: the web app's "Link a phone". A phone pairs with a
// server, so the code is minted on the server Setup is configuring. The QR is
// drawn here from the address this app reaches that server by: the server's
// own picture carries the address of whoever asked, which for this app is not
// a web address a phone can use.

import qrcode from "qrcode-generator";
import { type Scope, createDeviceLink } from "./api";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** The server's address as a phone should dial it. */
export function serverMuxUrl(scope: Scope): string {
  return `${scope.connection.url.replace(/\/+$/, "")}/mux`;
}

function qrDataUrl(text: string): string {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  return `data:image/svg+xml;utf8,${encodeURIComponent(qr.createSvgTag({ cellSize: 6, margin: 0, scalable: true }))}`;
}

export function renderMobileTab(host: HTMLElement, scope: Scope): void {
  const local = scope.connection.id === "local";
  let minting = false;
  let note = "";
  let link: { url: string; token: string } | null = null;

  function draw(): void {
    host.innerHTML = "";
    host.appendChild(el("h3", "setup-section-title", "Mobile"));
    host.appendChild(el("div", "theme-label", "Link a phone"));
    if (local) {
      const p = el("p", "settings-intro",
        "A phone pairs with a server, not with this app. Add a server under System and select it; this tab then makes a pairing code for it.");
      p.dataset.testid = "mobile-local";
      host.appendChild(p);
      return;
    }
    host.appendChild(el("p", "settings-intro",
      `Pair the LIT mobile app with ${scope.connection.name}: generate a code, then scan it from the app (+ → Pair). ` +
      "Each code is a new phone credential for your account."));
    const gen = el("button", "settings-primary-btn",
      minting ? "Generating…" : link ? "Generate a new code" : "Generate pairing code");
    gen.dataset.testid = "mobile-generate";
    gen.disabled = minting;
    gen.addEventListener("click", async () => {
      minting = true; note = ""; draw();
      try {
        const p = await createDeviceLink(scope);
        link = { url: serverMuxUrl(scope), token: p.token };
      } catch (e) {
        note = /AUTH_REQUIRED/.test(String(e))
          ? `Sign in to ${scope.connection.name} under System first.`
          : `Could not create a pairing code. ${e instanceof Error ? e.message : e}`;
      }
      minting = false; draw();
    });
    host.appendChild(gen);
    if (note) host.appendChild(el("div", "acct-note", note));
    if (!link) return;
    let name = scope.connection.name;
    try { name = new URL(scope.connection.url).hostname; } catch { /* keep the row's name */ }
    const img = el("img", "mobile-qr");
    img.alt = "Pairing code";
    img.dataset.testid = "mobile-qr";
    img.src = qrDataUrl(JSON.stringify({ url: link.url, token: link.token, name, kind: "server" }));
    host.appendChild(img);
    const manual = el("p", "settings-intro mobile-manual", `Manual entry — URL: ${link.url} · Token: ${link.token}`);
    host.appendChild(manual);
    host.appendChild(el("div", "acct-meta", "The token is a credential for your account; treat it like a password."));
  }

  draw();
}
