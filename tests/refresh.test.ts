import { describe, expect, it } from "vitest";
import { SCANNED_NOTE, excludedPaths, findEnglishVersion, findPdfLinks, findVideos, finishRefresh, listFailures, listSources, loadKnowledge, loadSearchIndex, loadSource, pickByTime, refreshAll as refreshAllSources, refreshOne, rotationIds } from "../src/refresh";
import type { CustomerConfig } from "../src/core/types";
import { COURSES_PAGE, fakeWeb, memoryKv, PRICE_PAGE, simplePage, TEST_CONFIG } from "./helpers";
import { bytes, simplePdf } from "./pdf-helpers";

const SITEMAP = `<urlset>
<url><loc>https://skolan.example/</loc></url>
<url><loc>https://skolan.example/priser/</loc></url>
<url><loc>https://skolan.example/om/</loc></url>
<url><loc>https://skolan.example/integritet/</loc></url>
<url><loc>https://annan-sajt.example/sida/</loc></url>
</urlset>`;

function web(overrides: Record<string, string | number | Uint8Array> = {}) {
  return fakeWeb({
    "https://skolan.example/page-sitemap.xml": SITEMAP,
    "https://skolan.example/": simplePage("Välkommen", "Vi finns i Teststad."),
    "https://skolan.example/priser/": PRICE_PAGE,
    "https://skolan.example/om/": simplePage("Om oss", "Vi är två lärare."),
    "https://boka.example/skolan/kurser": COURSES_PAGE,
    [TEST_CONFIG.chatInfoUrl]: "[]",
    ...overrides,
  });
}

async function refreshAll(deps: Parameters<typeof refreshOne>[1]) {
  await refreshOne("index", deps);
  for (const id of await rotationIds(deps.kv, deps.config)) await refreshOne(id, deps);
}

describe("inläsning av webbplatsen", () => {
  it("läser sidorna i sitemapen, utom undantagna sidor och andra webbplatser", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config: TEST_CONFIG, fetchFn: web() });

    expect(await rotationIds(kv, TEST_CONFIG)).toEqual(["index", "chattinfo", "sida:/", "sida:/priser/", "sida:/om/", "kurser"]);
    const knowledge = (await loadKnowledge(kv))!;
    expect(knowledge.sourceCount).toBe(4);
    expect(knowledge.chatOn).toBe(true);
    expect(knowledge.doc).toContain('titel="Priser" adress="https://skolan.example/priser/"');
    expect(knowledge.doc).toContain("## Pris: 13 500 kr");
    expect(knowledge.doc).toContain("1 ledig plats kvar");
    expect(knowledge.doc).not.toContain("integritet");
    // Avsnittet som står på alla tre sidorna finns bara en gång.
    expect(knowledge.doc.split("## Kommande kurser")).toHaveLength(2);
  });

  it("skriver ingenting när sidorna är oförändrade", async () => {
    const kv = memoryKv();
    const deps = { kv, config: TEST_CONFIG, fetchFn: web() };
    await refreshAll(deps);
    kv.writes.length = 0;
    await refreshAll(deps);
    expect(kv.writes).toEqual([]);
  });

  it("uppdaterar kunskapen när en sida ändras", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config: TEST_CONFIG, fetchFn: web() });
    const changed = web({ "https://skolan.example/om/": simplePage("Om oss", "Vi är tre lärare.") });
    const result = await refreshOne("sida:/om/", { kv, config: TEST_CONFIG, fetchFn: changed });
    expect(result).toMatchObject({ ok: true, changed: true });
    const doc = (await loadKnowledge(kv))!.doc;
    expect(doc).toContain("Vi är tre lärare.");
    expect(doc).not.toContain("Vi är två lärare.");
  });

  it("behåller det gamla innehållet och noterar felet när en sida inte går att hämta", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config: TEST_CONFIG, fetchFn: web() });
    const broken = web({ "https://skolan.example/priser/": 503 });
    const result = await refreshOne("sida:/priser/", { kv, config: TEST_CONFIG, fetchFn: broken });
    expect(result).toMatchObject({ ok: false, message: "HTTP 503" });
    expect((await loadSource(kv, "sida:/priser/"))!.text).toContain("13 500 kr");
    expect(Object.keys(await listFailures(kv))).toEqual(["sida:/priser/"]);

    // När sidan fungerar igen försvinner felet.
    await refreshOne("sida:/priser/", { kv, config: TEST_CONFIG, fetchFn: web() });
    expect(await listFailures(kv)).toEqual({});
  });

  it("försöker igen när lagringen säger att det skrivs för tätt", async () => {
    const kv = memoryKv();
    const realPut = kv.put;
    let refused = 0;
    kv.put = async (key, value) => {
      if (key === "knowledge" && refused < 1) {
        refused++;
        throw new Error("KV PUT failed: 429 Too Many Requests");
      }
      return realPut(key, value);
    };
    await refreshAll({ kv, config: TEST_CONFIG, fetchFn: web() });
    expect(refused).toBe(1);
    expect((await loadKnowledge(kv))!.sourceCount).toBe(4);
    expect(await listFailures(kv)).toEqual({});
  });

  it("bygger om kunskapen när en källa som tidigare gav fel fungerar igen", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config: TEST_CONFIG, fetchFn: web() });
    // Som om källan sparades men kunskapen inte hann byggas om.
    kv.data.set("fail:sida:/om/", "2026-11-16T00:00:00.000Z KV PUT failed: 429");
    const knowledge = JSON.parse(kv.data.get("knowledge")!);
    knowledge.doc = "gammal";
    kv.data.set("knowledge", JSON.stringify(knowledge));

    const result = await refreshOne("sida:/om/", { kv, config: TEST_CONFIG, fetchFn: web() });
    expect(result).toMatchObject({ ok: true, changed: false });
    expect((await loadKnowledge(kv))!.doc).toContain("Vi är två lärare.");
    expect(await listFailures(kv)).toEqual({});
  });

  it("behåller sidlistan om sitemapen är tom eller trasig", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config: TEST_CONFIG, fetchFn: web() });
    const result = await refreshOne("index", { kv, config: TEST_CONFIG, fetchFn: web({ "https://skolan.example/page-sitemap.xml": "<urlset></urlset>" }) });
    expect(result.ok).toBe(false);
    expect(await rotationIds(kv, TEST_CONFIG)).toContain("sida:/priser/");
  });

  it("tar bort en sida som har försvunnit ur sitemapen", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config: TEST_CONFIG, fetchFn: web() });
    const smaller = SITEMAP.replace("<url><loc>https://skolan.example/om/</loc></url>", "");
    await refreshOne("index", { kv, config: TEST_CONFIG, fetchFn: web({ "https://skolan.example/page-sitemap.xml": smaller }) });
    expect(await loadSource(kv, "sida:/om/")).toBeNull();
    expect((await loadKnowledge(kv))!.doc).not.toContain("Vi är två lärare.");
  });
});

describe("Uppdatera nu: kunskapen byggs om en gång i slutet", () => {
  it("läser alla källor men skriver kunskapen bara en gång", async () => {
    const kv = memoryKv();
    const results = await refreshAllSources({ kv, config: TEST_CONFIG, fetchFn: web() });
    expect(results.every((r) => r.ok)).toBe(true);
    expect(kv.writes.filter((key) => key === "knowledge")).toHaveLength(1);
    expect((await loadKnowledge(kv))!.sourceCount).toBe(4);
    expect(kv.data.has("inaktuell")).toBe(false);
  });

  it("skriver ingenting när inget har ändrats", async () => {
    const kv = memoryKv();
    const deps = { kv, config: TEST_CONFIG, fetchFn: web() };
    await refreshAllSources(deps);
    kv.writes.length = 0;
    await refreshAllSources(deps);
    expect(await finishRefresh(deps)).toBe(false);
    expect(kv.writes).toEqual([]);
  });

  it("bygger om kunskapen i slutet, och nästa gång om fönstret stängdes mitt i", async () => {
    const kv = memoryKv();
    await refreshAllSources({ kv, config: TEST_CONFIG, fetchFn: web() });
    const deps = { kv, config: TEST_CONFIG, fetchFn: web({ "https://skolan.example/om/": simplePage("Om oss", "Vi är tre lärare.") }) };

    expect(await refreshOne("sida:/om/", deps, { deferRebuild: true })).toMatchObject({ ok: true, changed: true });
    expect((await loadKnowledge(kv))!.doc).not.toContain("tre lärare");
    expect(kv.data.has("inaktuell")).toBe(true);

    // Fönstret stängdes. Den automatiska uppdateringen läser en oförändrad källa men bygger ändå om.
    expect(await refreshOne("sida:/priser/", deps)).toMatchObject({ ok: true, changed: false });
    expect((await loadKnowledge(kv))!.doc).toContain("tre lärare");
    expect(kv.data.has("inaktuell")).toBe(false);

    // Och i vanliga fall: finishRefresh bygger om en gång och tar bort markeringen.
    const later = { kv, config: TEST_CONFIG, fetchFn: web({ "https://skolan.example/om/": simplePage("Om oss", "Vi är fyra lärare.") }) };
    await refreshOne("sida:/om/", later, { deferRebuild: true });
    expect(await finishRefresh(later)).toBe(true);
    expect((await loadKnowledge(kv))!.doc).toContain("fyra lärare");
    expect(kv.data.has("inaktuell")).toBe(false);
  });

  it("tar med en ändrad sida även om den automatiska uppdateringen tog bort markeringen mitt i", async () => {
    const kv = memoryKv();
    await refreshAllSources({ kv, config: TEST_CONFIG, fetchFn: web() });
    const deps = { kv, config: TEST_CONFIG, fetchFn: web({ "https://skolan.example/om/": simplePage("Om oss", "Vi är fem lärare.") }) };
    // Markeringen fanns redan (från en tidigare sida i samma körning) och togs bort av den automatiska uppdateringen.
    kv.data.set("inaktuell", "2026-12-12T10:00:00.000Z");
    await refreshOne("sida:/om/", deps, { deferRebuild: true });
    kv.data.delete("inaktuell");
    expect(await finishRefresh(deps, true)).toBe(true);
    expect((await loadKnowledge(kv))!.doc).toContain("fem lärare");
  });
});

describe("Chattinfo-sidan i WordPress", () => {
  const chatInfo = (html: string) => JSON.stringify([{ content: { rendered: html } }]);

  it("stänger av chatten och lägger till extra information", async () => {
    const kv = memoryKv();
    const fetchFn = web({ [TEST_CONFIG.chatInfoUrl]: chatInfo("<p>Chatten: AV</p><p>Vi har stängt vecka 29.</p>") });
    await refreshAll({ kv, config: TEST_CONFIG, fetchFn });
    const knowledge = (await loadKnowledge(kv))!;
    expect(knowledge.chatOn).toBe(false);
    expect(knowledge.doc).toContain("<extra_information_fran_foretaget>\nVi har stängt vecka 29.");
  });

  it("slår på chatten igen när raden ändras", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config: TEST_CONFIG, fetchFn: web({ [TEST_CONFIG.chatInfoUrl]: chatInfo("<p>Chatten: AV</p>") }) });
    await refreshOne("chattinfo", { kv, config: TEST_CONFIG, fetchFn: web({ [TEST_CONFIG.chatInfoUrl]: chatInfo("<p>Chatten: PÅ</p>") }) });
    const knowledge = (await loadKnowledge(kv))!;
    expect(knowledge.chatOn).toBe(true);
    expect(knowledge.doc).not.toContain("Chatten:");
  });

  it("låter trafikskolan undanta en sida med Läs inte", async () => {
    const kv = memoryKv();
    const fetchFn = web({ [TEST_CONFIG.chatInfoUrl]: chatInfo("<p>Chatten: PÅ</p><p>Läs inte: /om/</p>") });
    await refreshAll({ kv, config: TEST_CONFIG, fetchFn });
    expect((await loadKnowledge(kv))!.doc).not.toContain("Vi är två lärare.");
  });

  it("behåller läget om WordPress inte svarar", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config: TEST_CONFIG, fetchFn: web({ [TEST_CONFIG.chatInfoUrl]: chatInfo("<p>Chatten: AV</p>") }) });
    await refreshOne("chattinfo", { kv, config: TEST_CONFIG, fetchFn: web({ [TEST_CONFIG.chatInfoUrl]: 500 }) });
    expect((await loadKnowledge(kv))!.chatOn).toBe(false);
  });
});

describe("PDF-filer, till exempel menyer", () => {
  const MENU_PAGE = simplePage("Meny", `Vår meny. <a class="btn" href="/media/508">SE&nbsp;MENY</a>`);
  const menu = (dish: string) => simplePdf(`BT /F1 12 Tf 72 700 Td (MENY) Tj 0 -16 Td (${dish}) Tj ET`);
  const config: CustomerConfig = {
    ...TEST_CONFIG,
    extraSources: [
      ...TEST_CONFIG.extraSources,
      { id: "meny", title: "Meny (PDF)", url: "https://skolan.example/media/1", kind: "pdf", linkOn: { url: "https://skolan.example/meny/", text: "se meny" } },
    ],
  };
  const pdfWeb = (pdf: Uint8Array | number, page = MENU_PAGE) =>
    web({ "https://skolan.example/meny/": page, "https://skolan.example/media/508": pdf });

  it("läser menyn via knappen på sidan och länkar till filen", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config, fetchFn: pdfWeb(menu("Kalvkottbullar 219 kr")) });
    const source = (await loadSource(kv, "meny"))!;
    expect(source.text).toBe("MENY\nKalvkottbullar 219 kr");
    expect(source.url).toBe("https://skolan.example/media/508");
    const knowledge = (await loadKnowledge(kv))!;
    expect(knowledge.doc).toContain('titel="Meny (PDF)" adress="https://skolan.example/media/508"');
    expect(knowledge.facts.numbers).toContain("219");
  });

  it("läser bara om filen när den har ändrats", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config, fetchFn: pdfWeb(menu("Pannkakor 89 kr")) });
    expect((await refreshOne("meny", { kv, config, fetchFn: pdfWeb(menu("Pannkakor 89 kr")) })).changed).toBe(false);
    expect((await refreshOne("meny", { kv, config, fetchFn: pdfWeb(menu("Pannkakor 99 kr")) })).changed).toBe(true);
    expect((await loadKnowledge(kv))!.doc).toContain("Pannkakor 99 kr");
    expect(await listFailures(kv)).toEqual({});
  });

  it("läser om filen direkt när inställningarna för den ändras", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config, fetchFn: pdfWeb(menu("Pannkakor 89 kr")) });
    const changedConfig: CustomerConfig = {
      ...config,
      extraSources: config.extraSources.map((s) => (s.id === "meny" ? { ...s, extract: { dropLines: ["^MENY$"] } } : s)),
    };
    const result = await refreshOne("meny", { kv, config: changedConfig, fetchFn: pdfWeb(menu("Pannkakor 89 kr")) });
    expect(result.changed).toBe(true);
    expect((await loadSource(kv, "meny"))!.text).toBe("Pannkakor 89 kr");
  });

  it("skriver aldrig samma nyckel två gånger i en körning, eftersom lagringen då svarar 429", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config, fetchFn: pdfWeb(menu("Pannkakor 89 kr")) });
    // Som Cloudflare: en andra skrivning till samma nyckel inom en sekund nekas.
    const strict = { ...kv, written: new Set<string>() };
    const guard = (key: string) => {
      if (strict.written.has(key)) throw new Error(`KV PUT failed: 429 Too Many Requests (${key})`);
      strict.written.add(key);
    };
    strict.put = async (key, value, options) => (guard(key), kv.put(key, value, options));
    strict.delete = async (key) => (guard(key), kv.delete(key));
    const ok = await refreshOne("meny", { kv: strict, config, fetchFn: pdfWeb(menu("Pannkakor 99 kr")) });
    expect(ok).toMatchObject({ ok: true, changed: true });
    strict.written.clear();
    const broken = await refreshOne("meny", { kv: strict, config, fetchFn: pdfWeb(bytes("inte en pdf")) });
    expect(broken.message).toContain("ingen PDF");
    expect((await loadKnowledge(kv))!.doc).toContain("Pannkakor 99 kr");
  });

  it("visar ett fel om läsningen av en fil avbröts förra gången, och försöker sedan igen", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config, fetchFn: pdfWeb(menu("Pannkakor 89 kr")) });
    // En läsning som avbryts mitt i (till exempel av serverns tidsgräns) hinner bara anteckna försöket.
    const killed = { ...kv, put: async (key: string, value: string, options?: { expirationTtl?: number }) => {
      await kv.put(key, value, options);
      if (key === "forsok:meny") throw new Error("avbruten");
    } };
    await refreshOne("meny", { kv: killed, config, fetchFn: pdfWeb(menu("Pannkakor 99 kr")) });
    await kv.delete("fail:meny"); // ett riktigt avbrott hinner inte anteckna något fel

    const reported = await refreshOne("meny", { kv, config, fetchFn: pdfWeb(menu("Pannkakor 99 kr")) });
    expect(reported.message).toContain("tidsgräns");
    const retried = await refreshOne("meny", { kv, config, fetchFn: pdfWeb(menu("Pannkakor 99 kr")) });
    expect(retried).toMatchObject({ ok: true, changed: true });
    expect(await listFailures(kv)).toEqual({});
  });

  it("visar ett begripligt fel när knappen saknas eller filen inte har någon text", async () => {
    const kv = memoryKv();
    const noButton = await refreshOne("meny", { kv, config, fetchFn: pdfWeb(menu("X"), simplePage("Meny", "Ingen länk här.")) });
    expect(noButton).toMatchObject({ ok: false, message: 'Hittade ingen länk med texten "se meny" på https://skolan.example/meny/' });
    const image = await refreshOne("meny", { kv, config, fetchFn: pdfWeb(simplePdf("0 0 10 10 re f")) });
    expect(image.message).toContain("ingen läsbar text");
    expect(Object.keys(await listFailures(kv))).toEqual(["meny"]);
  });
});

describe("sidor som inte ska läsas", () => {
  it("hoppar över en hel språkdel med /en/*, men bara den", () => {
    const skip = excludedPaths(["/en/*", "/sv/nyhetsbrev", "*"]);
    expect(["/en", "/en/", "/en/rooms", "https://hotell.example/en/spa/"].map(skip)).toEqual([true, true, true, true]);
    expect(["/english/", "/sv/", "/sv/nyhetsbrev/", "/sv/nyhetsbrev/arkiv/"].map(skip)).toEqual([false, false, true, false]);
  });

  it("används när sajtens sidor letas upp", async () => {
    const kv = memoryKv();
    const sitemap = `<urlset><url><loc>https://skolan.example/</loc></url><url><loc>https://skolan.example/en/prices/</loc></url><url><loc>https://skolan.example/priser/</loc></url></urlset>`;
    await refreshOne("index", { kv, config: { ...TEST_CONFIG, excludePaths: ["/en/*"] }, fetchFn: web({ "https://skolan.example/page-sitemap.xml": sitemap }) });
    expect(await rotationIds(kv, TEST_CONFIG)).toEqual(["index", "chattinfo", "sida:/", "sida:/priser/", "kurser"]);
  });
});

describe("turordning", () => {
  it("går igenom alla källor i tur och ordning", () => {
    const ids = ["a", "b", "c"];
    const start = new Date("2026-11-11T10:00:00Z").getTime();
    const picked = [0, 3, 6, 9].map((minutes) => pickByTime(ids, new Date(start + minutes * 60_000), 3));
    expect(new Set(picked.slice(0, 3)).size).toBe(3);
    expect(picked[3]).toBe(picked[0]);
  });
});

describe("smart sökning", () => {
  const SEARCH: CustomerConfig = { ...TEST_CONFIG, search: { on: true, alwaysPaths: ["/om/"] } };

  it("bygger ett sökindex där sidor som alltid ska med ligger i det fasta", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config: SEARCH, fetchFn: web() });
    const index = (await loadSearchIndex(kv))!;
    expect(index).not.toBeNull();
    // Om oss ska alltid med och söks därför inte fram.
    expect(index.fixed).toContain("Vi är två lärare.");
    expect(index.chunks.some((c) => c.url === "https://skolan.example/om/")).toBe(false);
    // Prissidan söks fram, och sidkartan visar alla sidor.
    expect(index.chunks.some((c) => c.url === "https://skolan.example/priser/")).toBe(true);
    expect(index.fixed).toContain("<sidkarta>");
    expect(index.fixed).toContain("- Priser: https://skolan.example/priser/");
    // Hela kunskapen finns kvar, så att faktakontrollen kan jämföra svaren mot allt.
    expect((await loadKnowledge(kv))!.doc).toContain("13 500 kr");
  });

  it("tar bort sökindexet när sökningen stängs av", async () => {
    const kv = memoryKv();
    await refreshAll({ kv, config: SEARCH, fetchFn: web() });
    await finishRefresh({ kv, config: TEST_CONFIG }, true);
    expect(await loadSearchIndex(kv)).toBeNull();
  });
});

describe("PDF-filer som sidorna länkar till", () => {
  const manual = simplePdf("BT /F1 12 Tf 72 700 Td (BRUKSANVISNING) Tj 0 -16 Td (Smorj hjulen varje vecka) Tj ET");
  const PAGE = simplePage(
    "Om oss",
    `Vi är två lärare.
    <div class="document"><a href="/wp-content/uploads/bruksanvisning.pdf" class="action-button gray"><i></i>Bruksanvisning</a>
    <a class="action-button share" href="mailto:?body=https://skolan.example/wp-content/uploads/bruksanvisning.pdf">Dela</a></div>
    <a href="https://skolan.example/wp-content/uploads/bruksanvisning.pdf">Bruksanvisning igen</a>
    <a href="https://annan-sajt.example/broschyr.pdf">Annan sajt</a>
    <a href="/wp-content/uploads/produktblad-no.pdf">Produktblad (norsk)</a>
    <a href="/wp-content/uploads/bild.pdf">Inskannad</a>`,
  );
  const config: CustomerConfig = { ...TEST_CONFIG, linkedPdfs: { on: true, skip: ["-no.pdf"] } };
  const pdfWeb = () =>
    web({
      "https://skolan.example/om/": PAGE,
      "https://skolan.example/wp-content/uploads/bruksanvisning.pdf": manual,
      "https://skolan.example/wp-content/uploads/bild.pdf": simplePdf(""),
    });

  it("hittar länkarna på kundens egen webbplats, utan dubbletter och delningslänkar", () => {
    expect(findPdfLinks(PAGE, "https://skolan.example/om/", "https://skolan.example")).toEqual([
      { url: "https://skolan.example/wp-content/uploads/bruksanvisning.pdf", text: "Bruksanvisning" },
      { url: "https://skolan.example/wp-content/uploads/produktblad-no.pdf", text: "Produktblad (norsk)" },
      { url: "https://skolan.example/wp-content/uploads/bild.pdf", text: "Inskannad" },
    ]);
  });

  it("läser filerna som egna källor med sidans namn i titeln", async () => {
    const kv = memoryKv();
    await refreshAllSources({ kv, config, fetchFn: pdfWeb() });
    const source = (await loadSource(kv, "pdf:/wp-content/uploads/bruksanvisning.pdf"))!;
    expect(source.title).toBe("Om oss: Bruksanvisning (PDF)");
    expect(source.text).toContain("Smorj hjulen varje vecka");
    const knowledge = (await loadKnowledge(kv))!;
    expect(knowledge.doc).toContain('titel="Om oss: Bruksanvisning (PDF)" adress="https://skolan.example/wp-content/uploads/bruksanvisning.pdf"');
    // Norska versionen hoppas över, och en fil utan text visas inte som ett fel.
    const ids = (await listSources(kv, config)).map((d) => d.id);
    expect(ids).not.toContain("pdf:/wp-content/uploads/produktblad-no.pdf");
    expect(ids).toContain("pdf:/wp-content/uploads/bild.pdf");
    expect(await listFailures(kv)).toEqual({});
  });

  it("skriver alla sidornas namn i titeln när flera sidor länkar till samma fil", async () => {
    const kv = memoryKv();
    const shared = `<a href="/wp-content/uploads/bruksanvisning.pdf">Bruksanvisning</a>`;
    await refreshAllSources({
      kv,
      config,
      fetchFn: web({
        "https://skolan.example/": simplePage("Välkommen", `Vi finns i Teststad. ${shared}`),
        "https://skolan.example/om/": simplePage("Om oss", `Vi är två lärare. ${shared}`),
        "https://skolan.example/wp-content/uploads/bruksanvisning.pdf": manual,
      }),
    });
    expect((await loadSource(kv, "pdf:/wp-content/uploads/bruksanvisning.pdf"))!.title).toBe("Välkommen, Om oss: Bruksanvisning (PDF)");
  });

  it("läser inga PDF-filer när inställningen saknas", async () => {
    const kv = memoryKv();
    await refreshAllSources({ kv, config: TEST_CONFIG, fetchFn: pdfWeb() });
    expect((await listSources(kv, TEST_CONFIG)).some((d) => d.kind === "pdf" && d.id.startsWith("pdf:"))).toBe(false);
    expect((await loadSource(kv, "sida:/om/"))!.pdfs).toBeUndefined();
  });
});

describe("sidornas engelska versioner", () => {
  const head = `<link rel="alternate" href="https://skolan.example/om/" hreflang="sv" />
    <link rel="alternate" href="https://skolan.example/en/about/" hreflang="en" />
    <link rel="alternate" hreflang="de" href="https://annan-sajt.example/de/" />`;

  it("hittar den engelska versionen som sidan själv anger, bara på kundens webbplats", () => {
    expect(findEnglishVersion(head, "https://skolan.example/om/", "https://skolan.example")).toBe("https://skolan.example/en/about/");
    expect(findEnglishVersion(`<link rel="alternate" hreflang="en" href="https://annan-sajt.example/en/">`, "https://skolan.example/om/", "https://skolan.example")).toBeUndefined();
    expect(findEnglishVersion("<p>Ingen</p>", "https://skolan.example/om/", "https://skolan.example")).toBeUndefined();
  });

  it("sparar adresserna i sökindexet", async () => {
    const kv = memoryKv();
    const config: CustomerConfig = { ...TEST_CONFIG, search: { on: true } };
    await refreshAllSources({ kv, config, fetchFn: web({ "https://skolan.example/om/": `<html><head>${head}</head><body><h1>Om oss</h1><p>Vi är två lärare.</p></body></html>` }) });
    expect((await loadSource(kv, "sida:/om/"))!.english).toBe("https://skolan.example/en/about/");
    expect((await loadSearchIndex(kv))!.englishUrls).toEqual({ "https://skolan.example/om/": "https://skolan.example/en/about/" });
  });
});

describe("filmer på sidorna", () => {
  const video = `<div class="modal"><iframe width="854" src="https://www.youtube.com/embed/pIDboH3rNvQ" allowfullscreen></iframe></div>
    <iframe data-src="//www.youtube-nocookie.com/embed/abcDEF12345?rel=0"></iframe>
    <iframe src="https://www.youtube.com/embed/pIDboH3rNvQ"></iframe>
    <iframe src="https://kartor.example/embed/1"></iframe>`;

  it("gör YouTube-filmerna till vanliga länkar, utan dubbletter", () => {
    expect(findVideos(video)).toEqual(["https://www.youtube.com/watch?v=pIDboH3rNvQ", "https://www.youtube.com/watch?v=abcDEF12345"]);
  });

  it("lägger filmerna sist i sidans text när inställningen är på", async () => {
    const kv = memoryKv();
    const page = simplePage("Om oss", `Vi är två lärare. ${video}`);
    await refreshAllSources({ kv, config: { ...TEST_CONFIG, linkedVideos: true }, fetchFn: web({ "https://skolan.example/om/": page }) });
    expect((await loadSource(kv, "sida:/om/"))!.text).toContain("## Filmer\n- Film på YouTube: https://www.youtube.com/watch?v=pIDboH3rNvQ");
    expect((await loadKnowledge(kv))!.facts.urls).toContain("https://youtube.com/watch?v=abcDEF12345");

    const off = memoryKv();
    await refreshAllSources({ kv: off, config: TEST_CONFIG, fetchFn: web({ "https://skolan.example/om/": page }) });
    expect((await loadSource(off, "sida:/om/"))!.text).not.toContain("youtube");
  });
});

describe("inskannade PDF-filer", () => {
  const PAGE = simplePage("Om oss", `Vi är två lärare. <a href="/wp-content/uploads/skannad.pdf">Bruksanvisning</a>`);
  const scanned = simplePdf("");
  const config: CustomerConfig = { ...TEST_CONFIG, linkedPdfs: { on: true, readScanned: true } };
  const usage = { inputTokens: 3000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.0004 };
  const fetchFn = () => web({ "https://skolan.example/om/": PAGE, "https://skolan.example/wp-content/uploads/skannad.pdf": scanned });

  it("skriver av filen en gång och räknar in kostnaden", async () => {
    const kv = memoryKv();
    const costs: number[] = [];
    let calls = 0;
    const deps = {
      kv,
      config,
      fetchFn: fetchFn(),
      readScanned: async () => (calls++, { text: "Maxlast 300 kg", usage }),
      onCost: async (u: { costUsd?: number }) => void costs.push(u.costUsd ?? 0),
    };
    await refreshAllSources(deps);
    const source = (await loadSource(kv, "pdf:/wp-content/uploads/skannad.pdf"))!;
    expect(source.text).toBe(`${SCANNED_NOTE}\nMaxlast 300 kg`);
    expect(costs).toEqual([0.0004]);
    // Samma fil igen: ingen ny avskrift.
    await refreshAllSources(deps);
    expect(calls).toBe(1);
  });

  it("försöker inte igen när avskriften inte gav någon text, och gör inget utan inställningen", async () => {
    const kv = memoryKv();
    let calls = 0;
    const readScanned = async () => (calls++, { text: "", usage });
    await refreshAllSources({ kv, config, fetchFn: fetchFn(), readScanned });
    await refreshAllSources({ kv, config, fetchFn: fetchFn(), readScanned });
    expect(calls).toBe(1);
    expect(await loadSource(kv, "pdf:/wp-content/uploads/skannad.pdf")).toBeNull();
    expect(await listFailures(kv)).toEqual({});

    const off = memoryKv();
    await refreshAllSources({ kv: off, config: { ...config, linkedPdfs: { on: true } }, fetchFn: fetchFn(), readScanned });
    await refreshAllSources({ kv: off, config: { ...config, linkedPdfs: { on: true } }, fetchFn: fetchFn(), readScanned });
    expect(calls).toBe(1);
    // En tom fil visas inte som ett fel andra gången heller.
    expect(await listFailures(off)).toEqual({});
    // Slås avskriften på senare, skrivs filen av då.
    await refreshAllSources({ kv: off, config, fetchFn: fetchFn(), readScanned });
    expect(calls).toBe(2);
  });
});
