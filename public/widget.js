/*!
 * Chattfönstret som bäddas in på kundens webbplats.
 *
 * Läggs in med en enda rad, där "kund" är kundens id:
 *   <script src="https://ADRESSEN-TILL-CHATTSERVERN/widget.js?kund=KUNDENS-ID" defer></script>
 *
 * Fönstret ritas i en egen avskild del av sidan (Shadow DOM), så att webbplatsens
 * utseende och chattens utseende inte påverkar varandra. Inga cookies används.
 * Samtalet sparas bara i webbläsarfliken och försvinner när fliken stängs.
 *
 * Kunder med kontaktformulär får knapparna "Ring upp mig" och "Skicka meddelande". Det som skrivs
 * i formuläret skickas direkt till kunden och aldrig till AI:n.
 */
(() => {
  "use strict";
  if (window.__chattWidgetLoaded) return;
  window.__chattWidgetLoaded = true;

  // currentScript saknas om skriptet laddas av till exempel Google Tag Manager eller ett tillägg som fördröjer skript.
  // Då letas vår egen rad upp, och inte någon annan widget.js som webbplatsen kanske har.
  const script = document.currentScript || document.querySelector('script[src*="/widget.js?kund="]') || document.querySelector('script[src*="/widget.js"][data-kund]') || document.querySelector('script[src*="/widget.js"]');
  let api = "";
  let customer = "";
  try {
    const src = new URL(script.src, location.href);
    api = script.dataset.api || src.origin;
    customer = (script.dataset.kund || src.searchParams.get("kund") || "").toLowerCase();
  } catch {
    return;
  }
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(customer)) {
    console.warn("Chatten: kundens id saknas. Lägg till ?kund=... i adressen till widget.js.");
    return;
  }
  api = api.replace(/\/+$/, "") + "/api/k/" + customer;

  const STORAGE_KEY = "chatt-samtal-v1-" + customer;
  const REQUEST_TIMEOUT_MS = 60000;

  /** @type {{role: "user"|"assistant", content: string, api: boolean, contact?: boolean, rated?: string}[]} */
  let messages = [];
  let isOpen = false;
  let busy = false;
  let settings = null;

  function load() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || "null");
      if (saved && Array.isArray(saved.messages)) {
        messages = saved.messages.filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string");
        isOpen = Boolean(saved.open);
      }
    } catch {
      /* Utan lagring fungerar chatten ändå, men samtalet följer inte med mellan sidor. */
    }
  }

  /** Räknar ett betyg, ett knapptryck eller ett länkklick. Bara vad som hände skickas, aldrig samtalet. */
  function sendEvent(event) {
    try {
      fetch(api + "/event", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(event), keepalive: true }).catch(() => {});
    } catch {
      /* statistiken får aldrig störa chatten */
    }
  }

  // Inget sparas förrän besökaren har öppnat chatten eller skrivit något. Då skriver widgeten ingenting
  // i webbläsaren för besökare som aldrig använder chatten, och en tom chatt tar bort det som sparats.
  function save() {
    try {
      if (!isOpen && messages.length === 0) sessionStorage.removeItem(STORAGE_KEY);
      else sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ messages, open: isOpen }));
    } catch {
      /* se ovan */
    }
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === false || value == null) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else node.setAttribute(key, value === true ? "" : value);
    }
    for (const child of children || []) node.append(child);
    return node;
  }

  const ICONS = {
    chat: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8.5 8.5 0 0 1-12.3 7.6L3 21l1.5-5.2A8.5 8.5 0 1 1 21 12Z"/></svg>',
    close: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
    send: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
    up: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/></svg>',
    down: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/></svg>',
    open: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg>',
    reset: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>',
    phone: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2Z"/></svg>',
    mail: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/></svg>',
  };

  function icon(name) {
    const span = document.createElement("span");
    span.className = "icon";
    span.innerHTML = ICONS[name];
    return span;
  }

  /** Kortare visningstext för en länk: "billdalstrafikskola.se/priser". */
  function linkLabel(url) {
    try {
      const u = new URL(url);
      const label = (u.host.replace(/^www\./, "") + u.pathname).replace(/\/+$/, "");
      return label.length > 36 ? label.slice(0, 35) + "…" : label;
    } catch {
      return url;
    }
  }

  /** Gör text med länkar, e-postadresser, telefonnummer och **fetstil** till säkra element. */
  function inline(text) {
    const fragment = document.createDocumentFragment();
    const pattern = /(https?:\/\/[^\s<>"']+)|([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})|((?:\+46|0)\d{1,3}[ -]?\d{2,3}(?:[ -]?\d{2,3}){1,3})|\*\*([^*\n]+)\*\*/g;
    let last = 0;
    let m;
    while ((m = pattern.exec(text)) !== null) {
      if (m.index > last) fragment.append(text.slice(last, m.index));
      if (m[1]) {
        // Skiljetecken direkt efter en adress hör till meningen, inte till adressen.
        const trailing = (/[.,;:!?)\]]+$/.exec(m[1]) || [""])[0];
        const url = m[1].slice(0, m[1].length - trailing.length);
        fragment.append(el("a", { href: url, target: "_blank", rel: "noopener noreferrer", text: linkLabel(url) }));
        if (trailing) fragment.append(trailing);
      } else if (m[2]) {
        fragment.append(el("a", { href: "mailto:" + m[2], text: m[2] }));
      } else if (m[3]) {
        fragment.append(el("a", { href: "tel:" + m[3].replace(/[^\d+]/g, ""), text: m[3] }));
      } else {
        fragment.append(el("strong", { text: m[4] }));
      }
      last = pattern.lastIndex;
    }
    if (last < text.length) fragment.append(text.slice(last));
    return fragment;
  }

  /** Stycken och punktlistor. All text sätts som text, aldrig som HTML. */
  function renderText(text) {
    const fragment = document.createDocumentFragment();
    let list = null;
    let paragraph = null;
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      const bullet = /^(?:[-•*]|\d+[.)])\s+(.*)$/.exec(line);
      if (bullet) {
        paragraph = null;
        if (!list) fragment.append((list = el("ul")));
        list.append(el("li", {}, [inline(bullet[1])]));
      } else if (!line) {
        list = null;
        paragraph = null;
      } else {
        list = null;
        if (paragraph) paragraph.append(el("br"), inline(line));
        else fragment.append((paragraph = el("p", {}, [inline(line)])));
      }
    }
    return fragment;
  }

  const CSS = `
    :host { all: initial; font-family: inherit; }
    * { box-sizing: border-box; }
    .root {
      --primary: #242C3F; --primary-text: #fff; --accent: #35972C; --accent-text: #fff;
      --text: #1f2430; --muted: #5d6472; --surface: #fff; --bubble: #f1f3f6; --border: #dfe3ea;
      font-family: inherit; font-size: 16px; line-height: 1.45; color: var(--text);
      position: fixed; right: 20px; bottom: var(--chat-bottom, 20px); z-index: 99990;
    }
    .root.left { right: auto; left: 20px; }
    .root.left .panel { right: auto; left: 0; }
    button { font: inherit; color: inherit; cursor: pointer; border: 0; background: none; padding: 0; }
    button:focus-visible, a:focus-visible, textarea:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
    .icon { display: inline-flex; }

    .launcher {
      display: inline-flex; align-items: center; gap: 10px; min-height: 52px; padding: 0 20px 0 16px;
      background: var(--accent); color: var(--accent-text); border-radius: 999px; font-weight: 700;
      box-shadow: 0 6px 20px rgba(20, 28, 45, .28); transition: transform .15s ease;
    }
    .launcher:hover { transform: translateY(-2px); }
    .root.outline .launcher { box-shadow: 0 0 0 2px var(--primary), 0 6px 20px rgba(20, 28, 45, .28); }

    /* Bild på assistenten. Går den inte att ladda visas pratbubblan som vanligt. */
    .avatar { display: block; flex: none; border-radius: 50%; object-fit: cover; background: var(--bubble); }
    .launcher .avatar { width: 40px; height: 40px; }
    .root.has-avatar .launcher { padding-left: 6px; }
    .header .avatar { width: 40px; height: 40px; box-shadow: 0 0 0 2px rgba(255, 255, 255, .2); }
    .bot { align-self: flex-start; display: flex; align-items: flex-end; gap: 8px; max-width: 94%; }
    .bot .avatar { width: 28px; height: 28px; }
    .bot .msg { align-self: auto; max-width: 100%; min-width: 0; }
    .root.has-avatar .rate { margin-left: 40px; }
    .launcher .icon.fallback { display: none; }
    .root.no-avatar .avatar { display: none; }
    .root.no-avatar .launcher .icon.fallback { display: inline-flex; }
    .root.no-avatar .launcher { padding-left: 16px; }
    .root.no-avatar .bot { gap: 0; }
    .root.no-avatar .rate { margin-left: 4px; }

    .panel {
      position: absolute; right: 0; bottom: 0; width: 384px; max-width: calc(100vw - 24px);
      height: min(620px, calc(100vh - var(--chat-bottom, 20px) - 20px)); height: min(620px, calc(100dvh - var(--chat-bottom, 20px) - 20px));
      display: flex; flex-direction: column; background: var(--surface); border-radius: 16px; overflow: hidden;
      box-shadow: 0 16px 48px rgba(20, 28, 45, .32); border: 1px solid var(--border);
    }
    [hidden] { display: none !important; }

    .header { display: flex; align-items: center; gap: 8px; padding: 14px 12px 14px 18px; background: var(--primary); color: var(--primary-text); }
    .title { flex: 1; min-width: 0; }
    .title strong { display: block; font-size: 16px; line-height: 1.25; }
    .title span { display: block; font-size: 13px; opacity: .85; }
    .header button { width: 40px; height: 40px; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; }
    .header button:hover { background: rgba(255, 255, 255, .14); }
    .header button:focus-visible { outline-color: #fff; }

    /* Knapparna delar på bredden. Får de inte plats bryts de till en ny rad i stället för att klippas. */
    .actions { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 12px; border-bottom: 1px solid var(--border); background: var(--surface); }
    .actions a, .actions button {
      flex: 1 1 auto; display: inline-flex; align-items: center; justify-content: center; gap: 3px; min-height: 36px; padding: 0 10px;
      border-radius: 999px; background: var(--accent); color: var(--accent-text); font-size: 13.5px; font-weight: 600;
      text-decoration: none; white-space: nowrap; transition: filter .15s ease;
    }
    .actions a .icon svg { width: 13px; height: 13px; }
    .actions a:hover, .actions button:hover { filter: brightness(.94); }
    .actions button { gap: 6px; }

    /* Knapparna till kontaktformuläret under ett svar. */
    .contactrow { align-self: flex-start; display: flex; flex-wrap: wrap; gap: 6px; margin: -2px 0 4px; }
    .root.has-avatar .contactrow { margin-left: 36px; }
    .root.no-avatar .contactrow { margin-left: 0; }
    .contactrow button {
      display: inline-flex; align-items: center; gap: 6px; min-height: 36px; padding: 0 12px; border-radius: 999px;
      border: 1px solid var(--border); background: var(--surface); font-size: 14px; font-weight: 600;
    }
    .contactrow button:hover { border-color: var(--accent); background: var(--bubble); }

    /* Kontaktformuläret. Det ersätter samtalet tills det skickas eller stängs. */
    .leadform { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 12px; overscroll-behavior: contain; }
    .leadform h2 { margin: 0; font-size: 17px; line-height: 1.3; }
    .leadform .intro { margin: -6px 0 0; font-size: 14px; color: var(--muted); }
    .field { display: flex; flex-direction: column; gap: 4px; }
    .field label { font-size: 13.5px; font-weight: 600; }
    .field label span { font-weight: 400; color: var(--muted); }
    .field input, .field select, .field textarea {
      font: inherit; font-size: 16px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 10px;
      background: var(--surface); color: var(--text); width: 100%;
    }
    .field textarea { min-height: 84px; resize: vertical; }
    .field input:focus-visible, .field select:focus-visible, .field textarea:focus-visible { outline: 3px solid var(--accent); outline-offset: 1px; }
    .check { display: flex; gap: 8px; align-items: flex-start; font-size: 14px; }
    .check input { width: 18px; height: 18px; margin: 2px 0 0; flex: none; accent-color: var(--primary); }
    .consent { margin: 0; font-size: 12.5px; line-height: 1.45; color: var(--muted); }
    .consent a { color: inherit; }
    .formerror { margin: 0; padding: 8px 12px; border-radius: 10px; background: #fdecea; color: #8a1c13; font-size: 14px; }
    .buttons { display: flex; gap: 8px; margin-top: 2px; }
    .buttons .primary { flex: 1; min-height: 46px; border-radius: 12px; background: var(--accent); color: var(--accent-text); font-weight: 700; }
    .buttons .primary:disabled { opacity: .55; cursor: default; }
    .buttons .secondary { min-height: 46px; padding: 0 16px; border-radius: 12px; border: 1px solid var(--border); }
    /* Fältet som bara robotar fyller i. Det syns inte och nås inte med tangentbordet. */
    .hp { position: absolute; left: -10000px; top: auto; width: 1px; height: 1px; overflow: hidden; }

    .log { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 10px; overscroll-behavior: contain; }
    .msg { max-width: 88%; padding: 10px 14px; border-radius: 16px; overflow-wrap: anywhere; }
    .msg p { margin: 0; }
    .msg p + p, .msg p + ul, .msg ul + p { margin-top: 8px; }
    .msg ul { margin: 0; padding-left: 20px; }
    .msg li + li { margin-top: 4px; }
    .msg a { color: inherit; text-decoration: underline; text-underline-offset: 2px; font-weight: 600; }
    .assistant { align-self: flex-start; background: var(--bubble); border-bottom-left-radius: 4px; }
    .user { align-self: flex-end; background: var(--primary); color: var(--primary-text); border-bottom-right-radius: 4px; white-space: pre-wrap; }
    .error { align-self: flex-start; background: #fdecea; color: #8a1c13; border-bottom-left-radius: 4px; }

    .rate { align-self: flex-start; display: flex; align-items: center; gap: 2px; margin: -4px 0 2px 4px; }
    .rate button { width: 30px; height: 30px; border-radius: 8px; color: var(--muted); display: inline-flex; align-items: center; justify-content: center; }
    .rate button:hover:not(:disabled) { background: var(--bubble); color: var(--text); }
    .rate button[aria-pressed="true"] { background: var(--bubble); color: var(--text); }
    .rate button:disabled { cursor: default; }
    .rate span { font-size: 12px; color: var(--muted); margin-left: 4px; }

    .typing { display: inline-flex; gap: 5px; padding: 14px; }
    .typing i { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); animation: blink 1.2s infinite ease-in-out; }
    .typing i:nth-child(2) { animation-delay: .15s; }
    .typing i:nth-child(3) { animation-delay: .3s; }
    .typing .who { align-self: center; margin-left: 4px; font-size: 13px; line-height: 1; color: var(--muted); }
    @keyframes blink { 0%, 80%, 100% { opacity: .25; } 40% { opacity: 1; } }

    .suggestions { display: flex; flex-wrap: wrap; gap: 8px; padding: 0 16px 12px; }
    .suggestions button { padding: 8px 14px; border: 1px solid var(--border); border-radius: 999px; font-size: 14px; background: var(--surface); text-align: left; }
    .suggestions button:hover { border-color: var(--accent); }

    form { display: flex; align-items: flex-end; gap: 8px; padding: 12px; border-top: 1px solid var(--border); }
    textarea {
      flex: 1; resize: none; min-height: 44px; max-height: 120px; padding: 10px 12px; font: inherit; font-size: 16px; line-height: 1.4;
      color: var(--text); background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
    }
    textarea::placeholder { color: var(--muted); }
    .send { width: 44px; height: 44px; flex: none; border-radius: 12px; background: var(--accent); color: var(--accent-text); display: inline-flex; align-items: center; justify-content: center; }
    .send:disabled { opacity: .45; cursor: default; }

    .note { margin: 0; padding: 0 14px 12px; font-size: 12px; line-height: 1.4; color: var(--muted); }
    .note a { color: inherit; }
    .powered { margin: -8px 0 0; padding: 0 14px 10px; font-size: 11px; line-height: 1.4; color: var(--muted); opacity: 0.85; }
    .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

    @media (max-width: 520px) {
      .root { right: 12px; bottom: var(--chat-bottom, 12px); }
      .root.left { right: auto; left: 12px; }
      /* Öppen chatt fyller skärmen och ska ligga över hemsidans egna knappar, till exempel cookie-knappen. */
      .root.open { z-index: 2147483640; }
      .panel { position: fixed; inset: 0; width: 100%; max-width: none; height: 100%; border-radius: 0; border: 0; }
      .header { padding-top: max(14px, env(safe-area-inset-top)); }
      form { padding-bottom: max(12px, env(safe-area-inset-bottom)); }
    }
    @media (prefers-reduced-motion: reduce) {
      .launcher { transition: none; }
      .typing i { animation: none; opacity: .6; }
    }
  `;

  function build() {
    const host = el("div", { id: "chatt-widget" });
    const shadow = host.attachShadow({ mode: "open" });
    const root = el("div", { class: "root" });
    const c = settings.colors || {};
    if (c.primary) root.style.setProperty("--primary", c.primary);
    if (c.primaryText) root.style.setProperty("--primary-text", c.primaryText);
    if (c.accent) root.style.setProperty("--accent", c.accent);
    if (c.accentText) root.style.setProperty("--accent-text", c.accentText);
    // Kundens hemsida kan ha en egen knapp i hörnet. Då flyttas chattknappen.
    const pos = settings.position;
    if (pos && typeof pos.bottom === "number" && pos.bottom >= 0 && pos.bottom <= 400) root.style.setProperty("--chat-bottom", pos.bottom + "px");
    if (pos && pos.side === "left") root.classList.add("left");
    if (settings.launcherOutline === true) root.classList.add("outline");

    // Assistentens namn och bild, till exempel "Bosse". Båda får saknas.
    const assistantName = typeof settings.assistantName === "string" ? settings.assistantName.trim() : "";
    const avatarUrl = typeof settings.avatarUrl === "string" && /^https?:\/\//i.test(settings.avatarUrl) ? settings.avatarUrl : "";
    if (avatarUrl) root.classList.add("has-avatar");
    function avatar() {
      const img = el("img", { class: "avatar", src: avatarUrl, alt: "", decoding: "async" });
      img.addEventListener("error", () => root.classList.add("no-avatar"), { once: true });
      return img;
    }

    const chatIcon = icon("chat");
    if (avatarUrl) chatIcon.classList.add("fallback");
    const launcher = el("button", { class: "launcher", type: "button", "aria-haspopup": "dialog", "aria-expanded": "false" }, [
      avatarUrl ? avatar() : null,
      chatIcon,
      el("span", { text: assistantName ? "Fråga " + assistantName : "Fråga oss" }),
    ].filter(Boolean));

    const resetButton = el("button", { type: "button", "aria-label": "Börja om samtalet", title: "Börja om" }, [icon("reset")]);
    const closeButton = el("button", { type: "button", "aria-label": "Stäng chatten", title: "Stäng" }, [icon("close")]);
    const header = el("div", { class: "header" }, [
      avatarUrl ? avatar() : null,
      el("div", { class: "title" }, [
        el("strong", { text: assistantName || settings.name }),
        el("span", { text: assistantName ? "AI-assistent · " + settings.name : "AI-assistent" }),
      ]),
      resetButton,
      closeButton,
    ].filter(Boolean));

    // Fasta knappar, till exempel "Boka rum". De öppnar kundens egna sidor i en ny flik.
    const actionLinks = (settings.actions || []).filter((a) => a && a.label && /^https?:\/\//i.test(a.url)).slice(0, 3);
    // Kontaktformuläret: ämnena kommer från servern. Saknas formuläret visas inga knappar.
    const leads = settings.leads && Array.isArray(settings.leads.topics) ? settings.leads : null;
    const topics = leads ? leads.topics.filter((t) => typeof t === "string" && t.trim()).slice(0, 6) : [];
    const leadButton = (kind) =>
      el("button", { type: "button", class: "lead" }, [icon(kind === "call" ? "phone" : "mail"), el("span", { text: kind === "call" ? "Ring upp mig" : "Skicka meddelande" })]);
    const leadButtons = leads ? [leadButton("call"), leadButton("mail")] : [];
    const actions = el(
      "nav",
      { class: "actions", "aria-label": "Snabblänkar" },
      [
        ...actionLinks.map((a) => {
          const link = el("a", { href: a.url, target: "_blank", rel: "noopener noreferrer" }, [el("span", { text: a.label }), icon("open")]);
          link.addEventListener("click", () => sendEvent({ type: "action", label: a.label }));
          return link;
        }),
        ...leadButtons,
      ],
    );
    actions.hidden = actionLinks.length === 0 && leadButtons.length === 0;

    const log = el("div", { class: "log", role: "log", "aria-live": "polite", "aria-label": "Samtal" });
    const suggestions = el("div", { class: "suggestions" });
    const textarea = el("textarea", {
      rows: "1",
      placeholder: "Skriv din fråga …",
      "aria-label": "Skriv din fråga",
      maxlength: String(settings.maxMessageChars || 600),
      enterkeyhint: "send",
    });
    const send = el("button", { class: "send", type: "submit", "aria-label": "Skicka" }, [icon("send")]);
    const form = el("form", {}, [textarea, send]);
    // Länken till integritetspolicyn visas bara när kunden har en.
    const note = el("p", { class: "note" }, [
      settings.disclaimer + (settings.privacyUrl ? " " : ""),
      settings.privacyUrl ? el("a", { href: settings.privacyUrl, target: "_blank", rel: "noopener noreferrer", text: "Integritetspolicy" }) : "",
    ]);
    // Raden "Drivs av …". Namnet kommer från servern och skrivs som text, aldrig som HTML.
    const poweredName = typeof settings.poweredBy === "string" ? settings.poweredBy.trim().slice(0, 40) : "";
    const powered = poweredName ? el("p", { class: "powered", text: "Drivs av " + poweredName }) : null;
    const dialogLabel = "Chatt med " + (assistantName ? assistantName + ", " : "") + settings.name + "s AI-assistent";
    const leadView = el("div", { class: "leadform", hidden: true });
    const panel = el("div", { class: "panel", role: "dialog", "aria-label": dialogLabel, hidden: true }, [
      header,
      actions,
      log,
      leadView,
      suggestions,
      form,
      note,
      ...(powered ? [powered] : []),
    ]);

    root.append(launcher, panel);
    shadow.append(el("style", { text: CSS }), root);
    document.body.append(host);

    /** Lägger ett meddelande från assistenten i samtalet, med bilden bredvid om det finns en. */
    function fromBot(node) {
      log.append(avatarUrl ? el("div", { class: "bot" }, [avatar(), node]) : node);
    }

    function bubble(role, content) {
      const node = el("div", { class: "msg " + role });
      if (role === "user") {
        node.textContent = content;
        log.append(node);
      } else {
        node.append(renderText(content));
        fromBot(node);
      }
      return node;
    }

    /** Tumme upp och ner under ett riktigt svar. Betyget sparas på meddelandet, så att det syns efter sidbyte. */
    function rating(message) {
      const row = el("div", { class: "rate", role: "group", "aria-label": "Var svaret till hjälp?" });
      const draw = () => {
        row.replaceChildren();
        for (const [value, label] of [["up", "Bra svar"], ["down", "Dåligt svar"]]) {
          const button = el("button", { type: "button", "aria-label": label, title: label, "aria-pressed": String(message.rated === value) }, [icon(value)]);
          if (message.rated) button.disabled = true;
          button.addEventListener("click", () => {
            if (message.rated) return;
            message.rated = value;
            save();
            sendEvent({ type: "feedback", value });
            draw();
          });
          row.append(button);
        }
        if (message.rated) row.append(el("span", { text: message.rated === "up" ? "Tack!" : "Tack, vi tittar på det." }));
      };
      draw();
      log.append(row);
    }

    /** Knapparna till kontaktformuläret, under ett svar där AI:n föreslår kontakt. */
    function contactRow() {
      if (!leads) return;
      const call = el("button", { type: "button" }, [icon("phone"), el("span", { text: "Ring upp mig" })]);
      const mail = el("button", { type: "button" }, [icon("mail"), el("span", { text: "Skicka meddelande" })]);
      call.addEventListener("click", () => openLead("call"));
      mail.addEventListener("click", () => openLead("mail"));
      log.append(el("div", { class: "contactrow", role: "group", "aria-label": "Kontakta " + settings.name }, [call, mail]));
    }

    let leadOpen = false;
    let leadBusy = false;

    /** Ett fält i formuläret med etikett. */
    function field(label, input, optional) {
      const id = "f-" + Math.random().toString(36).slice(2, 9);
      input.id = id;
      return el("div", { class: "field" }, [el("label", { for: id }, [label, optional ? el("span", { text: " (valfritt)" }) : ""]), input]);
    }

    /** Öppnar kontaktformuläret: "call" för Ring upp mig, "mail" för Skicka meddelande. */
    function openLead(kind) {
      if (!leads || busy) return;
      leadOpen = true;
      sendEvent({ type: "leadopen", kind });
      const isCall = kind === "call";
      const history = messages.filter((m) => m.api);
      const name = el("input", { type: "text", name: "name", autocomplete: "name", required: true, maxlength: "80" });
      const contact = isCall
        ? el("input", { type: "tel", name: "phone", autocomplete: "tel", required: true, maxlength: "30", inputmode: "tel" })
        : el("input", { type: "email", name: "email", autocomplete: "email", required: true, maxlength: "120" });
      const company = el("input", { type: "text", name: "company", autocomplete: "organization", maxlength: "100" });
      const topic = topics.length
        ? el("select", { name: "topic" }, [el("option", { value: "", text: "Välj ämne" }), ...topics.map((t) => el("option", { value: t, text: t }))])
        : null;
      const message = el("textarea", {
        name: "message",
        rows: "3",
        maxlength: "1500",
        required: !isCall,
        placeholder: isCall ? "Till exempel vilken produkt det gäller" : "Skriv din fråga",
      });
      const include = history.length ? el("input", { type: "checkbox", name: "transcript", checked: true }) : null;
      const trap = el("input", { type: "text", name: "website", tabindex: "-1", autocomplete: "off", "aria-hidden": "true" });
      const error = el("p", { class: "formerror", role: "alert", hidden: true });
      const sendButton = el("button", { type: "submit", class: "primary", text: isCall ? "Ring upp mig" : "Skicka meddelande" });
      const cancel = el("button", { type: "button", class: "secondary", text: "Avbryt" });
      const who = assistantName || "chatten";
      const leadForm = el("form", { class: "leadform-inner", novalidate: true }, [
        el("h2", { text: isCall ? "Ring upp mig" : "Skicka ett meddelande" }),
        el("p", { class: "intro", text: isCall ? "Lämna namn och nummer så ringer vi upp dig." : "Skriv din fråga så svarar vi via e-post." }),
        field("Namn", name),
        field(isCall ? "Telefon" : "E-post", contact),
        field("Företag", company, true),
        topic ? field("Vad gäller det?", topic, true) : "",
        field("Meddelande", message, isCall),
        include ? el("label", { class: "check" }, [include, el("span", { text: "Skicka med mitt samtal med " + who + ", så vet vi vad det gäller" })]) : "",
        el("div", { class: "hp", "aria-hidden": "true" }, [el("label", { text: "Lämna tomt" }), trap]),
        el("p", { class: "consent" }, [
          "Uppgifterna går direkt till " + settings.name + " och används bara för att kontakta dig om ditt ärende. De skickas inte till AI:n." + (settings.privacyUrl ? " " : ""),
          settings.privacyUrl ? el("a", { href: settings.privacyUrl, target: "_blank", rel: "noopener noreferrer", text: "Integritetspolicy" }) : "",
        ]),
        error,
        el("div", { class: "buttons" }, [sendButton, cancel]),
      ]);
      leadForm.style.display = "contents";
      leadView.replaceChildren(leadForm);
      // Texten om AI-svar gäller inte formuläret, som går direkt till en människa.
      log.hidden = true;
      suggestions.hidden = true;
      form.hidden = true;
      note.hidden = true;
      leadView.hidden = false;
      leadView.scrollTop = 0;
      name.focus();

      cancel.addEventListener("click", () => closeLead());
      leadForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (leadBusy) return;
        error.hidden = true;
        const body = {
          type: kind,
          name: name.value,
          phone: isCall ? contact.value : "",
          email: isCall ? "" : contact.value,
          company: company.value,
          topic: topic ? topic.value : "",
          message: message.value,
          website: trap.value,
          page: location.href,
          transcript: include && include.checked ? history.slice(-20).map((m) => ({ role: m.role, content: m.content })) : [],
        };
        leadBusy = true;
        sendButton.disabled = true;
        sendButton.textContent = "Skickar …";
        try {
          const response = await fetch(api + "/lead", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
          const data = await response.json().catch(() => null);
          if (!response.ok || !data || typeof data.reply !== "string") throw new Error((data && data.error) || "");
          messages.push({ role: "assistant", content: data.reply, api: false });
          save();
          closeLead();
        } catch (err) {
          error.textContent = (err && err.message) || "Det gick inte att skicka. Kontrollera uppkopplingen och försök igen.";
          error.hidden = false;
          error.scrollIntoView({ block: "nearest" });
        } finally {
          leadBusy = false;
          sendButton.disabled = false;
          sendButton.textContent = isCall ? "Ring upp mig" : "Skicka meddelande";
        }
      });
    }

    function closeLead() {
      if (!leadOpen) return;
      leadOpen = false;
      leadView.hidden = true;
      leadView.replaceChildren();
      log.hidden = false;
      form.hidden = false;
      note.hidden = false;
      render();
      textarea.focus();
    }

    leadButtons.forEach((button, i) => button.addEventListener("click", () => openLead(i === 0 ? "call" : "mail")));

    // Klick på länkar i chattens svar räknas, men inte vilken länk eller vad som stod runt den.
    log.addEventListener("click", (event) => {
      const link = event.target && event.target.closest ? event.target.closest(".msg.assistant a[href]") : null;
      if (link) sendEvent({ type: "link" });
    });

    function scrollToEnd() {
      log.scrollTop = log.scrollHeight;
    }

    function render() {
      log.replaceChildren();
      bubble("assistant", settings.greeting);
      messages.forEach((m, i) => {
        bubble(m.role, m.content);
        if (m.role === "assistant" && m.api) rating(m);
        // Knapparna till kontaktformuläret visas bara under det senaste svaret som föreslår kontakt.
        if (m.role === "assistant" && m.contact && i === messages.length - 1) contactRow();
      });
      suggestions.replaceChildren();
      if (!messages.length) {
        for (const text of settings.suggestions || []) {
          const button = el("button", { type: "button", text });
          button.addEventListener("click", () => submit(text));
          suggestions.append(button);
        }
      }
      suggestions.hidden = messages.length > 0;
      scrollToEnd();
    }

    function setOpen(open, focus) {
      isOpen = open;
      root.classList.toggle("open", open);
      panel.hidden = !open;
      launcher.hidden = open;
      launcher.setAttribute("aria-expanded", String(open));
      save();
      if (open) {
        scrollToEnd();
        if (focus) textarea.focus();
      } else if (focus) {
        launcher.focus();
      }
    }

    function autosize() {
      textarea.style.height = "auto";
      textarea.style.height = Math.min(textarea.scrollHeight + 2, 120) + "px";
    }

    function setBusy(value) {
      busy = value;
      send.disabled = value;
      for (const button of suggestions.querySelectorAll("button")) button.disabled = value;
    }

    /** Det som skickas till servern: bara riktiga frågor och svar, inom gränsen för samtalets längd. */
    function historyForApi(question) {
      const history = messages.filter((m) => m.api).map((m) => ({ role: m.role, content: m.content }));
      history.push({ role: "user", content: question });
      const max = settings.maxHistory || 16;
      while (history.length > max) history.splice(0, 2);
      return history;
    }

    async function submit(text) {
      const question = (text || "").trim();
      if (!question || busy) return;
      setBusy(true);
      suggestions.hidden = true;
      textarea.value = "";
      autosize();
      bubble("user", question);
      const typing = el("div", { class: "msg assistant typing" }, [
        el("i"),
        el("i"),
        el("i"),
        assistantName ? el("span", { class: "who", text: assistantName + " skriver" }) : el("span", { class: "sr", text: "Assistenten skriver" }),
      ]);
      fromBot(typing);
      scrollToEnd();

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const response = await fetch(api + "/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messages: historyForApi(question) }),
          signal: controller.signal,
        });
        const data = await response.json().catch(() => null);
        (typing.closest(".bot") || typing).remove();
        if (data && typeof data.reply === "string") {
          // Standardsvar (till exempel när något stoppats) visas men skickas inte med i nästa fråga.
          const real = response.ok && data.kind === "answer";
          const reply = { role: "assistant", content: data.reply, api: real, contact: data.contact === true };
          messages.push({ role: "user", content: question, api: real }, reply);
          save();
          bubble("assistant", data.reply);
          if (real) rating(reply);
          if (reply.contact) contactRow();
        } else {
          throw new Error((data && data.error) || "Inget svar");
        }
      } catch (error) {
        (typing.closest(".bot") || typing).remove();
        const known = error && typeof error.message === "string" && /för långt|för lång/i.test(error.message);
        const node = el("div", { class: "msg error", role: "alert" });
        node.textContent = known ? error.message : "Det gick inte att skicka din fråga. Kontrollera uppkopplingen och försök igen.";
        log.append(node);
        // Lägg tillbaka frågan så att den går att skicka igen.
        log.querySelectorAll(".msg.user").forEach((n, i, all) => i === all.length - 1 && n.remove());
        textarea.value = question;
        autosize();
      } finally {
        clearTimeout(timer);
        setBusy(false);
        scrollToEnd();
        if (isOpen) textarea.focus();
      }
    }

    launcher.addEventListener("click", () => setOpen(true, true));
    closeButton.addEventListener("click", () => setOpen(false, true));
    resetButton.addEventListener("click", () => {
      if (busy || leadBusy) return;
      messages = [];
      save();
      if (leadOpen) closeLead();
      else render();
      textarea.focus();
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      submit(textarea.value);
    });
    textarea.addEventListener("input", autosize);
    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        submit(textarea.value);
      }
    });
    panel.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      // Escape stänger först formuläret, sedan chatten.
      if (leadOpen) closeLead();
      else setOpen(false, true);
    });

    render();
    setOpen(isOpen, false);
  }

  async function start() {
    try {
      const response = await fetch(api + "/status");
      if (!response.ok) return;
      settings = await response.json();
    } catch {
      return; // Går servern inte att nå visas ingen chatt alls.
    }
    if (!settings || !settings.on) return;
    load();
    build();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
