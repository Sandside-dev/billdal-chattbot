import { findBannedPhrases } from "../src/core/chat";
import { BILLDAL_THEMES, themeRule } from "../src/kunder/billdal";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, generateCode, hashCode, readSession, signSession } from "../src/auth";
import { HAIKU_MODEL } from "../src/core/model";
import { buildSystemPrompt } from "../src/core/prompt";
import { replies } from "../src/core/guardrails";
import { loadKnowledge, loadSkipped, refreshOne, rotationIds, savePanel, rebuild } from "../src/refresh";
import { applySettings, defaultConfig, editableSettings, scopedKv, TEMPLATES, validateFullConfig } from "../src/tenants";
import { fakeWeb, memoryKv, simplePage } from "./helpers";

const NEW = { id: "salong", name: "Salong Anna", siteUrl: "https://salong.example", phone: "010-123 45", email: "hej@salong.example" };

describe("skydd av koder och nycklar", () => {
  it("krypterar så att bara rätt hemlighet låser upp", async () => {
    const stored = await encryptSecret("sk-ant-hemlig", "hemlighet-1");
    expect(stored).not.toContain("hemlig");
    expect(await decryptSecret(stored, "hemlighet-1")).toBe("sk-ant-hemlig");
    expect(await decryptSecret(stored, "hemlighet-2")).toBeNull();
    expect(await decryptSecret("skräp", "hemlighet-1")).toBeNull();
    // Samma nyckel ger olika text varje gång, så att det inte syns om två kunder har samma.
    expect(await encryptSecret("sk-ant-hemlig", "hemlighet-1")).not.toBe(stored);
  });

  it("skapar olika koder varje gång och känner igen dem oavsett skrivsätt", async () => {
    const codes = new Set(Array.from({ length: 50 }, generateCode));
    expect(codes.size).toBe(50);
    for (const code of codes) expect(code).toMatch(/^([a-hjkmnp-z2-9]{4}-){4}[a-hjkmnp-z2-9]{4}$/);
    expect(await hashCode("ABCD-efgh")).toBe(await hashCode("abcdefgh"));
    expect(await hashCode("abcd-efgh")).not.toBe(await hashCode("abcd-efgj"));
  });

  it("godkänner bara en inloggning som är signerad med rätt hemlighet och inte har gått ut", async () => {
    const session = { role: "customer" as const, tenant: "skolan", mark: "abc", expires: 2_000 };
    const token = await signSession(session, "hemlighet");
    expect(await readSession(token, "hemlighet", 1_000)).toEqual(session);
    expect(await readSession(token, "hemlighet", 3_000)).toBeNull();
    expect(await readSession(token, "annan", 1_000)).toBeNull();
    // Den som ändrar innehållet (till exempel till ägare) får inte en giltig signatur.
    const forged = btoa(JSON.stringify({ ...session, role: "owner" })).replace(/=+$/, "") + "." + token.split(".")[1];
    expect(await readSession(forged, "hemlighet", 1_000)).toBeNull();
  });
});

describe("kundernas lagring", () => {
  it("håller kunderna åtskilda", async () => {
    const kv = memoryKv();
    const a = scopedKv(kv, "a");
    const b = scopedKv(kv, "b");
    await a.put("knowledge", "A");
    await a.put("fail:x", "fel");
    await b.put("knowledge", "B");
    expect(await a.get("knowledge")).toBe("A");
    expect(await b.get("knowledge")).toBe("B");
    expect(await a.list("fail:")).toEqual(["fail:x"]);
    expect(await b.list("fail:")).toEqual([]);
  });
});

describe("en ny kund utan särskilda inställningar", () => {
  const config = defaultConfig(NEW);

  it("får regler och standardsvar som passar vilket företag som helst", () => {
    const prompt = buildSystemPrompt(config);
    expect(prompt).toContain("Salong Annas webbplats (https://salong.example). Salong Anna är ett företag.");
    expect(prompt).not.toMatch(/trafikskola|körkort/i);
    expect(prompt).not.toContain("Särskilt för");
    expect(replies(config).bookingClaim).toBe("Jag kan inte boka, avboka eller omboka något åt dig. Kontakta företaget på 010-123 45 eller hej@salong.example.");
    expect(config.allowedOrigins).toEqual(["https://salong.example", "https://www.salong.example"]);
  });

  it("hittar sidorna via en sitemap som pekar vidare, och hoppar över skräpsidor", async () => {
    const kv = memoryKv();
    const fetchFn = fakeWeb({
      "https://salong.example/sitemap.xml": "<sitemapindex><sitemap><loc>https://salong.example/post-sitemap.xml</loc></sitemap><sitemap><loc>https://salong.example/page-sitemap.xml</loc></sitemap></sitemapindex>",
      "https://salong.example/page-sitemap.xml":
        "<urlset><url><loc>https://salong.example/</loc></url><url><loc>https://salong.example/priser/</loc></url><url><loc>https://salong.example/kassan/</loc></url><url><loc>https://salong.example/integritetspolicy/</loc></url><url><loc>https://salong.example/cookie-policy-eu/</loc></url><url><loc>https://salong.example/meny.pdf</loc></url><url><loc>https://annan.example/x/</loc></url></urlset>",
      "https://salong.example/post-sitemap.xml": "<urlset><url><loc>https://salong.example/blogg/hej/</loc></url></urlset>",
    });
    await refreshOne("index", { kv, config, fetchFn });
    // Sidorna före blogginläggen. Ingen WordPress-sida för extra information behövs.
    expect(await rotationIds(kv, config)).toEqual(["index", "sida:/", "sida:/priser/", "sida:/blogg/hej/", "sidfot"]);
    expect(fetchFn.calls.slice(0, 2)).toEqual(["https://salong.example/sitemap.xml", "https://salong.example/page-sitemap.xml"]);
  });

  it("läser länkarna på startsidan när det inte finns någon sitemap, och stannar vid taket", async () => {
    const kv = memoryKv();
    const limited = { ...config, limits: { ...config.limits, maxPages: 3 } };
    const home = `<html><body><main><a href="/priser/">Priser</a> <a href="om-oss#team">Om</a> <a href="/priser/?x=1">Igen</a> <a href="https://facebook.com/x">FB</a> <a href="mailto:a@b.se">Mejl</a> <a href="/kontakt/">Kontakt</a></main></body></html>`;
    await refreshOne("index", { kv, config: limited, fetchFn: fakeWeb({ "https://salong.example/": home }) });
    expect(await rotationIds(kv, limited)).toEqual(["index", "sida:/", "sida:/priser/", "sida:/om-oss/", "sidfot"]);
  });

  it("klarar en webbplats utan sidfot, och lägger undan sidor som inte får plats", async () => {
    const kv = memoryKv();
    const small = { ...config, limits: { ...config.limits, maxKnowledgeChars: 150 } };
    const noFooter = (title: string, text: string) => `<html><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`;
    const fetchFn = fakeWeb({
      "https://salong.example/sitemap.xml": "<urlset><url><loc>https://salong.example/</loc></url><url><loc>https://salong.example/priser/</loc></url></urlset>",
      "https://salong.example/": noFooter("Start", "Välkommen till salongen. ".repeat(5)),
      "https://salong.example/priser/": noFooter("Priser", "Klippning 450 kr. ".repeat(5)),
    });
    for (const id of ["index", "sida:/", "sida:/priser/", "sidfot"]) expect(await refreshOne(id, { kv, config: small, fetchFn })).toMatchObject({ ok: true });
    expect(await kv.list("fail:")).toEqual([]);
    expect(await loadSkipped(kv)).toEqual(["sida:/priser/"]);
    expect((await loadKnowledge(kv))!.doc).not.toContain("450 kr");
  });

  it("låter adminpanelen stänga av chatten, lägga till information och välja bort sidor", async () => {
    const kv = memoryKv();
    const fetchFn = fakeWeb({
      "https://salong.example/sitemap.xml": "<urlset><url><loc>https://salong.example/</loc></url><url><loc>https://salong.example/hemligt/</loc></url></urlset>",
      "https://salong.example/": simplePage("Start", "Vi klipper hår."),
      "https://salong.example/hemligt/": simplePage("Internt", "Bara för personalen."),
    });
    for (const id of ["index", "sida:/", "sida:/hemligt/"]) await refreshOne(id, { kv, config, fetchFn });
    expect((await loadKnowledge(kv))!.doc).toContain("Bara för personalen.");

    await savePanel(kv, { on: false, extra: "Vi har semesterstängt i juli.", skipPaths: ["/hemligt/"] });
    const knowledge = await rebuild({ kv, config });
    expect(knowledge.chatOn).toBe(false);
    expect(knowledge.doc).toContain("<extra_information_fran_foretaget>\nVi har semesterstängt i juli.");
    expect(knowledge.doc).not.toContain("Bara för personalen.");
  });
});

describe("hela inställningsfilen", () => {
  it("fyller i det som saknas och låser kundens id", () => {
    const result = validateFullConfig({ name: "Salong Anna", siteUrl: "https://salong.example/", label: "salongen", limits: { dailyMessages: 50 } }, "salong");
    expect(result).toMatchObject({ id: "salong", label: "salongen", kind: "ett företag", siteUrl: "https://salong.example", limits: { dailyMessages: 50, maxPages: 40 } });
  });

  it("säger ifrån med ett begripligt fel", () => {
    expect(validateFullConfig(null, "x1")).toContain("JSON");
    expect(validateFullConfig({ name: "X", siteUrl: "ftp://x" }, "x1")).toContain("siteUrl");
    expect(validateFullConfig({ name: "X", siteUrl: "https://x.example", extraSources: [{ id: "sida:/a/", title: "A", url: "https://x.example/a", kind: "html" }] }, "x1")).toContain("upptaget");
    expect(validateFullConfig({ name: "X", siteUrl: "https://x.example", widget: { colors: { primary: "blå" } } }, "x1")).toContain("Färger");
  });

  it("godkänner förbjudna ord bara som en kort lista med korta fraser", () => {
    const ok = validateFullConfig({ name: "X", siteUrl: "https://x.example", bannedPhrases: [" vill du ", "kunskapen"] }, "x1");
    expect(typeof ok === "string" ? ok : ok.bannedPhrases).toEqual(["vill du", "kunskapen"]);
    for (const bad of ["vill du", [""], [42], ["x".repeat(41)], Array.from({ length: 21 }, (_, i) => `ord${i}`)]) {
      expect(validateFullConfig({ name: "X", siteUrl: "https://x.example", bannedPhrases: bad }, "x1")).toContain("bannedPhrases");
    }
  });

  it("låter kunden behålla förbjudna ord när kunden ändrar sina inställningar", () => {
    const base = validateFullConfig({ name: "X", siteUrl: "https://x.example", bannedPhrases: ["vill du"] }, "x1");
    if (typeof base === "string") throw new Error(base);
    const changed = applySettings(base, { name: "Y", bannedPhrases: [] } as never);
    expect(typeof changed === "string" ? changed : changed.bannedPhrases).toEqual(["vill du"]);
  });
});

describe("knappar i chattfönstret", () => {
  const base = defaultConfig(NEW);

  it("sparar högst tre knappar med text och hel adress", () => {
    const next = applySettings(base, { actions: [{ label: " Boka bord ", url: "https://boka.example/bord" }] });
    expect(typeof next).toBe("object");
    expect(editableSettings(next as typeof base).actions).toEqual([{ label: "Boka bord", url: "https://boka.example/bord" }]);
  });

  it("säger ifrån om något är fel", () => {
    expect(applySettings(base, { actions: [{ label: "Boka", url: "boka.example" }] })).toContain("https://");
    expect(applySettings(base, { actions: [{ label: "", url: "https://boka.example" }] })).toContain("1–30 tecken");
    const four = Array.from({ length: 4 }, (_, i) => ({ label: `Knapp ${i}`, url: "https://boka.example" }));
    expect(applySettings(base, { actions: four })).toContain("Högst 3");
    expect(validateFullConfig({ name: "X", siteUrl: "https://x.example", widget: { actions: [{ label: "A", url: "javascript:alert(1)" }] } }, "x1")).toContain("widget.actions");
  });
});

describe("PDF-källor", () => {
  it("säger ifrån om en PDF-källa har en trasig länkinställning", () => {
    const source = { id: "meny", title: "Meny", url: "https://x.example/m.pdf", kind: "pdf", linkOn: { url: "nej", text: "Meny" } };
    expect(validateFullConfig({ name: "X", siteUrl: "https://x.example", extraSources: [source] }, "x1")).toContain("linkOn");
    expect(validateFullConfig({ name: "X", siteUrl: "https://x.example", extraSources: [{ ...source, kind: "doc" }] }, "x1")).toContain('"pdf"');
  });
});

describe("mallen för Billdals Trafikskola", () => {
  it("klarar kontrollen och har myndigheternas körkortssidor som källor", () => {
    const result = validateFullConfig(TEMPLATES.billdal!.config, "billdal");
    expect(typeof result).toBe("object");
    const config = result as Exclude<typeof result, string>;
    const hosts = new Set(config.extraSources.map((s) => new URL(s.url).host));
    expect([...hosts].sort()).toEqual(["www.trafikskolaonline.se", "www.trafikverket.se", "www.transportstyrelsen.se"]);
    expect(config.allowedLinkHosts).toEqual(expect.arrayContaining(["trafikverket.se", "transportstyrelsen.se", "trafikskolaonline.se"]));
    expect(config.excludePaths).toContain("/test/");
    expect(buildSystemPrompt(config)).toContain("myndigheternas avgifter");
  });

  it("låter bara serverägaren slå på raden Drivs av Sandside", () => {
    const base = validateFullConfig(defaultConfig(NEW), NEW.id) as Exclude<ReturnType<typeof validateFullConfig>, string>;
    expect(base.widget.poweredBy).toBeUndefined();
    // Kunden kan inte slå på eller av raden via sina inställningar.
    const changed = applySettings(base, { poweredBy: true } as never);
    expect(typeof changed === "string" ? changed : changed.widget.poweredBy).toBeUndefined();
    expect(validateFullConfig({ ...base, widget: { ...base.widget, poweredBy: "ja" } }, NEW.id)).toContain("poweredBy");
  });

  it("har Bosse, Haiku, knappen Boka lektion och en säljande ton med gränser", () => {
    const config = validateFullConfig(TEMPLATES.billdal!.config, "billdal") as Exclude<ReturnType<typeof validateFullConfig>, string>;
    expect(config.model).toBe("claude-haiku-5-5");
    expect(config.widget).toMatchObject({ assistantName: "Bosse", avatarUrl: "/avatarer/bosse.jpg" });
    expect(existsSync("public/avatarer/bosse.jpg")).toBe(true);
    expect(config.widget.greeting).toContain("AI-assistent");
    expect(config.widget.actions?.map((a) => a.label)).toEqual(["Boka lektion", "Boka kurs", "Köp lektioner"]);
    expect(config.widget.actions?.[0]?.url).toBe("https://www.trafikskolaonline.se/sv/skola/billdals/lektioner");
    const prompt = buildSystemPrompt(config);
    expect(prompt).toContain("Du är Bosse, AI-assistenten");
    expect(prompt).toContain("ditt mål i samtalet är att besökaren köper ett lektionspaket");
    expect(prompt).toContain("Svara alltid först på det som frågas");
    expect(prompt).toContain("Det är hela poängen med chatten");
    expect(prompt).toContain("En ny elev för B-körkort, eller någon som frågar om priser, teori, körkortstillstånd eller övningskörning: Totalpaket 1");
    expect(prompt).toContain("Frågor om hur man börjar, anmäler sig eller kommer igång slutar alltid med att du rekommenderar Totalpaket 1");
    expect(prompt).toContain("aldrig att ett paket är lönsamt för skolan");
    // Säljmeningen ska vara självsäker, inte villkorad (frågetestet 2026-12-16).
    expect(prompt).toContain("Säljmeningen börjar alltid med \"Vi rekommenderar att du\"");
    expect(prompt).toContain("Fel: \"Vill du komma igång med körlektioner hos oss?\"");
    expect(prompt).toContain("Skriv aldrig \"om du vill\", \"vill du\"");
    // Rätt produkt till rätt person.
    expect(prompt).toContain("AM, moped eller mopedbil: \"Vi rekommenderar att du bokar AM-kursen\" under Boka kurs, aldrig Totalpaket 1");
    expect(prompt).toContain("Säg aldrig att körning ingår tills eleven blir godkänd");
    expect(prompt).toContain("dess extra körlektion ingår inte i Totalpaketen");
    expect(prompt).toContain("Säg aldrig \"kunskapen\"");
    // Chatten är trafikskolans röst.
    expect(prompt).toContain("Rätt: \"Vi utbildar på mopedbil från januari.\"");
    expect(prompt).toContain("När du inte har svaret, säg det varmt och personligt");
    expect(prompt).toContain("Nämn aldrig riskutbildningens pris som en extra kostnad");
    expect(config.widget.poweredBy).toBe(true);
    expect(prompt).toContain("Frågar någon hur man ska övningsköra");
    expect(prompt).toContain("Leta efter lägen även i mer udda frågor");
    expect(prompt).toContain("Hoppa bara över den när någon klagar");
    // Priset står inte i regeln, utan hämtas från skolans sida.
    expect(prompt).not.toMatch(/18 ?[05]00/);
    expect(prompt).toContain("Skriv säljmeningen med egna ord varje gång");
    expect(prompt).toContain("än att hen behöver köra upp flera gånger");
    // Gränserna för säljandet.
    expect(prompt).toContain("Hitta aldrig på rabatter, erbjudanden");
    expect(prompt).toContain("Lova aldrig att någon klarar provet");
    expect(prompt).toContain("Pressa aldrig någon");
    // Ingen särskild lektion trycks fram i varje svar.
    expect(prompt).not.toContain("80 minuter");
    expect(prompt).toContain("högst ungefär 80 ord");
    // Svarsbanken: varje tema blir en regel med liknande frågor.
    expect(prompt).toContain('Tema "Räcker det att övningsköra hemma?" gäller frågor som "Kan vi inte bara övningsköra hemma?"');
    expect(prompt).toContain("Börja med: Ja, absolut, det går bra att övningsköra hemma");
    expect(prompt).toContain("lär sig inte in fel");
    expect(prompt).toContain("oftast många körlektioner, även för den som har kört mycket hemma");
    expect(prompt).toContain('Tema "Hur lång tid tar det att ta körkort?"');
    expect(prompt).toContain("Säg aldrig att du inte vet.");
    expect(prompt).toContain('Tema "Hur många lektioner behöver jag?"');
    // Svarsbanken får inte själv innehålla de förbjudna orden, då kunde Bosse härma dem.
    for (const theme of BILLDAL_THEMES) {
      expect(theme.examples.length).toBeGreaterThan(1);
      expect(theme.source).not.toBe("");
      expect(findBannedPhrases(themeRule(theme), config.bannedPhrases)).toEqual([]);
    }
    expect(config.staticNotes).toContain("Eleven kan själv välja vilken lärare hen vill ha.");
    expect(config.staticNotes).toContain("Vi kan hämta eleven hemma.");
    expect(config.staticNotes).toContain("Eleven behöver ingen egen moped till AM-kursen.");
    expect(config.bannedPhrases).toEqual(expect.arrayContaining(["vill du", "om du vill", "kunskapen", "enligt vår hemsida"]));
    // Anmälningslänken finns kvar i kunskapen fast knappen är borta.
    expect(config.staticNotes).toContain("/elevanmalan");
  });
});

describe("assistentens namn, bild och AI-modell", () => {
  const base = defaultConfig(NEW);

  it("sparar namn och bild, och tar bort dem när fälten töms", () => {
    const next = applySettings(base, { assistantName: " Bosse ", avatarUrl: " /avatarer/bosse.jpg " }) as typeof base;
    expect(next.widget).toMatchObject({ assistantName: "Bosse", avatarUrl: "/avatarer/bosse.jpg" });
    expect(editableSettings(next)).toMatchObject({ assistantName: "Bosse", avatarUrl: "/avatarer/bosse.jpg" });
    const cleared = applySettings(next, { assistantName: "", avatarUrl: "" }) as typeof base;
    expect(cleared.widget).not.toHaveProperty("assistantName");
    expect(cleared.widget).not.toHaveProperty("avatarUrl");
    expect(editableSettings(cleared)).toMatchObject({ assistantName: "", avatarUrl: "" });
  });

  it("stoppar konstiga namn och bildadresser", () => {
    expect(applySettings(base, { assistantName: "<b>Bosse</b>" })).toContain("30 tecken");
    expect(applySettings(base, { assistantName: "B".repeat(31) })).toContain("30 tecken");
    for (const bad of ["javascript:alert(1)", "http://salong.example/bosse.jpg", "https://bilder.example/bosse.jpg", "/avatarer/../admin.js", "/admin.js", "data:image/svg+xml,<svg/>"]) {
      expect(applySettings(base, { avatarUrl: bad })).toContain("egen webbplats");
    }
    // Kundens egen webbplats går bra, eftersom besökaren redan är där.
    expect(applySettings(base, { avatarUrl: "https://salong.example/bilder/bosse.jpg" })).toMatchObject({ widget: { avatarUrl: "https://salong.example/bilder/bosse.jpg" } });
    expect(validateFullConfig({ name: "X", siteUrl: "https://x.example", widget: { avatarUrl: "ftp://x" } }, "x1")).toContain("widget.avatarUrl");
  });

  it("tar bara emot kända AI-modeller i inställningsfilen", () => {
    expect(validateFullConfig({ name: "X", siteUrl: "https://x.example", model: "claude-haiku-5-5" }, "x1")).toMatchObject({ model: "claude-haiku-5-5" });
    expect(validateFullConfig({ name: "X", siteUrl: "https://x.example", model: "gpt-5" }, "x1")).toContain("model ska vara");
    expect(validateFullConfig({ name: "X", siteUrl: "https://x.example", model: "" }, "x1")).not.toHaveProperty("model");
  });

  it("nämner assistentens namn i reglerna bara när det finns", () => {
    expect(buildSystemPrompt({ ...base, widget: { ...base.widget, assistantName: "Bosse" } })).toContain("Du är Bosse, AI-assistenten");
    expect(buildSystemPrompt(base)).toContain("Du är AI-assistenten");
  });
});

describe("chattknappens placering", () => {
  const base = defaultConfig(NEW);

  it("sitter nere till höger om inget annat är valt, och kan flyttas", () => {
    expect(editableSettings(base).position).toEqual({ side: "right", bottom: 20 });
    const moved = applySettings(base, { position: { side: "left", bottom: 90 } }) as typeof base;
    expect(moved.widget.position).toEqual({ side: "left", bottom: 90 });
  });

  it("säger ifrån om placeringen är orimlig", () => {
    expect(applySettings(base, { position: { side: "mitten", bottom: 20 } })).toContain("höger eller till vänster");
    expect(applySettings(base, { position: { side: "right", bottom: 5000 } })).toContain("0 till 400");
    expect(validateFullConfig({ name: "X", siteUrl: "https://x.example", widget: { position: { side: "right", bottom: -1 } } }, "x1")).toContain("widget.position");
  });

  it("flyttar Billdals chattknapp ovanför skolans egen knapp och ger den en kant", () => {
    expect(TEMPLATES.billdal!.config.widget.position).toEqual({ side: "right", bottom: 68 });
    expect(TEMPLATES.billdal!.config.widget.launcherOutline).toBe(true);
    expect(validateFullConfig({ name: "X", siteUrl: "https://x.example", widget: { launcherOutline: "ja" } }, "x1")).toContain("launcherOutline");
  });
});

describe("smart sökning i inställningsfilen", () => {
  const base = { name: "X", siteUrl: "https://x.example" };

  it("godkänner sökning och tillåter då en större kunskap", () => {
    expect(validateFullConfig({ ...base, search: { on: true, contextChars: 20000, alwaysPaths: ["kontakt"] }, limits: { maxKnowledgeChars: 900_000 } }, "x1")).toMatchObject({
      search: { on: true, contextChars: 20000, alwaysPaths: ["/kontakt/"] },
    });
  });

  it("stoppar för stor kunskap utan sökning och felaktiga sökinställningar", () => {
    expect(validateFullConfig({ ...base, limits: { maxKnowledgeChars: 900_000 } }, "x1")).toContain("maxKnowledgeChars");
    expect(validateFullConfig({ ...base, search: { on: "ja" } }, "x1")).toContain("search");
    expect(validateFullConfig({ ...base, search: { on: true, contextChars: 100 } }, "x1")).toContain("search");
    expect(validateFullConfig({ ...base, leads: { on: true, to: "" } }, "x1")).toContain("leads");
    expect(validateFullConfig({ ...base, search: { on: true, synonyms: [{ word: "Renover", also: "remanufacturing" }] } }, "x1")).toMatchObject({ search: { synonyms: [{ word: "renover", also: "remanufacturing" }] } });
    expect(validateFullConfig({ ...base, search: { on: true, synonyms: [{ word: "x" }] } }, "x1")).toContain("synonyms");
    expect(validateFullConfig({ ...base, linkedPdfs: { on: "ja" } }, "x1")).toContain("linkedPdfs");
    expect(validateFullConfig({ ...base, linkedVideos: "ja" }, "x1")).toContain("linkedVideos");
    expect(validateFullConfig({ ...base, search: { on: true, categoryPath: "produktkategori" } }, "x1")).toContain("categoryPath");
    expect(validateFullConfig({ ...base, search: { on: true, categoryPath: "/produktkategori/" } }, "x1")).toMatchObject({ search: { categoryPath: "/produktkategori/" } });
    expect(validateFullConfig({ ...base, linkedPdfs: { on: true, skip: [" -no.pdf "] } }, "x1")).toMatchObject({ linkedPdfs: { on: true, skip: ["-no.pdf"] } });
    expect(validateFullConfig({ ...base, extraSources: [{ id: "pdf:/x.pdf", title: "X", url: "https://x.example/x.pdf", kind: "pdf" }] }, "x1")).toContain("upptaget");
  });
});
