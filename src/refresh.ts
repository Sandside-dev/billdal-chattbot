/**
 * Hämtar webbplatsens sidor, gör om dem till text och sparar dem.
 * En källa i taget uppdateras, så att varje körning blir liten och snabb.
 */
import { applyLineOptions, decodeEntities, findLink, htmlToText, sitemapUrls } from "./core/extract";
import { answersText, buildKnowledgeParts, normalizePath, parseChatInfo, titleFromText, type ChatInfo, type Knowledge, type SavedAnswer } from "./core/knowledge";
import { pdfToText } from "./core/pdf";
import { buildSearchIndex, productCategories, SEARCH_VERSION, siteMap, type SearchIndex } from "./core/search";
import type { TestState } from "./core/questiontest";
import type { CustomerConfig, PdfLink, PdfReader, SourceDef, SourceText, Usage } from "./core/types";

/** Enkel nyckel–värde-lagring. I drift är det Cloudflare KV, i tester en vanlig Map. */
export interface KeyValue {
  get(key: string): Promise<string | null>;
  /** `expirationTtl` raderar posten av sig själv efter så många sekunder. */
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

export interface FetchResult {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  /** Behövs för filer som inte är text, till exempel PDF. */
  arrayBuffer?(): Promise<ArrayBuffer>;
  /** Svarets rubriker, till exempel filens storlek. Får saknas. */
  headers?: { get(name: string): string | null };
}
export type FetchFn = (url: string) => Promise<FetchResult>;

export interface RefreshDeps {
  kv: KeyValue;
  config: CustomerConfig;
  fetchFn: FetchFn;
  now?: Date;
  /** Skriver av inskannade PDF-filer med AI, när kunden har slagit på det och har en API-nyckel. */
  readScanned?: PdfReader;
  /** Räknar in vad avskriften kostade. */
  onCost?: (usage: Usage) => Promise<void>;
}

/** Inskannade filer som är större än så skickas inte till AI:n. */
const MAX_SCANNED_BYTES = 10 * 1024 * 1024;
/** Står först i texten från en inskannad fil, så att chatten vet att siffrorna kan vara fel. */
export const SCANNED_NOTE = "(Inskannad fil. Texten är avskriven av AI. Kontrollera viktiga siffror i originalfilen.)";

const KEYS = {
  pages: "pages",
  chatInfo: "chatinfo",
  panel: "panel",
  skipped: "skipped",
  knowledge: "knowledge",
  /** Sökindexet för den smarta sökningen. Finns bara när sökningen är påslagen. */
  search: "sok",
  answers: "svar",
  test: "fragetest",
  source: (id: string) => `src:${id}`,
  /**
   * En fil utan text (inskannad), som inte behöver läsas igen förrän den ändras. Värdet säger om AI:n
   * redan har försökt skriva av den ("ai") eller inte ("utan-ai").
   */
  noText: (print: string) => `utan-text:${print}`,
  /** PDF-filerna som sidorna länkar till, med titel. Byggs om tillsammans med kunskapen. */
  pdfs: "pdfer",
  failure: (id: string) => `fail:${id}`,
  /** Vilken PDF-fil som senast började läsas. En egen nyckel, så att den aldrig krockar med felet eller källan. */
  attempt: (id: string) => `forsok:${id}`,
  /**
   * Finns när en källa har ändrats men kunskapen inte är ombyggd än, till exempel under "Uppdatera nu".
   * Nästa vanliga uppdatering bygger då om kunskapen, även om fönstret stängdes mitt i.
   */
  stale: "inaktuell",
};

export const INDEX_ID = "index";
export const CHAT_INFO_ID = "chattinfo";

function pageId(url: string): string {
  return `sida:${normalizePath(url)}`;
}

function pdfId(url: string): string {
  return `pdf:${new URL(url).pathname}`;
}

/** Högst så många PDF-länkar sparas per sida. */
const MAX_PDFS_PER_PAGE = 12;
/** Högst så många länkade PDF-filer läses per kund. */
export const MAX_LINKED_PDFS = 200;

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/**
 * Länkarna till PDF-filer på en sida, till exempel knapparna "Bruksanvisning" och "Produktblad".
 * Bara filer på kundens egen webbplats räknas. Länkarna hittas i hela sidan, också i delar som
 * inte blir text (på en del produktsidor ligger de i knappar som annars hoppas över).
 */
export function findPdfLinks(html: string, pageUrl: string, siteUrl: string): PdfLink[] {
  const site = hostOf(siteUrl);
  const out: PdfLink[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const href = /\bhref\s*=\s*(["'])(.*?)\1/i.exec(match[1]!)?.[2];
    if (!href || /^\s*mailto:/i.test(href)) continue;
    let url: URL;
    try {
      url = new URL(decodeEntities(href).trim(), pageUrl);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(url.protocol) || !/\.pdf$/i.test(url.pathname) || hostOf(url.href) !== site) continue;
    url.hash = "";
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    const text = decodeEntities(match[2]!.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim().slice(0, 80);
    out.push({ url: url.href, text });
    if (out.length >= MAX_PDFS_PER_PAGE) break;
  }
  return out;
}

/** Högst så många filmer per sida. */
const MAX_VIDEOS_PER_PAGE = 5;

/**
 * YouTube-filmerna som visas på en sida, som vanliga länkar till YouTube. Filmerna ligger ofta i
 * rutor som inte blir text (på en del produktsidor i ett fönster som öppnas med en knapp).
 */
export function findVideos(html: string): string[] {
  const out: string[] = [];
  for (const match of html.matchAll(/<iframe\b[^>]*>/gi)) {
    const src = /\b(?:data-)?src\s*=\s*(["'])(.*?)\1/i.exec(match[0])?.[2] ?? "";
    const id = /^(?:https?:)?\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\/([\w-]{6,20})/i.exec(decodeEntities(src).trim())?.[1];
    const url = id && `https://www.youtube.com/watch?v=${id}`;
    if (url && !out.includes(url)) out.push(url);
    if (out.length >= MAX_VIDEOS_PER_PAGE) break;
  }
  return out;
}

/** Adressen till sidans engelska version, om sidan anger en med hreflang="en". Bara på kundens egen webbplats. */
export function findEnglishVersion(html: string, pageUrl: string, siteUrl: string): string | undefined {
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    const attr = (name: string) => new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, "i").exec(tag)?.[2];
    if (attr("rel")?.toLowerCase() !== "alternate" || !/^en(-[a-z]+)?$/i.test(attr("hreflang") ?? "")) continue;
    try {
      const url = new URL(decodeEntities(attr("href") ?? ""), pageUrl);
      if (/^https?:$/.test(url.protocol) && hostOf(url.href) === hostOf(siteUrl) && url.href !== pageUrl) return url.href;
    } catch {
      // En trasig adress hoppas över.
    }
  }
  return undefined;
}

/** En länkad PDF-fil som ska läsas, med en titel som säger vilken sida den hör till. */
interface LinkedPdf {
  url: string;
  title: string;
}

/** Högst så många sidnamn står i titeln på en fil som flera sidor länkar till. */
const MAX_TITLE_PAGES = 4;

/**
 * Titeln på en länkad PDF-fil, till exempel "Glaslyft 400: Bruksanvisning (PDF)". Länkar flera sidor till
 * samma fil står alla sidornas namn med, så att chatten vet att en gemensam bruksanvisning gäller alla.
 */
function linkedPdfTitle(pages: string[], link: PdfLink): string {
  const name = decodeURIComponent(new URL(link.url).pathname.split("/").pop() ?? "").replace(/\.pdf$/i, "").replace(/[-_]+/g, " ");
  const shown = pages.slice(0, MAX_TITLE_PAGES).join(", ") + (pages.length > MAX_TITLE_PAGES ? " m.fl." : "");
  return `${shown}: ${link.text || name} (PDF)`;
}

/** Listan med länkade PDF-filer, utifrån sidorna som är inlästa. Samma fil tas med en gång. */
function linkedPdfList(config: CustomerConfig, sources: (SourceText | null)[]): LinkedPdf[] {
  const skip = (config.linkedPdfs?.skip ?? []).map((s) => s.toLowerCase()).filter(Boolean);
  const found = new Map<string, { link: PdfLink; pages: string[] }>();
  for (const source of sources) {
    if (!source?.pdfs || source.id.startsWith("pdf:")) continue;
    for (const link of source.pdfs) {
      if (skip.some((s) => link.url.toLowerCase().includes(s))) continue;
      const entry = found.get(link.url);
      const page = source.title.trim();
      if (entry) {
        if (!entry.pages.includes(page)) entry.pages.push(page);
      } else if (found.size < MAX_LINKED_PDFS) {
        found.set(link.url, { link, pages: [page] });
      }
    }
  }
  return [...found.values()].map(({ link, pages }) => ({ url: link.url, title: linkedPdfTitle(pages, link) }));
}

async function getJson<T>(kv: KeyValue, key: string): Promise<T | null> {
  const raw = await kv.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function getPageUrls(kv: KeyValue): Promise<string[]> {
  return (await getJson<string[]>(kv, KEYS.pages)) ?? [];
}

/** Alla källor: sidorna från sitemapen följt av de fasta källorna. */
export async function listSources(kv: KeyValue, config: CustomerConfig): Promise<SourceDef[]> {
  const pages = await getPageUrls(kv);
  const pageSources: SourceDef[] = pages.map((url) => ({
    id: pageId(url),
    title: normalizePath(url),
    url,
    kind: "html",
    extract: config.pageExtract,
    dedupe: true,
  }));
  // Hoppa-över-listan gäller också den sparade listan, så att en ändrad inställning gäller direkt.
  const skipPdf = (config.linkedPdfs?.skip ?? []).map((x) => x.toLowerCase()).filter(Boolean);
  const linked = config.linkedPdfs?.on
    ? ((await getJson<LinkedPdf[]>(kv, KEYS.pdfs)) ?? []).filter((p) => !skipPdf.some((x) => p.url.toLowerCase().includes(x)))
    : [];
  // En PDF-fil som inte går att läsa, till exempel en inskannad bild, ska inte visas som ett fel.
  const pdfSources: SourceDef[] = linked.map((p) => ({ id: pdfId(p.url), title: p.title, url: p.url, kind: "pdf", optional: true }));
  return [...pageSources, ...config.extraSources, ...pdfSources];
}

/** Ordningen som källorna uppdateras i. */
export async function rotationIds(kv: KeyValue, config: CustomerConfig): Promise<string[]> {
  const sources = await listSources(kv, config);
  return [INDEX_ID, ...(config.chatInfoUrl ? [CHAT_INFO_ID] : []), ...sources.map((s) => s.id)];
}

/** Det kunden själv har ställt in i adminpanelen: av/på, extra information och sidor som inte ska läsas. */
export async function loadPanel(kv: KeyValue): Promise<ChatInfo> {
  const saved = await getJson<Partial<ChatInfo>>(kv, KEYS.panel);
  return {
    on: saved?.on !== false,
    extra: typeof saved?.extra === "string" ? saved.extra : "",
    skipPaths: Array.isArray(saved?.skipPaths) ? saved.skipPaths.filter((p): p is string => typeof p === "string") : [],
  };
}

export async function savePanel(kv: KeyValue, panel: ChatInfo): Promise<void> {
  await kv.put(KEYS.panel, JSON.stringify(panel));
}

/** Svar som kunden har skrivit i frågetestets formulär. */
export async function loadAnswers(kv: KeyValue): Promise<SavedAnswer[]> {
  const saved = await getJson<unknown>(kv, KEYS.answers);
  if (!Array.isArray(saved)) return [];
  return saved.filter(
    (a): a is SavedAnswer => typeof a === "object" && a !== null && typeof a.id === "string" && typeof a.question === "string" && typeof a.answer === "string",
  );
}

export async function saveAnswers(kv: KeyValue, answers: SavedAnswer[]): Promise<void> {
  await putWithRetry(kv, KEYS.answers, JSON.stringify(answers));
}

/** Senaste frågetestet, eller null om inget test har körts. */
export async function loadTest(kv: KeyValue): Promise<TestState | null> {
  return getJson<TestState>(kv, KEYS.test);
}

export async function saveTest(kv: KeyValue, test: TestState): Promise<void> {
  await putWithRetry(kv, KEYS.test, JSON.stringify(test));
}

/** Källor som inte fick plats i kunskapen vid senaste bygget. */
export async function loadSkipped(kv: KeyValue): Promise<string[]> {
  return (await getJson<string[]>(kv, KEYS.skipped)) ?? [];
}

export async function loadKnowledge(kv: KeyValue): Promise<Knowledge | null> {
  return getJson<Knowledge>(kv, KEYS.knowledge);
}

/** Sökindexet, eller null om det saknas eller är byggt för en äldre version av sökningen. */
export async function loadSearchIndex(kv: KeyValue): Promise<SearchIndex | null> {
  const index = await getJson<SearchIndex>(kv, KEYS.search);
  return index && index.version === SEARCH_VERSION ? index : null;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** Avsnitt som står på flera sidor läggs bland de fasta uppgifterna om de är korta, annars i sökindexet. */
const SHARED_FIXED_MAX = 2_500;

export async function loadSource(kv: KeyValue, id: string): Promise<SourceText | null> {
  return getJson<SourceText>(kv, KEYS.source(id));
}

export async function listFailures(kv: KeyValue): Promise<Record<string, string>> {
  const keys = await kv.list("fail:");
  const result: Record<string, string> = {};
  for (const key of keys) {
    // Listan kan släpa efter en stund. Ett fel som redan är borttaget räknas inte.
    const value = await kv.get(key);
    if (value) result[key.slice("fail:".length)] = value;
  }
  return result;
}

/** Bygger om kunskapen av det som finns sparat. */
export async function rebuild(deps: Pick<RefreshDeps, "kv" | "config" | "now">): Promise<Knowledge> {
  const { kv, config } = deps;
  const now = deps.now ?? new Date();
  // Adminpanelen och den valfria WordPress-sidan räknas ihop: chatten är på bara om båda säger på.
  const fromSite = parseChatInfo((await kv.get(KEYS.chatInfo)) ?? "");
  const panel = await loadPanel(kv);
  const answers = answersText(await loadAnswers(kv));
  const chatInfo: ChatInfo = {
    on: fromSite.on && panel.on,
    extra: [panel.extra.trim(), answers, fromSite.extra.trim()].filter(Boolean).join("\n\n"),
    skipPaths: [...panel.skipPaths.map(normalizePath), ...fromSite.skipPaths],
  };
  const skip = new Set(chatInfo.skipPaths);

  const defs = (await listSources(kv, config)).filter((d) => !(d.dedupe && skip.has(normalizePath(d.url))));
  const loaded = await Promise.all(defs.map((d) => loadSource(kv, d.id)));

  // PDF-filerna som sidorna länkar till. Nya filer kommer med i listan över källor och läses i tur och ordning.
  if (config.linkedPdfs?.on) {
    const linked = linkedPdfList(config, loaded);
    const list = JSON.stringify(linked);
    if (list !== ((await kv.get(KEYS.pdfs)) ?? "[]")) await kv.put(KEYS.pdfs, list);
    // Titlarna följer listan direkt, till exempel när ännu en sida börjar länka till samma bruksanvisning.
    const titles = new Map(linked.map((p) => [pdfId(p.url), p.title]));
    for (const [i, source] of loaded.entries()) {
      const title = source && titles.get(source.id);
      if (source && title && title !== source.title) loaded[i] = { ...source, title };
    }
  }

  // Kunskapen följer med i varje fråga till AI:n. Därför finns ett tak för hur stor den får bli.
  const sources: SourceText[] = [];
  const skipped: string[] = [];
  let size = 0;
  for (const source of loaded) {
    if (!source) continue;
    if (size + source.text.length > config.limits.maxKnowledgeChars && sources.length > 0) {
      skipped.push(source.id);
      continue;
    }
    size += source.text.length;
    sources.push(source);
  }
  const previousSkipped = (await kv.get(KEYS.skipped)) ?? "[]";
  if (previousSkipped !== JSON.stringify(skipped)) await kv.put(KEYS.skipped, JSON.stringify(skipped));

  const parts = buildKnowledgeParts({
    sources,
    dedupeIds: new Set(defs.filter((d) => d.dedupe).map((d) => d.id)),
    chatInfo,
    staticNotes: config.staticNotes,
    now,
  });
  const knowledge = parts.knowledge;
  await putWithRetry(kv, KEYS.knowledge, JSON.stringify(knowledge));

  if (config.search?.on) {
    // Sidkartan tar med alla inlästa sidor, även de som inte fick plats, så att chatten kan hänvisa till dem.
    const all = loaded.filter((s): s is SourceText => Boolean(s && s.text.trim()));
    const shared = parts.shared.trim();
    const sharedFixed = shared && shared.length <= SHARED_FIXED_MAX;
    // Sidor som kunden vill ska följa med varje fråga, till exempel kontaktsidan. De söks inte fram.
    const always = new Set(config.search.alwaysPaths ?? []);
    const isAlways = (s: SourceText) => always.size > 0 && always.has(normalizePath(s.url)) && s.id.startsWith("sida:");
    const alwaysSources = parts.sources.filter(isAlways);
    const fixed = [
      parts.fixed,
      ...alwaysSources.map((s) => `<kalla titel="${escapeAttr(s.title)}" adress="${escapeAttr(s.url)}">\n${s.text.trim()}\n</kalla>`),
      sharedFixed ? `<kalla titel="Står på flera av webbplatsens sidor">\n${shared}\n</kalla>` : "",
      `<sidkarta>\nAlla sidor på webbplatsen, med titel och adress. Inom parentes: ${config.search.categoryPath ? "kategorierna produkten finns i och " : ""}de viktigaste tekniska uppgifterna från sidan.\n${siteMap(all, config.search.categoryPath ? productCategories(all, config.search.categoryPath) : undefined)}\n</sidkarta>`,
    ].filter(Boolean).join("\n\n");
    const searchable = parts.sources.filter((s) => !isAlways(s));
    const indexed = shared && !sharedFixed ? [...searchable, { id: "delat", title: "Står på flera av webbplatsens sidor", url: config.siteUrl, text: shared }] : searchable;
    const englishUrls = Object.fromEntries(all.filter((s) => s.english).map((s) => [s.url, s.english!]));
    await putWithRetry(kv, KEYS.search, JSON.stringify(buildSearchIndex({ sources: indexed, fixed, now, englishUrls })));
  } else if (await kv.get(KEYS.search)) {
    await kv.delete(KEYS.search);
  }
  return knowledge;
}

export interface RefreshResult {
  id: string;
  ok: boolean;
  changed: boolean;
  message?: string;
}

/** Sparar resultatet och svarar om källan hade ett sparat fel sedan tidigare. */
async function markResult(kv: KeyValue, id: string, error: string | null, now: Date): Promise<boolean> {
  const key = KEYS.failure(id);
  const existing = await kv.get(key);
  if (error) {
    if (!existing) await kv.put(key, `${now.toISOString()} ${error}`);
  } else if (existing) {
    await kv.delete(key);
  }
  return Boolean(existing);
}

/**
 * Lagringen tillåter bara en skrivning per sekund till samma nyckel och svarar annars 429.
 * Kunskapen skrivs om efter varje ändrad källa, så den skrivningen försöks igen efter en paus.
 */
export async function putWithRetry(kv: KeyValue, key: string, value: string, pauseMs = 1200): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await kv.put(key, value);
      return;
    } catch (error) {
      if (attempt >= 2 || !/429/.test(String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
}

async function fetchText(fetchFn: FetchFn, url: string): Promise<string> {
  const response = await fetchFn(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

/** Sidor som nästan aldrig innehåller fakta som besökare frågar chatten om: kassa, inloggning, juridiska texter och filer. */
const JUNK_PATH = /\/(wp-admin|wp-login|wp-json|wp-content|feed|cart|varukorg|checkout|kassa|kassan|my-account|mitt-konto|login|logga-in|sok|search|tag|author|category|kategori|integritetspolicy|personuppgiftspolicy|privacy-policy|cookie-?policy[^/]*|cookies)(\/|$)|\.(pdf|jpe?g|png|gif|webp|svg|zip|docx?|xlsx?|mp4|ics|xml|css|js)$/i;

/**
 * Ordningen som undersitemappar läses i. Sidor först, sedan produkter och övrigt, sedan blogginlägg
 * (som kan vara mycket många). Kategorier, taggar och bilder sist: de sidorna läses ändå inte.
 */
function sitemapRank(url: string): number {
  if (/page|sida|sidor/i.test(url)) return 0;
  if (/product|produkt/i.test(url)) return 1;
  if (/post|inlagg|news|nyhet/i.test(url)) return 2;
  if (/categor|kategori|tag|author|attachment|media|image|video/i.test(url)) return 3;
  return 1;
}

/** Hittar webbplatsens sidor: från sitemapen om den finns, annars från länkarna på startsidan. */
async function discoverPages(deps: RefreshDeps): Promise<string[]> {
  const { config, fetchFn } = deps;
  const site = config.siteUrl.replace(/\/+$/, "");
  const max = config.limits.maxPages;
  const candidates = config.sitemapUrl ? [config.sitemapUrl] : [`${site}/sitemap.xml`, `${site}/sitemap_index.xml`, `${site}/wp-sitemap.xml`];

  for (const candidate of candidates) {
    let xml: string;
    try {
      xml = await fetchText(fetchFn, candidate);
    } catch (error) {
      // En sitemap som kunden själv har pekat ut ska finnas. De gissade adresserna får saknas.
      if (config.sitemapUrl) throw error;
      continue;
    }
    if (!/<sitemapindex[\s>]/i.test(xml)) return sitemapUrls(xml);

    // En sitemap som pekar vidare på flera andra. Läs högst fyra av dem.
    const children = sitemapUrls(xml).sort((a, b) => sitemapRank(a) - sitemapRank(b)).slice(0, 4);
    const urls: string[] = [];
    for (const child of children) {
      if (urls.length >= max) break;
      try {
        urls.push(...sitemapUrls(await fetchText(fetchFn, child)));
      } catch {
        /* en trasig undersitemap hoppas över */
      }
    }
    return urls;
  }

  // Ingen sitemap: startsidan och sidorna som den länkar till.
  const html = await fetchText(fetchFn, `${site}/`);
  const links = [...html.matchAll(/<a\s[^>]*?href\s*=\s*["']([^"']+)["']/gi)].flatMap((m) => {
    try {
      const url = new URL(m[1]!, `${site}/`);
      url.hash = "";
      url.search = "";
      return /^https?:$/.test(url.protocol) ? [url.toString()] : [];
    } catch {
      return [];
    }
  });
  return [`${site}/`, ...links];
}

/**
 * Sidor som inte ska läsas. En rad som slutar med * gäller allt under sökvägen,
 * till exempel "/en/*" för alla engelska sidor. Andra rader gäller bara just den sidan.
 */
export function excludedPaths(patterns: string[]): (path: string) => boolean {
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (!pattern) continue;
    if (pattern.endsWith("*")) {
      const prefix = normalizePath(pattern.slice(0, -1));
      if (prefix && prefix !== "/") prefixes.push(prefix);
    } else {
      const path = normalizePath(pattern);
      if (path) exact.add(path);
    }
  }
  return (path) => {
    const normalized = normalizePath(path);
    return exact.has(normalized) || prefixes.some((prefix) => normalized.startsWith(prefix));
  };
}

async function refreshIndex(deps: RefreshDeps): Promise<boolean> {
  const { kv, config } = deps;
  const siteHost = new URL(config.siteUrl).host.replace(/^www\./, "");
  const isExcluded = excludedPaths(config.excludePaths);
  const seen = new Set<string>();
  const urls = (await discoverPages(deps))
    .filter((url) => {
      try {
        const u = new URL(url);
        const path = normalizePath(u.pathname);
        if (u.host.replace(/^www\./, "") !== siteHost || isExcluded(path) || JUNK_PATH.test(u.pathname) || seen.has(path)) return false;
        seen.add(path);
        return true;
      } catch {
        return false;
      }
    })
    .slice(0, config.limits.maxPages);
  // En tom lista beror nästan säkert på ett tillfälligt fel. Då behåller vi den gamla.
  if (!urls.length) throw new Error("Hittade inga sidor på webbplatsen");

  const previous = await getPageUrls(kv);
  if (JSON.stringify(previous) === JSON.stringify(urls)) return false;

  await kv.put(KEYS.pages, JSON.stringify(urls));
  const current = new Set(urls.map(pageId));
  for (const old of previous) {
    if (!current.has(pageId(old))) await kv.delete(KEYS.source(pageId(old)));
  }
  return true;
}

async function refreshChatInfo(deps: RefreshDeps): Promise<boolean> {
  const { kv, config, fetchFn } = deps;
  const raw = await fetchText(fetchFn, config.chatInfoUrl);
  const pages = JSON.parse(raw) as { content?: { rendered?: string } }[];
  // Finns ingen Chattinfo-sida är chatten på och har ingen extra information.
  const html = Array.isArray(pages) && pages[0]?.content?.rendered ? pages[0].content.rendered : "";
  const text = html ? htmlToText(html, { baseUrl: config.siteUrl, region: "all" }) : "";
  const previous = (await kv.get(KEYS.chatInfo)) ?? "";
  if (previous === text) return false;
  await kv.put(KEYS.chatInfo, text);
  return true;
}

/** Största PDF-fil som läses. En meny från Canva är oftast 1–5 MB. */
const MAX_PDF_BYTES = 20_000_000;

async function fingerprint(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Läser en PDF-fil. Filen läses bara om den har ändrats sedan förra gången,
 * eftersom det tar längre tid än en vanlig sida.
 */
async function refreshPdf(def: SourceDef, deps: RefreshDeps, now: Date): Promise<boolean> {
  const { kv, fetchFn } = deps;
  let url = def.url;
  if (def.linkOn) {
    const page = await fetchText(fetchFn, def.linkOn.url);
    const found = findLink(page, def.linkOn.url, def.linkOn.text);
    if (!found) throw new Error(`Hittade ingen länk med texten "${def.linkOn.text}" på ${def.linkOn.url}`);
    url = found;
  }
  const response = await fetchFn(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (!response.arrayBuffer) throw new Error("Filen gick inte att hämta");
  // Storleken kontrolleras innan filen läses in, om webbplatsen talar om den.
  const announced = Number(response.headers?.get("content-length"));
  if (announced > MAX_PDF_BYTES) throw new Error("PDF-filen är för stor (högst 20 MB)");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_PDF_BYTES) throw new Error("PDF-filen är för stor (högst 20 MB)");

  const previous = await loadSource(kv, def.id);
  // Fingeravtrycket gäller både filen och inställningarna, så att ändrade inställningar läses om direkt.
  const print = `${await fingerprint(bytes)}:${await fingerprint(new TextEncoder().encode(JSON.stringify(def.extract ?? {})))}`;
  const publicUrl = def.linkOn ? url : (def.publicUrl ?? url);
  if (previous?.fingerprint === print && previous.title === def.title && previous.url === publicUrl) return false;
  // En fil som redan visat sig sakna text läses inte igen. Har kunden slagit på avskrift med AI
  // efter förra försöket, skrivs den av nu.
  const scan = canReadScanned(def, bytes, deps);
  const noText = def.optional ? await kv.get(KEYS.noText(print)) : null;
  if (noText && (noText === "ai" || !scan)) return false;

  // Servern antecknar vilken fil den börjar läsa. Om samma fil redan var påbörjad, utan att den sparades
  // och utan att något fel antecknades, avbröts läsningen (troligen av serverns tidsgräns). Det visas som ett fel,
  // och nästa gång försöker servern igen. Varje nyckel skrivs högst en gång per körning.
  const attemptKey = KEYS.attempt(def.id);
  if ((await kv.get(attemptKey)) === print) {
    if (!(await kv.get(KEYS.failure(def.id)))) {
      throw new Error("Läsningen av PDF-filen blev inte klar förra gången, troligen på grund av serverns tidsgräns. Den försöks igen.");
    }
  } else {
    await kv.put(attemptKey, print, { expirationTtl: 86_400 });
  }

  let text = applyLineOptions((await pdfToText(bytes)).split("\n"), def.extract ?? {}).join("\n").trim();
  if (!text && scan) text = await readScannedPdf(bytes, deps);
  if (!text && def.optional) {
    await kv.put(KEYS.noText(print), scan ? "ai" : "utan-ai", { expirationTtl: 30 * 86_400 });
    // Läsningen blev klar, så anteckningen om ett påbörjat försök behövs inte.
    await kv.delete(attemptKey);
    return false;
  }
  if (!text) throw new Error("PDF-filen innehåller ingen läsbar text. Den kan vara en bild.");
  if (previous && previous.text === text && previous.title === def.title && previous.url === publicUrl) {
    // Samma text i en ny fil. Spara bara det nya fingeravtrycket.
    await kv.put(KEYS.source(def.id), JSON.stringify({ ...previous, fingerprint: print }));
    return false;
  }
  const stored: SourceText = { id: def.id, title: def.title, url: publicUrl, text, changedAt: now.toISOString(), fingerprint: print };
  await kv.put(KEYS.source(def.id), JSON.stringify(stored));
  return true;
}

/** Om en fil utan text får skrivas av med AI: bara länkade PDF-filer, när kunden har slagit på det. */
function canReadScanned(def: SourceDef, bytes: Uint8Array, deps: RefreshDeps): boolean {
  return Boolean(deps.readScanned && deps.config.linkedPdfs?.readScanned && def.id.startsWith("pdf:") && bytes.length <= MAX_SCANNED_BYTES);
}

/**
 * En inskannad fil (bara bilder) skrivs av med AI. Görs en gång per fil: texten sparas med filens
 * fingeravtryck, och en misslyckad avskrift försöks inte igen förrän filen ändras.
 */
async function readScannedPdf(bytes: Uint8Array, deps: RefreshDeps): Promise<string> {
  const result = await deps.readScanned!(bytes);
  await deps.onCost?.(result.usage);
  const text = result.text.trim();
  return text ? `${SCANNED_NOTE}\n${text}` : "";
}

async function refreshSource(def: SourceDef, deps: RefreshDeps, now: Date): Promise<boolean> {
  if (def.kind === "pdf") return refreshPdf(def, deps, now);
  const { kv, fetchFn } = deps;
  const html = await fetchText(fetchFn, def.url);
  const pageText = htmlToText(html, { baseUrl: def.url, ...def.extract });
  // Filmerna på sidan kommer sist, under en egen rubrik, så att frågor om film hittar dem.
  const videos = deps.config.linkedVideos && pageText.trim() ? findVideos(html) : [];
  const text = videos.length ? `${pageText}\n\n## Filmer\n${videos.map((v) => `- Film på YouTube: ${v}`).join("\n")}` : pageText;
  // En sida som plötsligt saknar text beror troligen på ett fel. Då behåller vi den gamla.
  if (!text.trim()) {
    if (def.optional && !(await loadSource(kv, def.id))) return false;
    throw new Error("Sidan gav ingen text");
  }

  const previous = await loadSource(kv, def.id);
  const title = def.dedupe ? titleFromText(text, def.title) : def.title;
  const pdfs = deps.config.linkedPdfs?.on ? findPdfLinks(html, def.url, deps.config.siteUrl) : [];
  const samePdfs = JSON.stringify(previous?.pdfs ?? []) === JSON.stringify(pdfs);
  const english = findEnglishVersion(html, def.url, deps.config.siteUrl);
  if (previous && previous.text === text && previous.title === title && samePdfs && previous.english === english) return false;

  const stored: SourceText = {
    id: def.id,
    title,
    url: def.publicUrl ?? def.url,
    text,
    changedAt: now.toISOString(),
    ...(pdfs.length ? { pdfs } : {}),
    ...(english ? { english } : {}),
  };
  await kv.put(KEYS.source(def.id), JSON.stringify(stored));
  return true;
}

export interface RefreshOptions {
  /**
   * Bygg inte om kunskapen nu, utan markera att den behöver byggas om. Används när många källor läses
   * i rad: lagringen tillåter bara en skrivning per sekund till samma nyckel och svarar annars 429.
   * Kör finishRefresh när alla källor är lästa.
   */
  deferRebuild?: boolean;
}

/** Uppdaterar en källa. Om innehållet har ändrats byggs kunskapen om. */
export async function refreshOne(id: string, deps: RefreshDeps, options: RefreshOptions = {}): Promise<RefreshResult> {
  const now = deps.now ?? new Date();
  try {
    let changed: boolean;
    if (id === INDEX_ID) changed = await refreshIndex(deps);
    else if (id === CHAT_INFO_ID) changed = await refreshChatInfo(deps);
    else {
      const def = (await listSources(deps.kv, deps.config)).find((s) => s.id === id);
      if (!def) return { id, ok: false, changed: false, message: "Okänd källa" };
      changed = await refreshSource(def, deps, now);
    }
    // Ett tidigare fel kan betyda att källan sparades men att kunskapen aldrig byggdes om.
    // Om det inte går att ta bort felet just nu byggs kunskapen om ändå, så att den nya texten kommer med.
    let hadFailure: boolean;
    try {
      hadFailure = await markResult(deps.kv, id, null, now);
    } catch {
      hadFailure = true;
    }
    if (options.deferRebuild) {
      if ((changed || hadFailure) && !(await deps.kv.get(KEYS.stale))) await deps.kv.put(KEYS.stale, now.toISOString());
      return { id, ok: true, changed };
    }
    const stale = await deps.kv.get(KEYS.stale);
    if (changed || hadFailure || stale || !(await deps.kv.get(KEYS.knowledge))) {
      await rebuild({ ...deps, now });
      if (stale) await deps.kv.delete(KEYS.stale);
    }
    return { id, ok: true, changed };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await markResult(deps.kv, id, message, now);
    return { id, ok: false, changed: false, message };
  }
}

/**
 * Bygger om kunskapen en gång efter att flera källor har lästs med deferRebuild.
 * Utan force görs ingenting om markeringen saknas och kunskapen finns. Svarar om kunskapen byggdes om.
 *
 * force behövs eftersom den automatiska uppdateringen kan ha byggt om och tagit bort markeringen mitt i
 * körningen. Sidor som sparades efter det skulle annars inte komma med.
 */
export async function finishRefresh(deps: Pick<RefreshDeps, "kv" | "config" | "now">, force = false): Promise<boolean> {
  const stale = await deps.kv.get(KEYS.stale);
  if (!force && !stale && (await deps.kv.get(KEYS.knowledge))) return false;
  await rebuild(deps);
  if (stale) await deps.kv.delete(KEYS.stale);
  return true;
}

/**
 * Läser alla källor (sidlistan först, så att nya sidor kommer med) och bygger om kunskapen.
 * Två varv: PDF-filer som sidorna länkar till kommer med i listan först när kunskapen har byggts om.
 */
export async function refreshAll(deps: RefreshDeps): Promise<RefreshResult[]> {
  const results = [await refreshOne(INDEX_ID, deps, { deferRebuild: true })];
  const done = new Set([INDEX_ID]);
  for (let round = 0; round < 2; round++) {
    const ids = (await rotationIds(deps.kv, deps.config)).filter((id) => !done.has(id));
    if (round > 0 && !ids.length) break;
    for (const id of ids) {
      done.add(id);
      results.push(await refreshOne(id, deps, { deferRebuild: true }));
    }
    await finishRefresh(deps, results.some((r) => r.changed));
  }
  return results;
}

/** Väljer nästa källa utifrån klockan, så att alla uppdateras i tur och ordning. */
export function pickByTime(ids: string[], now: Date, intervalMinutes: number): string {
  const slot = Math.floor(now.getTime() / (intervalMinutes * 60_000));
  return ids[slot % ids.length]!;
}
