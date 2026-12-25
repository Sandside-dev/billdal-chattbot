import { describe, expect, it } from "vitest";
import { decodeEntities, findLink, htmlToLines, htmlToText, sitemapUrls } from "../src/core/extract";
import { COURSES_PAGE, PRICE_PAGE, TEST_CONFIG } from "./helpers";

const pageOptions = { baseUrl: "https://skolan.example/priser/", ...TEST_CONFIG.pageExtract };

describe("läsning av en vanlig sida", () => {
  const lines = htmlToLines(PRICE_PAGE, pageOptions);

  it("tar med rubriker, punktlistor och priser", () => {
    expect(lines).toContain("# Priser");
    expect(lines).toContain("## Bilpaket 1");
    expect(lines).toContain("- 10 Körlektioner á 55 minuter");
    expect(lines).toContain("## Pris: 13 500 kr");
    expect(lines).toContain("2 800 kr/deltagare");
  });

  it("skriver ut länkens adress efter länktexten", () => {
    expect(lines).toContain("Läs mer och boka (https://boka.example/skolan/ehandel/9863/)");
  });

  it("hoppar över sidhuvud och sidfot", () => {
    const text = lines.join("\n");
    expect(text).not.toContain("Start");
    expect(text).not.toContain("KONTAKT");
  });

  it("hoppar över omdömen även när taggarna inte stängs ordentligt", () => {
    const text = lines.join("\n");
    expect(text).not.toContain("Bästa skolan");
    // Det som kommer efter omdömena ska fortfarande finnas med.
    expect(text).toContain("## Kommande kurser");
  });

  it("hoppar över formulär, skript och stilmallar", () => {
    const text = lines.join("\n");
    expect(text).not.toContain("Personnummer");
    expect(text).not.toContain("color:red");
  });
});

describe("läsning av sidfoten", () => {
  it("ger bara sidfotens text, utan telefonlänkens adress", () => {
    const text = htmlToText(PRICE_PAGE, { baseUrl: "https://skolan.example/", region: "footer" });
    expect(text).toBe("## KONTAKT\n- info@skolan.example\n- 070-111 22 33\nMån-tors: 10.00 - 17.00");
  });
});

describe("läsning av bokningssidan", () => {
  const base = { baseUrl: "https://boka.example/skolan/kurser", region: "all" as const };

  it("tar ut kurslistan mellan två markeringar och gör länkar fullständiga", () => {
    const lines = htmlToLines(COURSES_PAGE, { ...base, startAfterLine: "Sidan skapad", endBeforeLine: "Genvägar" });
    expect(lines).toEqual([
      "##### Risktvåan",
      "Måndag 2026-11-16",
      "Kl: 09:45-15:45",
      "Pris 2 800 kr",
      "1 ledig plats kvar",
      "Välj (https://boka.example/skolan/kurs/boka/101/1/)",
    ]);
  });

  it("läser dolda villkor bara när det är begärt", () => {
    const options = { ...base, startAtLine: "§4", endBeforeLine: "§8" };
    expect(htmlToLines(COURSES_PAGE, options)).toEqual([]);
    expect(htmlToLines(COURSES_PAGE, { ...options, includeHidden: true })).toEqual([
      "### §4 Bokningsregler",
      "Avbokning senast klockan 12 vardagen innan.",
    ]);
  });
});

describe("hjälpfunktioner", () => {
  it("avkodar tecken", () => {
    expect(decodeEntities("K&ouml;rkort &amp; sl&auml;p &#8211; &sect;4 &#x41;")).toBe("Körkort & släp – §4 A");
  });

  it("behandlar skadlig HTML som text och kör den aldrig", () => {
    const text = htmlToText("<body><p>Hej <script>alert(1)</script><b>där</b> &lt;img onerror=x&gt;</p></body>", { baseUrl: "https://x.example/", region: "all" });
    expect(text).toBe("Hej där <img onerror=x>");
  });

  it("läser adresserna i en sitemap", () => {
    const xml = "<urlset><url><loc>https://skolan.example/</loc></url><url><loc> https://skolan.example/priser/ </loc></url></urlset>";
    expect(sitemapUrls(xml)).toEqual(["https://skolan.example/", "https://skolan.example/priser/"]);
  });
});

describe("e-postadresser som Cloudflare har dolt", () => {
  // "info@hotell.example" kodad med nyckeln 0x42, som Cloudflare gör.
  const hex = (email: string, key = 0x42) => key.toString(16) + [...email].map((c) => (c.charCodeAt(0) ^ key).toString(16).padStart(2, "0")).join("");
  const options = { baseUrl: "https://hotell.example/", region: "all" as const };

  it("visar adressen i stället för [email protected]", () => {
    const html = `<p>E-post: <a href="/cdn-cgi/l/email-protection"><span class="__cf_email__" data-cfemail="${hex("info@hotell.example")}">[email&#160;protected]</span></a></p>`;
    expect(htmlToText(html, options)).toBe("E-post: info@hotell.example");
  });

  it("avkodar också länkar där adressen bara står i länken", () => {
    const html = `<p><a href="/cdn-cgi/l/email-protection#${hex("eat@hotell.example", 0x17)}">Mejla restaurangen</a></p>`;
    expect(htmlToText(html, options)).toBe("Mejla restaurangen (eat@hotell.example)");
  });

  it("lämnar sidan som den är om koden inte är en e-postadress", () => {
    const html = `<p><span data-cfemail="zz12">[email&#160;protected]</span></p>`;
    expect(htmlToText(html, options)).toBe("[email protected]");
  });
});

describe("länk med en viss text", () => {
  it("hittar den första länken vars text innehåller orden, oavsett stora och små bokstäver", () => {
    const html = `<a href="/a">Om oss</a><a class="btn" href="/sv/media/508"><span>SE</span> MENY</a><a href="/sv/media/1">Se meny igen</a>`;
    expect(findLink(html, "https://hotell.example/sv/meny", "se meny")).toBe("https://hotell.example/sv/media/508");
    expect(findLink(html, "https://hotell.example/", "lunch")).toBeUndefined();
    // En bortkommenterad gammal länk räknas inte.
    expect(findLink(`<!-- <a href="/gammal.pdf">SE MENY</a> -->${html}`, "https://hotell.example/sv/meny", "se meny")).toBe("https://hotell.example/sv/media/508");
  });
});

describe("vanliga frågor som fälls ut med en knapp", () => {
  it("läser frågan i knappen som en rubrik, men hoppar över vanliga knappar", () => {
    const html = `<h2>Körkortstillstånd</h2>
<h3 class="accordion-header"><button type="button" class="accordion-button collapsed" aria-controls=a1 aria-expanded="false"> Hur länge gäller ett körkortstillstånd? </button></h3>
<div id=a1 class="accordion-collapse collapse" role="region"><p>Ett körkortstillstånd gäller i fem år.</p></div>
<div class="faq"><button class="faq-question" aria-expanded="false">Kostar det något?</button><div><p>Nej.</p></div></div>
<button type="button">Skriv ut</button>
<button class="menu-toggle" aria-expanded="false" aria-controls="meny">Meny</button>
<button class="accordion-toggle" aria-expanded="false" aria-label="Visa svaret"><svg></svg></button>
<p>Välkommen till oss!</p>`;
    expect(htmlToLines(html, { baseUrl: "https://myndighet.example/", region: "all" })).toEqual([
      "## Körkortstillstånd",
      "### Hur länge gäller ett körkortstillstånd?",
      "Ett körkortstillstånd gäller i fem år.",
      "### Kostar det något?",
      "Nej.",
      "Välkommen till oss!",
    ]);
  });
});

describe("Kurslistan hos Trafikskola Online", () => {
  it("hittar kurserna efter att raden \"Sidan skapad\" försvann i november 2026", async () => {
    const { BILLDAL_CONFIG } = await import("../src/kunder/billdal");
    const kurser = BILLDAL_CONFIG.extraSources.find((s) => s.id === "kurser")!;
    const html = `<html><body><nav><a href="/kurser">BOKA KURS</a></nav><p>Du har en pågående bokning</p>
<h3>Boka kurs</h3><p>Via denna sida kan du boka våra kurser.</p>
<div><h5>Risktvåan</h5><p>Måndag 2027-01-18</p><p>Kl: 09:45-15:45</p><span>Pris 2 800 kr</span><p>4 lediga platser kvar</p></div>
<h6>Genvägar</h6><a href="/start">Start</a></body></html>`;
    const text = htmlToText(html, { baseUrl: kurser.url, ...kurser.extract });
    expect(text).toContain("Måndag 2027-01-18");
    expect(text).toContain("Pris 2 800 kr");
    expect(text).not.toContain("Genvägar");
  });
});
