/**
 * Chattservern (Cloudflare Worker). En server kan ha flera kunder, var och en med sin egen chatt.
 *
 * Öppet för chattfönstret:
 *   GET  /api/k/<kund>/status   inställningar till chattfönstret
 *   POST /api/k/<kund>/chat     en fråga från en besökare
 *   POST /api/k/<kund>/event    tumme upp/ner, knapptryck och länkklick (bara antal, inget innehåll)
 *   POST /api/k/<kund>/lead     kontaktformuläret: "Ring upp mig" och "Skicka meddelande"
 *
 * Adminpanelen (/admin) använder adresserna under /api/admin/. De kräver inloggning:
 * kunden loggar in med sin inloggningskod, serverägaren med ADMIN_TOKEN.
 *
 * Schemalagt varannan minut: läs om nästa källa hos nästa kund, i tur och ordning.
 * Övriga adresser (chattfönstrets fil, demosidan och adminpanelen) kommer från mappen public/.
 */
import { createPageFetcher } from "./fetchpage";
import {
  COOKIE_NAME,
  SESSION_HOURS,
  decryptSecret,
  encryptSecret,
  generateCode,
  hashCode,
  readCookie,
  readSession,
  safeEqual,
  sessionCookie,
  sha256Hex,
  signSession,
  type Session,
} from "./auth";
import { answer, validateMessages, type ChatResult } from "./core/chat";
import { matchSuggestion, topicLabel, topicsOf } from "./core/topics";
import { replies, withAiNotice } from "./core/guardrails";
import { normalizePath, type ChatInfo, type Knowledge } from "./core/knowledge";
import { MODELS, createClaudeClient, createPdfReader, isSupportedModel, modelFor, serverModel } from "./core/model";
import { buildKnowledgeBlock, stockholmDate } from "./core/prompt";
import { MAX_ANSWER_BATCH, MAX_FORM_QUESTIONS, TEST_SIZE, newTest, newTestFromQuestions, runStep, validateOwnQuestions, type TestState } from "./core/questiontest";
import { DEFAULT_CONTEXT_CHARS, queryFromHistory, search as runSearch, type SearchIndex } from "./core/search";
import type { CustomerConfig, Usage } from "./core/types";
import { confirmationEmail, deleteLead, leadEmail, listLeads, recipientFor, saveLead, thanksText, validateLead, type Lead } from "./leads";
import { createResendSender, validSender, type MailSender } from "./mail";
import {
  getPageUrls,
  listFailures,
  listSources,
  loadAnswers,
  loadKnowledge,
  loadPanel,
  loadSearchIndex,
  loadSkipped,
  loadSource,
  loadTest,
  finishRefresh,
  pickByTime,
  rebuild,
  refreshAll,
  refreshOne,
  rotationIds,
  saveAnswers,
  savePanel,
  saveTest,
  type FetchFn,
  type RefreshDeps,
  type KeyValue,
} from "./refresh";
import {
  TEMPLATES,
  applySettings,
  defaultConfig,
  deleteTenant,
  editableSettings,
  finalizeConfig,
  findTenantByCode,
  forgetCode,
  isValidId,
  listTenantIds,
  loadTenant,
  saveTenant,
  scopedKv,
  visitorDailyLimit,
  validateFullConfig,
  validateNewCustomer,
  type Tenant,
} from "./tenants";

export interface Env {
  KV: KVNamespace;
  ASSETS: Fetcher;
  /** Cloudflares inbyggda anropsbegränsning per IP-adress. */
  LIMITER?: RateLimit;
  /** Serverägarens gemensamma API-nyckel. Används för kunder som inte har lagt in en egen, om ägaren tillåter det. */
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  /** Serverägarens lösenord till adminpanelen. Används också för att skydda kundernas API-nycklar. */
  ADMIN_TOKEN?: string;
  /** Extra tillåtna webbplatser, kommaseparerade. Används vid lokal utveckling. */
  EXTRA_ORIGINS?: string;
  /** Nyckeln till mejltjänsten Resend. Utan den skickas inga mejl, men ärenden sparas ändå. */
  RESEND_API_KEY?: string;
  /** Avsändaren för mejl, till exempel "Chatten <chatt@sandside.se>". */
  MAIL_FROM?: string;
}

/** Mejl från servern, om både nyckel och avsändare är inställda. */
function mailSender(env: Env): MailSender | null {
  const from = validSender(env.MAIL_FROM);
  return env.RESEND_API_KEY && from ? createResendSender(env.RESEND_API_KEY, from) : null;
}

const REFRESH_INTERVAL_MINUTES = 2;
const CACHE_MS = 60_000;

function kvStore(kv: KVNamespace): KeyValue {
  return {
    get: (key) => kv.get(key),
    put: (key, value, options) => kv.put(key, value, options),
    delete: (key) => kv.delete(key),
    async list(prefix) {
      const result = await kv.list({ prefix });
      return result.keys.map((k) => k.name);
    },
  };
}

const fetchPage: FetchFn = createPageFetcher();

/** En kund tillsammans med dess del av lagringen. */
interface Customer {
  tenant: Tenant;
  config: CustomerConfig;
  kv: KeyValue;
}

// Kund, kunskap och sökindex hålls i minnet en minut, så att inte varje fråga behöver läsa från lagringen.
const cache = new Map<string, { tenant: Tenant | null; knowledge: Knowledge | null; search: SearchIndex | null; at: number }>();

/** Tömmer minnet, så att nästa fråga läser kund och kunskap på nytt. */
export function clearKnowledgeCache(): void {
  cache.clear();
}

/**
 * Besökarens adress för gränserna. En IPv6-anslutning får normalt ett helt block med adresser (/64),
 * så hela blocket räknas som en besökare. Annars kunde någon byta adress för varje fråga och gå
 * förbi gränserna, driva upp kostnaden eller stänga chatten för riktiga besökare.
 */
export function clientKey(request: Request): string {
  const ip = request.headers.get("CF-Connecting-IP") ?? "okänd";
  if (!ip.includes(":")) return ip;
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return full.slice(0, 4).map((part) => part.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

async function getCustomer(env: Env, id: string, fresh = false): Promise<(Customer & { knowledge: Knowledge | null; search: SearchIndex | null }) | null> {
  if (!isValidId(id)) return null;
  const root = kvStore(env.KV);
  const kv = scopedKv(root, id);
  let entry = cache.get(id);
  if (fresh || !entry || Date.now() - entry.at > CACHE_MS) {
    const tenant = await loadTenant(root, id);
    // Sökindexet läses bara för kunder som har smart sökning påslagen.
    const [knowledge, search] = tenant ? await Promise.all([loadKnowledge(kv), tenant.config.search?.on ? loadSearchIndex(kv) : null]) : [null, null];
    entry = { tenant, knowledge, search, at: Date.now() };
    // Bara kunder som finns sparas i minnet. Annars kunde påhittade kundnamn fylla minnet.
    if (tenant) cache.set(id, entry);
    else cache.delete(id);
  }
  if (!entry.tenant) return null;
  return { tenant: entry.tenant, config: entry.tenant.config, kv, knowledge: entry.knowledge, search: entry.search };
}

function isReady(knowledge: Knowledge | null, config: CustomerConfig): knowledge is Knowledge {
  return knowledge !== null && knowledge.sourceCount >= config.limits.minSources;
}

function allowedOrigins(request: Request, env: Env, config: CustomerConfig): Set<string> {
  const extra = (env.EXTRA_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  // Serverns egen adress är alltid tillåten, för demosidan och adminpanelens provchatt.
  return new Set([...config.allowedOrigins, new URL(request.url).origin, ...extra]);
}

function corsHeaders(request: Request, env: Env, config: CustomerConfig): Record<string, string> {
  const origin = request.headers.get("Origin");
  if (!origin || !allowedOrigins(request, env, config).has(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", ...init.headers },
  });
}

async function readJson(request: Request, maxChars: number): Promise<unknown | undefined> {
  try {
    const raw = await request.text();
    if (raw.length > maxChars) return undefined;
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

interface DayStats {
  messages: number;
  answered: number;
  replaced: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Vad svaren kostade i dollar, räknat på modellens pris. */
  costUsd: number;
  /** Hur många svar kostnaden gäller. Dagar från innan kostnaden räknades har 0. */
  costed: number;
  /** Tokens i dagens största enskilda fråga till AI:n. */
  promptTokensMax: number;
  /** Antal frågor per ämne, till exempel {"priser": 4}. Själva frågorna sparas aldrig. */
  topics: Record<string, number>;
  /** Hur många gånger varje förslagsknapp har använts, med kundens egen text som namn. */
  suggested: Record<string, number>;
  /** Svar där chatten sa att den inte hade svaret, totalt och per ämne. Själva frågorna sparas aldrig. */
  unknown: number;
  unknownTopics: Record<string, number>;
  /** Frågor per timme på dygnet i svensk tid, "0"–"23". */
  hours: Record<string, number>;
}

/**
 * Det besökarna gör i chattfönstret, per dag. Sparas under en egen nyckel, så att ett klick
 * och ett svar som räknas samtidigt inte skriver över varandra.
 */
interface EventStats {
  /** Tumme upp och tumme ner på svaren. */
  feedbackUp: number;
  feedbackDown: number;
  /** Klick på knapparna i chattfönstret, med knappens text som namn. */
  actions: Record<string, number>;
  /** Klick på länkar i chattens svar. */
  links: number;
  /** Hur många gånger kontaktformuläret öppnades och skickades, per sort ("call" eller "mail"). */
  leadOpened: Record<string, number>;
  leadSent: Record<string, number>;
}

function emptyEvents(): EventStats {
  return { feedbackUp: 0, feedbackDown: 0, actions: {}, links: 0, leadOpened: {}, leadSent: {} };
}

function emptyStats(): DayStats {
  return {
    messages: 0,
    answered: 0,
    replaced: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    costed: 0,
    promptTokensMax: 0,
    topics: {},
    suggested: {},
    unknown: 0,
    unknownTopics: {},
    hours: {},
  };
}

/** Timmen på dygnet i svensk tid, 0–23. */
function stockholmHour(now: Date): number {
  const hour = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm", hour: "2-digit", hourCycle: "h23" }).format(now);
  return Number(hour) % 24;
}

const isCountMap = (value: unknown): value is Record<string, number> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((n) => typeof n === "number");

async function readStats(kv: KeyValue, day: string): Promise<DayStats> {
  const raw = await kv.get(`stats:${day}`);
  if (!raw) return emptyStats();
  try {
    const saved = JSON.parse(raw) as Partial<DayStats>;
    const stats = { ...emptyStats(), ...saved };
    // Dagar från innan något räknades saknar det.
    if (!isCountMap(stats.topics)) stats.topics = {};
    if (!isCountMap(stats.suggested)) stats.suggested = {};
    if (!isCountMap(stats.hours)) stats.hours = {};
    if (!isCountMap(stats.unknownTopics)) stats.unknownTopics = {};
    for (const key of ["costUsd", "costed", "promptTokensMax", "unknown"] as const) if (typeof stats[key] !== "number" || !Number.isFinite(stats[key])) stats[key] = 0;
    return stats;
  } catch {
    return emptyStats();
  }
}

/** Det som räknas om en fråga: dess ämnen och, om den kom från en förslagsknapp, knappens text. */
interface QuestionFacts {
  topics: string[];
  suggestion: string | null;
}

/**
 * Läser, ändrar och sparar en räknare. Lagringen nekar fler än en skrivning per sekund till samma nyckel (429).
 * Då väntar servern, läser räknaren igen och lägger på sin ändring, så att ingen annan räkning skrivs över.
 */
async function updateCounts<T>(kv: KeyValue, key: string, read: () => Promise<T>, change: (value: T) => void, pauseMs = 1200): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const value = await read();
    change(value);
    try {
      await kv.put(key, JSON.stringify(value));
      return;
    } catch (error) {
      if (attempt >= 2 || !/429/.test(String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
}

async function addStats(
  kv: KeyValue,
  day: string,
  outcome: "answered" | "replaced" | "errors",
  usage?: Usage,
  question?: QuestionFacts,
  hour?: number,
  unknown?: boolean,
): Promise<void> {
  await updateCounts(kv, `stats:${day}`, () => readStats(kv, day), (stats) => {
    stats.messages += 1;
    stats[outcome] += 1;
    if (unknown) {
      stats.unknown += 1;
      for (const topic of question?.topics ?? []) stats.unknownTopics[topic] = (stats.unknownTopics[topic] ?? 0) + 1;
    }
    if (hour !== undefined) stats.hours[hour] = (stats.hours[hour] ?? 0) + 1;
    if (usage) {
      stats.inputTokens += usage.inputTokens;
      stats.outputTokens += usage.outputTokens;
      stats.cacheReadTokens += usage.cacheReadTokens;
      stats.cacheWriteTokens += usage.cacheWriteTokens;
      if (typeof usage.costUsd === "number") {
        stats.costUsd += usage.costUsd;
        stats.costed += 1;
      }
      stats.promptTokensMax = Math.max(stats.promptTokensMax, usage.promptTokens ?? 0);
    }
    if (question) {
      for (const topic of question.topics) stats.topics[topic] = (stats.topics[topic] ?? 0) + 1;
      if (question.suggestion) stats.suggested[question.suggestion] = (stats.suggested[question.suggestion] ?? 0) + 1;
    }
  });
}

/** Räknar in en kostnad som inte är ett svar, till exempel när AI:n skriver av en inskannad PDF-fil. */
async function addCost(kv: KeyValue, day: string, usage: Usage): Promise<void> {
  await updateCounts(kv, `stats:${day}`, () => readStats(kv, day), (stats) => {
    stats.inputTokens += usage.inputTokens;
    stats.outputTokens += usage.outputTokens;
    stats.cacheReadTokens += usage.cacheReadTokens;
    stats.cacheWriteTokens += usage.cacheWriteTokens;
    if (typeof usage.costUsd === "number") stats.costUsd += usage.costUsd;
  });
}

/**
 * Det som behövs för att läsa kundens webbplats. Med en API-nyckel kan inskannade PDF-filer skrivas av,
 * om kunden har slagit på det.
 */
async function refreshDeps(tenant: Tenant, kv: KeyValue, config: CustomerConfig, env: Env): Promise<RefreshDeps> {
  const deps: RefreshDeps = { kv, config, fetchFn: fetchPage };
  if (!config.linkedPdfs?.readScanned) return deps;
  const apiKey = await resolveApiKey(tenant, env);
  if (!apiKey) return deps;
  deps.readScanned = createPdfReader(apiKey.key);
  deps.onCost = (usage) => addCost(kv, stockholmDate(new Date()).iso, usage);
  return deps;
}

async function readEvents(kv: KeyValue, day: string): Promise<EventStats> {
  const raw = await kv.get(`handelser:${day}`);
  if (!raw) return emptyEvents();
  try {
    const saved = { ...emptyEvents(), ...(JSON.parse(raw) as Partial<EventStats>) };
    if (!isCountMap(saved.actions)) saved.actions = {};
    if (!isCountMap(saved.leadOpened)) saved.leadOpened = {};
    if (!isCountMap(saved.leadSent)) saved.leadSent = {};
    for (const key of ["feedbackUp", "feedbackDown", "links"] as const) if (typeof saved[key] !== "number") saved[key] = 0;
    return saved;
  } catch {
    return emptyEvents();
  }
}

/**
 * Datumet ett antal dagar före ett annat, som "ÅÅÅÅ-MM-DD". Räknas på kalendern, så att
 * omställningen till sommar- och vintertid aldrig hoppar över eller upprepar en dag.
 */
export function daysBefore(iso: string, days: number): string {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

/** Frågor per timme (0–23) och per veckodag (måndag först) under de dagar som skickas in. */
function timeOfUse(days: [string, DayStats][]): { hours: number[]; weekdays: number[] } {
  const hours = Array.from({ length: 24 }, () => 0);
  const weekdays = Array.from({ length: 7 }, () => 0);
  for (const [day, stats] of days) {
    for (const [hour, count] of Object.entries(stats.hours)) {
      const h = Number(hour);
      if (Number.isInteger(h) && h >= 0 && h < 24) hours[h]! += count;
    }
    // Datumet är svensk tid. Kl. 12 UTC samma dag ligger alltid på rätt veckodag.
    const weekday = (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
    weekdays[weekday]! += stats.messages;
  }
  return { hours, weekdays };
}

/** Summerar flera dagars antal och sorterar störst först. */
function topCounts(maps: Record<string, number>[]): [string, number][] {
  const total = new Map<string, number>();
  for (const map of maps) for (const [key, n] of Object.entries(map)) total.set(key, (total.get(key) ?? 0) + n);
  return [...total.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "sv"));
}

const VISITOR_TTL_SECONDS = 2 * 86_400;

/**
 * Nyckeln till en besökares räknare för dagen. IP-adressen sparas aldrig, bara ett fingeravtryck
 * av den tillsammans med ett slumpat salt som byts varje dag. Då går fingeravtrycket inte att räkna
 * tillbaka till IP-adressen, och samma besökare kan inte kännas igen från en dag till nästa.
 */
async function visitorKey(kv: KeyValue, day: string, ip: string, prefix = "besok"): Promise<string> {
  const saltKey = `besok-salt:${day}`;
  let salt = await kv.get(saltKey);
  if (!salt) {
    salt = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    await kv.put(saltKey, salt, { expirationTtl: VISITOR_TTL_SECONDS });
  }
  return `${prefix}:${day}:${(await sha256Hex(`${salt}|${ip}`)).slice(0, 32)}`;
}

/** Vilken API-nyckel som används för kunden: den egna i första hand, annars den gemensamma om ägaren tillåter det. */
async function resolveApiKey(tenant: Tenant, env: Env): Promise<{ key: string; source: "own" | "shared" } | null> {
  if (tenant.apiKey && env.ADMIN_TOKEN) {
    const key = await decryptSecret(tenant.apiKey.enc, env.ADMIN_TOKEN);
    if (key) return { key, source: "own" };
  }
  if (tenant.useSharedKey && env.ANTHROPIC_API_KEY) return { key: env.ANTHROPIC_API_KEY, source: "shared" };
  return null;
}

// ---------------------------------------------------------------------------
// Chattfönstret
// ---------------------------------------------------------------------------

/**
 * Namnet i raden "Drivs av …" i chattfönstret, för kunder som har den påslagen.
 * Exporteras inte: Cloudflare godtar bara funktioner och hanterare som export från den här filen.
 */
const POWERED_BY = "Sandside";

function handleStatus(request: Request, env: Env, customer: Customer & { knowledge: Knowledge | null }): Response {
  const { config, knowledge } = customer;
  return json(
    {
      on: knowledge ? knowledge.chatOn : true,
      ready: isReady(knowledge, config),
      name: config.name,
      greeting: withAiNotice(config.widget.greeting),
      suggestions: config.widget.suggestions,
      actions: config.widget.actions ?? [],
      position: config.widget.position ?? null,
      launcherOutline: config.widget.launcherOutline === true,
      assistantName: config.widget.assistantName ?? "",
      // En bild på chattservern blir en hel adress, eftersom chattfönstret visas på kundens webbplats.
      avatarUrl: config.widget.avatarUrl ? new URL(config.widget.avatarUrl, request.url).toString() : "",
      disclaimer: config.widget.disclaimer,
      // Raden "Drivs av …" i chattfönstret. Namnet sätts här, så att ingen kund kan ändra det.
      poweredBy: config.widget.poweredBy === true ? POWERED_BY : "",
      privacyUrl: config.privacyUrl,
      // Kontaktformuläret. Bara ämnenas namn skickas, aldrig adresserna som ärendena mejlas till.
      leads: config.leads?.on ? { topics: config.leads.topics.map((t) => t.label) } : null,
      colors: config.widget.colors,
      maxMessageChars: config.limits.maxMessageChars,
      maxHistory: config.limits.maxHistory,
    },
    { headers: { ...corsHeaders(request, env, config), "Cache-Control": "public, max-age=60" } },
  );
}

async function handleChat(request: Request, env: Env, ctx: ExecutionContext, customer: Customer & { knowledge: Knowledge | null; search: SearchIndex | null }): Promise<Response> {
  const { tenant, config, kv, knowledge, search } = customer;
  const cors = corsHeaders(request, env, config);
  const r = replies(config);
  const notice = (reply: string, status = 200) => json({ reply, kind: "notice" }, { status, headers: cors });

  // Webbläsare skickar alltid Origin vid POST. Andra webbplatser får inte använda chatten.
  const origin = request.headers.get("Origin");
  if (origin && !allowedOrigins(request, env, config).has(origin)) return json({ error: "Otillåten webbplats." }, { status: 403 });

  const ip = clientKey(request);
  if (env.LIMITER) {
    const { success } = await env.LIMITER.limit({ key: `${tenant.id}:${ip}` });
    if (!success) return notice(r.busy, 429);
  }

  const body = await readJson(request, 60_000);
  if (body === undefined) return json({ error: "Ogiltig förfrågan." }, { status: 400, headers: cors });
  const messages = validateMessages((body as { messages?: unknown } | null)?.messages, config);
  if (typeof messages === "string") return json({ error: messages }, { status: 400, headers: cors });

  if (knowledge && !knowledge.chatOn) return notice(r.off);
  if (!isReady(knowledge, config)) return notice(r.notReady);
  const apiKey = await resolveApiKey(tenant, env);
  if (!apiKey) {
    console.error(JSON.stringify({ event: "chat_error", kund: tenant.id, message: "API-nyckel saknas" }));
    return notice(r.error, 503);
  }

  const now = new Date();
  const day = stockholmDate(now).iso;
  const stats = await readStats(kv, day);
  if (stats.messages >= config.limits.dailyMessages) return notice(r.dailyLimit, 429);

  // Gräns per besökare och dag. Räknaren raderas av sig själv efter två dygn.
  const visitorLimit = visitorDailyLimit(config);
  let visitorCounter: { key: string; count: number } | null = null;
  if (visitorLimit > 0) {
    const key = await visitorKey(kv, day, ip);
    const count = Number(await kv.get(key)) || 0;
    if (count >= visitorLimit) return notice(r.visitorLimit, 429);
    visitorCounter = { key, count };
  }

  // Bara ämnet räknas. Frågans text följer inte med till statistiken.
  const lastQuestion = messages.at(-1)!.content;
  const question: QuestionFacts = { topics: topicsOf(lastQuestion), suggestion: matchSuggestion(lastQuestion, config.widget.suggestions) };

  if (visitorCounter) ctx.waitUntil(kv.put(visitorCounter.key, String(visitorCounter.count + 1), { expirationTtl: VISITOR_TTL_SECONDS }));

  const started = Date.now();
  let result: ChatResult;
  try {
    const model = createClaudeClient(apiKey.key, modelFor(config, env.ANTHROPIC_MODEL));
    result = await answer(messages, { model, knowledge, config, now, search });
  } catch (error) {
    // Besökarens text loggas aldrig, bara vad som gick fel.
    console.error(JSON.stringify({ event: "chat_error", kund: tenant.id, message: error instanceof Error ? error.message : String(error) }));
    ctx.waitUntil(addStats(kv, day, "errors", undefined, question, stockholmHour(now)));
    return notice(r.error, 502);
  }

  // Bara vilken sorts uppgift faktakontrollen stoppade loggas, aldrig själva numret eller adressen.
  // Det kan vara besökarens egen, och biträdesavtalet lovar att samtalens innehåll inte loggas.
  console.log(
    JSON.stringify({ event: "chat", kund: tenant.id, key: apiKey.source, guard: result.guard ?? null, ms: Date.now() - started, usage: result.usage ?? null, search: result.search ?? null }),
  );
  ctx.waitUntil(addStats(kv, day, result.guard ? "replaced" : "answered", result.usage, question, stockholmHour(now), result.unknown));
  return json({ reply: result.reply, kind: result.guard ? "notice" : "answer", ...(result.contact ? { contact: true } : {}) }, { headers: cors });
}

/** Högst så många ärenden per besökare och dag, och per kund och dag. Skyddar mot skräp och missbruk. */
const LEADS_PER_VISITOR = 5;
const LEADS_PER_DAY = 60;

async function handleLead(request: Request, env: Env, customer: Customer): Promise<Response> {
  const { tenant, config, kv } = customer;
  const cors = corsHeaders(request, env, config);
  const fail = (error: string, status = 400) => json({ error }, { status, headers: cors });
  // Ärenden tas bara emot från kundens egna sidor.
  const origin = request.headers.get("Origin");
  if (!origin || !allowedOrigins(request, env, config).has(origin)) return json({ error: "Otillåten webbplats." }, { status: 403 });
  if (!config.leads?.on) return fail("Kontaktformuläret är inte påslaget.", 404);

  const ip = clientKey(request);
  if (env.LIMITER) {
    const { success } = await env.LIMITER.limit({ key: `lead:${tenant.id}:${ip}` });
    if (!success) return fail("Vänta en liten stund och försök igen.", 429);
  }
  const input = validateLead(await readJson(request, 60_000), config);
  if (typeof input === "string") return fail(input);

  const now = new Date();
  const day = stockholmDate(now).iso;
  const contact = `Ring ${config.phone} eller mejla ${config.email}.`;
  const visitor = await visitorKey(kv, day, ip, "arende-besok");
  const sentByVisitor = Number(await kv.get(visitor)) || 0;
  const dayKey = `arenden-antal:${day}`;
  const sentToday = Number(await kv.get(dayKey)) || 0;
  if (sentByVisitor >= LEADS_PER_VISITOR || sentToday >= LEADS_PER_DAY) return fail(`Formuläret tar inte emot fler meddelanden i dag. ${contact}`, 429);

  const lead: Lead = {
    id: crypto.randomUUID().slice(0, 12),
    type: input.type,
    name: input.name,
    phone: input.phone,
    email: input.email,
    company: input.company,
    topic: input.topic,
    message: input.message,
    page: input.page,
    transcript: input.transcript,
    createdAt: now.toISOString(),
    to: recipientFor(config.leads, input.topic),
    mail: "ej-installt",
    confirmation: "ingen",
  };
  // Det dolda fältet fylls bara i av robotar. De får samma svar som alla andra, men inget sparas eller skickas.
  if (input.bot) return json({ ok: true, reply: thanksText(lead, config) }, { headers: cors });

  const send = mailSender(env);
  if (send && lead.to) {
    try {
      const message = leadEmail(lead, config, `${new URL(request.url).origin}/admin`);
      await send({ to: lead.to, subject: message.subject, text: message.text, replyTo: lead.email || undefined });
      lead.mail = "skickat";
    } catch (error) {
      lead.mail = "fel";
      console.error(JSON.stringify({ event: "lead_mail_error", kund: tenant.id, message: error instanceof Error ? error.message : String(error) }));
    }
  }
  if (send && lead.type === "mail" && lead.email) {
    try {
      const message = confirmationEmail(lead, config);
      await send({ to: lead.email, subject: message.subject, text: message.text, replyTo: config.email || undefined });
      lead.confirmation = "skickat";
    } catch (error) {
      lead.confirmation = "fel";
      console.error(JSON.stringify({ event: "lead_confirmation_error", kund: tenant.id, message: error instanceof Error ? error.message : String(error) }));
    }
  }
  await saveLead(kv, lead);
  await kv.put(visitor, String(sentByVisitor + 1), { expirationTtl: VISITOR_TTL_SECONDS });
  await kv.put(dayKey, String(sentToday + 1), { expirationTtl: VISITOR_TTL_SECONDS });
  await addEvent(kv, day, { type: "leadsent", kind: lead.type });
  // Namn, nummer och adress loggas aldrig. Bara att ett ärende kom in och hur mejlet gick.
  console.log(JSON.stringify({ event: "lead", kund: tenant.id, type: lead.type, mail: lead.mail, confirmation: lead.confirmation }));
  return json({ ok: true, reply: thanksText(lead, config) }, { headers: cors });
}

/** Något besökaren gjorde i chattfönstret, utan innehåll: ett betyg, ett knapptryck, ett länkklick eller att kontaktformuläret öppnades. */
type WidgetEvent =
  | { type: "feedback"; value: "up" | "down" }
  | { type: "action"; label: string }
  | { type: "link" }
  | { type: "leadopen"; kind: "call" | "mail" }
  /** Räknas av servern när ett ärende har tagits emot. Kan inte skickas från chattfönstret. */
  | { type: "leadsent"; kind: "call" | "mail" };

function parseEvent(body: unknown, config: CustomerConfig): WidgetEvent | null {
  const data = (body ?? {}) as Record<string, unknown>;
  if (data.type === "feedback" && (data.value === "up" || data.value === "down")) return { type: "feedback", value: data.value };
  if (data.type === "link") return { type: "link" };
  if (data.type === "leadopen" && config.leads?.on && (data.kind === "call" || data.kind === "mail")) return { type: "leadopen", kind: data.kind };
  // Bara knappar som kunden faktiskt har räknas, så att statistiken inte går att fylla med påhittade namn.
  if (data.type === "action" && typeof data.label === "string" && (config.widget.actions ?? []).some((a) => a.label === data.label)) {
    return { type: "action", label: data.label };
  }
  return null;
}

async function addEvent(kv: KeyValue, day: string, event: WidgetEvent): Promise<void> {
  await updateCounts(kv, `handelser:${day}`, () => readEvents(kv, day), (stats) => {
    if (event.type === "feedback") stats[event.value === "up" ? "feedbackUp" : "feedbackDown"] += 1;
    else if (event.type === "action") stats.actions[event.label] = (stats.actions[event.label] ?? 0) + 1;
    else if (event.type === "leadopen") stats.leadOpened[event.kind] = (stats.leadOpened[event.kind] ?? 0) + 1;
    else if (event.type === "leadsent") stats.leadSent[event.kind] = (stats.leadSent[event.kind] ?? 0) + 1;
    else stats.links += 1;
  });
}

async function handleEvent(request: Request, env: Env, ctx: ExecutionContext, customer: Customer): Promise<Response> {
  const { tenant, config, kv } = customer;
  const cors = corsHeaders(request, env, config);
  // Händelser räknas bara från kundens egna sidor, så att ingen annan kan fylla statistiken.
  const origin = request.headers.get("Origin");
  if (!origin || !allowedOrigins(request, env, config).has(origin)) return json({ error: "Otillåten webbplats." }, { status: 403 });
  const ip = clientKey(request);
  if (env.LIMITER) {
    const { success } = await env.LIMITER.limit({ key: `ev:${tenant.id}:${ip}` });
    if (!success) return new Response(null, { status: 429, headers: cors });
  }
  const event = parseEvent(await readJson(request, 1_000), config);
  if (!event) return json({ error: "Okänd händelse." }, { status: 400, headers: cors });
  ctx.waitUntil(addEvent(kv, stockholmDate(new Date()).iso, event));
  return new Response(null, { status: 204, headers: cors });
}

// ---------------------------------------------------------------------------
// Adminpanelen
// ---------------------------------------------------------------------------

const mark = (codeHash: string) => codeHash.slice(0, 12);

async function authenticate(request: Request, env: Env): Promise<Session | null> {
  const secret = env.ADMIN_TOKEN;
  if (!secret) return null; // utan ADMIN_TOKEN är adminpanelen helt avstängd

  // Skript (till exempel npm run uppdatera) skickar lösenordet direkt.
  const bearer = request.headers.get("Authorization");
  if (bearer?.startsWith("Bearer ")) {
    return safeEqual(await sha256Hex(bearer.slice(7)), await sha256Hex(secret)) ? { role: "owner", tenant: "", mark: "", expires: Infinity } : null;
  }

  const token = readCookie(request.headers.get("Cookie"), COOKIE_NAME);
  if (!token) return null;
  const session = await readSession(token, secret, Date.now());
  if (!session) return null;
  if (session.role === "customer") {
    // Har koden bytts sedan inloggningen gäller den inte längre.
    const tenant = await loadTenant(kvStore(env.KV), session.tenant);
    if (!tenant || mark(tenant.codeHash) !== session.mark) return null;
  }
  return session;
}

async function startSession(request: Request, secret: string, session: Omit<Session, "expires">): Promise<string> {
  const token = await signSession({ ...session, expires: Date.now() + SESSION_HOURS * 3_600_000 }, secret);
  return sessionCookie(token, new URL(request.url).protocol === "https:", SESSION_HOURS * 3600);
}

async function handleLogin(request: Request, env: Env): Promise<Response> {
  const secret = env.ADMIN_TOKEN;
  if (!secret) return json({ error: "Adminpanelen är inte påslagen på den här servern." }, { status: 401 });

  if (env.LIMITER) {
    const { success } = await env.LIMITER.limit({ key: `login:${clientKey(request)}` });
    if (!success) return json({ error: "För många försök. Vänta en minut och försök igen." }, { status: 429 });
  }
  const body = (await readJson(request, 2_000)) as { kund?: unknown; kod?: unknown } | undefined;
  const code = typeof body?.kod === "string" ? body.kod.trim() : "";
  const tenantId = typeof body?.kund === "string" ? body.kund.trim().toLowerCase() : "";
  const fail = json({ error: "Fel kod. Kontrollera att du har skrivit rätt." }, { status: 401 });
  if (!code || code.length > 200) return fail;

  if (safeEqual(await sha256Hex(code), await sha256Hex(secret))) {
    return json({ role: "owner", kund: "" }, { headers: { "Set-Cookie": await startSession(request, secret, { role: "owner", tenant: "", mark: "" }) } });
  }
  // Koden räcker: servern letar själv upp kunden. Gamla länkar skickar också kund-id, och då måste det stämma.
  const codeHash = await hashCode(code);
  const tenant = await findTenantByCode(kvStore(env.KV), codeHash);
  if (!tenant || !safeEqual(codeHash, tenant.codeHash) || (tenantId && tenantId !== tenant.id)) return fail;
  return json(
    { role: "customer", kund: tenant.id },
    { headers: { "Set-Cookie": await startSession(request, secret, { role: "customer", tenant: tenant.id, mark: mark(tenant.codeHash) }) } },
  );
}

type KeyCheck = "ok" | "invalid" | "unknown";

/** Frågar Anthropic om nyckeln gäller. Anropet listar bara modeller och kostar ingenting. */
async function checkApiKey(key: string): Promise<KeyCheck> {
  try {
    const response = await fetch("https://api.anthropic.com/v1/models?limit=1", {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return "ok";
    return response.status === 401 || response.status === 403 ? "invalid" : "unknown";
  } catch {
    return "unknown";
  }
}

function tenantSummary(tenant: Tenant) {
  return {
    id: tenant.id,
    name: tenant.config.name,
    siteUrl: tenant.config.siteUrl,
    createdAt: tenant.createdAt,
    hasOwnKey: Boolean(tenant.apiKey),
    useSharedKey: tenant.useSharedKey,
  };
}

/**
 * Vad chatten har kostat de senaste fyra veckorna och hur stora frågorna till AI:n är.
 * Bara för serverägaren, som betalar när kunden använder den gemensamma nyckeln.
 */
function costSummary(month: [string, DayStats][], knowledgeChars: number) {
  const costed = month.filter(([, d]) => d.costed > 0);
  // Dagarna ligger med den senaste först. Den tidigaste dagen med räknad kostnad står sist.
  const since = costed.length ? costed[costed.length - 1]![0] : null;
  const uncountedBefore = since !== null && month.some(([day, d]) => day < since && d.messages > 0);
  return {
    usd: month.reduce((sum, [, d]) => sum + d.costUsd, 0),
    answers: month.reduce((sum, [, d]) => sum + d.costed, 0),
    since: uncountedBefore ? since : null,
    promptTokensMax: Math.max(0, ...month.slice(0, 7).map(([, d]) => d.promptTokensMax)),
    // Ungefär tre tecken per token på svenska. Används innan någon har frågat något.
    knowledgeTokensEstimate: Math.round(knowledgeChars / 3),
  };
}

async function adminStatus(env: Env, customer: Customer, isOwner: boolean): Promise<Response> {
  const { tenant, config, kv } = customer;
  const knowledge = await loadKnowledge(kv);
  const sources = await listSources(kv, config);
  const loaded = await Promise.all(sources.map((s) => loadSource(kv, s.id)));
  const today = new Date();
  const days: Record<string, DayStats> = {};
  // Tider på dygnet och veckodagar räknas över fyra veckor. Allt annat över en vecka.
  const month: [string, DayStats][] = [];
  const week: EventStats[] = [];
  const todayIso = stockholmDate(today).iso;
  for (let i = 0; i < 28; i++) {
    const day = daysBefore(todayIso, i);
    const stats = await readStats(kv, day);
    month.push([day, stats]);
    if (i < 7) {
      days[day] = stats;
      week.push(await readEvents(kv, day));
    }
  }
  const panel = await loadPanel(kv);
  const active = await resolveApiKey(tenant, env);
  const index = config.search?.on ? await loadSearchIndex(kv) : null;
  const leadWeek = (key: "leadOpened" | "leadSent") => ({ call: week.reduce((sum, d) => sum + (d[key].call ?? 0), 0), mail: week.reduce((sum, d) => sum + (d[key].mail ?? 0), 0) });
  return json({
    kund: tenant.id,
    siteUrl: config.siteUrl,
    chatOn: knowledge ? knowledge.chatOn : panel.on,
    ready: isReady(knowledge, config),
    model: modelFor(config, env.ANTHROPIC_MODEL),
    hasApiKey: active !== null,
    apiKey: {
      own: Boolean(tenant.apiKey),
      hint: tenant.apiKey?.hint ?? null,
      savedAt: tenant.apiKey?.savedAt ?? null,
      /** Den egna nyckeln ligger inne men går inte att låsa upp (serverns hemlighet har bytts). */
      broken: Boolean(tenant.apiKey) && active?.source !== "own",
      shared: active?.source === "shared",
    },
    settings: editableSettings(config),
    panel,
    limits: config.limits,
    knowledge: knowledge ? { builtAt: knowledge.builtAt, sourceCount: knowledge.sourceCount, characters: knowledge.doc.length } : null,
    // Smart sökning: hur stort indexet är och hur mycket som skickas med varje fråga.
    search: config.search?.on
      ? { on: true, ready: index !== null, chunks: index?.chunks.length ?? 0, fixedChars: index?.fixed.length ?? 0, contextChars: config.search.contextChars ?? DEFAULT_CONTEXT_CHARS }
      : { on: false },
    leads: { mailReady: mailSender(env) !== null, opened: leadWeek("leadOpened"), sent: leadWeek("leadSent") },
    pages: await getPageUrls(kv),
    sources: sources.map((s, i) => ({
      id: s.id,
      title: loaded[i]?.title ?? s.title,
      url: loaded[i]?.url ?? s.publicUrl ?? s.url,
      characters: loaded[i]?.text.length ?? 0,
      changedAt: loaded[i]?.changedAt ?? null,
    })),
    rotation: await rotationIds(kv, config),
    skipped: await loadSkipped(kv),
    failures: await listFailures(kv),
    // Kostnaden per dag visas bara för serverägaren, som betalar med den gemensamma nyckeln.
    stats: isOwner ? days : Object.fromEntries(Object.entries(days).map(([day, { costUsd: _c, costed: _n, promptTokensMax: _t, ...rest }]) => [day, rest])),
    // Senaste sju dagarna, störst först.
    topTopics: topCounts(Object.values(days).map((d) => d.topics)).map(([id, count]) => ({ label: topicLabel(id), count })),
    topSuggestions: topCounts(Object.values(days).map((d) => d.suggested)).map(([text, count]) => ({ text, count })),
    unknown: {
      total: Object.values(days).reduce((sum, d) => sum + d.unknown, 0),
      topics: topCounts(Object.values(days).map((d) => d.unknownTopics)).map(([id, count]) => ({ label: topicLabel(id), count })),
    },
    feedback: { up: week.reduce((sum, d) => sum + d.feedbackUp, 0), down: week.reduce((sum, d) => sum + d.feedbackDown, 0) },
    // Alla knappar som finns visas, även de som ingen har klickat på än.
    actionClicks: (config.widget.actions ?? []).map((a) => ({ label: a.label, count: week.reduce((sum, d) => sum + (d.actions[a.label] ?? 0), 0) })),
    linkClicks: week.reduce((sum, d) => sum + d.links, 0),
    timeOfUse: timeOfUse(month),
    cost: isOwner ? costSummary(month, knowledge?.doc.length ?? 0) : undefined,
  });
}

/** Så många frågetester en kund får starta per dag. Varje test kostar pengar på kundens API-nyckel. */
const TESTS_PER_DAY = 3;
/** Högsta antal sparade svar från frågetestet. Svaren följer med i varje fråga till AI:n. */
const MAX_ANSWERS = 200;
const MAX_ANSWER_CHARS = 1_500;

/** Kontrollerar svaren från formuläret: `svar` är ifyllda frågor, `hoppa` är frågor som kunden väljer bort. */
function validateTestAnswers(input: unknown, test: TestState): { answers: { id: string; text: string }[]; skip: string[] } | string {
  const data = (input ?? {}) as Record<string, unknown>;
  const ids = new Set(test.form.map((f) => f.id));
  const answers: { id: string; text: string }[] = [];
  const skip: string[] = [];
  const svar = data.svar ?? [];
  const hoppa = data.hoppa ?? [];
  if (!Array.isArray(svar) || !Array.isArray(hoppa) || svar.length + hoppa.length > MAX_FORM_QUESTIONS * 2) return "Ogiltig förfrågan.";
  for (const item of svar) {
    const { id, text } = (item ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || !ids.has(id) || typeof text !== "string") return "Ogiltig förfrågan.";
    if (text.trim().length > MAX_ANSWER_CHARS) return `Ett svar får vara högst ${MAX_ANSWER_CHARS} tecken.`;
    if (text.trim()) answers.push({ id, text: text.trim() });
  }
  for (const id of hoppa) {
    if (typeof id !== "string" || !ids.has(id)) return "Ogiltig förfrågan.";
    skip.push(id);
  }
  return { answers, skip };
}

function validatePanel(input: unknown, current: ChatInfo): ChatInfo | string {
  const data = (input ?? {}) as Record<string, unknown>;
  const next: ChatInfo = { ...current };
  if (data.on !== undefined) {
    if (typeof data.on !== "boolean") return "Av/på ska vara sant eller falskt.";
    next.on = data.on;
  }
  if (data.extra !== undefined) {
    if (typeof data.extra !== "string" || data.extra.length > 8_000) return "Den extra informationen får vara högst 8 000 tecken.";
    next.extra = data.extra.trim();
  }
  if (data.skipPaths !== undefined) {
    if (!Array.isArray(data.skipPaths) || data.skipPaths.length > 100 || data.skipPaths.some((p) => typeof p !== "string" || p.length > 300)) {
      return "Listan över sidor som inte ska läsas är för lång.";
    }
    next.skipPaths = [...new Set((data.skipPaths as string[]).map((p) => p.trim()).filter(Boolean).map(normalizePath))];
  }
  return next;
}

async function handleAdmin(request: Request, env: Env, path: string): Promise<Response> {
  const method = request.method;
  const url = new URL(request.url);

  // Ändringar får bara komma från adminpanelen själv, inte från en annan webbplats.
  const origin = request.headers.get("Origin");
  if (method !== "GET" && origin && origin !== url.origin) return json({ error: "Otillåten webbplats." }, { status: 403 });

  if (path === "/api/admin/login" && method === "POST") return handleLogin(request, env);
  if (path === "/api/admin/logout" && method === "POST") {
    return json({ ok: true }, { headers: { "Set-Cookie": sessionCookie("", url.protocol === "https:", 0) } });
  }

  const session = await authenticate(request, env);
  if (!session) return json({ error: "Inte inloggad." }, { status: 401 });
  const secret = env.ADMIN_TOKEN!;
  const root = kvStore(env.KV);
  const isOwner = session.role === "owner";

  if (path === "/api/admin/me" && method === "GET") {
    if (!isOwner) return json({ role: "customer", kund: session.tenant });
    const tenants = (await Promise.all((await listTenantIds(root)).map((id) => loadTenant(root, id)))).filter((t): t is Tenant => t !== null);
    return json({
      role: "owner",
      kund: "",
      kunder: tenants.map(tenantSummary),
      mallar: Object.entries(TEMPLATES).map(([id, t]) => ({ id, title: t.title })),
      sharedKeyExists: Boolean(env.ANTHROPIC_API_KEY),
      modeller: Object.entries(MODELS).map(([id, m]) => ({ id, label: m.label })),
      serverModel: serverModel(env.ANTHROPIC_MODEL),
    });
  }

  if (path === "/api/admin/kunder" && method === "POST") {
    if (!isOwner) return json({ error: "Bara serverägaren kan lägga till kunder." }, { status: 403 });
    const body = (await readJson(request, 5_000)) as Record<string, unknown> | undefined;
    if (!body) return json({ error: "Ogiltig förfrågan." }, { status: 400 });
    const template = typeof body.mall === "string" && body.mall ? TEMPLATES[body.mall] : undefined;
    let config: CustomerConfig;
    if (template) {
      if (!isValidId(body.id)) return json({ error: "Kund-id ska vara 2–31 tecken: små bokstäver (a–z), siffror och bindestreck." }, { status: 400 });
      config = finalizeConfig({ ...template.config, id: body.id });
    } else {
      const input = validateNewCustomer(body);
      if (typeof input === "string") return json({ error: input }, { status: 400 });
      config = defaultConfig(input);
    }
    if (await loadTenant(root, config.id)) return json({ error: "Det finns redan en kund med det id:t." }, { status: 409 });
    const code = generateCode();
    const tenant: Tenant = { id: config.id, config, createdAt: new Date().toISOString(), codeHash: await hashCode(code), useSharedKey: true };
    await saveTenant(root, tenant);
    cache.delete(tenant.id);
    // Koden visas bara den här gången. Servern sparar inte själva koden.
    return json({ kund: tenantSummary(tenant), code });
  }

  // Allt nedanför gäller en bestämd kund: kundens egen, eller den som ägaren har valt.
  const tenantId = isOwner ? (url.searchParams.get("kund") ?? "") : session.tenant;
  const loaded = await getCustomer(env, tenantId, true);
  if (!loaded) return json({ error: "Kunden finns inte." }, { status: 404 });
  const customer: Customer = loaded;
  const { tenant, config, kv } = customer;
  const deps = await refreshDeps(tenant, kv, config, env);
  const saveConfig = async (next: CustomerConfig) => {
    await saveTenant(root, { ...tenant, config: next });
    await rebuild({ kv, config: next });
    cache.delete(tenant.id);
  };

  if (path === "/api/admin/status" && method === "GET") return adminStatus(env, customer, isOwner);

  if (path === "/api/admin/knowledge" && method === "GET") {
    const knowledge = await loadKnowledge(kv);
    return new Response(knowledge?.doc ?? "", { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  }

  if (path === "/api/admin/fragetest" && method === "GET") {
    const test = await loadTest(kv);
    // Det tekniska felet stannar på servern.
    if (test) delete test.errorDetail;
    return json({ test, answers: await loadAnswers(kv), size: TEST_SIZE, perDay: TESTS_PER_DAY });
  }

  if (path === "/api/admin/fragetest/start" && method === "POST") {
    if (!isReady(await loadKnowledge(kv), config)) return json({ error: "Chatten har inte läst in hemsidan än. Tryck på Uppdatera nu först." }, { status: 409 });
    if (!(await resolveApiKey(tenant, env))) return json({ error: "Chatten har ingen API-nyckel. Lägg in en först." }, { status: 409 });
    // Utan innehåll hittar AI:n på frågorna. Med { fragor, kalla } ställs frågorna från ett frågeformulär.
    // Med { domare } skriver och bedömer en annan modell än chattens egen, till exempel Sonnet när chatten kör Haiku.
    // Med { perSteg } ställs och bedöms fler frågor per steg, vilket gör testet billigare med en dyr domare.
    const body = (await readJson(request, 500_000)) as { fragor?: unknown; kalla?: unknown; domare?: unknown; perSteg?: unknown } | undefined;
    const own = body?.fragor === undefined ? undefined : validateOwnQuestions(body.fragor);
    if (typeof own === "string") return json({ error: own }, { status: 400 });
    if (body?.domare !== undefined && !isSupportedModel(body.domare)) return json({ error: "Den modellen går inte att välja som domare." }, { status: 400 });
    const perStep = body?.perSteg;
    if (perStep !== undefined && !(Number.isInteger(perStep) && (perStep as number) >= 1 && (perStep as number) <= MAX_ANSWER_BATCH))
      return json({ error: `perSteg ska vara ett heltal mellan 1 och ${MAX_ANSWER_BATCH}.` }, { status: 400 });
    const counterKey = `fragetest-start:${stockholmDate(new Date()).iso}`;
    const started = Number(await kv.get(counterKey)) || 0;
    if (started >= TESTS_PER_DAY) return json({ error: `Du kan starta högst ${TESTS_PER_DAY} frågetester per dag. Försök igen i morgon.` }, { status: 429 });
    await kv.put(counterKey, String(started + 1), { expirationTtl: 2 * 86_400 });
    const source = typeof body?.kalla === "string" && body.kalla.trim() ? body.kalla.trim().slice(0, 100) : "frågeformulär";
    const test = own ? newTestFromQuestions(new Date(), own, source) : newTest(new Date());
    if (isSupportedModel(body?.domare)) test.judge = body.domare;
    if (typeof perStep === "number") test.answerBatch = perStep;
    await saveTest(kv, test);
    return json({ test });
  }

  if (path === "/api/admin/fragetest/steg" && method === "POST") {
    const test = await loadTest(kv);
    if (!test) return json({ error: "Inget frågetest är startat." }, { status: 404 });
    if (test.phase === "done") return json({ test });
    const knowledge = await loadKnowledge(kv);
    if (!isReady(knowledge, config)) return json({ error: "Chatten har inte läst in hemsidan än. Tryck på Uppdatera nu först." }, { status: 409 });
    const apiKey = await resolveApiKey(tenant, env);
    if (!apiKey) return json({ error: "Chatten har ingen API-nyckel. Lägg in en först." }, { status: 409 });
    // Ett steg kan ta längre tid än en vanlig chattfråga, eftersom AI:n skriver många frågor på en gång.
    const chatModelId = modelFor(config, env.ANTHROPIC_MODEL);
    const model = createClaudeClient(apiKey.key, chatModelId, { timeoutMs: 90_000 });
    // Testets domare kan vara en annan modell än chattens. Chatten svarar alltid med sin egen.
    const judge = test.judge && isSupportedModel(test.judge) && test.judge !== chatModelId ? createClaudeClient(apiKey.key, test.judge, { timeoutMs: 90_000 }) : model;
    // Med smart sökning ställs frågorna till den riktiga chatten, som söker precis som för en besökare.
    // De räknas inte i statistiken och inte mot gränsen för frågor per dag.
    const index = config.search?.on ? await loadSearchIndex(kv) : null;
    const chat = index
      ? async (question: string) => {
          const result = await answer([{ role: "user", content: question }], { model, knowledge, config, search: index });
          return { reply: result.reply, guard: result.guard, usage: result.usage };
        }
      : undefined;
    const next = await runStep(test, { model: judge, knowledge: buildKnowledgeBlock(knowledge.doc), config, chat });
    await saveTest(kv, next);
    console.log(JSON.stringify({ event: "fragetest", kund: tenant.id, key: apiKey.source, phase: next.phase, steps: next.steps, error: next.errorDetail ?? null }));
    const { errorDetail: _hidden, ...visible } = next;
    return json({ test: visible });
  }

  if (path === "/api/admin/fragetest/svar" && method === "POST") {
    const test = await loadTest(kv);
    if (!test || test.phase !== "done") return json({ error: "Det finns inget färdigt frågetest." }, { status: 404 });
    const input = validateTestAnswers(await readJson(request, 100_000), test);
    if (typeof input === "string") return json({ error: input }, { status: 400 });
    const saved = await loadAnswers(kv);
    const now = new Date().toISOString();
    for (const { id, text } of input.answers) {
      const question = test.form.find((f) => f.id === id)!;
      const existing = question.answerId ? saved.find((a) => a.id === question.answerId) : undefined;
      if (existing) {
        existing.answer = text;
        existing.savedAt = now;
      } else {
        const answerId = crypto.randomUUID().slice(0, 8);
        saved.push({ id: answerId, question: question.text, answer: text, savedAt: now });
        question.answerId = answerId;
      }
      question.state = "answered";
    }
    for (const id of input.skip) {
      const question = test.form.find((f) => f.id === id)!;
      if (question.state === "open") question.state = "skipped";
    }
    if (saved.length > MAX_ANSWERS) return json({ error: `Chatten kan ha högst ${MAX_ANSWERS} sparade svar. Ta bort några gamla först.` }, { status: 400 });
    await saveAnswers(kv, saved);
    await saveTest(kv, test);
    await rebuild({ kv, config });
    cache.delete(tenant.id);
    return json({ ok: true, saved: input.answers.length });
  }

  if (path === "/api/admin/svar" && method === "DELETE") {
    const id = url.searchParams.get("id") ?? "";
    const saved = await loadAnswers(kv);
    const next = saved.filter((a) => a.id !== id);
    if (next.length === saved.length) return json({ error: "Svaret finns inte." }, { status: 404 });
    await saveAnswers(kv, next);
    // Frågan blir öppen i formuläret igen, så att den kan besvaras på nytt.
    const test = await loadTest(kv);
    const question = test?.form.find((f) => f.answerId === id);
    if (test && question) {
      question.state = "open";
      delete question.answerId;
      await saveTest(kv, test);
    }
    await rebuild({ kv, config });
    cache.delete(tenant.id);
    return json({ ok: true });
  }

  if (path === "/api/admin/arenden" && method === "GET") {
    return json({ leads: await listLeads(kv) });
  }

  if (path === "/api/admin/arenden" && method === "DELETE") {
    if (!(await deleteLead(kv, url.searchParams.get("id") ?? ""))) return json({ error: "Ärendet finns inte." }, { status: 404 });
    return json({ ok: true });
  }

  if (path === "/api/admin/testmejl" && method === "POST") {
    // Skickar ett provmejl till formulärets adress, så att kunden ser att ärenden kommer fram.
    const send = mailSender(env);
    if (!send) return json({ error: "Servern kan inte skicka mejl än. Serverägaren behöver lägga in RESEND_API_KEY och MAIL_FROM." }, { status: 409 });
    const to = config.leads?.to;
    if (!to) return json({ error: "Skriv formulärets e-postadress och spara först." }, { status: 409 });
    const counterKey = `testmejl:${stockholmDate(new Date()).iso}`;
    const sent = Number(await kv.get(counterKey)) || 0;
    if (sent >= 5) return json({ error: "Du kan skicka högst fem provmejl per dag." }, { status: 429 });
    await kv.put(counterKey, String(sent + 1), { expirationTtl: 2 * 86_400 });
    try {
      await send({
        to,
        subject: `Provmejl från chatten på ${config.siteUrl.replace(/^https?:\/\//, "")}`,
        text: `Det här är ett provmejl från chatten. Hit kommer ärenden från kontaktformuläret, om ämnet inte har en egen adress.\n\nAdminpanelen: ${url.origin}/admin\n`,
      });
    } catch (error) {
      console.error(JSON.stringify({ event: "testmail_error", kund: tenant.id, message: error instanceof Error ? error.message : String(error) }));
      return json({ error: "Mejlet gick inte iväg. Kontrollera adressen och mejltjänsten och försök igen." }, { status: 502 });
    }
    return json({ ok: true, to });
  }

  if (path === "/api/admin/sok" && method === "GET") {
    // Visar vad den smarta sökningen hittar för en fråga. Ingen AI anropas, så det kostar ingenting.
    const q = (url.searchParams.get("q") ?? "").trim().slice(0, 300);
    if (!config.search?.on) return json({ on: false, hits: [] });
    const index = await loadSearchIndex(kv);
    if (!index) return json({ on: true, ready: false, hits: [] });
    const hits = q ? runSearch(index, queryFromHistory([{ role: "user", content: q }]), { maxChars: config.search.contextChars }) : [];
    return json({
      on: true,
      ready: true,
      fixedChars: index.fixed.length,
      hits: hits.map((h) => ({ title: h.chunk.title, heading: h.chunk.heading, url: h.chunk.url, chars: h.chunk.text.length, score: Math.round(h.score * 10) / 10 })),
    });
  }

  if (path === "/api/admin/refresh" && method === "POST") {
    const source = url.searchParams.get("source") ?? "next";
    cache.delete(tenant.id);
    if (source === "all") {
      const results = await refreshAll(deps);
      cache.delete(tenant.id);
      return json({ results });
    }
    // "Uppdatera nu" i panelen läser en källa i taget med defer=1 och bygger om kunskapen en gång i slutet.
    const defer = url.searchParams.get("defer") === "1";
    const id = source === "next" ? pickByTime(await rotationIds(kv, config), new Date(), REFRESH_INTERVAL_MINUTES) : source;
    return json({ results: [await refreshOne(id, deps, { deferRebuild: defer })], rotation: await rotationIds(kv, config) });
  }

  if (path === "/api/admin/refresh/klar" && method === "POST") {
    // Panelen ber om det en gång per klick på Uppdatera nu, så en ombyggnad i slutet kostar lite.
    const rebuilt = await finishRefresh({ kv, config }, true);
    cache.delete(tenant.id);
    // Listan över källor kan ha fått nya PDF-filer som sidorna länkar till. Panelen läser dem i ett andra varv.
    return json({ ok: true, rebuilt, rotation: await rotationIds(kv, config) });
  }

  if (path === "/api/admin/settings" && method === "POST") {
    const body = (await readJson(request, 30_000)) as { settings?: unknown; panel?: unknown } | undefined;
    if (!body) return json({ error: "Ogiltig förfrågan." }, { status: 400 });
    let next = config;
    if (body.settings !== undefined) {
      const applied = applySettings(config, body.settings);
      if (typeof applied === "string") return json({ error: applied }, { status: 400 });
      next = applied;
    }
    if (body.panel !== undefined) {
      const panel = validatePanel(body.panel, await loadPanel(kv));
      if (typeof panel === "string") return json({ error: panel }, { status: 400 });
      await savePanel(kv, panel);
    }
    await saveConfig(next);
    return json({ ok: true });
  }

  if (path === "/api/admin/key" && method === "POST") {
    const body = (await readJson(request, 2_000)) as { key?: unknown } | undefined;
    const key = typeof body?.key === "string" ? body.key.trim() : "";
    if (!/^sk-ant-[A-Za-z0-9_-]{30,300}$/.test(key)) {
      return json({ error: "Det där ser inte ut som en API-nyckel från Anthropic. Den börjar med sk-ant- och är lång." }, { status: 400 });
    }
    const check = await checkApiKey(key);
    if (check === "invalid") return json({ error: "Anthropic godkände inte nyckeln. Kontrollera att hela nyckeln kom med och att den inte är borttagen." }, { status: 400 });
    if (check === "unknown") return json({ error: "Det gick inte att kontrollera nyckeln just nu. Försök igen om en stund. Inget ändrades." }, { status: 502 });
    const apiKey = { enc: await encryptSecret(key, secret), hint: key.slice(-4), savedAt: new Date().toISOString() };
    await saveTenant(root, { ...tenant, apiKey });
    cache.delete(tenant.id);
    return json({ ok: true, hint: apiKey.hint });
  }

  if (path === "/api/admin/key" && method === "DELETE") {
    const { apiKey: _removed, ...rest } = tenant;
    await saveTenant(root, rest);
    cache.delete(tenant.id);
    return json({ ok: true });
  }

  if (path === "/api/admin/code" && method === "POST") {
    const code = generateCode();
    const codeHash = await hashCode(code);
    await forgetCode(root, tenant.codeHash);
    await saveTenant(root, { ...tenant, codeHash });
    cache.delete(tenant.id);
    // Kunden som byter sin egen kod förblir inloggad. Alla andra inloggningar slutar gälla.
    const headers: Record<string, string> = {};
    if (!isOwner) headers["Set-Cookie"] = await startSession(request, secret, { role: "customer", tenant: tenant.id, mark: mark(codeHash) });
    return json({ code }, { headers });
  }

  // Resten får bara serverägaren göra.
  if (!isOwner) return json({ error: "Finns inte." }, { status: 404 });

  if (path === "/api/admin/config" && method === "GET") return json({ config });

  if (path === "/api/admin/config" && method === "POST") {
    const body = (await readJson(request, 100_000)) as { config?: unknown } | undefined;
    const next = validateFullConfig(body?.config, tenant.id);
    if (typeof next === "string") return json({ error: next }, { status: 400 });
    await saveConfig(next);
    return json({ ok: true });
  }

  if (path === "/api/admin/model" && method === "POST") {
    const body = (await readJson(request, 1_000)) as { model?: unknown } | undefined;
    const chosen = body?.model;
    if (chosen !== "" && !isSupportedModel(chosen)) return json({ error: "Den modellen går inte att välja." }, { status: 400 });
    const { model: _previous, ...rest } = config;
    await saveConfig(chosen ? { ...rest, model: chosen } : rest);
    return json({ ok: true });
  }

  if (path === "/api/admin/search" && method === "POST") {
    const body = (await readJson(request, 1_000)) as { on?: unknown } | undefined;
    if (typeof body?.on !== "boolean") return json({ error: "Ogiltig förfrågan." }, { status: 400 });
    // Utan sökning skickas hela kunskapen med varje fråga. Då gäller den vanliga gränsen för hur stor den får vara.
    if (!body.on && config.limits.maxKnowledgeChars > 400_000) {
      return json({ error: "Kunskapen är för stor för att skickas med varje fråga. Sänk limits.maxKnowledgeChars till högst 400000 först." }, { status: 400 });
    }
    // Kunskapen byggs om direkt, och då byggs eller tas sökindexet bort.
    await saveConfig({ ...config, search: { ...config.search, on: body.on } });
    return json({ ok: true });
  }

  if (path === "/api/admin/shared-key" && method === "POST") {
    const body = (await readJson(request, 1_000)) as { use?: unknown } | undefined;
    if (typeof body?.use !== "boolean") return json({ error: "Ogiltig förfrågan." }, { status: 400 });
    await saveTenant(root, { ...tenant, useSharedKey: body.use });
    cache.delete(tenant.id);
    return json({ ok: true });
  }

  if (path === "/api/admin/kunder" && method === "DELETE") {
    await deleteTenant(root, tenant.id);
    cache.delete(tenant.id);
    return json({ ok: true });
  }

  return json({ error: "Finns inte." }, { status: 404 });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    if (pathname.startsWith("/api/admin/")) return handleAdmin(request, env, pathname);

    const match = /^\/api\/k\/([a-z0-9-]+)\/(status|chat|event|lead)$/.exec(pathname);
    if (!match) return json({ error: "Finns inte." }, { status: 404 });
    const customer = await getCustomer(env, match[1]!);
    if (!customer) return json({ error: "Chatten finns inte." }, { status: 404 });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request, env, customer.config) });
    if (match[2] === "status" && request.method === "GET") return handleStatus(request, env, customer);
    if (match[2] === "chat" && request.method === "POST") return handleChat(request, env, ctx, customer);
    if (match[2] === "event" && request.method === "POST") return handleEvent(request, env, ctx, customer);
    if (match[2] === "lead" && request.method === "POST") return handleLead(request, env, customer);
    return json({ error: "Finns inte." }, { status: 404 });
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const root = kvStore(env.KV);
    const ids = await listTenantIds(root);
    if (!ids.length) return;
    // Kunderna turas om: varje körning läser en källa hos en kund.
    const slot = Math.floor(Date.now() / (REFRESH_INTERVAL_MINUTES * 60_000));
    const tenant = await loadTenant(root, ids[slot % ids.length]!);
    if (!tenant) return;
    const kv = scopedKv(root, tenant.id);
    const rotation = await rotationIds(kv, tenant.config);
    const id = rotation[Math.floor(slot / ids.length) % rotation.length]!;
    const result = await refreshOne(id, await refreshDeps(tenant, kv, tenant.config, env));
    console.log(JSON.stringify({ event: "refresh", kund: tenant.id, ...result }));
  },
} satisfies ExportedHandler<Env>;
