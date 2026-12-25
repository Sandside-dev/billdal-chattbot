/*
 * Adminpanelen. Kunden loggar in med sin inloggningskod och sköter sin egen chatt.
 * Serverägaren loggar in med serverns lösenord och ser alla kunder.
 *
 * All text från servern skrivs ut som ren text (textContent), aldrig som HTML.
 */
(() => {
  "use strict";
  const app = document.getElementById("app");
  const toastEl = document.getElementById("toast");
  const backBtn = document.getElementById("back");
  const logoutBtn = document.getElementById("logout");
  const titleEl = document.getElementById("title");

  /** Vem som är inloggad: {role: "owner"|"customer", kund} */
  let me = null;
  /** Kunden som visas just nu. */
  let current = "";

  function h(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === false || value == null) continue;
      if (key === "class") node.className = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else if (key === "value") node.value = value;
      else if (key === "checked") node.checked = Boolean(value);
      else node.setAttribute(key, value === true ? "" : value);
    }
    // Listor i listor plattas ut helt, så att en del av sidan kan byggas av flera nivåer.
    for (const child of children.flat(Infinity)) {
      if (child == null || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  let toastTimer;
  function toast(text, isError) {
    toastEl.textContent = text;
    toastEl.className = "show" + (isError ? " error" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.className = ""), isError ? 6000 : 2500);
  }

  async function api(method, path, body) {
    const url = new URL("/api/admin/" + path, location.origin);
    if (me && me.role === "owner" && current) url.searchParams.set("kund", current);
    const response = await fetch(url, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 401 && path !== "login") {
      me = null;
      showLogin();
      throw new Error("Du har loggats ut. Logga in igen.");
    }
    const isJson = (response.headers.get("Content-Type") || "").includes("json");
    const data = isJson ? await response.json().catch(() => null) : await response.text();
    if (!response.ok) throw new Error((data && data.error) || "Något gick fel (" + response.status + ").");
    return data;
  }

  /** Kör en åtgärd från en knapp: stänger av knappen under tiden och visar fel som en notis. */
  function action(button, fn) {
    return async (event) => {
      if (event) event.preventDefault();
      const target = button || (event && event.submitter) || (event && event.currentTarget);
      if (target) target.disabled = true;
      try {
        await fn();
      } catch (error) {
        toast(error.message || String(error), true);
      } finally {
        if (target) target.disabled = false;
      }
    };
  }

  function field(label, input, help) {
    const id = "f" + Math.random().toString(36).slice(2, 9);
    input.id = id;
    return h("div", null, h("label", { for: id }, label), input, help ? h("p", { class: "muted small" }, help) : null);
  }

  const dateTime = (iso) => (iso ? new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "short" }).format(new Date(iso)) : "–");
  const number = (n) => new Intl.NumberFormat("sv-SE").format(n);

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast("Kopierat");
    } catch {
      toast("Det gick inte att kopiera. Markera texten och kopiera själv.", true);
    }
  }

  // ---------------------------------------------------------------- inloggning

  function showLogin() {
    current = "";
    titleEl.textContent = "Adminpanel för chatten";
    document.title = "Adminpanel för chatten – Sandside";
    backBtn.hidden = true;
    logoutBtn.hidden = true;
    const code = h("input", { type: "password", autocomplete: "current-password", autocapitalize: "none", spellcheck: "false", required: true });
    const form = h(
      "form",
      { class: "card login" },
      h("div", { class: "sun-mark", "aria-hidden": "true" }, h("span")),
      h("h1", null, "Logga in"),
      h("p", { class: "muted" }, "Här sköter du chatten på din hemsida."),
      field("Inloggningskod", code, "Koden har du fått av Sandside. Serverägaren skriver sitt lösenord här."),
      h("div", { class: "row" }, h("button", { type: "submit" }, "Logga in")),
    );
    form.addEventListener(
      "submit",
      action(null, async () => {
        await api("POST", "login", { kod: code.value });
        await boot();
      }),
    );
    app.replaceChildren(h("div", { class: "login-wrap" }, form));
    code.focus();
  }

  async function boot() {
    try {
      me = await api("GET", "me");
    } catch {
      return; // inloggningssidan visas redan
    }
    logoutBtn.hidden = false;
    if (me.role === "owner") {
      const wanted = new URLSearchParams(location.hash.slice(1)).get("kund");
      if (wanted && me.kunder.some((k) => k.id === wanted)) return showCustomer(wanted);
      return showOwner();
    }
    return showCustomer(me.kund);
  }

  logoutBtn.addEventListener(
    "click",
    action(logoutBtn, async () => {
      await api("POST", "logout");
      me = null;
      showLogin();
    }),
  );
  backBtn.addEventListener("click", async () => {
    history.replaceState(null, "", location.pathname + location.search);
    await boot();
  });

  // ---------------------------------------------------------------- serverägarens översikt

  function codeCard(customerId, code) {
    const link = location.origin + "/admin";
    return h(
      "div",
      { class: "card" },
      h("h2", null, "Inloggningskod till " + customerId),
      h("p", null, "Koden visas bara nu. Skriv ner den eller kopiera den innan du går vidare."),
      h("code", { class: "secret" }, code),
      h("div", { class: "row" }, h("button", { class: "secondary", onclick: () => copy(code) }, "Kopiera koden"), h("button", { class: "secondary", onclick: () => copy(link) }, "Kopiera inloggningslänken")),
      h("p", { class: "muted small", style: "margin-top:12px" }, "Kunden loggar in på " + link),
    );
  }

  function showOwner() {
    current = "";
    titleEl.textContent = "Alla kunder";
    document.title = "Alla kunder – Sandside";
    backBtn.hidden = true;
    const result = h("div");

    const rows = me.kunder.map((k) =>
      h(
        "tr",
        null,
        h("td", null, h("button", { class: "link", onclick: () => showCustomer(k.id) }, k.name), h("div", { class: "muted small mono-id" }, k.id)),
        h("td", null, h("a", { href: k.siteUrl, target: "_blank", rel: "noopener" }, k.siteUrl.replace(/^https?:\/\//, ""))),
        h(
          "td",
          null,
          k.hasOwnKey
            ? h("span", { class: "pill ok" }, "Egen nyckel")
            : k.useSharedKey && me.sharedKeyExists
              ? h("span", { class: "pill" }, "Din gemensamma nyckel")
              : h("span", { class: "pill bad" }, "Saknas"),
        ),
        h("td", null, h("button", { class: "secondary", onclick: () => showCustomer(k.id) }, "Öppna")),
      ),
    );

    const template = h("select", null, h("option", { value: "" }, "Ny kund (läser hemsidan automatiskt)"), me.mallar.map((m) => h("option", { value: m.id }, "Mall: " + m.title)));
    const id = h("input", { type: "text", placeholder: "till exempel salong-anna", autocapitalize: "none", spellcheck: "false" });
    const name = h("input", { type: "text" });
    const site = h("input", { type: "url", placeholder: "https://" });
    const phone = h("input", { type: "text" });
    const email = h("input", { type: "email" });
    const details = h("div", { class: "grid" }, field("Företagets namn", name), field("Hemsidans adress", site), field("Telefon", phone), field("E-post", email));
    template.addEventListener("change", () => {
      details.hidden = Boolean(template.value);
      if (template.value && !id.value) id.value = template.value;
    });

    const form = h(
      "form",
      { class: "card" },
      h("h2", null, "Lägg till en kund"),
      h("p", { class: "muted" }, "Kunden får en egen chatt, en egen inloggning och en egen rad kod att lägga på sin hemsida."),
      field("Utgå från", template),
      field("Kund-id", id, "Kort namn utan mellanslag: små bokstäver, siffror och bindestreck. Syns i kundens kodrad och går inte att ändra senare."),
      details,
      h("div", { class: "row" }, h("button", { type: "submit" }, "Skapa kunden")),
    );
    form.addEventListener(
      "submit",
      action(null, async () => {
        const created = await api("POST", "kunder", { mall: template.value, id: id.value.trim().toLowerCase(), name: name.value, siteUrl: site.value.trim(), phone: phone.value, email: email.value });
        me = await api("GET", "me");
        showOwner();
        (app.querySelector(".page") || app).prepend(codeCard(created.kund.id, created.code));
        toast("Kunden är skapad");
        window.scrollTo({ top: 0 });
      }),
    );

    const page = h("div", { class: "page" });
    app.replaceChildren(page);
    page.replaceChildren(
      result,
      h(
        "div",
        { class: "card" },
        h("h1", null, "Dina kunder"),
        me.kunder.length
          ? h("div", { class: "scroll" }, h("table", null, h("thead", null, h("tr", null, h("th", null, "Kund"), h("th", null, "Hemsida"), h("th", null, "API-nyckel"), h("th", null, ""))), h("tbody", null, rows)))
          : h("p", { class: "muted" }, "Du har inga kunder än. Lägg till den första här nedanför."),
        me.sharedKeyExists ? null : h("p", { class: "muted small", style: "margin-top:12px" }, "Servern har ingen gemensam API-nyckel. Varje kund behöver då lägga in sin egen innan chatten svarar."),
      ),
      form,
    );
  }

  // ---------------------------------------------------------------- en kunds panel

  async function showCustomer(customerId) {
    current = customerId;
    if (me.role === "owner") {
      backBtn.hidden = false;
      history.replaceState(null, "", location.pathname + location.search + "#kund=" + customerId);
    }
    app.replaceChildren(h("p", { class: "muted" }, "Laddar…"));
    let status;
    try {
      status = await api("GET", "status");
    } catch (error) {
      app.replaceChildren(h("p", null, error.message));
      return;
    }
    titleEl.textContent = status.settings.name;
    document.title = status.settings.name + " – adminpanel – Sandside";
    const reload = () => showCustomer(customerId);
    const failures = status.failures || {};
    const failureCount = Object.keys(failures).length;
    const today = Object.keys(status.stats).sort().pop();
    const week = Object.values(status.stats).reduce((sum, day) => sum + day.messages, 0);

    // ---- Översikt
    const toggle = h("button", { class: status.panel.on ? "secondary" : "" }, status.panel.on ? "Stäng av chatten" : "Slå på chatten");
    toggle.addEventListener(
      "click",
      action(toggle, async () => {
        await api("POST", "settings", { panel: { on: !status.panel.on } });
        toast(status.panel.on ? "Chatten är avstängd" : "Chatten är påslagen");
        await reload();
      }),
    );
    const todayCount = status.stats[today].messages;
    const cap = status.limits.dailyMessages;
    const share = cap > 0 ? Math.min(1, todayCount / cap) : 0;
    const overview = h(
      "section",
      { class: "card overview", id: "oversikt" },
      h("h1", null, status.settings.name),
      h("p", { class: "muted" }, h("a", { class: "site-link", href: status.siteUrl, target: "_blank", rel: "noopener" }, status.siteUrl.replace(/^https?:\/\//, "").replace(/\/$/, ""))),
      h(
        "div",
        { class: "pills" },
        h("span", { class: "pill " + (status.chatOn ? "ok" : "bad") }, status.chatOn ? "Chatten är PÅ" : "Chatten är AV"),
        h("span", { class: "pill " + (status.ready ? "ok" : "warn") }, status.ready ? "Hemsidan är inläst" : "Hemsidan är inte inläst än"),
        h("span", { class: "pill " + (status.hasApiKey ? "ok" : "bad") }, status.hasApiKey ? "API-nyckel finns" : "API-nyckel saknas"),
        failureCount ? h("span", { class: "pill warn" }, failureCount + (failureCount === 1 ? " sida kunde inte läsas" : " sidor kunde inte läsas")) : null,
      ),
      h(
            "div",
            { class: "stats-row" },
            h(
              "div",
              { class: "stat" },
              h("div", { class: "stat-label" }, "Frågor i dag"),
              h("div", { class: "stat-value" }, number(todayCount)),
              h("div", { class: "stat-sub" }, "av högst " + number(cap)),
              h("div", { class: "meter" + (share >= 0.8 ? " near" : ""), "aria-hidden": "true" }, h("span", { style: "width:" + (share * 100).toFixed(1) + "%" })),
            ),
            h("div", { class: "stat" }, h("div", { class: "stat-label" }, "Senaste sju dagarna"), h("div", { class: "stat-value" }, number(week)), h("div", { class: "stat-sub" }, "frågor")),
            h(
              "div",
              { class: "stat" },
              h("div", { class: "stat-label" }, "Sidor som chatten kan"),
              h("div", { class: "stat-value" }, number(status.knowledge ? status.knowledge.sourceCount : 0)),
              h("div", { class: "stat-sub" }, status.knowledge ? "uppdaterad " + dateTime(status.knowledge.builtAt) : "inte inläst än"),
            ),
          ),
      h("div", { class: "row" }, toggle, h("a", { class: "button secondary", href: "/?kund=" + customerId, target: "_blank", rel: "noopener" }, "Prova chatten på demosidan")),
    );

    // ---- Lägg in på hemsidan
    const snippet = '<script src="' + location.origin + "/widget.js?kund=" + customerId + '" defer></' + "script>";
    const install = h(
      "section",
      { class: "card", id: "installera" },
      h("h2", null, "Lägg in chatten på hemsidan"),
      h("p", { class: "muted" }, "Klistra in den här raden på hemsidan, precis före </body>. Det behövs bara en gång. Chatten fungerar bara på " + status.siteUrl.replace(/^https?:\/\//, "") + "."),
      h("code", { class: "snippet" }, snippet),
      h("div", { class: "row" }, h("button", { onclick: () => copy(snippet) }, "Kopiera raden")),
      h("h3", null, "WordPress"),
      h("ol", { class: "steps" }, h("li", null, "Installera tillägget WPCode (gratis) under Tillägg → Lägg till nytt."), h("li", null, "Gå till Code Snippets → Header & Footer."), h("li", null, "Klistra in raden i rutan Footer och spara.")),
      h("p", { class: "muted small", style: "margin-top:8px" }, "Har du Elementor Pro: Elementor → Custom Code → Add New, välj platsen </body> – End."),
      h("h3", null, "Wix, Squarespace, Webnode och andra"),
      h("p", null, "Leta efter ”Egen kod”, ”Custom code” eller ”Kodinjektion” i inställningarna och klistra in raden i fältet för sidfot (footer, body end)."),
      h("h3", null, "Har hemsidan Cookiebot?"),
      h("p", null, "Cookiebot kan stoppa chatten. Använd då den här raden i stället. Chatten sätter inga kakor."),
      h("code", { class: "snippet" }, snippet.replace(" defer>", ' data-cookieconsent="ignore" defer>')),
      h("div", { class: "row" }, h("button", { class: "secondary", onclick: () => copy(snippet.replace(" defer>", ' data-cookieconsent="ignore" defer>')) }, "Kopiera raden för Cookiebot")),
    );

    // ---- Kunskap
    const skip = new Set(status.panel.skipPaths);
    const skipped = new Set(status.skipped);
    const pathOf = (id) => (id.startsWith("sida:") ? id.slice(5) : null);
    const setSkip = (path, on) =>
      action(null, async () => {
        const next = new Set(skip);
        if (on) next.add(path);
        else next.delete(path);
        await api("POST", "settings", { panel: { skipPaths: [...next] } });
        toast(on ? "Sidan läses inte längre" : "Sidan läses igen");
        await reload();
      });
    const sourceRows = status.sources.map((s) => {
      const path = pathOf(s.id);
      const off = path !== null && skip.has(path);
      const state = off ? "Läses inte" : failures[s.id] ? "Kunde inte läsas" : skipped.has(s.id) ? "Fick inte plats" : s.characters ? "Inläst" : "Väntar";
      const cls = off ? "" : failures[s.id] ? "bad" : skipped.has(s.id) ? "warn" : s.characters ? "ok" : "";
      return h(
        "tr",
        null,
        h("td", null, h("a", { href: s.url, target: "_blank", rel: "noopener" }, s.title || s.url), failures[s.id] ? h("div", { class: "muted small" }, failures[s.id].replace(/^\S+\s/, "")) : null),
        h("td", null, h("span", { class: "pill " + cls }, state)),
        h("td", { class: "num" }, number(s.characters)),
        h("td", { class: "num" }, s.changedAt ? dateTime(s.changedAt) : "–"),
        h("td", null, path === null ? null : h("button", { class: "link", onclick: setSkip(path, !off) }, off ? "Läs igen" : "Läs inte")),
      );
    });

    const progress = h("progress", { hidden: true, max: 1, value: 0 });
    const progressText = h("p", { class: "muted small", hidden: true });
    const refresh = h("button", null, "Uppdatera nu");
    refresh.addEventListener(
      "click",
      action(refresh, async () => {
        progress.hidden = progressText.hidden = false;
        progressText.textContent = "Letar upp hemsidans sidor…";
        // Kunskapen byggs om en gång i slutet (refresh/klar), inte efter varje sida.
        const first = await api("POST", "refresh?source=index&defer=1");
        const done = new Set(["index"]);
        let ids = first.rotation.filter((id) => !done.has(id));
        let failed = first.results[0].ok ? 0 : 1;
        // Två varv: PDF-filer som sidorna länkar till kommer med i listan först när kunskapen har sparats.
        for (let round = 0; round < 2 && ids.length; round++) {
          progress.max = ids.length;
          progress.value = 0;
          for (const [i, id] of ids.entries()) {
            done.add(id);
            progressText.textContent = (round ? "Läser PDF-fil " : "Läser sida ") + (i + 1) + " av " + ids.length + "…";
            const { results } = await api("POST", "refresh?source=" + encodeURIComponent(id) + "&defer=1");
            if (!results[0].ok) failed += 1;
            progress.value = i + 1;
          }
          progressText.textContent = "Sparar det chatten vet…";
          const saved = await api("POST", "refresh/klar");
          ids = (saved.rotation || []).filter((id) => !done.has(id));
        }
        toast(failed ? "Klart, men " + failed + " kunde inte läsas" : "Hemsidan är inläst", Boolean(failed));
        await reload();
      }),
    );

    const knowledgeBox = h("pre", { class: "knowledge", hidden: true });
    const showKnowledge = h("button", { class: "secondary" }, "Visa allt chatten vet");
    showKnowledge.addEventListener(
      "click",
      action(showKnowledge, async () => {
        if (!knowledgeBox.hidden) {
          knowledgeBox.hidden = true;
          showKnowledge.textContent = "Visa allt chatten vet";
          return;
        }
        knowledgeBox.textContent = (await api("GET", "knowledge")) || "Inget är inläst än.";
        knowledgeBox.hidden = false;
        showKnowledge.textContent = "Dölj";
      }),
    );

    const extra = h("textarea", { value: status.panel.extra, maxlength: 8000, placeholder: "Till exempel: Vi har stängt vecka 29. Vi tar emot presentkort." });
    const saveExtra = h("button", null, "Spara extra information");
    saveExtra.addEventListener(
      "click",
      action(saveExtra, async () => {
        await api("POST", "settings", { panel: { extra: extra.value } });
        toast("Sparat. Chatten använder det direkt.");
      }),
    );

    const knowledge = h(
      "section",
      { class: "card", id: "kunskap" },
      h("h2", null, "Det här vet chatten"),
      h("p", { class: "muted" }, "Chatten läser hemsidan av sig själv, en sida i taget, dygnet runt. Ändrar du något på hemsidan följer chatten med. Vill du inte vänta trycker du på Uppdatera nu."),
      h("p", null, status.knowledge ? "Senast ändrad: " + dateTime(status.knowledge.builtAt) + ". " + number(status.knowledge.sourceCount) + " sidor, " + number(status.knowledge.characters) + " tecken." : "Inget är inläst än. Tryck på Uppdatera nu."),
      searchPart(status),
      status.skipped.length ? h("p", { class: "pill warn" }, status.skipped.length + " sidor fick inte plats. Välj ”Läs inte” på sidor som inte behövs.") : null,
      h("div", { class: "row" }, refresh, showKnowledge),
      progress,
      progressText,
      knowledgeBox,
      h("div", { class: "scroll" }, h("table", null, h("thead", null, h("tr", null, h("th", null, "Sida"), h("th", null, "Läge"), h("th", { class: "num" }, "Tecken"), h("th", { class: "num" }, "Ändrad"), h("th", null, ""))), h("tbody", null, sourceRows))),
      h("h3", { style: "margin-top:24px" }, "Extra information till chatten"),
      h("p", { class: "muted" }, "Skriv sådant som inte står på hemsidan, eller som gäller tillfälligt. Det här går före hemsidans text om något skiljer sig."),
      extra,
      h("div", { class: "row" }, saveExtra),
    );

    // ---- Uppgifter och utseende
    const s = status.settings;
    const inputs = {
      name: h("input", { type: "text", value: s.name, maxlength: 80 }),
      city: h("input", { type: "text", value: s.city, maxlength: 60 }),
      phone: h("input", { type: "text", value: s.phone, maxlength: 40 }),
      email: h("input", { type: "email", value: s.email, maxlength: 120 }),
      bookingUrl: h("input", { type: "url", value: s.bookingUrl, placeholder: "https://" }),
      contactUrl: h("input", { type: "url", value: s.contactUrl, placeholder: "https://" }),
      privacyUrl: h("input", { type: "url", value: s.privacyUrl, placeholder: "https://" }),
      greeting: h("textarea", { value: s.greeting, maxlength: 300, style: "min-height:70px" }),
      suggestions: h("textarea", { value: s.suggestions.join("\n"), style: "min-height:90px" }),
      actions: h("textarea", {
        value: (s.actions || []).map((a) => a.label + " | " + a.url).join("\n"),
        placeholder: "Boka bord | https://exempel.se/boka",
        style: "min-height:70px",
      }),
      disclaimer: h("input", { type: "text", value: s.disclaimer, maxlength: 200 }),
      assistantName: h("input", { type: "text", value: s.assistantName || "", maxlength: 30, placeholder: "Till exempel Bosse" }),
      avatarUrl: h("input", { type: "text", value: s.avatarUrl || "", maxlength: 300, spellcheck: "false", placeholder: "/avatarer/bosse.jpg eller https://…" }),
      visitorLimit: h("input", { type: "number", class: "narrow", value: String(s.visitorDailyMessages ?? 20), min: 0, max: 1000, step: 1, inputmode: "numeric" }),
      side: h(
        "select",
        null,
        h("option", { value: "right", selected: (s.position || {}).side !== "left" }, "Nere till höger"),
        h("option", { value: "left", selected: (s.position || {}).side === "left" }, "Nere till vänster"),
      ),
      bottom: h("input", { type: "number", class: "narrow", value: String((s.position || {}).bottom ?? 20), min: 0, max: 400, step: 1, inputmode: "numeric" }),
      primary: h("input", { type: "color", value: s.colors.primary }),
      accent: h("input", { type: "color", value: s.colors.accent }),
    };
    // Bilden på assistenten visas bredvid fältet. Går den inte att ladda göms den.
    const avatarPreview = h("img", { class: "avatar-preview", alt: "", hidden: true });
    avatarPreview.addEventListener("load", () => (avatarPreview.hidden = false));
    avatarPreview.addEventListener("error", () => (avatarPreview.hidden = true));
    const showAvatar = () => {
      const value = inputs.avatarUrl.value.trim();
      avatarPreview.hidden = true;
      if (value) avatarPreview.src = value;
      else avatarPreview.removeAttribute("src");
    };
    inputs.avatarUrl.addEventListener("change", showAvatar);
    showAvatar();
    const settingsForm = h(
      "form",
      { class: "card", id: "uppgifter" },
      h("h2", null, "Uppgifter och utseende"),
      h("p", { class: "muted" }, "Kontaktuppgifterna visas när chatten inte kan svara. Hälsningen och förslagen syns när någon öppnar chatten."),
      h("div", { class: "grid" }, field("Företagets namn", inputs.name), field("Ort", inputs.city), field("Telefon", inputs.phone), field("E-post", inputs.email)),
      field("Länk till bokning eller köp", inputs.bookingUrl, "Lämna tomt om ni inte har någon bokningssida."),
      h("div", { class: "grid" }, field("Länk till kontaktsidan", inputs.contactUrl), field("Länk till integritetspolicyn", inputs.privacyUrl)),
      field("Hälsning", inputs.greeting, "Hälsningen måste säga att det är en AI. Gör den inte det lägger chatten själv till ”Jag är en AI-assistent.” först. Det går inte att stänga av."),
      h(
        "div",
        { class: "grid" },
        field("Assistentens namn", inputs.assistantName, "Visas i chattens rubrik och på chattknappen, till exempel ”Fråga Bosse”. Lämna tomt för inget namn."),
        h("div", { class: "avatar-row" }, field("Bild på assistenten", inputs.avatarUrl, "En bild på chattservern, till exempel /avatarer/bosse.jpg, eller en https-adress på er egen webbplats. Lämna tomt för ingen bild."), avatarPreview),
      ),
      field("Förslag på frågor", inputs.suggestions, "En fråga per rad, högst fyra."),
      field("Knappar i chattfönstret", inputs.actions, "Syns alltid under rubriken, till exempel ”Boka bord”. En knapp per rad: text, ett lodstreck och adressen. Högst tre."),
      field("Text under skrivfältet", inputs.disclaimer),
      field("Frågor per besökare och dag", inputs.visitorLimit, "När en besökare har ställt så många frågor samma dag hänvisas hen till er telefon och e-post. 0 betyder ingen gräns."),
      h("div", { class: "colors" }, field("Huvudfärg", inputs.primary), field("Knappfärg", inputs.accent)),
      h(
        "div",
        { class: "grid" },
        field("Chattknappen sitter", inputs.side),
        field("Avstånd från nederkanten (pixlar)", inputs.bottom, "Höj den om hemsidan redan har en egen knapp i samma hörn. Vanligt är 20."),
      ),
      h("div", { class: "row" }, h("button", { type: "submit" }, "Spara")),
    );
    settingsForm.addEventListener(
      "submit",
      action(null, async () => {
        await api("POST", "settings", {
          settings: {
            name: inputs.name.value,
            city: inputs.city.value,
            phone: inputs.phone.value,
            email: inputs.email.value,
            bookingUrl: inputs.bookingUrl.value.trim(),
            contactUrl: inputs.contactUrl.value.trim(),
            privacyUrl: inputs.privacyUrl.value.trim(),
            greeting: inputs.greeting.value,
            suggestions: inputs.suggestions.value.split("\n"),
            actions: inputs.actions.value
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean)
              .map((line) => {
                const at = line.lastIndexOf("|");
                return at === -1 ? { label: line, url: "" } : { label: line.slice(0, at).trim(), url: line.slice(at + 1).trim() };
              }),
            disclaimer: inputs.disclaimer.value,
            colors: { primary: inputs.primary.value, accent: inputs.accent.value },
            position: { side: inputs.side.value, bottom: inputs.bottom.value === "" ? 20 : Number(inputs.bottom.value) },
            assistantName: inputs.assistantName.value,
            avatarUrl: inputs.avatarUrl.value,
            // Ett tomt fält ändrar ingenting.
            visitorDailyMessages: inputs.visitorLimit.value === "" ? undefined : Number(inputs.visitorLimit.value),
          },
        });
        toast("Sparat. Det syns i chatten inom en minut.");
        await reload();
      }),
    );

    // ---- API-nyckel
    const key = status.apiKey;
    const keyInput = h("input", { type: "password", autocomplete: "off", spellcheck: "false", placeholder: "sk-ant-…" });
    const keyState = key.own && !key.broken
      ? "En egen nyckel ligger inne. Den slutar på …" + key.hint + " och sparades " + dateTime(key.savedAt) + "."
      : key.broken
        ? "Den sparade nyckeln går inte längre att använda. Lägg in den igen."
        : key.shared
          ? "Chatten använder just nu leverantörens nyckel. Lägg in en egen här när du vill ta över."
          : "Ingen nyckel ligger inne. Chatten kan inte svara förrän du lägger in en.";
    const keyForm = h(
      "form",
      { class: "card", id: "nyckel" },
      h("h2", null, "API-nyckel"),
      h("p", { class: "muted" }, "Nyckeln är det som låter chatten använda AI:n. Den hör till ditt konto hos Anthropic, och det är där kostnaden för svaren hamnar."),
      h("p", null, h("span", { class: "pill " + (status.hasApiKey ? "ok" : "bad") }, status.hasApiKey ? "Fungerar" : "Saknas"), " ", keyState),
      field("Ny nyckel", keyInput, "Nyckeln testas direkt, sparas krypterad och visas aldrig igen. Den gamla ersätts."),
      h("div", { class: "row" }, h("button", { type: "submit" }, "Testa och spara"), key.own ? h("button", { type: "button", class: "danger", id: "removeKey" }, "Ta bort nyckeln") : null),
      h("h3", null, "Så skaffar du en nyckel"),
      h("ol", { class: "steps" }, h("li", null, "Logga in på platform.claude.com."), h("li", null, "Gå till API keys och välj Create key."), h("li", null, "Kopiera nyckeln och klistra in den här ovanför."), h("li", null, "Byter du nyckel: ta bort den gamla hos Anthropic efteråt.")),
    );
    keyForm.addEventListener(
      "submit",
      action(null, async () => {
        const value = keyInput.value.trim();
        keyInput.value = "";
        await api("POST", "key", { key: value });
        toast("Nyckeln fungerar och är sparad");
        await reload();
      }),
    );
    const removeKey = keyForm.querySelector("#removeKey");
    if (removeKey) {
      removeKey.addEventListener(
        "click",
        action(removeKey, async () => {
          if (!confirm("Ta bort nyckeln? Chatten slutar svara om det inte finns någon annan nyckel.")) return;
          await api("DELETE", "key");
          toast("Nyckeln är borttagen");
          await reload();
        }),
      );
    }

    // ---- Statistik
    const statRows = Object.keys(status.stats)
      .sort()
      .reverse()
      .map((day) => {
        const d = status.stats[day];
        return h("tr", null, h("td", null, day), h("td", { class: "num" }, number(d.messages)), h("td", { class: "num" }, number(d.answered)), h("td", { class: "num" }, number(d.replaced)), h("td", { class: "num" }, number(d.errors)));
      });
    /** En lista med staplar. Den största raden fyller hela bredden och är markerad. */
    const bars = (rows) => {
      const max = Math.max(1, ...rows.map((r) => r.count));
      const top = rows.findIndex((r) => r.count === max);
      return h(
        "ul",
        { class: "bars" },
        rows.map((r, i) =>
          h(
            "li",
            i === top ? { class: "top" } : null,
            h("span", { class: "bar-label" }, r.label),
            h("span", { class: "bar-count" }, number(r.count)),
            h("span", { class: "bar" + (r.count ? "" : " empty"), "aria-hidden": "true" }, h("span", { style: "width:" + ((r.count / max) * 100).toFixed(1) + "%" })),
          ),
        ),
      );
    };
    const topics = status.topTopics || [];
    const unknownStats = status.unknown || { total: 0, topics: [] };
    const usedSuggestions = new Map((status.topSuggestions || []).map((s) => [s.text, s.count]));
    const suggestionRows = s.suggestions.map((text) => ({ label: text, count: usedSuggestions.get(text) || 0 }));

    // Tumme upp och ner, klick och tider på dygnet.
    const feedback = status.feedback || { up: 0, down: 0 };
    const rated = feedback.up + feedback.down;
    const feedbackPart = rated
      ? [
          h("p", null, h("span", { class: "big-number" }, Math.round((feedback.up / rated) * 100) + " %"), " nöjda"),
          h("p", { class: "muted small" }, number(feedback.up) + " av " + number(rated) + " betyg var tummen upp."),
          bars([
            { label: "Tummen upp", count: feedback.up },
            { label: "Tummen ner", count: feedback.down },
          ]),
        ]
      : h("p", { class: "muted" }, "Inga betyg de senaste sju dagarna än. Besökarna kan sätta tummen upp eller ner under varje svar.");
    const clickRows = [...(status.actionClicks || []), { label: "Länkar i chattens svar", count: status.linkClicks || 0 }];
    const time = status.timeOfUse || { hours: [], weekdays: [] };
    const maxHour = Math.max(1, ...time.hours);
    // Timmarna började räknas i december 2026. Veckodagarna finns för alla dagar.
    const hasHours = time.hours.some((n) => n > 0);
    const hasDays = time.weekdays.some((n) => n > 0);
    const hoursChart = [
      hasHours
        ? [
            h(
              "div",
              { class: "hours", role: "img", "aria-label": "Frågor per timme på dygnet" },
              time.hours.map((n, hour) =>
                h("span", { class: n === maxHour ? "peak" : "", style: "height:" + ((n / maxHour) * 100).toFixed(1) + "%", title: "Kl. " + hour + ": " + number(n) + " frågor" }),
              ),
            ),
            h("div", { class: "hours-axis", "aria-hidden": "true" }, h("span", null, "00"), h("span", null, "06"), h("span", null, "12"), h("span", null, "18")),
          ]
        : h("p", { class: "muted" }, hasDays ? "Tiden på dygnet räknas för nya frågor. Diagrammet fylls på efter hand." : "Inga frågor de senaste fyra veckorna än."),
      hasDays
        ? [h("h3", null, "Veckodagar"), bars(["Måndag", "Tisdag", "Onsdag", "Torsdag", "Fredag", "Lördag", "Söndag"].map((label, i) => ({ label, count: time.weekdays[i] || 0 })))]
        : null,
    ];

    const stats = h(
      "section",
      { class: "card", id: "statistik" },
      h("h2", null, "Statistik"),
      h("p", { class: "muted" }, "Själva frågorna sparas aldrig, bara hur många de är, vad de handlar om och vad besökarna klickar på."),
      h("h3", null, "Betyg på svaren, senaste sju dagarna"),
      feedbackPart,
      h("h3", null, "Klick, senaste sju dagarna"),
      bars(clickRows),
      h("h3", null, "Tider på dygnet, senaste fyra veckorna"),
      hoursChart,
      h("h3", null, "Vanligaste ämnen, senaste sju dagarna"),
      topics.length
        ? [bars(topics), h("p", { class: "muted small", style: "margin-top:10px" }, "Ämnet räknas ut från orden i frågan. En fråga kan handla om flera ämnen.")]
        : h("p", { class: "muted" }, "Inga frågor de senaste sju dagarna än."),
      h("h3", null, "Frågor chatten inte kunde svara på, senaste sju dagarna"),
      unknownStats.total
        ? [
            h("p", { class: "muted small" }, number(unknownStats.total) + " svar där chatten sa att den inte hade uppgiften. Per ämne:"),
            unknownStats.topics.length ? bars(unknownStats.topics) : null,
            h("p", { class: "muted small", style: "margin-top:10px" }, "Själva frågorna sparas inte. Saknas något ofta: skriv in det under Extra information till chatten, eller lägg till det på webbplatsen."),
          ]
        : h("p", { class: "muted" }, "Inga sådana svar de senaste sju dagarna."),
      suggestionRows.length ? [h("h3", null, "Förslagsknapparna"), bars(suggestionRows)] : null,
      h("h3", null, "Frågor per dag"),
      h("p", { class: "muted small" }, "”Standardsvar” är svar som stoppades av säkerhetskontrollen och byttes mot en hänvisning till er."),
      h("div", { class: "scroll" }, h("table", null, h("thead", null, h("tr", null, h("th", null, "Dag"), h("th", { class: "num" }, "Frågor"), h("th", { class: "num" }, "Besvarade"), h("th", { class: "num" }, "Standardsvar"), h("th", { class: "num" }, "Fel"))), h("tbody", null, statRows))),
    );

    // ---- Inloggningskod
    const codeResult = h("div");
    const newCode = h("button", { class: "secondary" }, "Skapa en ny kod");
    newCode.addEventListener(
      "click",
      action(newCode, async () => {
        if (!confirm("Skapa en ny inloggningskod? Den gamla slutar gälla direkt.")) return;
        const { code } = await api("POST", "code");
        codeResult.replaceChildren(h("p", { style: "margin-top:14px" }, "Den nya koden visas bara nu. Skriv ner den."), h("code", { class: "secret" }, code), h("div", { class: "row" }, h("button", { class: "secondary", onclick: () => copy(code) }, "Kopiera koden")));
      }),
    );
    const login = h(
      "section",
      { class: "card", id: "kod" },
      h("h2", null, "Inloggningskod"),
      h("p", { class: "muted" }, "Har koden kommit på avvägar, eller har någon slutat hos er? Skapa en ny. Du loggar in på " + location.origin + "/admin med bara koden."),
      h("div", { class: "row" }, newCode),
      codeResult,
    );

    const sections = [overview, leadSection(status, reload), install, knowledge, testSection(status), settingsForm, keyForm, stats, login];
    const navItems = [
      ["oversikt", "Översikt"],
      ["arenden", "Ärenden"],
      ["installera", "Lägg in på hemsidan"],
      ["kunskap", "Det här vet chatten"],
      ["fragetest", "Frågetest"],
      ["uppgifter", "Uppgifter och utseende"],
      ["nyckel", "API-nyckel"],
      ["statistik", "Statistik"],
      ["kod", "Inloggningskod"],
    ];
    if (me.role === "owner") {
      sections.push(await ownerSection(customerId, reload, status));
      navItems.push(["agare", "Bara för dig"]);
    }
    app.replaceChildren(h("div", { class: "panel-layout" }, sectionNav(navItems), h("div", { class: "panel-main" }, sections)));
    sections.forEach(splitSection);
  }

  /**
   * Rubriken och beskrivningen hamnar i en egen spalt till vänster och innehållet till höger,
   * som i verktyg för proffs. Elementen flyttas bara, så att knappar och formulär fungerar som förut.
   */
  function splitSection(card) {
    const title = card.querySelector(":scope > h2");
    if (!title) return;
    const desc = title.nextElementSibling && title.nextElementSibling.matches("p.muted") ? title.nextElementSibling : null;
    const head = h("div", { class: "section-head" });
    const body = h("div", { class: "section-body" });
    const rest = [...card.childNodes].filter((n) => n !== title && n !== desc);
    head.append(title);
    if (desc) head.append(desc);
    body.append(...rest);
    card.append(head, body);
    card.classList.add("split");
  }

  /** Små ikoner i menyn, ritade som enkla linjer. */
  const NAV_ICONS = {
    oversikt: '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
    installera: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
    kunskap: '<path d="M2 4h6a4 4 0 0 1 4 4v13a3 3 0 0 0-3-3H2z"/><path d="M22 4h-6a4 4 0 0 0-4 4v13a3 3 0 0 1 3-3h7z"/>',
    fragetest: '<path d="M9 11l3 3 8-8"/><path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9"/>',
    uppgifter: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
    nyckel: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
    statistik: '<path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
    kod: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    arenden: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
    agare: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  };
  function navIcon(id) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = NAV_ICONS[id] || "";
    return svg;
  }

  /**
   * Menyn med kundpanelens avsnitt. Länkarna skrollar till avsnittet utan att ändra adressen,
   * eftersom adressen används för att öppna rätt kund igen när sidan laddas om.
   */
  let navObserver;
  function sectionNav(items) {
    const links = new Map();
    const list = h(
      "ul",
      null,
      items.map(([id, label]) => {
        const link = h("a", { href: "#" + id }, navIcon(id), label);
        link.addEventListener("click", (event) => {
          event.preventDefault();
          const target = document.getElementById(id);
          if (!target) return;
          const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
          target.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
          setCurrent(id);
        });
        links.set(id, link);
        return h("li", null, link);
      }),
    );
    const nav = h("nav", { class: "sidenav", "aria-label": "Avsnitt" }, list);

    function setCurrent(id) {
      for (const [key, link] of links) {
        if (key === id) {
          link.setAttribute("aria-current", "true");
          // På mobilen ligger menyn i en rad som går att skrolla i sidled.
          if (nav.scrollWidth > nav.clientWidth) link.scrollIntoView({ block: "nearest", inline: "nearest" });
        } else link.removeAttribute("aria-current");
      }
    }
    setCurrent(items[0][0]);

    if (navObserver) navObserver.disconnect();
    if ("IntersectionObserver" in window) {
      navObserver = new IntersectionObserver(
        (entries) => {
          const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
          if (visible.length) setCurrent(visible[0].target.id);
        },
        { rootMargin: "-20% 0px -65% 0px" },
      );
      // Avsnitten finns i sidan först när menyn har lagts in, så de kopplas in efter nästa ritning.
      requestAnimationFrame(() => {
        for (const [id] of items) {
          const section = document.getElementById(id);
          if (section) navObserver.observe(section);
        }
      });
    }
    return nav;
  }

  // ---------------------------------------------------------------- smart sökning

  /** Läget för den smarta sökningen och en ruta där man kan prova vad den hittar. Kostar ingenting. */
  function searchPart(status) {
    const search = status.search || { on: false };
    if (!search.on) return null;
    const input = h("input", { type: "search", placeholder: "Skriv en fråga, till exempel: Vad väger vikplogen?", maxlength: 300 });
    const result = h("div", { class: "search-result" });
    const run = h("button", { type: "submit", class: "secondary" }, "Sök");
    const form = h("form", { class: "row search-row" }, input, run);
    form.addEventListener(
      "submit",
      action(run, async () => {
        const q = input.value.trim();
        if (!q) return;
        const data = await api("GET", "sok?q=" + encodeURIComponent(q));
        if (!data.ready) {
          result.replaceChildren(h("p", { class: "muted" }, "Sökindexet är inte byggt än. Tryck på Uppdatera nu."));
          return;
        }
        const chars = data.hits.reduce((sum, hit) => sum + hit.chars, 0);
        result.replaceChildren(
          data.hits.length
            ? h(
                "ol",
                { class: "hits" },
                data.hits.map((hit) =>
                  h(
                    "li",
                    null,
                    h("a", { href: hit.url, target: "_blank", rel: "noopener" }, hit.title),
                    hit.heading && hit.heading !== hit.title ? h("span", { class: "muted" }, " › " + hit.heading) : null,
                  ),
                ),
              )
            : h("p", null, "Sökningen hittade inget. Chatten svarar då utifrån de fasta uppgifterna och listan över alla sidor."),
          h(
            "p",
            { class: "muted small" },
            "Det här skickas med frågan: " + number(chars) + " tecken från sökningen och " + number(data.fixedChars) + " tecken som alltid följer med (kontaktuppgifter och listan över alla sidor).",
          ),
        );
      }),
    );
    return h(
      "div",
      { class: "search-box" },
      h("h3", null, "Smart sökning"),
      h(
        "p",
        null,
        h("span", { class: "pill " + (search.ready ? "ok" : "warn") }, search.ready ? "På" : "Byggs vid nästa uppdatering"),
        " Hemsidan är delad i " + number(search.chunks) + " bitar. Vid varje fråga skickas bara de bitar som passar, högst " + number(search.contextChars) + " tecken, i stället för hela hemsidan. Det gör svaren mycket billigare.",
      ),
      h("p", { class: "muted small" }, "Prova vad chatten hittar för en fråga. Det kostar ingenting, eftersom ingen AI används."),
      form,
      result,
    );
  }

  // ---------------------------------------------------------------- kontaktformulär och ärenden

  const LEAD_MAIL = { skickat: ["Mejlat", "ok"], "ej-installt": ["Bara här", "warn"], fel: ["Mejlet misslyckades", "bad"] };

  /** Avsnittet Ärenden: inställningar för kontaktformuläret och de ärenden som har kommit in. */
  function leadSection(status, reload) {
    const settings = status.settings.leads || { on: false, to: "", topics: [] };
    const info = status.leads || { mailReady: false, opened: { call: 0, mail: 0 }, sent: { call: 0, mail: 0 } };
    const list = h("div", null, h("p", { class: "muted" }, "Laddar…"));

    const on = h("input", { type: "checkbox", checked: settings.on });
    const to = h("input", { type: "email", value: settings.to, maxlength: 120, placeholder: "info@foretaget.se" });
    const topics = h("textarea", {
      value: settings.topics.map((t) => (t.to ? t.label + " | " + t.to : t.label)).join("\n"),
      placeholder: "Bygg | bygg@foretaget.se\nService\nAnnat",
      style: "min-height:110px",
    });
    const save = h("button", { type: "submit" }, "Spara formuläret");
    const testMail = h("button", { type: "button", class: "secondary" }, "Skicka ett provmejl");
    testMail.addEventListener(
      "click",
      action(testMail, async () => {
        const result = await api("POST", "testmejl");
        toast("Provmejlet är skickat till " + result.to);
      }),
    );
    const form = h(
      "form",
      { class: "lead-settings" },
      h("label", { class: "check" }, on, "Visa knapparna Ring upp mig och Skicka meddelande i chatten"),
      field("Ärenden skickas till", to, "Hit kommer alla ärenden som inte har en egen adress nedan."),
      field(
        "Ämnen att välja bland",
        topics,
        "Ett ämne per rad, högst sex. Ska ett ämne gå till en egen person: skriv ett lodstreck och adressen, till exempel ”Bygg | bygg@foretaget.se”.",
      ),
      h("div", { class: "row" }, save, info.mailReady ? testMail : null),
    );
    form.addEventListener(
      "submit",
      action(save, async () => {
        const parsed = topics.value
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const at = line.lastIndexOf("|");
            return at === -1 ? { label: line, to: "" } : { label: line.slice(0, at).trim(), to: line.slice(at + 1).trim() };
          });
        await api("POST", "settings", { settings: { leads: { on: on.checked, to: to.value.trim(), topics: parsed } } });
        toast(on.checked ? "Sparat. Knapparna syns i chatten inom en minut." : "Sparat. Formuläret är avstängt.");
        await reload();
      }),
    );

    async function load() {
      let leads;
      try {
        ({ leads } = await api("GET", "arenden"));
      } catch (error) {
        list.replaceChildren(h("p", null, error.message));
        return;
      }
      if (!leads.length) {
        list.replaceChildren(h("p", { class: "muted" }, "Inga ärenden än. De visas här i 90 dagar och tas sedan bort av sig själva."));
        return;
      }
      list.replaceChildren(
        h(
          "ul",
          { class: "leads" },
          leads.map((lead) => {
            const [mailLabel, mailClass] = LEAD_MAIL[lead.mail] || ["–", ""];
            const remove = h("button", { class: "link" }, "Ta bort");
            remove.addEventListener(
              "click",
              action(remove, async () => {
                if (!confirm("Ta bort ärendet från " + lead.name + "? Det går inte att ångra.")) return;
                await api("DELETE", "arenden?id=" + encodeURIComponent(lead.id));
                toast("Ärendet är borttaget");
                await load();
              }),
            );
            const who = status.settings.assistantName || "Chatten";
            return h(
              "li",
              { class: "lead" },
              h(
                "div",
                { class: "lead-head" },
                h("strong", null, lead.type === "call" ? "Vill bli uppringd" : "Vill ha svar via e-post"),
                h("span", { class: "muted small" }, dateTime(lead.createdAt)),
                h("span", { class: "pill " + mailClass, title: lead.to ? "Till " + lead.to : "" }, mailLabel),
              ),
              h(
                "p",
                null,
                lead.name,
                lead.company ? ", " + lead.company : "",
                lead.phone ? [" · ", h("a", { href: "tel:" + lead.phone.replace(/[^\d+]/g, "") }, lead.phone)] : null,
                lead.email ? [" · ", h("a", { href: "mailto:" + lead.email }, lead.email)] : null,
              ),
              lead.topic ? h("p", { class: "muted small" }, "Ämne: " + lead.topic + (lead.to ? " (skickat till " + lead.to + ")" : "")) : null,
              lead.message ? h("p", { class: "lead-message" }, lead.message) : null,
              lead.page && /^https?:\/\//.test(lead.page)
                ? h("p", { class: "muted small" }, "Från sidan ", h("a", { href: lead.page, target: "_blank", rel: "noopener" }, lead.page.replace(/^https?:\/\//, "")))
                : null,
              lead.transcript && lead.transcript.length
                ? h(
                    "details",
                    null,
                    h("summary", null, "Visa samtalet med chatten"),
                    h(
                      "div",
                      { class: "transcript" },
                      lead.transcript.map((m) => h("p", null, h("strong", null, m.role === "user" ? "Besökaren: " : who + ": "), m.content)),
                    ),
                  )
                : null,
              h("div", { class: "row" }, remove),
            );
          }),
        ),
      );
    }
    load();

    return h(
      "section",
      { class: "card", id: "arenden" },
      h("h2", null, "Ärenden"),
      h("p", { class: "muted" }, "Besökare som vill bli uppringda eller få svar via e-post lämnar sina uppgifter här. Uppgifterna skickas aldrig till AI:n."),
      h(
        "div",
        { class: "pills" },
        h("span", { class: "pill " + (settings.on ? "ok" : "") }, settings.on ? "Formuläret är PÅ" : "Formuläret är AV"),
        settings.on
          ? h("span", { class: "pill " + (info.mailReady ? "ok" : "warn") }, info.mailReady ? "Ärenden mejlas direkt" : "Mejl är inte inställt än: ärenden syns bara här")
          : null,
      ),
      h(
        "p",
        { class: "muted small" },
        "Senaste sju dagarna: formuläret öppnades " +
          number(info.opened.call + info.opened.mail) +
          " gånger och " +
          number(info.sent.call + info.sent.mail) +
          " ärenden skickades (" +
          number(info.sent.call) +
          " ring upp, " +
          number(info.sent.mail) +
          " e-post).",
      ),
      list,
      h("h3", { style: "margin-top:24px" }, "Inställningar för formuläret"),
      form,
    );
  }

  // ---------------------------------------------------------------- frågetestet

  /** Hur långt testet har kommit: andel mellan 0 och 1 och en text. */
  function testProgress(test) {
    const total = test.questions.length || test.target;
    const checked = test.questions.filter((q) => q.verdict).length;
    if (test.phase === "plan") return { share: 0.02, text: "Delar in frågorna i ämnen…" };
    if (test.phase === "write") return { share: 0.05 + 0.45 * Math.min(1, test.questions.length / test.target), text: "Skriver frågor: " + number(test.questions.length) + " av " + number(test.target) + "…" };
    if (test.phase === "check") return { share: 0.5 + 0.45 * (checked / total), text: "Provar frågorna: " + number(checked) + " av " + number(total) + "…" };
    if (test.phase === "summarize") return { share: 0.95, text: "Samlar ihop det som chatten inte kunde svara på…" };
    return { share: 1, text: "Klart" };
  }

  const VERDICT = { ja: ["Kan svara", "ok"], delvis: ["Delvis", "warn"], nej: ["Kan inte svara", "bad"] };
  const CAUSE = { saknas: "Saknas", missad: "Missad", fel: "Fel" };

  /** Avsnittet Frågetest. Innehållet laddas för sig, så att resten av panelen inte behöver vänta. */
  function testSection(status) {
    const body = h("div", null, h("p", { class: "muted" }, "Laddar…"));
    const section = h(
      "section",
      { class: "card", id: "fragetest" },
      h("h2", null, "Frågetest"),
      h("p", { class: "muted" }, "Chatten provar 500 vanliga frågor som besökare brukar ställa. Det den inte kan svara på blir ett formulär till dig. Det du skriver i formuläret kan chatten direkt."),
      body,
    );
    let running = false;

    async function load() {
      render(await api("GET", "fragetest"));
    }

    /** Kör testet steg för steg tills det är klart eller något går fel. */
    async function run(data) {
      if (running) return;
      running = true;
      try {
        let test = data.test;
        while (test.phase !== "done") {
          render({ ...data, test }, true);
          test = (await api("POST", "fragetest/steg")).test;
          if (test.error) break;
        }
        if (!test.error) toast("Frågetestet är klart");
        render({ ...data, test });
      } catch (error) {
        toast(error.message || String(error), true);
        await load().catch(() => {});
      } finally {
        running = false;
      }
    }

    function startButton(data) {
      const label = data.test ? "Gör ett nytt test" : "Starta frågetestet";
      const button = h("button", { class: data.test ? "secondary" : null, disabled: !status.ready || !status.hasApiKey }, label);
      button.addEventListener(
        "click",
        action(button, async () => {
          if (data.test && !confirm("Ett nytt test ersätter formuläret. Svaren du redan har sparat finns kvar. Fortsätta?")) return;
          const { test } = await api("POST", "fragetest/start");
          await run({ ...data, test });
        }),
      );
      return button;
    }

    function startInfo(data) {
      // Med smart sökning får den riktiga chatten svara på varje fråga. Det tar längre tid och kostar mer.
      const real = Boolean(status.search && status.search.on);
      return [
        h("p", null, real ? "Testet tar ungefär en halvtimme. Låt sidan vara öppen under tiden." : "Testet tar ungefär fem minuter. Låt sidan vara öppen under tiden."),
        h(
          "p",
          { class: "muted small" },
          (real ? "Chatten svarar på varje fråga på riktigt, så det kostar ungefär 70–100 kronor på er API-nyckel. " : "Det kostar ungefär 10 kronor på er API-nyckel. ") +
            "Frågorna hittas på av AI:n. Inga riktiga besökares frågor används. Du kan starta högst " + data.perDay + " test per dag.",
        ),
        !status.ready ? h("p", { class: "pill warn" }, "Hemsidan måste vara inläst först.") : null,
        !status.hasApiKey ? h("p", { class: "pill warn" }, "Chatten behöver en API-nyckel först.") : null,
      ];
    }

    function savedAnswers(data) {
      if (!data.answers.length) return null;
      return [
        h("h3", { style: "margin-top:28px" }, "Svar som chatten har fått (" + data.answers.length + ")"),
        h(
          "div",
          { class: "qa-list" },
          data.answers.map((a) => {
            const remove = h("button", { class: "link" }, "Ta bort");
            remove.addEventListener(
              "click",
              action(remove, async () => {
                if (!confirm("Ta bort svaret? Chatten slutar använda det direkt.")) return;
                await api("DELETE", "svar?id=" + encodeURIComponent(a.id));
                toast("Svaret är borttaget");
                await load();
              }),
            );
            return h("div", { class: "qa-item" }, h("div", { class: "qa-question" }, a.question), h("div", { class: "qa-answer" }, a.answer), h("div", { class: "muted small" }, "Sparat " + dateTime(a.savedAt) + " · ", remove));
          }),
        ),
      ];
    }

    function form(data) {
      const open = data.test.form.filter((f) => f.state === "open");
      if (!data.test.form.length) return h("p", null, "Chatten kunde svara på alla frågorna. Det finns inget att fylla i.");
      if (!open.length) return h("p", null, "Alla frågor i formuläret är klara.");
      const fields = open.map((f) => ({
        f,
        text: h("textarea", { maxlength: 1500, placeholder: "Skriv svaret som chatten ska ge. Gäller det inte er? Skriv det, till exempel: Det erbjuder vi inte.", style: "min-height:72px" }),
        skip: h("input", { type: "checkbox" }),
      }));
      const topics = [...new Set(fields.map(({ f }) => f.topic))];
      const save = h("button", { type: "submit" }, "Spara svaren");
      const formEl = h(
        "form",
        null,
        h("h3", { style: "margin-top:28px" }, "Fyll i det som chatten inte kunde svara på (" + open.length + ")"),
        h("p", { class: "muted small" }, "Du behöver inte svara på allt på en gång. Det du sparar används direkt. Resten finns kvar till nästa gång."),
        topics.flatMap((topic) => [
          h("h4", { class: "qa-topic" }, topic),
          ...fields
            .filter(({ f }) => f.topic === topic)
            .map(({ f, text, skip }) => {
              const id = "q" + f.id;
              text.id = id;
              return h(
                "div",
                { class: "qa-item" },
                h("label", { for: id, class: "qa-question" }, f.text),
                f.covers > 1 ? h("p", { class: "muted small qa-covers" }, "Täcker " + f.covers + " av testfrågorna") : null,
                text,
                h("label", { class: "check", style: "margin-top:8px" }, skip, "Hoppa över frågan"),
              );
            }),
        ]),
        h("div", { class: "row" }, save),
      );
      formEl.addEventListener(
        "submit",
        action(save, async () => {
          const svar = fields.filter(({ text, skip }) => !skip.checked && text.value.trim()).map(({ f, text }) => ({ id: f.id, text: text.value }));
          const hoppa = fields.filter(({ skip }) => skip.checked).map(({ f }) => f.id);
          if (!svar.length && !hoppa.length) return toast("Skriv minst ett svar först.", true);
          await api("POST", "fragetest/svar", { svar, hoppa });
          toast(svar.length ? "Sparat. Chatten använder svaren direkt." : "Sparat");
          await load();
        }),
      );
      return formEl;
    }

    function questionList(test) {
      const table = h(
        "div",
        { class: "scroll", hidden: true, style: "margin-top:16px" },
        h(
          "table",
          null,
          h("thead", null, h("tr", null, h("th", null, "Fråga"), h("th", null, "Ämne"), h("th", null, "Resultat"))),
          h(
            "tbody",
            null,
            test.questions.map((q) => {
              const [label, cls] = VERDICT[q.verdict] || ["–", ""];
              const why = q.cause && q.cause !== "saknas" ? CAUSE[q.cause] + ": " : "Saknas: ";
              return h("tr", null, h("td", null, q.text, q.missing ? h("div", { class: "muted small" }, why + q.missing) : null), h("td", null, q.topic), h("td", null, h("span", { class: "pill " + cls }, label)));
            }),
          ),
        ),
      );
      const toggle = h("button", { class: "secondary" }, "Visa alla testfrågor");
      toggle.addEventListener("click", () => {
        table.hidden = !table.hidden;
        toggle.textContent = table.hidden ? "Visa alla testfrågor" : "Dölj testfrågorna";
      });
      return { toggle, table };
    }

    /**
     * Svar som chatten missade eller som var fel, när frågorna ställdes till den riktiga chatten.
     * Bara serverägaren ser dem, eftersom det är chatten som ska rättas, inte kundens svar.
     */
    function chatProblems(test) {
      if (me.role !== "owner") return null;
      const problems = test.questions.filter((q) => q.cause === "missad" || q.cause === "fel");
      if (!problems.length) return null;
      return [
        h("h3", { style: "margin-top:28px" }, "Svar att rätta i chatten (" + problems.length + ")"),
        h("p", { class: "muted small" }, "Bara du ser det här. ”Missad”: svaret finns på hemsidan men chatten gav det inte. ”Fel”: chatten skrev något som inte stämmer."),
        h(
          "div",
          { class: "qa-list" },
          problems
            .sort((a, b) => (a.cause === b.cause ? 0 : a.cause === "fel" ? -1 : 1))
            .map((q) =>
              h(
                "div",
                { class: "qa-item" },
                h("div", { class: "qa-question" }, h("span", { class: "pill " + (q.cause === "fel" ? "bad" : "warn") }, CAUSE[q.cause]), " ", q.text),
                q.missing ? h("p", { class: "muted small" }, q.missing) : null,
                q.answer ? h("div", { class: "qa-answer" }, q.answer) : null,
              ),
            ),
        ),
      ];
    }

    /** Visar delarna i avsnittet. Tomma delar (null) hoppas över. */
    function show(...parts) {
      body.replaceChildren(...parts.flat(Infinity).filter((part) => part != null && part !== false));
    }

    function render(data, busy) {
      const test = data.test;
      if (!test) {
        show(startInfo(data), h("div", { class: "row" }, startButton(data)), savedAnswers(data));
        return;
      }
      if (test.phase !== "done") {
        const p = testProgress(test);
        const bar = h("progress", { max: 1, value: p.share });
        const parts = [bar, h("p", { class: "muted small" }, p.text)];
        if (busy) parts.push(h("p", { class: "muted small" }, "Låt sidan vara öppen tills testet är klart."));
        else {
          const resume = h("button", null, "Fortsätt testet");
          resume.addEventListener("click", action(resume, () => run(data)));
          if (test.error) parts.push(h("p", { class: "pill bad" }, test.error));
          else parts.push(h("p", null, "Testet är inte klart. Tryck på Fortsätt testet för att köra resten."));
          parts.push(h("div", { class: "row" }, resume, startButton(data)));
        }
        show(parts, savedAnswers(data));
        return;
      }
      const total = test.questions.length;
      const count = (v) => test.questions.filter((q) => q.verdict === v).length;
      const yes = count("ja");
      const list = questionList(test);
      const share = total ? Math.round((yes / total) * 100) : 0;
      show(
        h("p", null, "Testet gjordes " + dateTime(test.finishedAt) + ". Chatten kunde svara på " + number(yes) + " av " + number(total) + " frågor (" + share + " %)."),
        h(
          "div",
          { class: "stats-row" },
          h("div", { class: "stat" }, h("div", { class: "stat-label" }, "Kan svara"), h("div", { class: "stat-value" }, number(yes)), h("div", { class: "stat-sub" }, "frågor")),
          h("div", { class: "stat" }, h("div", { class: "stat-label" }, "Delvis"), h("div", { class: "stat-value" }, number(count("delvis"))), h("div", { class: "stat-sub" }, "frågor")),
          h("div", { class: "stat" }, h("div", { class: "stat-label" }, "Kan inte svara"), h("div", { class: "stat-value" }, number(count("nej"))), h("div", { class: "stat-sub" }, "frågor")),
        ),
        test.questions.some((q) => q.cause) ? h("p", { class: "muted small" }, "Frågorna ställdes till den riktiga chatten, som söker fram de delar av hemsidan som passar.") : null,
        form(data),
        chatProblems(test),
        savedAnswers(data),
        h("div", { class: "row" }, list.toggle, startButton(data)),
        list.table,
      );
    }

    load().catch((error) => body.replaceChildren(h("p", null, error.message)));
    return section;
  }

  // ---------------------------------------------------------------- bara för serverägaren

  /** Kronor med lagom många decimaler. Räknat med 1 dollar = 10 kr. */
  const SEK_PER_USD = 10;
  function kronor(usd) {
    const sek = usd * SEK_PER_USD;
    if (sek > 0 && sek < 0.01) return "mindre än 0,01 kr";
    return new Intl.NumberFormat("sv-SE", { minimumFractionDigits: sek < 10 ? 2 : 0, maximumFractionDigits: sek < 10 ? 2 : 0 }).format(sek) + " kr";
  }

  /** AI-modell och kostnad. Bara serverägaren ser det, eftersom det är ägaren som betalar med den gemensamma nyckeln. */
  function modelAndCost(config, status, reload) {
    const models = me.modeller || [];
    const labelOf = (id) => (models.find((m) => m.id === id) || { label: id }).label;
    const select = h(
      "select",
      null,
      h("option", { value: "", selected: !config.model }, "Serverns standard (" + labelOf(me.serverModel) + ")"),
      models.map((m) => h("option", { value: m.id, selected: config.model === m.id }, m.label)),
    );
    select.addEventListener(
      "change",
      action(select, async () => {
        try {
          await api("POST", "model", { model: select.value });
        } catch (error) {
          select.value = config.model || "";
          throw error;
        }
        toast("Sparat. Nästa fråga använder " + labelOf(select.value || me.serverModel) + ".");
        await reload();
      }),
    );

    const cost = status.cost || { usd: 0, answers: 0, since: null, promptTokensMax: 0, knowledgeTokensEstimate: 0 };
    const tokens = cost.promptTokensMax || cost.knowledgeTokensEstimate;
    const isHaiku = /haiku/.test(status.model);
    return [
      h("h3", null, "AI-modell"),
      field("Modell för den här kunden", select, "Sonnet 5.5 har bäst omdöme. Haiku 5.5 kostar ungefär en tjugondel men följer reglerna sämre. Kör frågetestet efter ett byte."),
      h("h3", { style: "margin-top:24px" }, "Kostnad, senaste fyra veckorna"),
      cost.answers
        ? [
            h("p", null, h("span", { class: "big-number" }, kronor(cost.usd)), " för " + number(cost.answers) + " svar"),
            h("p", { class: "muted small" }, "Ungefär " + kronor(cost.usd / cost.answers) + " per svar." + (cost.since ? " Räknat från " + cost.since + ". Frågor före det räknades inte." : "")),
          ]
        : h("p", { class: "muted" }, "Ingen kostnad räknad än. Den räknas från och med nästa fråga."),
      h(
        "p",
        { class: "muted small" },
        "Varje fråga till AI:n är " + (cost.promptTokensMax ? "" : "uppskattningsvis ") + "cirka " + number(tokens) + " tokens. Räknat med Anthropics listpriser och 1 dollar = " + SEK_PER_USD + " kr. Det exakta beloppet står hos Anthropic.",
      ),
      isHaiku && tokens > 90_000
        ? h("p", { class: "pill warn" }, "Över 100 000 tokens per fråga kostar Haiku fem gånger mer. Minska kunskapen med limits.maxKnowledgeChars i inställningsfilen.")
        : null,
    ];
  }

  async function ownerSection(customerId, reload, status) {
    const summary = me.kunder.find((k) => k.id === customerId) || { useSharedKey: false };
    const { config } = await api("GET", "config");
    const shared = h("input", { type: "checkbox", checked: summary.useSharedKey });
    shared.addEventListener(
      "change",
      action(shared, async () => {
        await api("POST", "shared-key", { use: shared.checked });
        me = await api("GET", "me");
        toast("Sparat");
        await reload();
      }),
    );

    const searchToggle = h("input", { type: "checkbox", checked: Boolean(config.search && config.search.on) });
    searchToggle.addEventListener(
      "change",
      action(searchToggle, async () => {
        try {
          await api("POST", "search", { on: searchToggle.checked });
        } catch (error) {
          searchToggle.checked = !searchToggle.checked;
          throw error;
        }
        toast(searchToggle.checked ? "Smart sökning är påslagen" : "Smart sökning är avstängd");
        await reload();
      }),
    );

    const editor = h("textarea", { class: "code", spellcheck: "false", value: JSON.stringify(config, null, 2) });
    const saveConfig = h("button", null, "Spara inställningsfilen");
    saveConfig.addEventListener(
      "click",
      action(saveConfig, async () => {
        let parsed;
        try {
          parsed = JSON.parse(editor.value);
        } catch (error) {
          throw new Error("Texten är inte giltig JSON: " + error.message);
        }
        await api("POST", "config", { config: parsed });
        toast("Sparat. Tryck på Uppdatera nu om du har ändrat vilka sidor som läses.");
        await reload();
      }),
    );

    const remove = h("button", { class: "danger" }, "Ta bort kunden");
    remove.addEventListener(
      "click",
      action(remove, async () => {
        if (prompt("Kunden och allt som är inläst tas bort för gott. Skriv kundens id (" + customerId + ") för att bekräfta.") !== customerId) return;
        await api("DELETE", "kunder");
        current = "";
        history.replaceState(null, "", location.pathname + location.search);
        me = await api("GET", "me");
        showOwner();
        toast("Kunden är borttagen");
      }),
    );

    return h(
      "section",
      { class: "card owner", id: "agare" },
      h("h2", null, "Bara för dig som serverägare"),
      h("p", { class: "muted" }, "Kunden ser inte den här rutan."),
      h("label", { class: "check" }, shared, "Låt kunden använda min gemensamma API-nyckel tills hen har lagt in en egen"),
      me.sharedKeyExists ? null : h("p", { class: "muted small" }, "Servern har ingen gemensam nyckel just nu, så valet har ingen effekt."),
      modelAndCost(config, status, reload),
      h("h3", { style: "margin-top:24px" }, "Smart sökning"),
      h("label", { class: "check" }, searchToggle, "Skicka bara de delar av hemsidan som passar frågan (för stora hemsidor)"),
      h(
        "p",
        { class: "muted small" },
        "Av: hela kunskapen följer med varje fråga, högst 400 000 tecken. På: chatten söker fram de bästa bitarna, och svaren blir många gånger billigare. Kör frågetestet efter ett byte.",
      ),
      h("h3", null, "Hela inställningsfilen"),
      h("p", { class: "muted" }, "Här finns allt, även det kunden inte ser: vilken sorts företag det är, egna regler till AI:n, extra källor och gränser."),
      editor,
      h("div", { class: "row" }, saveConfig),
      h("h3", { style: "margin-top:24px" }, "Ta bort"),
      h("div", { class: "row" }, remove),
    );
  }

  boot();
})();
