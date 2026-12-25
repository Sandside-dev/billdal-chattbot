/**
 * Läser webbplatsen precis som chattservern gör och visar vad chatten får veta.
 * Inget publiceras och ingen AI anropas.
 *
 *   npm run kolla-sajt                         visar en sammanfattning för Billdal
 *   npm run kolla-sajt -- billdal kunskap.txt  sparar dessutom hela kunskapstexten i en fil
 *   npm run kolla-sajt -- billdal "Vad kostar en körlektion?"
 *                                              med smart sökning: visar vad sökningen hittar för frågan
 *                                              (och för chattens förslag på frågor)
 */
import { writeFileSync } from "node:fs";
import { createPageFetcher } from "../src/fetchpage";
import { listFailures, loadKnowledge, loadSearchIndex, loadSource, listSources, refreshOne, rotationIds, type KeyValue } from "../src/refresh";
import { queryFromHistory, search } from "../src/core/search";
import { TEMPLATES } from "../src/tenants";

const args = process.argv.slice(2);
const isTemplate = (a: string) => Object.hasOwn(TEMPLATES, a);
const templateId = args.find(isTemplate) ?? "billdal";
const CONFIG = TEMPLATES[templateId]!.config;

const data = new Map<string, string>();
const kv: KeyValue = {
  get: async (key) => data.get(key) ?? null,
  put: async (key, value) => void data.set(key, value),
  delete: async (key) => void data.delete(key),
  list: async (prefix) => [...data.keys()].filter((k) => k.startsWith(prefix)),
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Samma hämtning som servern använder, med en paus mellan sidorna.
const fetchPage = createPageFetcher();
const fetchFn = async (url: string) => {
  await wait(700); // var snäll mot webbplatsen
  return fetchPage(url);
};

const deps = { kv, config: CONFIG, fetchFn };
await refreshOne("index", deps);
for (const id of (await rotationIds(kv, CONFIG)).filter((id) => id !== "index")) {
  const result = await refreshOne(id, deps);
  console.log(`${result.ok ? "ok " : "FEL"} ${id}${result.message ? "  (" + result.message + ")" : ""}`);
}

const knowledge = await loadKnowledge(kv);
if (!knowledge) throw new Error("Ingen kunskap kunde byggas.");

console.log("\nKällor:");
for (const def of await listSources(kv, CONFIG)) {
  const source = await loadSource(kv, def.id);
  console.log(`  ${String(source?.text.length ?? 0).padStart(6)} tecken  ${source?.title ?? def.title}`);
}
const failures = await listFailures(kv);
if (Object.keys(failures).length) console.log("\nFel:", failures);

console.log(`\nChatten är ${knowledge.chatOn ? "PÅ" : "AV"}.`);
console.log(`Kunskapen är ${knowledge.doc.length} tecken (ungefär ${Math.round(knowledge.doc.length / 3)} tokens).`);
console.log(`Fakta som svaren kontrolleras mot: ${knowledge.facts.numbers.length} tal, ${knowledge.facts.dates.length} datum, ${knowledge.facts.urls.length} länkar.`);

// Frågor känns igen på frågetecken eller mellanslag. Annat är filnamnet för kunskapstexten.
const isQuestion = (a: string) => /[?\s]/.test(a);
const index = await loadSearchIndex(kv);
if (index) {
  const chunkChars = index.chunks.reduce((sum, c) => sum + c.text.length, 0);
  console.log(`\nSmart sökning: ${index.chunks.length} bitar (${chunkChars} tecken). Följer alltid med: ${index.fixed.length} tecken.`);
  const questions = [...CONFIG.widget.suggestions, ...args.filter(isQuestion)];
  for (const question of questions) {
    const hits = search(index, queryFromHistory([{ role: "user", content: question }]), { maxChars: CONFIG.search?.contextChars });
    const chars = hits.reduce((sum, h) => sum + h.chunk.text.length, 0);
    console.log(`\n"${question}" → ${hits.length} bitar, ${chars} tecken (ungefär ${Math.round((chars + index.fixed.length) / 3)} tokens med det fasta)`);
    for (const hit of hits) console.log(`   ${hit.score.toFixed(1).padStart(5)}  ${hit.chunk.title}${hit.chunk.heading && hit.chunk.heading !== hit.chunk.title ? " › " + hit.chunk.heading : ""}`);
  }
} else if (CONFIG.search?.on) {
  console.log("\nSmart sökning är påslagen, men inget sökindex byggdes.");
}

const out = args.find((a) => !isTemplate(a) && !isQuestion(a));
if (out) {
  writeFileSync(out, knowledge.doc + "\n");
  console.log(`Sparade kunskapstexten i ${out}`);
}
