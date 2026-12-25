/**
 * Kör frågetestet för en kund på den lokala chattservern (http://localhost:8787) och skriver en rapport.
 *
 *   npm run fragetest -- billdal
 *   npm run fragetest -- billdal 80     stannar innan kostnaden passerar 80 kr (annars 150 kr)
 *   npm run fragetest -- billdal ny     startar ett nytt test även om det förra inte blev klart
 *   npm run fragetest -- billdal fragor.md 25
 *                                            ställer frågorna i frågeformuläret i stället för att låta AI:n hitta på dem
 *   npm run fragetest -- billdal fragor.md 35 sonnet
 *                                            chatten svarar med sin egen modell, men Sonnet bedömer svaren
 *   npm run fragetest -- billdal fragor.md 10 sonnet steg=20
 *                                            20 frågor per steg i stället för 10. Domaren läser hela kunskapen
 *                                            en gång per steg, så med Sonnet blir testet ungefär en tredjedel billigare.
 *
 * Finns ett test som inte blev klart (till exempel för att krediten tog slut) fortsätter skriptet det.
 * Kostnadsspärren räknas då på hela testet, även det som redan kördes.
 *
 * Servern måste vara igång (npm run dev) och kunden finnas (npm run prova -- <kund>).
 * Har kunden smart sökning ställs varje fråga till den riktiga chatten. Det kostar pengar på
 * API-nyckeln i .dev.vars: med Sonnet ungefär 70–100 kr för 500 frågor, utan sökning ungefär 10 kr.
 *
 * Rapporten hamnar i research/fragetest-<kund>-<datum>.md (med ett frågeformulär: -formular.md på slutet). En äldre rapport skrivs aldrig över: då får den nya -2, -3 och så vidare.
 * Lösenordet läses från .dev.vars och skrivs aldrig ut.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { costUsd, DEFAULT_MODEL } from "../src/core/model";
import { parseQuestionFile, type OwnQuestion, type TestQuestion, type TestState } from "../src/core/questiontest";

const BASE = "http://localhost:8787";
const SEK_PER_USD = 10;
const args = process.argv.slice(2);
const file = args.find((a) => a.endsWith(".md"));
const judgeSonnet = args.includes("sonnet");
const perStep = Number(args.find((a) => a.startsWith("steg="))?.slice(5)) || undefined;
const kund = args.find((a) => !/^\d+$/.test(a) && a !== "ny" && a !== "sonnet" && a !== file && !a.startsWith("steg=")) ?? "billdal";
const forceNew = args.includes("ny");
const maxKronor = Number(args.find((a) => /^\d+$/.test(a)) ?? 150);

let own: OwnQuestion[] | undefined;
if (file) {
  if (!existsSync(file)) {
    console.error(`Hittar inte frågeformuläret ${file}.`);
    process.exit(1);
  }
  own = parseQuestionFile(readFileSync(file, "utf8"));
  if (!own.length) {
    console.error(`Frågeformuläret ${file} har inga frågor. Frågorna ska stå som numrerade rader under rubriker som börjar med ##.`);
    process.exit(1);
  }
}

function adminToken(): string | undefined {
  if (process.env.ADMIN_TOKEN) return process.env.ADMIN_TOKEN;
  if (!existsSync(".dev.vars")) return undefined;
  const line = readFileSync(".dev.vars", "utf8").split("\n").find((l) => l.startsWith("ADMIN_TOKEN="));
  return line?.slice("ADMIN_TOKEN=".length).trim() || undefined;
}
const token = adminToken();
if (!token) {
  console.error("ADMIN_TOKEN saknas i .dev.vars.");
  process.exit(1);
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; data: Record<string, any> }> {
  let response: Response;
  try {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    response = await fetch(`${BASE}${path}?kund=${encodeURIComponent(kund)}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    console.error("Chattservern är inte igång. Starta den först med: npm run dev");
    process.exit(1);
  }
  return { status: response.status, data: (await response.json().catch(() => ({}))) as Record<string, any> };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Nya test räknar kostnaden per anrop. Äldre test har bara summan av alla tokens.
const kronor = (test: TestState) => (test.usage.costUsd ?? costUsd(model, test.usage) ?? 0) * SEK_PER_USD;
const kr = (n: number) => n.toLocaleString("sv-SE", { maximumFractionDigits: 1 }) + " kr";

const status = await call("GET", "/api/admin/status");
if (status.status >= 400) {
  console.error(`Kunden ${kund} finns inte eller går inte att läsa: ${status.data.error ?? status.status}`);
  process.exit(1);
}
const model: string = status.data.model ?? DEFAULT_MODEL;
const real = Boolean(status.data.search?.on && status.data.search?.ready);
console.log(`Kund: ${kund}. Modell: ${model}. ${real ? "Frågorna ställs till den riktiga chatten med smart sökning." : "Frågorna kontrolleras mot hela kunskapen."}`);
if (own) console.log(`Frågeformulär: ${file}, ${own.length} frågor i ${new Set(own.map((q) => q.topic)).size} ämnen.`);
if (judgeSonnet) console.log(`Domare: ${DEFAULT_MODEL}. Chatten svarar med ${model}.`);
console.log(`Testet stannar innan kostnaden passerar ${kr(maxKronor)}.`);

// Ett test som inte blev klart fortsätter där det slutade, så att inget betalas två gånger.
const previous = (await call("GET", "/api/admin/fragetest")).data.test as TestState | null;
let test: TestState;
// Ett test med ett annat frågeformulär (eller med AI:ns frågor) fortsätts inte.
const sameQuestions = previous && (previous.source ?? null) === (file ?? null) && (previous.judge ?? null) === (judgeSonnet ? DEFAULT_MODEL : null);
if (previous && previous.phase !== "done" && !forceNew && sameQuestions) {
  test = previous;
  console.log(`Fortsätter testet från ${previous.startedAt}: ${previous.questions.filter((q) => q.verdict).length} av ${previous.questions.length || previous.target} frågor är redan provade.`);
} else {
  if (previous && previous.phase !== "done" && !forceNew) console.log("Det förra testet blev inte klart, men hade andra frågor. Ett nytt test startas.");
  const body = { ...(own ? { fragor: own, kalla: file } : {}), ...(judgeSonnet ? { domare: DEFAULT_MODEL } : {}), ...(perStep ? { perSteg: perStep } : {}) };
  const started = await call("POST", "/api/admin/fragetest/start", Object.keys(body).length ? body : undefined);
  if (started.status >= 400) {
    console.error(`Testet gick inte att starta: ${started.data.error ?? started.status}`);
    process.exit(1);
  }
  test = started.data.test as TestState;
}
let failures = 0;
let lastLine = "";
// Vad ett steg kostar. Innan något steg har körts i den här omgången används snittet hittills,
// som är högt räknat eftersom det första steget kostar mest.
let stepKronor = test.steps > 0 ? kronor(test) / test.steps : 0;
while (test.phase !== "done") {
  // Spärren gäller före varje steg: ett steg som skulle passera taket körs inte.
  if (kronor(test) + stepKronor > maxKronor) {
    console.error(`Stoppar: nästa steg skulle passera ${kr(maxKronor)} (hittills ${kr(kronor(test))}). Testet kan fortsättas med ett högre tak.`);
    break;
  }
  const before = kronor(test);
  const result = await call("POST", "/api/admin/fragetest/steg");
  if (result.status >= 400) {
    console.error(`Steget gick inte: ${result.data.error ?? result.status}`);
    process.exit(1);
  }
  test = result.data.test as TestState;
  if (kronor(test) > before) stepKronor = kronor(test) - before;
  if (test.error) {
    failures += 1;
    console.log(`  Fel (${failures} i rad): ${test.error}`);
    if (failures >= 5) {
      console.error("Stoppar efter fem fel i rad. Testet kan fortsättas i adminpanelen.");
      break;
    }
    await sleep(20_000 * failures);
    continue;
  }
  failures = 0;
  const checked = test.questions.filter((q) => q.verdict).length;
  const line =
    test.phase === "write"
      ? `Skriver frågor: ${test.questions.length} av ${test.target}`
      : test.phase === "check"
        ? `Provar frågor: ${checked} av ${test.questions.length}`
        : test.phase === "summarize"
          ? "Gör formuläret"
          : "Klart";
  if (line !== lastLine) console.log(`${line}  (hittills ${kr(kronor(test))})`);
  lastLine = line;
}

// Rapporten.
const qs = test.questions;
const done = qs.filter((q) => q.verdict);
const count = (f: (q: TestQuestion) => boolean) => done.filter(f).length;
const yes = count((q) => q.verdict === "ja");
const partly = count((q) => q.verdict === "delvis");
const no = count((q) => q.verdict === "nej");
const missed = done.filter((q) => q.cause === "missad");
const wrong = done.filter((q) => q.cause === "fel");
const lacking = done.filter((q) => q.verdict !== "ja" && (q.cause === undefined || q.cause === "saknas"));
const pct = (n: number) => (done.length ? Math.round((n / done.length) * 100) : 0) + " %";
const clip = (text: string) => text.replace(/\s+/g, " ").trim();

const item = (q: TestQuestion) =>
  [`- **${clip(q.text)}** (${q.topic})`, q.missing ? `  - Bedömning: ${clip(q.missing)}` : "", q.answer ? `  - Chatten svarade: ${clip(q.answer)}` : ""].filter(Boolean).join("\n");

// Svensk datum (inte UTC), så att ett test på natten får rätt dag.
const date = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
const origin = test.source ? `Frågorna kommer från frågeformuläret ${test.source}.` : "Frågorna är påhittade av AI:n.";
const topicRows = [...new Set(done.map((q) => q.topic))]
  .map((topic) => {
    const inTopic = done.filter((q) => q.topic === topic);
    const n = (f: (q: TestQuestion) => boolean) => inTopic.filter(f).length;
    return `| ${topic} | ${inTopic.length} | ${n((q) => q.verdict === "ja")} | ${n((q) => q.verdict === "delvis")} | ${n((q) => q.verdict === "nej")} | ${n((q) => q.cause === "fel")} |`;
  })
  .join("\n");
const report = `# Frågetest för ${kund}, ${date}

${real ? "Frågorna ställdes till den riktiga chatten, som söker fram de delar av hemsidan som passar. Svaren bedömdes sedan mot hela hemsidan." : "Frågorna kontrollerades mot hela kunskapen."}
${origin} Chattens modell: ${model}.${test.judge ? ` Domare: ${test.judge}.` : ""} Kostnad: ungefär ${kr(kronor(test))}.${test.phase !== "done" ? `\n\n**Testet blev inte klart.** ${done.length} av ${qs.length} frågor är provade.` : ""}

| Resultat | Antal | Andel |
|---|---|---|
| Kan svara | ${yes} | ${pct(yes)} |
| Delvis | ${partly} | ${pct(partly)} |
| Kan inte svara | ${no} | ${pct(no)} |
| Varav: står inte på hemsidan | ${lacking.length} | ${pct(lacking.length)} |
| Varav: fanns på hemsidan men chatten missade | ${missed.length} | ${pct(missed.length)} |
| Varav: chatten skrev något som inte stämmer | ${wrong.length} | ${pct(wrong.length)} |

## Per typ av fråga

| Typ | Provade | Kan svara | Delvis | Kan inte svara | Varav fel |
|---|---|---|---|---|---|
${topicRows || "| – | 0 | 0 | 0 | 0 | 0 |"}

## Fel svar (${wrong.length})

${wrong.map(item).join("\n") || "Inga."}

## Missade svar: står på hemsidan men chatten gav det inte (${missed.length})

${missed.map(item).join("\n") || "Inga."}

## Frågor till kunden: det som inte står på hemsidan (${test.form.length})

${test.form.map((f) => `- ${f.text} (${f.topic}, täcker ${f.covers} testfrågor)`).join("\n") || "Inga."}

## Alla frågor som inte stod på hemsidan (${lacking.length})

${lacking.map((q) => `- ${clip(q.text)}${q.missing ? ` – ${clip(q.missing)}` : ""}`).join("\n") || "Inga."}
`;
// Skriv aldrig över en äldre rapport: finns namnet redan får den nya rapporten -2, -3 och så vidare.
const reportBase = `research/fragetest-${kund}-${date}${test.source ? "-formular" : ""}`;
let reportFile = `${reportBase}.md`;
for (let n = 2; existsSync(reportFile); n++) reportFile = `${reportBase}-${n}.md`;
writeFileSync(reportFile, report);
console.log("");
console.log(`Kan svara: ${yes} av ${done.length} (${pct(yes)}). Missade: ${missed.length}. Fel: ${wrong.length}. Saknas på hemsidan: ${lacking.length}.`);
console.log(`Kostnad: ungefär ${kr(kronor(test))}. Rapport: ${reportFile}`);
