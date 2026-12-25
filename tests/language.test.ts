import { describe, expect, it } from "vitest";
import { detectLanguage } from "../src/core/language";
import { buildUserTurn } from "../src/core/prompt";

describe("språkigenkänningen", () => {
  it("känner igen frågorna som Haiku svarade på svenska i frågetest 2", () => {
    expect(detectLanguage("Hvor tung er Glaslyft 600 Outdoor?")).toBe("danska eller norska");
    expect(detectLanguage("Har I en vikplog til traktor?")).toBe("danska eller norska");
    expect(detectLanguage("Hvor kan jeg få service på lyftsaksen?")).toBe("danska eller norska");
    expect(detectLanguage("Haben Sie Glaslifter für den Außenbereich?")).toBe("tyska");
    expect(detectLanguage("Was ist die maximale Last der Blocktång 1800?")).toBe("tyska");
    expect(detectLanguage("Ile kosztuje Lyft8?")).toBe("polska");
    expect(detectLanguage("Jaka jest maksymalna nośność Lyftsax 600?")).toBe("polska");
    expect(detectLanguage("Quanto pesa la Glaslyft 400?")).toBe("italienska");
    expect(detectLanguage("Kuinka paljon Lyftsax 600 nostaa?")).toBe("finska");
    expect(detectLanguage("How much does the Lyft8 3.0 weigh?")).toBe("engelska");
    expect(detectLanguage("Do you have snow ploughs for wheel loaders?")).toBe("engelska");
  });

  it("lämnar svenska, talspråk och korta frågor i fred", () => {
    for (const q of [
      "Vad är maxlasten på Lyftsax 600?",
      "hur mkt drar el dragaren",
      "glas lyft 8oo hur tung",
      "Lyftsax 600?",
      "Info tack",
      "vad e grusharpa",
      "Har ni Glaslyft 1500?",
      "Är era produkter tillverkade i Sverige?",
      "Kan jag få offert på 20 gipsbockar?",
      "Glaslyft 350 Outdoor eller 600 Outdoor för utomhus?",
    ]) {
      expect(detectLanguage(q), q).toBeNull();
    }
  });

  it("påminner AI:n om språket i besökarens meddelande, men bara när ett annat språk känns igen", () => {
    expect(buildUserTurn("Ile kosztuje Lyft8?", "måndag 14 december 2026", undefined, "polska")).toContain(
      "</besokarens_fraga>\n\n<svarssprak>Besökaren skriver på polska (polski). Skriv hela svaret på polska, inte på svenska.",
    );
    expect(buildUserTurn("Vad kostar Lyft8?", "måndag 14 december 2026", undefined, null)).not.toContain("svarssprak");
  });
});
