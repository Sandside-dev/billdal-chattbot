import { describe, expect, it } from "vitest";
import { parseToUnicode, pdfToText } from "../src/core/pdf";
import { appendUpdate, buildPdf, bytes, compressedPdf, deflate, simplePdf } from "./pdf-helpers";

/** En rad text med Helvetica på en viss plats. */
const line = (x: number, y: number, text: string, size = 12) => `BT /F1 ${size} Tf ${x} ${y} Td (${text}) Tj ET\n`;

describe("PDF-läsaren", () => {
  it("läser text i ordning uppifrån och ned, med å, ä och ö", async () => {
    // Raderna står i omvänd ordning i filen. \345 = å, \344 = ä, \366 = ö i Windows-1252.
    const pdf = simplePdf(line(72, 600, "R\\344kmacka 145 kr") + line(72, 700, "Meny") + line(72, 650, "Sm\\366rg\\345s"));
    expect(await pdfToText(pdf)).toBe("Meny\n\nSmörgås\n\nRäkmacka 145 kr");
  });

  it("läser komprimerade flöden och tal i TJ-listor", async () => {
    const content = await deflate(bytes("BT /F1 12 Tf 72 700 Td [(Pub) -3000 (1803)] TJ 0 -14 Td (Burgare) Tj ET"));
    const pdf = buildPdf([
      { body: "<< /Type /Catalog /Pages 2 0 R >>" },
      { body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
      { body: "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>" },
      { body: "/Filter /FlateDecode", stream: content },
      { body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
    ]);
    // Det stora avståndet i TJ-listan blir en lucka, inte ett hopskrivet ord.
    expect(await pdfToText(pdf)).toBe("Pub   1803\nBurgare");
  });

  it("översätter teckenkoder med typsnittets teckentabell (ToUnicode), även när varje tecken står för sig som i Canva", async () => {
    const cmap = [
      "/CIDInit /ProcSet findresource begin 12 dict begin begincmap",
      "1 begincodespacerange <0000> <FFFF> endcodespacerange",
      "2 beginbfchar <0001> <0020> <0002> <0050> endbfchar",
      "2 beginbfrange <0010> <0012> <0061> <0020> <0021> [<00E5> <00F6>] endbfrange",
      "endcmap end end",
    ].join("\n");
    // P a b (mellanslag) c å ö, ett tecken i taget med egen förflyttning.
    const glyphs = ["0002", "0010", "0011", "0001", "0012", "0020", "0021"];
    const content = "BT /F2 10 Tf 1 0 0 1 72 600 Tm " + glyphs.map((g) => `<${g}> Tj 5 0 Td`).join(" ") + " ET";
    const pdf = buildPdf([
      { body: "<< /Type /Catalog /Pages 2 0 R >>" },
      { body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
      { body: "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F2 5 0 R >> >> >>" },
      { body: "", stream: bytes(content) },
      { body: "<< /Type /Font /Subtype /Type0 /BaseFont /Canva /Encoding /Identity-H /DescendantFonts [6 0 R] /ToUnicode 7 0 R >>" },
      { body: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Canva /DW 500 >>" },
      { body: "", stream: bytes(cmap) },
    ]);
    expect(await pdfToText(pdf)).toBe("Pab cåö");
  });

  it("tar bort kopior av text som ritas flera gånger för att se fet ut", async () => {
    const bold = (dx: number) => `BT /F1 12 Tf ${72 + dx} 700 Td (SIDE ORDERS) Tj ET\n`;
    const perGlyph = (dx: number) => "BT /F1 12 Tf " + [..."POMMES"].map((c, i) => `1 0 0 1 ${72 + dx + i * 7} 650 Tm (${c}) Tj`).join(" ") + " ET\n";
    const pdf = simplePdf(bold(0) + bold(0.4) + bold(0.8) + perGlyph(0) + perGlyph(0.3) + perGlyph(0.6) + line(72, 600, "Mellan llama"));
    expect(await pdfToText(pdf)).toBe("SIDE ORDERS\n\nPOMMES\n\nMellan llama");
  });

  it("läser en meny i två spalter spalt för spalt och låter priserna stanna hos rätterna", async () => {
    const left = ["STARTERS", "Toast skagen", "Vitloksbrod", "Olkorv", "Pommes"];
    const right = ["BURGERS", "Tryffelburgare", "Briskettmacka", "Straight up", "Grona skona"];
    let content = "";
    left.forEach((text, i) => {
      content += line(50, 700 - i * 16, text);
      if (i > 0) content += line(230, 700 - i * 16, String(60 + i * 10));
    });
    right.forEach((text, i) => {
      content += line(330, 700 - i * 16, text);
      if (i > 0) content += line(500, 700 - i * 16, String(150 + i * 10));
    });
    expect((await pdfToText(simplePdf(content))).split("\n")).toEqual([
      "STARTERS",
      "Toast skagen   70",
      "Vitloksbrod   80",
      "Olkorv   90",
      "Pommes   100",
      "",
      "BURGERS",
      "Tryffelburgare   160",
      "Briskettmacka   170",
      "Straight up   180",
      "Grona skona   190",
    ]);
  });

  it("läser text i inbäddade delar (Form XObject) men hoppar över bilder", async () => {
    const pdf = simplePdf("q 1 0 0 1 0 -100 cm /Fm1 Do Q /Im1 Do " + line(72, 700, "Rubrik"), {
      xobjects: "/XObject << /Fm1 6 0 R /Im1 7 0 R >>",
      extra: [
        { body: "/Type /XObject /Subtype /Form /BBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >>", stream: bytes(line(72, 700, "Inne i formen")) },
        { body: "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8", stream: bytes("\x00") },
      ],
    });
    expect(await pdfToText(pdf)).toBe("Rubrik\n\nInne i formen");
  });

  it("hittar objekten själv när innehållsförteckningen pekar fel", async () => {
    const pdf = simplePdf(line(72, 700, "Fungerar ändå"), { brokenXref: true });
    expect(await pdfToText(pdf)).toBe("Fungerar ändå");
  });

  it("läser PDF 1.5 med objektflöden och komprimerad förteckning", async () => {
    const pdf = await compressedPdf(line(72, 700, "Lunch 139 kr") + line(72, 680, "Vecka 49"));
    expect(await pdfToText(pdf)).toBe("Lunch 139 kr\nVecka 49");
  });

  it("ger tom text för en PDF utan text och ett fel för något som inte är en PDF", async () => {
    expect(await pdfToText(simplePdf("0 0 100 100 re f"))).toBe("");
    await expect(pdfToText(bytes("<html>inte en pdf</html>"))).rejects.toThrow("ingen PDF");
  });

  it("läser teckentabeller med intervall", () => {
    const map = parseToUnicode("beginbfrange <41> <43> <0061> endbfrange beginbfchar <20> <0020> <FB01> <00660069> endbfchar");
    expect([map.get(0x41), map.get(0x42), map.get(0x43), map.get(0x20), map.get(0xfb01)]).toEqual(["a", "b", "c", " ", "fi"]);
  });

  it("läser den nya versionen av en fil som har sparats om, inte den gamla i objektflödet", async () => {
    // Sidträdet (objekt 2) ligger i ett objektflöde. En ändring sparad sist i filen ersätter det med en ny sida.
    const base = await compressedPdf(line(72, 700, "OLD PRICE 100 kr"));
    const updated = appendUpdate(
      base,
      {
        2: { body: "<< /Type /Pages /Kids [9 0 R] /Count 1 >>" },
        9: { body: "<< /Type /Page /Parent 2 0 R /Contents 10 0 R /Resources << /Font << /F1 4 0 R >> >> >>" },
        10: { body: "", stream: bytes(line(72, 700, "NEW PRICE 120 kr")) },
      },
      11,
    );
    expect(await pdfToText(updated)).toBe("NEW PRICE 120 kr");
  });

  it("kraschar inte på en trasig fil med tusentals lösa tecken", async () => {
    const pdf = simplePdf(")".repeat(200_000) + line(72, 700, "Klarade det"));
    expect(await pdfToText(pdf)).toBe("Klarade det");
  });

  it("säger tydligt till när en fil är låst eller har för mycket grafik", async () => {
    const locked = buildPdf(
      [
        { body: "<< /Type /Catalog /Pages 2 0 R >>" },
        { body: "<< /Type /Pages /Kids [] /Count 0 >>" },
        { body: "<< /Filter /Standard /V 2 /R 3 >>" },
      ],
      { trailerExtra: "/Encrypt 3 0 R" },
    );
    await expect(pdfToText(locked)).rejects.toThrow("låst");
    // 300 001 ritkommandon ("n") på en sida, mer än gränsen.
    await expect(pdfToText(simplePdf("n ".repeat(300_001)))).rejects.toThrow("för mycket grafik");
  });
});

