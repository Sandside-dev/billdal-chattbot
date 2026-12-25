import { describe, expect, it } from "vitest";
import { buildSearchIndex, chunkSource, hitsText, keyFacts, productCategories, queryFromHistory, search, siteMap, stem, terms, words } from "../src/core/search";

const now = new Date("2026-12-13T10:00:00Z");

function source(id: string, title: string, text: string) {
  return { id, title, url: `https://foretag.example/${id}/`, text };
}

const SOURCES = [
  source("vikplog", "Vikplog VP 3200", "## Tekniska data\nArbetsbredd 3200 mm. Vikt 640 kg. Passar hjullastare.\n\n## Utrustning\nSlitstål och fjädrande skär."),
  source("lyftsax", "Lyftsax 600", "## Tekniska data\nMaxlast 600 kg. Öppningsmått 150–600 mm.\n\nLyftsaxen används för betongblock och kantsten."),
  source("sandspridare", "Sandspridare SP 1500", "Sandspridaren rymmer 1,5 kubikmeter sand eller salt. Monteras på flaket."),
  source("glaslyft", "Glaslyft GL 400", "Vakuumlyft för glas och fönster. Maxlast 400 kg med fyra sugkoppar."),
  source("kontakt", "Kontakt", "Ring oss på 010-111 22 33. Försäljning bygg: Anna."),
  source("fodervagn", "Fodervagnstömmare", "Tömmer fodervagnar snabbt och säkert."),
];

function index() {
  return buildSearchIndex({ sources: SOURCES, fixed: "<fast>Kontakt</fast>", now });
}

const titles = (q: string, history?: { role: "user" | "assistant"; content: string }[]) =>
  search(index(), queryFromHistory(history ?? [{ role: "user", content: q }])).map((h) => h.chunk.title);

describe("ord och ordstammar", () => {
  it("ger samma stam för olika böjningar", () => {
    expect(stem("plogar")).toBe(stem("plogen"));
    expect(stem("spridare")).toBe(stem("spridaren"));
    expect(stem("lyftsaxen")).toBe(stem("lyftsax"));
  });

  it("delar ord med bindestreck men behåller också hela ordet", () => {
    expect(words("Fodervagns-tömmare")).toEqual(expect.arrayContaining(["fodervagns", "tömmare", "fodervagnstömmare"]));
  });

  it("hoppar över småord som inte säger något om ämnet", () => {
    expect(terms("Vad är det för en plog?")).toEqual([stem("plog")]);
  });
});

describe("sökningen", () => {
  it("hittar rätt produkt för en vanlig fråga", () => {
    expect(titles("Vad är maxlasten på lyftsaxen?")[0]).toBe("Lyftsax 600");
    expect(titles("Har ni sandspridare?")[0]).toBe("Sandspridare SP 1500");
  });

  it("hittar sammansatta ord åt båda hållen", () => {
    // "plog" finns bara inne i "vikplog", och "fodervagnar" bara inne i "fodervagnstömmare".
    expect(titles("Vilka plogar har ni?")).toContain("Vikplog VP 3200");
    expect(titles("Något för att tömma fodervagnar?")[0]).toBe("Fodervagnstömmare");
  });

  it("förstår en följdfråga utifrån samtalet", () => {
    const history = [
      { role: "user" as const, content: "Berätta om vikplogen" },
      { role: "assistant" as const, content: "Vikplog VP 3200 har arbetsbredd 3200 mm." },
      { role: "user" as const, content: "Vad väger den?" },
    ];
    expect(titles("", history)[0]).toBe("Vikplog VP 3200");
  });

  it("förstår tal skrivna med bokstaven o i stället för nollor", () => {
    expect(titles("glaslyft 4oo vikt?")[0]).toBe("Glaslyft GL 400");
    expect(titles("4oo")[0]).toBe("Glaslyft GL 400");
    expect(titles("maxlast 6o0")[0]).toBe("Lyftsax 600");
  });

  it("ger inget när frågan inte passar någon sida", () => {
    expect(titles("Hur blir vädret i morgon?")).toEqual([]);
  });

  it("håller sig inom teckengränsen och tar inte för många bitar från samma sida", () => {
    const many = Array.from({ length: 12 }, (_, i) => `## Del ${i}\n` + "Plogen har slitstål. ".repeat(80));
    const big = buildSearchIndex({ sources: [source("stor", "Stor plog", many.join("\n\n"))], fixed: "", now });
    const hits = search(big, [{ text: "plog slitstål", weight: 1 }], { maxChars: 5000 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.length).toBeLessThanOrEqual(3);
    expect(hits.reduce((sum, h) => sum + h.chunk.text.length, 0)).toBeLessThanOrEqual(5000);
  });

  it("klarar ord som också är namn i JavaScript", () => {
    expect(() => search(index(), [{ text: "constructor toString __proto__ hasOwnProperty", weight: 1 }])).not.toThrow();
    expect(search(index(), [{ text: "constructor __proto__", weight: 1 }])).toEqual([]);
  });

  it("går att spara och läsa in igen utan att ändras", () => {
    const copy = JSON.parse(JSON.stringify(index()));
    expect(search(copy, [{ text: "glaslyft", weight: 1 }])[0]!.chunk.title).toBe("Glaslyft GL 400");
  });
});

describe("bitar, sidkarta och text till AI:n", () => {
  it("delar en lång sida vid rubrikerna och minns rubriken", () => {
    const chunks = chunkSource(source("lang", "Lång sida", "## Ett\n" + "a ".repeat(1500) + "\n\n## Två\n" + "b ".repeat(1500)), 2400);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.map((c) => c.heading)).toEqual(expect.arrayContaining(["Ett", "Två"]));
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(2400);
  });

  it("tar med de viktigaste tekniska uppgifterna i sidkartan, så att AI:n kan jämföra alla produkter", () => {
    const glas = { title: "Glaslyft 600 Outdoor", url: "https://foretag.example/glaslyft-600/", text: "# Glaslyft 600 Outdoor\nFramhjulsdrift\nArtikel nr:\n70706\nVikt:\n860 kg\nBatterikapacitet:\n(2 x 12 V) 24V\nLyftkapacitet:\n600 kg\nMax lyfthöjd vertikalt:\n2982 mm" };
    const sax = { title: "Lyftsax KS250", url: "https://foretag.example/ks250/", text: "Maxlast: 2000 kg\nSaxens egenvikt: 55 kg\nPassar för: mindre barriärer i plåt och betong som är mycket långa" };
    const om = { title: "Om oss", url: "https://foretag.example/om-oss/", text: "Vi har funnits länge." };
    expect(keyFacts(glas.text)).toBe("Artikel nr 70706; Vikt 860 kg; Lyftkapacitet 600 kg; Max lyfthöjd vertikalt 2982 mm");
    const map = siteMap([glas, sax, om]);
    expect(map).toContain("- Glaslyft 600 Outdoor: https://foretag.example/glaslyft-600/ (Artikel nr 70706; Vikt 860 kg; Lyftkapacitet 600 kg; Max lyfthöjd vertikalt 2982 mm)");
    expect(map).toContain("- Lyftsax KS250: https://foretag.example/ks250/ (Maxlast 2000 kg; Saxens egenvikt 55 kg)");
    expect(map.split("\n")).toContain("- Om oss: https://foretag.example/om-oss/");
  });

  it("listar alla sidor en gång, sorterade efter adress", () => {
    const map = siteMap([...SOURCES, SOURCES[0]!]);
    expect(map.split("\n")).toHaveLength(SOURCES.length);
    expect(map).toContain("- Lyftsax 600: https://foretag.example/lyftsax/");
  });

  it("märker varje bit med titel och adress, och skyddar mot trasiga tecken", () => {
    const text = hitsText([{ chunk: { source: "x", title: 'Plog "Stor"', url: "https://foretag.example/x/", heading: "", text: "Hej" }, score: 1 }]);
    expect(text).toBe('<utdrag titel="Plog &quot;Stor&quot;" adress="https://foretag.example/x/">\nHej\n</utdrag>');
  });
});

describe("synonymer i sökningen", () => {
  const extra = [...SOURCES, source("hallbarhet", "Hållbarhet", "Remanufacturing. Vi tar ansvar och reparerar och uppgraderar våra produkter.")];
  const idx = buildSearchIndex({ sources: extra, fixed: "", now });
  const synonyms = [{ word: "renover", also: "remanufacturing reparerar uppgraderar" }];

  it("söker också synonymerna när ett ord i frågan börjar med ordet", () => {
    const history = [{ role: "user" as const, content: "Har ni renoverade maskiner?" }];
    expect(search(idx, queryFromHistory(history)).map((h) => h.chunk.title)).not.toContain("Hållbarhet");
    expect(search(idx, queryFromHistory(history, synonyms))[0]!.chunk.title).toBe("Hållbarhet");
  });

  it("lägger inte till något när inget ord matchar", () => {
    const history = [{ role: "user" as const, content: "Vad väger lyftsaxen?" }];
    expect(queryFromHistory(history, synonyms)).toEqual(queryFromHistory(history));
  });
});

describe("CE-märkning i sidkartan", () => {
  it("märker sidor som säger att produkten är CE-märkt", () => {
    expect(keyFacts("Maxlast:\n600 kg\nLyftsaxen är CE-märkt enligt Maskindirektivet.")).toBe("Maxlast 600 kg; CE-märkt");
    expect(keyFacts("Maxlast:\n600 kg")).toBe("Maxlast 600 kg");
  });
});

describe("bruksanvisningar i sökningen", () => {
  const manual = (n: number) => ({
    id: `pdf:/uploads/el8-${n}.pdf`,
    title: `EL8: Bruksanvisning (PDF)`,
    url: `https://foretag.example/uploads/el8-${n}.pdf`,
    text: "EL8 EL8 EL8 ladda batteriet. EL8 körs med dödmansgrepp. EL8 EL8.",
  });
  const sources = [
    source("el8", "EL8", "Artikel nr: 18800\nVikt: 370 kg\nMaxlast: 1200 kg"),
    ...[1, 2, 3, 4, 5, 6].map(manual),
    source("om", "Om oss", "Vi finns i Teststad."),
  ];
  const idx = buildSearchIndex({ sources, fixed: "", now });
  const ask = (q: string) => search(idx, queryFromHistory([{ role: "user", content: q }]));

  it("låter produktsidan gå före bruksanvisningarna och tar med högst fyra bitar ur PDF-filer", () => {
    const hits = ask("Vad är vikten på EL8?");
    expect(hits[0]!.chunk.title).toBe("EL8");
    expect(hits.filter((h) => h.chunk.source.startsWith("pdf:")).length).toBeLessThanOrEqual(4);
  });

  it("tar med fler bitar ur bruksanvisningarna när frågan gäller dem", () => {
    const hits = ask("Vad står i bruksanvisningen till EL8?");
    expect(hits.filter((h) => h.chunk.source.startsWith("pdf:")).length).toBe(6);
  });
});

describe("kategorier i sidkartan", () => {
  const pages = [
    { title: "Glas", url: "https://foretag.example/kategori/glas/", text: "- Bygg (https://foretag.example/kategori/bygg/)\nGlaslyft 400 (https://foretag.example/produkter/glaslyft-400/)\nOkänd (https://foretag.example/produkter/finns-inte/)" },
    { title: "Bygg", url: "https://foretag.example/kategori/bygg/", text: "- Glas (https://foretag.example/kategori/glas/)\nGlaslyft 400 (https://foretag.example/produkter/glaslyft-400/)" },
    { title: "Glaslyft 400", url: "https://foretag.example/produkter/glaslyft-400/", text: "Maxlast:\n400 kg" },
    { title: "Glaslyft 400: Bruksanvisning (PDF)", url: "https://foretag.example/uploads/gl400.pdf", text: "Maxlast:\n400 kg" },
  ];

  it("skriver produktens kategorier, men inte kategorisidornas meny", () => {
    const categories = productCategories(pages, "/kategori/");
    expect([...categories.entries()]).toEqual([["https://foretag.example/produkter/glaslyft-400/", ["Glas", "Bygg"]]]);
    const map = siteMap(pages, categories);
    expect(map).toContain("- Glaslyft 400: https://foretag.example/produkter/glaslyft-400/ (Kategori Glas, Bygg; Maxlast 400 kg)");
    // PDF-filernas uppgifter står redan på produktsidan.
    expect(map.split("\n")).toContain("- Glaslyft 400: Bruksanvisning (PDF): https://foretag.example/uploads/gl400.pdf");
    expect(map).toContain("- Glas: https://foretag.example/kategori/glas/\n");
  });
});
