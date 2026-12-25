/**
 * Kundregistret. Varje kund (ett företag med en egen chatt) har:
 *
 *   kund:<id>        kundens inställningar, inloggningskodens fingeravtryck och den krypterade API-nyckeln
 *   k:<id>:...       kundens inlästa sidor, kunskap och statistik
 *   kunder           listan över alla kunders id
 */
import { BILLDAL_CONFIG } from "./kunder/billdal";
import { isSupportedModel, MODELS } from "./core/model";
import { normalizePath } from "./core/knowledge";
import { genitive } from "./core/prompt";
import type { CustomerConfig, LeadConfig, SearchConfig, SearchSynonym, WidgetAction, WidgetPosition } from "./core/types";
import { validateLeadConfig } from "./leads";
import type { KeyValue } from "./refresh";

export interface StoredApiKey {
  /** Nyckeln, krypterad. */
  enc: string;
  /** De sista fyra tecknen, så att kunden känner igen vilken nyckel som ligger inne. */
  hint: string;
  savedAt: string;
}

export interface Tenant {
  id: string;
  config: CustomerConfig;
  createdAt: string;
  /** Fingeravtryck av kundens inloggningskod. */
  codeHash: string;
  apiKey?: StoredApiKey;
  /** Om serverägarens gemensamma API-nyckel får användas när kunden inte har lagt in en egen. */
  useSharedKey: boolean;
}

const INDEX_KEY = "kunder";
const tenantKey = (id: string) => `kund:${id}`;
/** Register från kodens fingeravtryck till kunden, så att det räcker med koden för att logga in. */
const codeKey = (codeHash: string) => `kod:${codeHash}`;
/** Sätts när alla kunder som fanns innan registret har förts in i det. */
const CODE_INDEX_READY = "kodindex-klart";
const RESERVED_IDS = new Set(["admin", "agare", "api", "demo", "widget", "kund", "kunder"]);

/** Färdiga mallar som går att välja när en kund skapas. */
export const TEMPLATES: Record<string, { title: string; config: CustomerConfig }> = {
  billdal: { title: "Billdals Trafikskola", config: BILLDAL_CONFIG },
};

export function isValidId(id: unknown): id is string {
  return typeof id === "string" && /^[a-z0-9][a-z0-9-]{1,30}$/.test(id) && !RESERVED_IDS.has(id);
}

/** Kundens egen del av lagringen. Nycklarna får kundens id framför sig. */
export function scopedKv(kv: KeyValue, tenantId: string): KeyValue {
  const prefix = `k:${tenantId}:`;
  return {
    get: (key) => kv.get(prefix + key),
    put: (key, value, options) => kv.put(prefix + key, value, options),
    delete: (key) => kv.delete(prefix + key),
    list: async (inner) => (await kv.list(prefix + inner)).map((key) => key.slice(prefix.length)),
  };
}

export async function listTenantIds(kv: KeyValue): Promise<string[]> {
  try {
    const ids = JSON.parse((await kv.get(INDEX_KEY)) ?? "[]") as unknown;
    return Array.isArray(ids) ? ids.filter(isValidId) : [];
  } catch {
    return [];
  }
}

export async function loadTenant(kv: KeyValue, id: string): Promise<Tenant | null> {
  if (!isValidId(id)) return null;
  const raw = await kv.get(tenantKey(id));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Tenant;
  } catch {
    return null;
  }
}

export async function saveTenant(kv: KeyValue, tenant: Tenant): Promise<void> {
  await kv.put(tenantKey(tenant.id), JSON.stringify(tenant));
  const ids = await listTenantIds(kv);
  if (!ids.includes(tenant.id)) await kv.put(INDEX_KEY, JSON.stringify([...ids, tenant.id]));
  // Läses först, så att registret bara skrivs när koden är ny.
  if ((await kv.get(codeKey(tenant.codeHash))) !== tenant.id) await kv.put(codeKey(tenant.codeHash), tenant.id);
}

/** Tar bort en kod ur registret, till exempel när kunden får en ny kod. */
export async function forgetCode(kv: KeyValue, codeHash: string): Promise<void> {
  await kv.delete(codeKey(codeHash));
}

/**
 * Hittar kunden som koden hör till. Kunder som skapades innan registret fanns hittas genom
 * att alla kunder gås igenom en enda gång. Då förs de samtidigt in i registret.
 */
export async function findTenantByCode(kv: KeyValue, codeHash: string): Promise<Tenant | null> {
  const id = await kv.get(codeKey(codeHash));
  if (id) {
    const tenant = await loadTenant(kv, id);
    if (tenant && tenant.codeHash === codeHash) return tenant;
  }
  if (await kv.get(CODE_INDEX_READY)) return null;

  let found: Tenant | null = null;
  for (const tenantId of await listTenantIds(kv)) {
    const tenant = await loadTenant(kv, tenantId);
    if (!tenant) continue;
    if ((await kv.get(codeKey(tenant.codeHash))) !== tenant.id) await kv.put(codeKey(tenant.codeHash), tenant.id);
    if (tenant.codeHash === codeHash) found = tenant;
  }
  await kv.put(CODE_INDEX_READY, new Date().toISOString());
  return found;
}

export async function deleteTenant(kv: KeyValue, id: string): Promise<void> {
  const tenant = await loadTenant(kv, id);
  const ids = await listTenantIds(kv);
  await kv.put(INDEX_KEY, JSON.stringify(ids.filter((x) => x !== id)));
  if (tenant) await forgetCode(kv, tenant.codeHash);
  await kv.delete(tenantKey(id));
  for (const key of await kv.list(`k:${id}:`)) await kv.delete(key);
}

function httpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * Ser till att det som går att räkna ut av webbadressen stämmer:
 * vilka webbplatser som får visa chatten och vilka chatten får länka till.
 */
export function finalizeConfig(config: CustomerConfig): CustomerConfig {
  const site = new URL(config.siteUrl);
  const bare = site.host.replace(/^www\./, "");
  const origins = new Set([...config.allowedOrigins, `${site.protocol}//${bare}`, `${site.protocol}//www.${bare}`]);
  const hosts = new Set(config.allowedLinkHosts);
  for (const url of [config.siteUrl, config.bookingUrl, config.contactUrl, config.privacyUrl]) {
    const host = url ? hostOf(url) : null;
    if (host) hosts.add(host);
  }
  return { ...config, siteUrl: config.siteUrl.replace(/\/+$/, ""), allowedOrigins: [...origins], allowedLinkHosts: [...hosts] };
}

export interface NewCustomerInput {
  id: string;
  name: string;
  siteUrl: string;
  phone: string;
  email: string;
}

/** Inställningar för en ny kund där bara namn, webbadress och kontaktuppgifter är kända. */
export function defaultConfig(input: NewCustomerInput): CustomerConfig {
  const site = input.siteUrl.replace(/\/+$/, "");
  return finalizeConfig({
    id: input.id,
    name: input.name,
    city: "",
    kind: "ett företag",
    label: "företaget",
    topics: "tjänster, priser, öppettider och villkor",
    extraRules: "",
    siteUrl: site,
    phone: input.phone,
    email: input.email,
    bookingUrl: "",
    contactUrl: "",
    privacyUrl: "",
    allowedOrigins: [],
    allowedLinkHosts: [],
    sitemapUrl: "",
    excludePaths: [],
    pageExtract: { region: "page", skipTags: ["form"], skipClassOrId: ["cookie", "cmplz"] },
    extraSources: [
      {
        id: "sidfot",
        title: "Kontaktuppgifter och öppettider (webbplatsens sidfot)",
        url: `${site}/`,
        kind: "html",
        extract: { region: "footer", dropLines: ["^©"] },
        optional: true,
      },
    ],
    chatInfoUrl: "",
    staticNotes: "",
    widget: {
      greeting: `Hej! Jag är ${genitive(input.name)} AI-assistent. Vad kan jag hjälpa dig med?`,
      suggestions: ["Vilka öppettider har ni?", "Vad kostar det?", "Hur kontaktar jag er?"],
      disclaimer: "Svaren kommer från en AI och kan innehålla fel. Skriv inga personuppgifter.",
      colors: { primary: "#1F2937", primaryText: "#FFFFFF", accent: "#2563EB", accentText: "#FFFFFF" },
    },
    limits: { dailyMessages: 300, visitorDailyMessages: DEFAULT_VISITOR_DAILY, maxMessageChars: 600, maxHistory: 16, minSources: 1, maxPages: 40, maxKnowledgeChars: 90_000 },
  });
}

/** Kontrollerar uppgifterna för en ny kund. Returnerar ett felmeddelande om något är fel. */
export function validateNewCustomer(input: unknown): NewCustomerInput | string {
  const { id, name, siteUrl, phone, email } = (input ?? {}) as Record<string, unknown>;
  if (!isValidId(id)) return "Kund-id ska vara 2–31 tecken: små bokstäver (a–z), siffror och bindestreck.";
  if (typeof name !== "string" || !name.trim() || name.length > 80) return "Skriv företagets namn.";
  const site = httpUrl(siteUrl);
  if (!site) return "Skriv hemsidans adress, till exempel https://exempel.se";
  if (typeof phone !== "string" || phone.length > 40) return "Telefonnumret är för långt.";
  if (typeof email !== "string" || email.length > 120) return "E-postadressen är för lång.";
  return { id, name: name.trim(), siteUrl: new URL(site).origin, phone: phone.trim(), email: email.trim() };
}

/** Det kunden själv får ändra i adminpanelen. */
/** Gräns per besökare och dag när kunden inte har valt någon. */
export const DEFAULT_VISITOR_DAILY = 20;
/** Den högsta gräns som går att välja. */
const MAX_VISITOR_DAILY = 1000;

const validVisitorLimit = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_VISITOR_DAILY;

/** Hur många frågor en besökare får ställa per dag. 0 betyder ingen gräns. */
export function visitorDailyLimit(config: CustomerConfig): number {
  const value = config.limits.visitorDailyMessages;
  return validVisitorLimit(value) ? value : DEFAULT_VISITOR_DAILY;
}

export interface EditableSettings {
  name: string;
  city: string;
  phone: string;
  email: string;
  bookingUrl: string;
  contactUrl: string;
  privacyUrl: string;
  greeting: string;
  suggestions: string[];
  actions: WidgetAction[];
  position: WidgetPosition;
  /** Tomt när assistenten inte har något namn. */
  assistantName: string;
  /** Tomt när assistenten inte har någon bild. */
  avatarUrl: string;
  disclaimer: string;
  colors: CustomerConfig["widget"]["colors"];
  visitorDailyMessages: number;
  /** Kontaktformuläret. Av när kunden inte har något. */
  leads: LeadConfig;
}

/** Kontrollerar chattknappens placering. Returnerar ett felmeddelande om något är fel. */
export function validatePosition(input: unknown): WidgetPosition | string {
  const { side, bottom } = (input ?? {}) as Record<string, unknown>;
  if (side !== "right" && side !== "left") return "Chattknappen kan sitta till höger eller till vänster.";
  if (typeof bottom !== "number" || !Number.isInteger(bottom) || bottom < 0 || bottom > 400) return "Avståndet från nederkanten ska vara ett heltal från 0 till 400.";
  return { side, bottom };
}

/** Kontrollerar assistentens namn. Tomt betyder inget namn. Returnerar ett felmeddelande om något är fel. */
export function validateAssistantName(input: unknown): { value: string } | { error: string } {
  if (typeof input !== "string") return { error: "Assistentens namn ska vara text." };
  const value = input.trim();
  if (value && !/^[\p{L}\p{N} .'’-]{1,30}$/u.test(value)) return { error: "Assistentens namn får vara högst 30 tecken: bokstäver, siffror, mellanslag och bindestreck." };
  return { value };
}

/** Bilder som ligger på chattservern, i mappen public/avatarer. */
const AVATAR_PATH = /^\/avatarer\/[a-z0-9-]{1,60}\.(?:svg|png|webp|jpe?g)$/;

/**
 * Kontrollerar adressen till assistentens bild: en bild på chattservern, eller en https-adress på
 * kundens egen webbplats. Andra webbplatser tillåts inte: varje besökares webbläsare hämtar bilden,
 * och en främmande webbplats skulle då kunna sätta kakor. Tomt betyder ingen bild.
 */
export function validateAvatarUrl(input: unknown, config: Pick<CustomerConfig, "siteUrl" | "allowedOrigins">): { value: string } | { error: string } {
  if (typeof input !== "string") return { error: "Bildens adress ska vara text." };
  const value = input.trim();
  if (!value || AVATAR_PATH.test(value)) return { value };
  const own = new Set<string>();
  for (const origin of [config.siteUrl, ...config.allowedOrigins]) {
    try {
      own.add(new URL(origin).host);
    } catch {
      /* hoppar över trasiga adresser */
    }
  }
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && value.length <= 300 && own.has(url.host)) return { value: url.toString() };
  } catch {
    /* faller igenom till felet nedan */
  }
  return { error: "Bilden ska ligga på chattservern, till exempel /avatarer/bosse.jpg, eller på kundens egen webbplats (https)." };
}

/** Högst så många knappar får synas i chattfönstret. */
export const MAX_ACTIONS = 3;

/** Kontrollerar knapparna i chattfönstret. Returnerar ett felmeddelande om något är fel. */
export function validateActions(input: unknown): WidgetAction[] | string {
  if (!Array.isArray(input)) return "Knapparna ska vara en lista.";
  const actions: WidgetAction[] = [];
  for (const item of input) {
    const { label, url } = (item ?? {}) as Record<string, unknown>;
    if (typeof label !== "string" || !label.trim() || label.trim().length > 30) return "Varje knapp behöver en text på 1–30 tecken.";
    const href = httpUrl(url);
    if (!href || href.length > 300) return `Knappen ”${label.trim()}” behöver en hel adress som börjar med https://`;
    actions.push({ label: label.trim(), url: href });
  }
  if (actions.length > MAX_ACTIONS) return `Högst ${MAX_ACTIONS} knappar får plats.`;
  return actions;
}

export function editableSettings(config: CustomerConfig): EditableSettings {
  return {
    name: config.name,
    city: config.city,
    phone: config.phone,
    email: config.email,
    bookingUrl: config.bookingUrl,
    contactUrl: config.contactUrl,
    privacyUrl: config.privacyUrl,
    greeting: config.widget.greeting,
    suggestions: config.widget.suggestions,
    actions: config.widget.actions ?? [],
    position: config.widget.position ?? { side: "right", bottom: 20 },
    assistantName: config.widget.assistantName ?? "",
    avatarUrl: config.widget.avatarUrl ?? "",
    disclaimer: config.widget.disclaimer,
    colors: config.widget.colors,
    visitorDailyMessages: visitorDailyLimit(config),
    leads: config.leads ?? { on: false, to: "", topics: [] },
  };
}

/**
 * Största kunskap med smart sökning. Den ligger i minnet på servern, men bara utdrag skickas till AI:n.
 * Höjd från 1 000 000 i december 2026, när bruksanvisningarna kom med.
 */
export const MAX_SEARCH_KNOWLEDGE_CHARS = 1_500_000;

/** Högsta antal tecken från sökningen per fråga som går att välja. */
const MAX_CONTEXT_CHARS = 60_000;

/** Kontrollerar inställningen för smart sökning. Returnerar ett felmeddelande om något är fel. */
export function validateSearch(input: unknown): SearchConfig | string {
  const data = (input ?? {}) as Record<string, unknown>;
  if (typeof data.on !== "boolean") return "search.on ska vara true eller false.";
  const search: SearchConfig = { on: data.on };
  if (data.contextChars !== undefined) {
    const n = data.contextChars;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 2_000 || n > MAX_CONTEXT_CHARS) return `search.contextChars ska vara ett heltal från 2000 till ${MAX_CONTEXT_CHARS}.`;
    search.contextChars = n;
  }
  if (data.alwaysPaths !== undefined) {
    const paths = data.alwaysPaths;
    if (!Array.isArray(paths) || paths.length > 5 || paths.some((p) => typeof p !== "string" || !p.trim() || p.length > 200)) return "search.alwaysPaths ska vara en lista med högst fem sökvägar, till exempel [\"/kontakt/\"].";
    search.alwaysPaths = [...new Set((paths as string[]).map(normalizePath).filter(Boolean))];
  }
  if (data.synonyms !== undefined) {
    const list = data.synonyms;
    const ok = (v: unknown, max: number) => typeof v === "string" && v.trim().length >= 2 && v.length <= max;
    if (!Array.isArray(list) || list.length > 30 || list.some((x) => !x || typeof x !== "object" || !ok((x as SearchSynonym).word, 40) || !ok((x as SearchSynonym).also, 200)))
      return "search.synonyms ska vara en lista med högst 30 par, till exempel [{ \"word\": \"renover\", \"also\": \"remanufacturing\" }].";
    search.synonyms = (list as SearchSynonym[]).map((x) => ({ word: x.word.trim().toLowerCase(), also: x.also.trim() }));
  }
  if (data.categoryPath !== undefined) {
    const path = data.categoryPath;
    if (typeof path !== "string" || !/^\/[^\s]{1,80}$/.test(path.trim())) return "search.categoryPath ska vara en sökväg, till exempel \"/produktkategori/\".";
    search.categoryPath = normalizePath(path.trim());
  }
  return search;
}

const COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Lägger kundens ändringar ovanpå inställningarna. Returnerar ett felmeddelande om något är fel. */
export function applySettings(config: CustomerConfig, input: unknown): CustomerConfig | string {
  const data = (input ?? {}) as Record<string, unknown>;
  const next: CustomerConfig = { ...config, widget: { ...config.widget, colors: { ...config.widget.colors } }, limits: { ...config.limits } };

  const text = (key: "name" | "city" | "phone" | "email", max: number, required: boolean): string | null => {
    if (data[key] === undefined) return null;
    const value = data[key];
    if (typeof value !== "string" || value.length > max) return `Fältet är för långt (högst ${max} tecken).`;
    if (required && !value.trim()) return "Namnet får inte vara tomt.";
    next[key] = value.trim();
    return null;
  };
  const error = text("name", 80, true) ?? text("city", 60, false) ?? text("phone", 40, false) ?? text("email", 120, false);
  if (error) return error;

  for (const key of ["bookingUrl", "contactUrl", "privacyUrl"] as const) {
    if (data[key] === undefined) continue;
    if (data[key] === "") {
      next[key] = "";
      continue;
    }
    const url = httpUrl(data[key]);
    if (!url || url.length > 300) return "Länkar ska börja med https:// och vara hela adresser.";
    next[key] = url;
  }

  if (data.greeting !== undefined) {
    if (typeof data.greeting !== "string" || !data.greeting.trim() || data.greeting.length > 300) return "Hälsningen ska vara 1–300 tecken.";
    next.widget.greeting = data.greeting.trim();
  }
  if (data.disclaimer !== undefined) {
    if (typeof data.disclaimer !== "string" || data.disclaimer.length > 200) return "Texten under skrivfältet får vara högst 200 tecken.";
    next.widget.disclaimer = data.disclaimer.trim();
  }
  if (data.suggestions !== undefined) {
    if (!Array.isArray(data.suggestions) || data.suggestions.some((s) => typeof s !== "string" || s.length > 80)) return "Förslagen ska vara korta texter (högst 80 tecken).";
    next.widget.suggestions = (data.suggestions as string[]).map((s) => s.trim()).filter(Boolean).slice(0, 4);
  }
  if (data.actions !== undefined) {
    const actions = validateActions(data.actions);
    if (typeof actions === "string") return actions;
    next.widget.actions = actions;
  }
  if (data.position !== undefined) {
    const position = validatePosition(data.position);
    if (typeof position === "string") return position;
    next.widget.position = position;
  }
  if (data.assistantName !== undefined) {
    const name = validateAssistantName(data.assistantName);
    if ("error" in name) return name.error;
    if (name.value) next.widget.assistantName = name.value;
    else delete next.widget.assistantName;
  }
  if (data.avatarUrl !== undefined) {
    const avatar = validateAvatarUrl(data.avatarUrl, next);
    if ("error" in avatar) return avatar.error;
    if (avatar.value) next.widget.avatarUrl = avatar.value;
    else delete next.widget.avatarUrl;
  }
  if (data.colors !== undefined) {
    const colors = (data.colors ?? {}) as Record<string, unknown>;
    for (const key of ["primary", "primaryText", "accent", "accentText"] as const) {
      if (colors[key] === undefined) continue;
      if (typeof colors[key] !== "string" || !COLOR.test(colors[key] as string)) return "Färger skrivs som #RRGGBB, till exempel #242C3F.";
      next.widget.colors[key] = colors[key] as string;
    }
  }
  if (data.visitorDailyMessages !== undefined) {
    if (!validVisitorLimit(data.visitorDailyMessages)) return `Frågor per besökare och dag ska vara ett heltal från 0 till ${MAX_VISITOR_DAILY}. 0 betyder ingen gräns.`;
    next.limits.visitorDailyMessages = data.visitorDailyMessages;
  }
  if (data.leads !== undefined) {
    const leads = validateLeadConfig(data.leads);
    if (typeof leads === "string") return leads;
    next.leads = leads;
  }
  return finalizeConfig(next);
}

/** Högst så många förbjudna ord per kund. Varje ord kontrolleras i varje svar. */
const MAX_BANNED_PHRASES = 20;

/**
 * Kontrollerar hela inställningsfilen, som bara serverägaren får ändra.
 * Fält som saknas fylls i från standardinställningarna.
 */
export function validateFullConfig(input: unknown, id: string): CustomerConfig | string {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return "Inställningarna ska vara ett JSON-objekt.";
  const data = input as Partial<CustomerConfig>;
  const site = httpUrl(data.siteUrl);
  if (!site) return "siteUrl saknas eller är ingen webbadress.";
  if (typeof data.name !== "string" || !data.name.trim()) return "name saknas.";

  const base = defaultConfig({ id, name: data.name, siteUrl: site, phone: "", email: "" });
  const merged: CustomerConfig = {
    ...base,
    ...data,
    id,
    siteUrl: site,
    widget: { ...base.widget, ...data.widget, colors: { ...base.widget.colors, ...data.widget?.colors } },
    limits: { ...base.limits, ...data.limits },
    pageExtract: data.pageExtract ?? base.pageExtract,
    extraSources: data.extraSources ?? base.extraSources,
  };

  const strings: (keyof CustomerConfig)[] = ["city", "kind", "label", "topics", "extraRules", "phone", "email", "bookingUrl", "contactUrl", "privacyUrl", "sitemapUrl", "chatInfoUrl", "staticNotes"];
  for (const key of strings) if (typeof merged[key] !== "string") return `${key} ska vara text.`;
  for (const key of ["allowedOrigins", "allowedLinkHosts", "excludePaths"] as const) {
    if (!Array.isArray(merged[key]) || merged[key].some((v) => typeof v !== "string")) return `${key} ska vara en lista med text.`;
  }
  if (!Array.isArray(merged.extraSources)) return "extraSources ska vara en lista.";
  const ids = new Set<string>();
  for (const source of merged.extraSources) {
    if (!source || typeof source.id !== "string" || typeof source.title !== "string" || !httpUrl(source.url)) return "Varje källa i extraSources behöver id, title och url.";
    if (source.kind !== "html" && source.kind !== "pdf") return `Källan ${source.id} ska ha kind "html" eller "pdf".`;
    if (source.linkOn !== undefined) {
      const { url, text } = (source.linkOn ?? {}) as Record<string, unknown>;
      if (!httpUrl(url) || typeof text !== "string" || !text.trim() || text.length > 80) return `Källan ${source.id}: linkOn behöver url och text.`;
    }
    if (ids.has(source.id) || source.id === "index" || source.id === "chattinfo" || source.id.startsWith("sida:") || source.id.startsWith("pdf:")) return `Källans id ${source.id} är upptaget.`;
    ids.add(source.id);
  }
  for (const [key, value] of Object.entries(merged.limits)) {
    if (key === "visitorDailyMessages") {
      if (!validVisitorLimit(value)) return `limits.visitorDailyMessages ska vara ett heltal från 0 till ${MAX_VISITOR_DAILY}.`;
      continue;
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return `limits.${key} ska vara ett tal större än noll.`;
  }
  if (merged.search !== undefined) {
    const search = validateSearch(merged.search);
    if (typeof search === "string") return search;
    merged.search = search;
  }
  if (merged.linkedVideos !== undefined && typeof merged.linkedVideos !== "boolean") return "linkedVideos ska vara true eller false.";
  if (merged.linkedPdfs !== undefined) {
    const pdfs = merged.linkedPdfs as unknown as Record<string, unknown> | null;
    if (!pdfs || typeof pdfs.on !== "boolean") return "linkedPdfs.on ska vara true eller false.";
    const skip = pdfs.skip;
    if (skip !== undefined && (!Array.isArray(skip) || skip.length > 20 || skip.some((s) => typeof s !== "string" || !s.trim() || s.length > 60)))
      return "linkedPdfs.skip ska vara en lista med högst 20 texter, till exempel [\"-no.pdf\"].";
    if (pdfs.readScanned !== undefined && typeof pdfs.readScanned !== "boolean") return "linkedPdfs.readScanned ska vara true eller false.";
    merged.linkedPdfs = {
      on: pdfs.on,
      ...(skip ? { skip: (skip as string[]).map((s) => s.trim()) } : {}),
      ...(pdfs.readScanned !== undefined ? { readScanned: pdfs.readScanned as boolean } : {}),
    };
  }
  if (merged.leads !== undefined) {
    const leads = validateLeadConfig(merged.leads);
    if (typeof leads === "string") return `leads: ${leads}`;
    merged.leads = leads;
  }
  if (merged.limits.maxPages > 200) return "limits.maxPages får vara högst 200.";
  // Med smart sökning skickas bara en liten del av kunskapen med varje fråga. Då får den vara större.
  const maxChars = merged.search?.on ? MAX_SEARCH_KNOWLEDGE_CHARS : 400_000;
  if (merged.limits.maxKnowledgeChars > maxChars) return `limits.maxKnowledgeChars får vara högst ${maxChars}${merged.search?.on ? "" : " (högre med smart sökning)"}.`;
  for (const value of Object.values(merged.widget.colors)) if (!COLOR.test(value)) return "Färger skrivs som #RRGGBB.";
  if (!Array.isArray(merged.widget.suggestions)) return "widget.suggestions ska vara en lista.";
  if (merged.widget.actions !== undefined) {
    const actions = validateActions(merged.widget.actions);
    if (typeof actions === "string") return `widget.actions: ${actions}`;
    merged.widget.actions = actions;
  }
  if (merged.widget.launcherOutline !== undefined && typeof merged.widget.launcherOutline !== "boolean") return "widget.launcherOutline ska vara true eller false.";
  if (merged.widget.poweredBy !== undefined && typeof merged.widget.poweredBy !== "boolean") return "widget.poweredBy ska vara true eller false.";
  if (merged.bannedPhrases !== undefined) {
    const phrases: unknown = merged.bannedPhrases;
    if (!Array.isArray(phrases) || phrases.length > MAX_BANNED_PHRASES || phrases.some((p) => typeof p !== "string" || !p.trim() || p.trim().length > 40)) {
      return `bannedPhrases ska vara en lista med högst ${MAX_BANNED_PHRASES} ord eller fraser på 1–40 tecken.`;
    }
    merged.bannedPhrases = phrases.map((p: string) => p.trim());
  }
  if (merged.widget.position !== undefined) {
    const position = validatePosition(merged.widget.position);
    if (typeof position === "string") return `widget.position: ${position}`;
    merged.widget.position = position;
  }
  for (const [key, check] of [["assistantName", validateAssistantName], ["avatarUrl", (v: unknown) => validateAvatarUrl(v, merged)]] as const) {
    if (merged.widget[key] === undefined) continue;
    const result = check(merged.widget[key]);
    if ("error" in result) return `widget.${key}: ${result.error}`;
    if (result.value) merged.widget[key] = result.value;
    else delete merged.widget[key];
  }
  if (merged.model !== undefined) {
    if (merged.model === "") delete merged.model;
    else if (!isSupportedModel(merged.model)) return `model ska vara ${Object.keys(MODELS).join(" eller ")}.`;
  }
  return finalizeConfig(merged);
}
