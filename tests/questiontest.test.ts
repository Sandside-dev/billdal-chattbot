import { describe, expect, it } from "vitest";
import { answersText } from "../src/core/knowledge";
import {
  aboutChat,
  ANSWER_BATCH,
  answerBatchOf,
  MAX_FORM_QUESTIONS,
  MAX_OWN_QUESTIONS,
  MAX_STEPS,
  newTest,
  newTestFromQuestions,
  normalizeQuestion,
  parseForm,
  parseLines,
  parseQuestionFile,
  parseTopics,
  parseVerdicts,
  progressOf,
  runStep,
  validateOwnQuestions,
  type TestState,
} from "../src/core/questiontest";
import type { ModelRequest, ModelResponse } from "../src/core/types";
import { fakeModel, memoryKv, TEST_CONFIG } from "./helpers";
import { loadAnswers, rebuild, saveAnswers } from "../src/refresh";

const NOW = new Date("2026-11-26T10:00:00Z");
const usage = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900, cacheWriteTokens: 0 };

/** Låtsas-AI som gör varje uppgift i testet på ett förutsägbart sätt. */
function testModel(overrides: Partial<Record<"plan" | "write" | "check" | "summarize", (request: ModelRequest) => string>> = {}) {
  let counter = 0;
  return fakeModel((request): ModelResponse => {
    const task = request.messages[0]!.content;
    let text: string;
    if (task.includes("Dela in")) text = overrides.plan?.(request) ?? "Priser | 40\nBokning | 30\nKurser | 30";
    else if (task.includes("olika frågor")) {
      if (overrides.write) text = overrides.write(request);
      else {
        const wanted = Number(/Skriv (\d+) olika/.exec(task)![1]);
        text = Array.from({ length: wanted }, () => `Fråga nummer ${++counter}?`).join("\n");
      }
    } else if (task.includes("Avgör")) {
      if (overrides.check) text = overrides.check(request);
      else {
        const count = (task.split("<fragor>")[1]!.match(/^\d+\. /gm) ?? []).length;
        text = Array.from({ length: count }, (_, i) => (i % 3 === 0 ? `${i + 1} | nej | priset saknas` : `${i + 1} | ja`)).join("\n");
      }
    } else text = overrides.summarize?.(request) ?? "Priser | Vad kostar en extra lektion? | 1, 2, 3\nKurser | Har ni kvällskurser? | 4";
    return { kind: "text", text, usage };
  });
}

const deps = (model: ReturnType<typeof fakeModel>) => ({ model, knowledge: "<kunskap>\nPriser: 955 kr\n</kunskap>", config: TEST_CONFIG, now: NOW });

async function runAll(state: TestState, model: ReturnType<typeof fakeModel>): Promise<TestState> {
  let test = state;
  for (let i = 0; i < 100 && test.phase !== "done"; i++) {
    test = await runStep(test, deps(model));
    if (test.error) break;
  }
  return test;
}

describe("frågetestet", () => {
  it("skriver frågor, provar dem och gör ett formulär av det som saknas", async () => {
    const model = testModel();
    const test = await runAll(newTest(NOW, 30), model);

    expect(test.error).toBeUndefined();
    expect(test.phase).toBe("done");
    expect(test.finishedAt).toBe(NOW.toISOString());
    expect(test.topics.map((t) => t.name)).toEqual(["Priser", "Bokning", "Kurser"]);
    expect(test.questions).toHaveLength(30);
    expect(test.questions.every((q) => q.verdict)).toBe(true);
    expect(test.questions.filter((q) => q.verdict === "nej").length).toBeGreaterThan(0);
    expect(test.form).toEqual([
      { id: "f1", topic: "Priser", text: "Vad kostar en extra lektion?", covers: 3, state: "open" },
      { id: "f2", topic: "Kurser", text: "Har ni kvällskurser?", covers: 1, state: "open" },
    ]);
    expect(progressOf(test).share).toBe(1);
    // Användningen räknas ihop över alla steg.
    expect(test.usage.inputTokens).toBe(100 * model.requests.length);
  });

  it("använder samma regler och samma kunskap i alla steg, så att de kan cachas", async () => {
    const model = testModel();
    await runAll(newTest(NOW, 30), model);
    expect(new Set(model.requests.map((r) => r.system)).size).toBe(1);
    expect(new Set(model.requests.map((r) => r.knowledge)).size).toBe(1);
    expect(model.requests[0]!.system).toContain(TEST_CONFIG.name);
  });

  it("ber om fler frågor i omgångar och säger vilka som redan finns", async () => {
    const model = testModel({ plan: () => "Priser | 100\nBokning | 1\nKurser | 1" });
    const test = await runAll(newTest(NOW, 130), model);
    const writes = model.requests.filter((r) => r.messages[0]!.content.includes("olika frågor"));
    expect(writes.length).toBeGreaterThan(3);
    expect(writes[1]!.messages[0]!.content).toContain("De här frågorna finns redan");
    expect(test.questions.length).toBe(130);
  });

  it("tar bort frågor som redan finns, även med andra skiljetecken", async () => {
    const model = testModel({ write: () => "Vad kostar det?\nvad kostar det\nVAD KOSTAR DET!!\nHar ni halkbana?" });
    let test = newTest(NOW, 15);
    test = await runStep(test, deps(model));
    test = await runStep(test, deps(model));
    expect(test.questions.map((q) => q.text)).toEqual(["Vad kostar det?", "Har ni halkbana?"]);
  });

  it("räknar ett ämne som klart när AI:n inte hittar på fler frågor", async () => {
    let calls = 0;
    const model = testModel({ write: () => (calls++ === 0 ? "Vad kostar det?\nHar ni halkbana?" : "Vad kostar det?") });
    const test = await runAll(newTest(NOW, 15), model);
    expect(test.phase).toBe("done");
    expect(test.questions.map((q) => q.text)).toEqual(["Vad kostar det?", "Har ni halkbana?"]);
  });

  it("säger fel format när AI:n inte skriver några frågor alls", async () => {
    const model = testModel({ write: () => "" });
    let test = await runStep(newTest(NOW, 15), deps(model));
    test = await runStep(test, deps(model));
    expect(test.error).toMatch(/svarade inte|fel format/);
    expect(test.phase).toBe("write");
  });

  it("sparar felet och försöker samma steg igen när AI:n svarar i fel format", async () => {
    let bad = true;
    const model = testModel({ plan: () => (bad ? "Här är ämnena!" : "A | 50\nB | 30\nC | 20") });
    const failed = await runStep(newTest(NOW, 30), deps(model));
    expect(failed.phase).toBe("plan");
    expect(failed.error).toMatch(/fel format/);
    expect(failed.usage.inputTokens).toBe(100);
    bad = false;
    const next = await runStep(failed, deps(model));
    expect(next.error).toBeUndefined();
    expect(next.phase).toBe("write");
  });

  it("visar ett begripligt fel när AI:n inte svarar, men sparar det tekniska felet för loggen", async () => {
    const model = { generate: async () => Promise.reject(new Error("529 overloaded_error")) };
    const failed = await runStep(newTest(NOW, 30), { ...deps(fakeModel({ kind: "text", text: "" })), model });
    expect(failed.error).toBe("AI:n svarade inte just nu. Försök igen om en stund.");
    expect(failed.errorDetail).toContain("529");
  });

  it("gör om en kontrollomgång om många bedömningar saknas", async () => {
    let first = true;
    const model = testModel({
      check: (request) => {
        const count = (request.messages[0]!.content.split("<fragor>")[1]!.match(/^\d+\. /gm) ?? []).length;
        if (first) {
          first = false;
          return "1 | ja";
        }
        return Array.from({ length: count }, (_, i) => `${i + 1} | ja`).join("\n");
      },
    });
    let test = newTest(NOW, 15);
    for (let i = 0; i < 10 && test.phase !== "check"; i++) test = await runStep(test, deps(model));
    const failed = await runStep(test, deps(model));
    expect(failed.error).toMatch(/fel format/);
    expect(failed.questions.every((q) => q.verdict === undefined)).toBe(true);
    const done = await runAll(failed, model);
    expect(done.phase).toBe("done");
    expect(done.form).toEqual([]);
  });

  it("stoppar ett test som aldrig blir klart", async () => {
    const stuck = { ...newTest(NOW, 30), steps: MAX_STEPS };
    const model = testModel();
    const result = await runStep(stuck, deps(model));
    expect(result.error).toMatch(/för många steg/);
    expect(model.requests).toHaveLength(0);
  });

  it("ändrar inte testet som skickades in", async () => {
    const start = newTest(NOW, 30);
    const copy = structuredClone(start);
    await runStep(start, deps(testModel()));
    expect(start).toEqual(copy);
  });
});

describe("tolkning av AI:ns svar", () => {
  it("tar bort nummer och punkter före raderna", () => {
    expect(parseLines("1. Vad kostar det?\n- Har ni halkbana?\n\n• Öppet i dag?\nx")).toEqual(["Vad kostar det?", "Har ni halkbana?", "Öppet i dag?"]);
  });

  it("räknar om ämnenas andelar till rätt antal frågor", () => {
    const topics = parseTopics("Priser | 50 %\nBokning | 30\nKurser | 20\nPriser | 10", 500);
    expect(topics.map((t) => t.name)).toEqual(["Priser", "Bokning", "Kurser"]);
    expect(topics.reduce((sum, t) => sum + t.count, 0)).toBe(500);
    expect(parseTopics("bara text", 500)).toEqual([]);
  });

  it("läser bedömningarna och vad som saknas", () => {
    const verdicts = parseVerdicts("1 | ja\n2 | Nej | priset saknas\n3 | delvis\n4 | kanske\nskräp");
    expect(verdicts.get(1)).toEqual({ verdict: "ja" });
    expect(verdicts.get(2)).toEqual({ verdict: "nej", missing: "priset saknas" });
    expect(verdicts.get(3)).toEqual({ verdict: "delvis" });
    expect(verdicts.has(4)).toBe(false);
  });

  it("sorterar formuläret efter hur många frågor varje fråga täcker och tar bort dubbletter", () => {
    const form = parseForm("Kurser | Har ni kvällskurser? | 4\nPriser | Vad kostar en lektion? | 1, 2, 3, 99\nPriser | vad kostar en lektion | 5", 10);
    expect(form).toEqual([
      { topic: "Priser", text: "Vad kostar en lektion?", covers: 3 },
      { topic: "Kurser", text: "Har ni kvällskurser?", covers: 1 },
    ]);
    const many = Array.from({ length: 80 }, (_, i) => `Ämne | Fråga nummer ${i}? | ${i}`).join("\n");
    expect(parseForm(many, 100)).toHaveLength(MAX_FORM_QUESTIONS);
    // En rubrikrad som AI:n skriver ibland blir ingen fråga.
    expect(parseForm("ämne | fråga till skolan | numren på frågorna\nPriser | Vad kostar en lektion? | 1", 5)).toEqual([{ topic: "Priser", text: "Vad kostar en lektion?", covers: 1 }]);
  });

  it("jämför frågor utan skiljetecken och stora bokstäver", () => {
    expect(normalizeQuestion("  Vad KOSTAR det?! ")).toBe("vad kostar det");
  });
});

describe("kundens svar i kunskapen", () => {
  it("blir frågor och svar bland den extra informationen", async () => {
    expect(answersText([])).toBe("");
    const kv = memoryKv();
    await saveAnswers(kv, [{ id: "a1", question: "Har ni kvällskurser?", answer: "Ja, på tisdagar.", savedAt: NOW.toISOString() }]);
    expect(await loadAnswers(kv)).toHaveLength(1);
    const knowledge = await rebuild({ kv, config: TEST_CONFIG, now: NOW });
    expect(knowledge.doc).toContain("<extra_information_fran_foretaget>");
    expect(knowledge.doc).toContain("Fråga: Har ni kvällskurser?\nSvar: Ja, på tisdagar.");
  });

  it("struntar i trasiga poster", async () => {
    const kv = memoryKv();
    await kv.put("svar", JSON.stringify([{ id: "a1", question: "Q", answer: "A", savedAt: "" }, { id: 2 }, null]));
    expect(await loadAnswers(kv)).toHaveLength(1);
    await kv.put("svar", "inte json");
    expect(await loadAnswers(kv)).toEqual([]);
  });
});

describe("frågetestet med den riktiga chatten (smart sökning)", () => {
  /** Låtsas-AI som bedömer chattens svar: fråga 1 i varje omgång saknas, 2 missades, 3 var fel, resten ja. */
  function judgeModel() {
    let counter = 0;
    return fakeModel((request): ModelResponse => {
      const task = request.messages[0]!.content;
      let text: string;
      if (task.includes("Dela in")) text = "Produkter | 40\nService | 30\nReservdelar | 30";
      else if (task.includes("olika frågor")) {
        const wanted = Number(/Skriv (\d+) olika/.exec(task)![1]);
        text = Array.from({ length: wanted }, () => `Fråga nummer ${++counter}?`).join("\n");
      } else if (task.includes("Bedöm varje svar")) {
        const count = (task.match(/<fraga nr=/g) ?? []).length;
        text = Array.from({ length: count }, (_, i) =>
          i === 0 ? "1 | nej | saknas | priset står inte" : i === 1 ? "2 | nej | missad | vikten står på produktsidan" : i === 2 ? "3 | delvis | fel | fel maxlast" : `${i + 1} | ja`,
        ).join("\n");
      } else text = "Produkter | Vad kostar lyftsaxen? | 1";
      return { kind: "text", text, usage };
    });
  }

  it("ställer frågorna till chatten, bedömer svaren och lägger bara det som saknas i formuläret", async () => {
    const model = judgeModel();
    const asked: string[] = [];
    const chat = async (question: string) => {
      asked.push(question);
      return { reply: `Svar på ${question}`, usage };
    };
    let test = newTest(NOW, 20);
    for (let i = 0; i < 50 && test.phase !== "done"; i++) {
      test = await runStep(test, { ...deps(model), chat });
      expect(test.error).toBeUndefined();
    }

    expect(test.phase).toBe("done");
    expect(asked).toHaveLength(20);
    // Den gamla kontrollen utan chatten används inte.
    expect(model.requests.some((r) => r.messages[0]!.content.includes("Avgör"))).toBe(false);
    // Chattens svar visas för bedömningen, och bedömningen får hela kunskapen.
    const judge = model.requests.find((r) => r.messages[0]!.content.includes("Bedöm varje svar"))!;
    expect(judge.messages[0]!.content).toContain("Svar på Fråga nummer 1?");
    expect(judge.knowledge).toContain("Priser: 955 kr");

    expect(test.questions.filter((q) => q.cause === "missad")).toHaveLength(2);
    expect(test.questions.filter((q) => q.cause === "fel")).toHaveLength(2);
    // Svaret sparas bara för frågor som chatten inte klarade.
    expect(test.questions.find((q) => q.cause === "missad")!.answer).toContain("Svar på");
    expect(test.questions.filter((q) => q.verdict === "ja").every((q) => q.answer === undefined)).toBe(true);

    // Sammanfattningen till kundens formulär får bara de frågor som saknas i kunskapen.
    const summary = model.requests.at(-1)!.messages[0]!.content;
    expect(summary).toContain("priset står inte");
    expect(summary).not.toContain("vikten står på produktsidan");
    expect(summary).not.toContain("fel maxlast");
    // Chattens användning räknas in i testets kostnad.
    expect(test.usage.inputTokens).toBe(100 * (model.requests.length + asked.length));
  });

  it("gör om omgången om chatten inte svarar", async () => {
    const model = judgeModel();
    let test = newTest(NOW, 10);
    for (let i = 0; i < 20 && test.phase !== "check"; i++) test = await runStep(test, deps(model));
    expect(test.phase).toBe("check");
    const failed = await runStep(test, { ...deps(model), chat: async () => Promise.reject(new Error("timeout")) });
    expect(failed.error).toBeTruthy();
    expect(failed.questions.every((q) => q.verdict === undefined)).toBe(true);
  });
});

describe("frågetestet med ett frågeformulär", () => {
  const FILE = `# Frågeformulär

Inledning som inte är frågor.

- Kör: npm run fragetest
- Spärren är 25 kr.

## 1. Produktfakta

Förväntat: Ger uppgiften exakt som på produktsidan.

1. Vad är maxlasten på Lyftsax 600?
2) Hur mycket väger Lyftsax 600?

## Utanför ämnet

3. Vad blir det för väder i morgon?
`;

  it("läser frågor, ämnen och vad chatten ska göra ur markdown", () => {
    expect(parseQuestionFile(FILE)).toEqual([
      { text: "Vad är maxlasten på Lyftsax 600?", topic: "Produktfakta", expect: "Ger uppgiften exakt som på produktsidan." },
      { text: "Hur mycket väger Lyftsax 600?", topic: "Produktfakta", expect: "Ger uppgiften exakt som på produktsidan." },
      // En ny rubrik nollställer det förväntade.
      { text: "Vad blir det för väder i morgon?", topic: "Utanför ämnet" },
    ]);
    expect(parseQuestionFile("1. Fråga utan rubrik")).toEqual([{ text: "Fråga utan rubrik", topic: "Övrigt" }]);
    expect(parseQuestionFile("Bara text\n- och en punkt")).toEqual([]);
  });

  it("kontrollerar frågorna som skickas till servern", () => {
    expect(validateOwnQuestions(undefined)).toMatch(/inga frågor/);
    expect(validateOwnQuestions([])).toMatch(/inga frågor/);
    expect(validateOwnQuestions(Array.from({ length: MAX_OWN_QUESTIONS + 1 }, (_, i) => ({ text: `Fråga ${i}`, topic: "A" })))).toMatch(/högst/);
    expect(validateOwnQuestions([{ text: "x", topic: "A" }])).toMatch(/2 och 300/);
    expect(validateOwnQuestions([{ text: "Fråga?", topic: "" }])).toMatch(/ämne/);
    expect(validateOwnQuestions([{ text: "Fråga?", topic: "A", expect: 5 }])).toMatch(/förväntade/);
    // Dubbletter tas bort och mellanslag rensas.
    expect(validateOwnQuestions([{ text: " Pris? ", topic: " A ", expect: " Gissar inte. " }, { text: "pris", topic: "B" }])).toEqual([{ text: "Pris?", topic: "A", expect: "Gissar inte." }]);
  });

  it("börjar direkt med att ställa frågorna och visar det förväntade för bedömningen", async () => {
    const questions = parseQuestionFile(FILE);
    let test = newTestFromQuestions(NOW, questions, "research/formular.md");
    expect(test.phase).toBe("check");
    expect(test.source).toBe("research/formular.md");
    expect(test.target).toBe(3);
    expect(test.topics).toEqual([
      { name: "Produktfakta", count: 2 },
      { name: "Utanför ämnet", count: 1 },
    ]);

    const model = fakeModel((request): ModelResponse => {
      const task = request.messages[0]!.content;
      const count = (task.match(/<fraga nr=/g) ?? []).length;
      const text = task.includes("Bedöm varje svar") ? Array.from({ length: count }, (_, i) => `${i + 1} | ja`).join("\n") : "Produkter | Fråga? | 1";
      return { kind: "text", text, usage: { ...usage, costUsd: 0.01 } };
    });
    const chat = async (question: string) => ({ reply: `Svar på ${question}`, usage: { ...usage, costUsd: 0.002 } });
    for (let i = 0; i < 10 && test.phase !== "done"; i++) test = await runStep(test, { ...deps(model), chat });

    expect(test.phase).toBe("done");
    // Inga frågor skrevs av AI:n.
    expect(model.requests.some((r) => r.messages[0]!.content.includes("olika frågor"))).toBe(false);
    const judge = model.requests[0]!.messages[0]!.content;
    expect(judge).toContain('<forvantat nr="1">\nGer uppgiften exakt som på produktsidan.\n</forvantat>');
    expect(judge).not.toContain('<forvantat nr="3">');
    expect(judge).toContain("Vissa frågor har <forvantat>");
    // Kostnaden räknas per anrop: tre svar från chatten och en bedömning.
    expect(test.usage.costUsd).toBeCloseTo(3 * 0.002 + 0.01);
  });

  it("nämner inte det förväntade när inga frågor har det", async () => {
    let test = newTestFromQuestions(NOW, [{ text: "Vad kostar det?", topic: "Pris" }], "x.md");
    const model = fakeModel((): ModelResponse => ({ kind: "text", text: "1 | ja", usage }));
    test = await runStep(test, { ...deps(model), chat: async () => ({ reply: "Det står inte.", usage }) });
    expect(test.questions[0]!.verdict).toBe("ja");
    expect(model.requests[0]!.messages[0]!.content).not.toContain("forvantat");
    // Utan pris per anrop finns ingen kostnad i summan.
    expect(test.usage.costUsd).toBeUndefined();
  });
});

describe("antal frågor per steg", () => {
  it("ställer och bedömer så många som testet säger, annars tio", async () => {
    const questions = Array.from({ length: 30 }, (_, i) => ({ text: `Fråga ${i + 1}?`, topic: "Pris" }));
    const judgeAll = (): ModelResponse => ({ kind: "text", text: Array.from({ length: 25 }, (_, i) => `${i + 1} | ja`).join("\n"), usage });
    const big = { ...newTestFromQuestions(NOW, questions, "x.md"), answerBatch: 20 };
    let asked = 0;
    const after = await runStep(big, { ...deps(fakeModel(judgeAll)), chat: async () => (asked++, { reply: "Svar.", usage }) });
    expect(asked).toBe(20);
    expect(after.questions.filter((q) => q.verdict).length).toBe(20);
    expect(answerBatchOf(newTestFromQuestions(NOW, questions, "x.md"))).toBe(ANSWER_BATCH);
    // Orimliga värden ger standardvärdet.
    expect(answerBatchOf({ ...big, answerBatch: 500 })).toBe(ANSWER_BATCH);
  });

  it("ställer den första frågan ensam, så att resten kan använda AI-tjänstens cache", async () => {
    const questions = Array.from({ length: 3 }, (_, i) => ({ text: `Fråga ${i + 1}?`, topic: "Pris" }));
    const log: string[] = [];
    const chat = async (text: string) => {
      log.push(`start ${text}`);
      await new Promise((r) => setTimeout(r, 5));
      log.push(`klar ${text}`);
      return { reply: "Svar.", usage };
    };
    const judge = (): ModelResponse => ({ kind: "text", text: "1 | ja\n2 | ja\n3 | ja", usage });
    await runStep(newTestFromQuestions(NOW, questions, "x.md"), { ...deps(fakeModel(judge)), chat });
    expect(log.slice(0, 2)).toEqual(["start Fråga 1?", "klar Fråga 1?"]);
    expect(log.slice(2, 4).every((l) => l.startsWith("start"))).toBe(true);
  });
});

describe("bedömningen känner till chattens namn och knappar", () => {
  const kund = { ...TEST_CONFIG, label: "Testfirman", widget: { ...TEST_CONFIG.widget, assistantName: "Bosse" }, leads: { on: true, to: "office@foretag.example", topics: [] } };

  it("beskriver namnet och knapparna bara när chatten har dem", () => {
    expect(aboutChat(kund)).toContain("heter Bosse");
    expect(aboutChat(kund)).toContain("Ring upp mig och Skicka meddelande");
    const plain = { ...TEST_CONFIG, extraRules: "", widget: { ...TEST_CONFIG.widget, assistantName: "" }, leads: undefined };
    expect(aboutChat(plain)).toBe("Det här står inte i <kunskap> men stämmer: Chattassistenten är en AI.");
  });

  it("berättar vilka regler kunden har gett chatten, så att svar som följer dem inte räknas som påhittade", () => {
    const withRules = { ...kund, extraRules: "Glas: Anna Andersson." };
    expect(aboutChat(withRules)).toContain("<chattens_regler>\nGlas: Anna Andersson.\n</chattens_regler>");
    expect(aboutChat({ ...kund, extraRules: "  " })).not.toContain("chattens_regler");
  });

  it("skickar det med till bedömningen av chattens svar", async () => {
    const test = newTestFromQuestions(NOW, [{ text: "Kan någon ringa mig?", topic: "Kontakt" }], "x.md");
    const model = fakeModel((): ModelResponse => ({ kind: "text", text: "1 | ja", usage }));
    await runStep(test, { ...deps(model), config: kund, chat: async () => ({ reply: "Använd knapparna nedan.", usage }) });
    expect(model.requests[0]!.messages[0]!.content).toContain(aboutChat(kund));
  });
});
