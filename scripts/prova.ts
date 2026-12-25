/**
 * Gör en kunds chatt redo att provas på den lokala chattservern (http://localhost:8787).
 *
 *   npm run prova                    Billdals chatt
 *   npm run prova -- billdal om      läser dessutom om alla sidor
 *
 * Servern måste vara igång (npm run dev). Skriptet
 *  1. skapar kunden från mallen om den inte finns, annars skriver det över inställningarna med mallen,
 *     så att ändringar i till exempel src/kunder/billdal.ts syns direkt,
 *  2. läser in kundens sidor om chatten inte har någon kunskap än (eller om du skriver "om"),
 *  3. skriver ut adressen där chatten går att prova.
 *
 * Bara den lokala servern ändras. Lösenordet läses från .dev.vars och skrivs aldrig ut.
 * Varje fråga i chatten kostar några öre på API-nyckeln i .dev.vars.
 */
import { existsSync, readFileSync } from "node:fs";
import { finalizeConfig, TEMPLATES } from "../src/tenants";

const BASE = "http://localhost:8787";
const args = process.argv.slice(2);
const kund = args.find((a) => a !== "om") ?? "billdal";
const readAgain = args.includes("om");

const template = Object.hasOwn(TEMPLATES, kund) ? TEMPLATES[kund] : undefined;
if (!template) {
  console.error(`Det finns ingen mall som heter "${kund}". Mallar: ${Object.keys(TEMPLATES).join(", ")}.`);
  process.exit(1);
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
  const url = BASE + path + (path.includes("?") ? "&" : "?") + "kund=" + encodeURIComponent(kund);
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    console.error("Chattservern är inte igång. Starta den först med: npm run dev");
    process.exit(1);
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, any>;
  return { status: response.status, data };
}

function check(result: { status: number; data: Record<string, any> }, what: string) {
  if (result.status >= 400) {
    console.error(`${what} gick inte: ${result.data.error ?? "HTTP " + result.status}`);
    process.exit(1);
  }
}

// 1. Kunden ska ha mallens inställningar.
const config = finalizeConfig({ ...template.config, id: kund });
const existing = await call("GET", "/api/admin/config");
if (existing.status === 404) {
  // Svaret innehåller kundens inloggningskod. Den skrivs inte ut.
  check(await call("POST", "/api/admin/kunder", { id: kund, mall: kund }), "Att skapa kunden");
  console.log(`Kunden ${kund} är skapad från mallen.`);
} else {
  check(existing, "Att läsa kunden");
  check(await call("POST", "/api/admin/config", { config }), "Att spara inställningarna");
  console.log(`Inställningarna för ${kund} är hämtade från mallen.`);
}

// 2. Kunskapen. Kunskapen byggs om en gång i slutet, som när man klickar på Uppdatera nu.
let status = (await call("GET", "/api/admin/status")).data;
if (readAgain || !status.knowledge?.sourceCount) {
  console.log("Läser in sidorna. Det tar en eller ett par minuter …");
  const first = await call("POST", "/api/admin/refresh?source=index&defer=1");
  check(first, "Att läsa sidlistan");
  // Två varv: PDF-filer som sidorna länkar till kommer med i listan först när kunskapen har sparats.
  const done = new Set(["index"]);
  let ids = (first.data.rotation as string[]).filter((id) => !done.has(id));
  let failed = 0;
  for (let round = 0; round < 2 && ids.length; round++) {
    if (round > 0) console.log(`Läser ${ids.length} PDF-filer som sidorna länkar till …`);
    for (const id of ids) {
      done.add(id);
      const result = await call("POST", `/api/admin/refresh?source=${encodeURIComponent(id)}&defer=1`);
      const r = result.data.results?.[0];
      if (!r?.ok) {
        failed++;
        console.log(`  Fel: ${id}${r?.message ? " (" + r.message + ")" : ""}`);
      }
    }
    const saved = await call("POST", "/api/admin/refresh/klar");
    check(saved, "Att spara kunskapen");
    ids = ((saved.data.rotation as string[] | undefined) ?? []).filter((id) => !done.has(id));
  }
  const total = done.size - 1;
  console.log(`Klart: ${total - failed} av ${total} källor lästa.`);
  status = (await call("GET", "/api/admin/status")).data;
}

// 3. Läget.
console.log("");
console.log(`Chatten är ${status.chatOn ? "på" : "AV"} och ${status.ready ? "redo" : "INTE redo"}.`);
console.log(`Kunskap: ${status.knowledge?.sourceCount ?? 0} källor. Modell: ${status.model}.`);
if (!status.hasApiKey) console.log("API-nyckel saknas. Lägg in den med: npm run nyckel");
console.log(`Prova här: ${BASE}/?kund=${kund}`);
