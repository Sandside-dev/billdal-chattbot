/**
 * Smart sökning. Stora webbplatser får inte plats i varje fråga till AI:n utan att bli dyra.
 * Då delas sidorna i bitar när kunskapen byggs, och vid varje fråga söks de bitar fram som
 * passar bäst. Bara de skickas till AI:n, tillsammans med de fasta uppgifterna och en
 * sidkarta med alla sidors titel och adress.
 *
 * Sökningen är en ordsökning (BM25, samma grundidé som sökmotorer använder) som klarar
 * svenska böjningar ("plogar", "plogen" och "plog" räknas som samma ord) och sammansatta ord
 * ("plog" hittar "snöplog" och "vikplogar"). Allt räknas inne i servern: inga nya tjänster,
 * ingen AI och ingen kostnad per sökning.
 *
 * Skriven utan externa bibliotek, så att den går att köra och testa var som helst.
 */
import type { SearchSynonym, SourceText } from "./types";

/** Byts när indexets form ändras, så att ett gammalt index byggs om i stället för att läsas fel. */
export const SEARCH_VERSION = 1;

/** En bit av en sida. */
export interface Chunk {
  /** Källans id, så att antalet bitar från samma sida kan begränsas. */
  source: string;
  /** Sidans titel. */
  title: string;
  url: string;
  /** Rubriken inom sidan som biten börjar under. Tom om biten börjar överst på sidan. */
  heading: string;
  text: string;
}

export interface SearchIndex {
  version: number;
  builtAt: string;
  /**
   * Det som alltid följer med varje fråga: fasta uppgifter, företagets egen information och
   * sidkartan. Texten är densamma mellan frågor, så att den kan cachas hos AI:n.
   */
  fixed: string;
  chunks: Chunk[];
  /** Ordstam → var den finns, som en platt lista: [bitens nummer, vikt, bitens nummer, vikt, …]. */
  postings: Record<string, number[]>;
  /** Hur lång varje bit är, räknat i viktade ord. */
  lengths: number[];
  /** Sidornas engelska versioner: svensk adress → engelsk adress. Används när besökaren skriver på ett annat språk. */
  englishUrls?: Record<string, string>;
}

/** Bitarna blir högst så här långa. En kort sida blir en enda bit, så att en produkt hålls ihop. */
export const CHUNK_MAX_CHARS = 2400;
/** Så mycket text från sökningen som skickas med en fråga, om inget annat är inställt. */
export const DEFAULT_CONTEXT_CHARS = 14_000;
/** Högst så många bitar per fråga. */
const MAX_HITS = 8;
/** Högst så många bitar från samma sida. */
const MAX_PER_SOURCE = 3;
/** En bit räknas bara om den får minst så stor andel av den bästa bitens poäng. */
const MIN_SHARE = 0.2;
/**
 * Bitar ur PDF-filer som sidorna länkar till (bruksanvisningar med mera) väger lite mindre än sidorna,
 * och högst så många följer med. Bruksanvisningarna är långa och nämner produktnamnet ofta. Utan det
 * trängde de undan produktsidan, där till exempel vikten står.
 */
const LINKED_PDF_FACTOR = 0.7;
const MAX_LINKED_PDF_HITS = 4;
/** Frågor om dokumenten själva. Då gäller inte begränsningen ovan. */
const DOCUMENT_QUESTION = /bruksanvisning|manual|instruktion|reservdel|produktblad|datablad|handbok|pdf/i;

// ---------------------------------------------------------------------------
// Ord och ordstammar
// ---------------------------------------------------------------------------

/** Vanliga ord som inte säger något om vad frågan handlar om. */
const STOPWORDS = new Set(
  (
    "och i att det som en på är av för med till den har de inte om ett men var jag sig från vi så kan man när år hon nu du ni mig dig " +
    "vad hur vem vilka vilken vilket finns fanns ska skulle vill ville kunna kunde får fick ha hade blir bli blev varit vara där här " +
    "eller också även bara mycket mer mest någon något några alla allt andra annan annat dessa denna detta dem deras er ert era min mitt " +
    "mina din ditt dina sin sitt sina vår vårt våra hans hennes dess ut upp in över under efter innan sedan då än utan mot vid hos genom " +
    "hej tack snälla gärna undrar fråga frågor kolla berätta veta vet tror tycker behöver behov skulle typ " +
    // Hur besökaren vill ha kontakt säger inget om ämnet ("ringa" skulle annars hitta "brunnsring").
    "ring ringa ringer ringde mejla mejlar maila mailar mejl mail " +
    "the a an and or of to in on for with is are be can you your we our it this that what how which do does have has"
  ).split(/\s+/),
);

const VOWELS = new Set("aeiouyäåö");

/** Ändelser som tas bort i första steget, längst först (Snowballs algoritm för svenska). */
const STEP1_SUFFIXES = [
  "heterna", "hetens", "anden", "andes", "andet", "arens", "arnas", "ernas", "heten", "heter", "ornas",
  "ande", "ades", "aren", "arna", "arne", "aste", "erna", "erns", "orna",
  "ade", "are", "ast", "ens", "ern", "het",
  "ad", "ar", "as", "at", "en", "er", "es", "or",
  "a", "e",
];
const S_ENDING = new Set("bcdfghjklmnoprtvy");
const STEP2_ENDINGS = ["dd", "gd", "nn", "dt", "gt", "kt", "tt"];

/** Var den del av ordet börjar där ändelser får tas bort (R1 i Snowball). */
function regionStart(word: string): number {
  for (let i = 1; i < word.length; i++) {
    if (!VOWELS.has(word[i]!) && VOWELS.has(word[i - 1]!)) return Math.max(i + 1, 3);
  }
  return word.length;
}

/**
 * Ordets stam på svenska, enligt Snowballs algoritm: "plogarna" och "plogen" blir "plog",
 * "lyftsaxar" blir "lyftsax". Ord med siffror lämnas som de är, till exempel "ks250".
 */
export function stem(word: string): string {
  if (word.length < 4 || /\d/.test(word)) return word;
  let w = word;
  const r1 = regionStart(w);
  // Steg 1: böjningsändelser.
  let removed = false;
  for (const suffix of STEP1_SUFFIXES) {
    if (w.endsWith(suffix) && w.length - suffix.length >= r1) {
      w = w.slice(0, -suffix.length);
      removed = true;
      break;
    }
  }
  if (!removed && w.endsWith("s") && w.length - 1 >= r1 && S_ENDING.has(w[w.length - 2]!)) w = w.slice(0, -1);
  // Steg 2: dubbelteckning i slutet, till exempel "-dd" och "-tt".
  if (STEP2_ENDINGS.some((e) => w.endsWith(e) && w.length - e.length >= r1)) w = w.slice(0, -1);
  // Steg 3: avledningar.
  if (w.endsWith("fullt") && w.length - 5 >= r1) w = w.slice(0, -1);
  else if (w.endsWith("löst") && w.length - 4 >= r1) w = w.slice(0, -1);
  else if (w.endsWith("lig") && w.length - 3 >= r1) w = w.slice(0, -3);
  else if (w.endsWith("els") && w.length - 3 >= r1) w = w.slice(0, -3);
  else if (w.endsWith("ig") && w.length - 2 >= r1) w = w.slice(0, -2);
  return w;
}

const WORD = /[\p{L}\p{N}]+(?:[-–][\p{L}\p{N}]+)*/gu;

/**
 * Orden i en text, med små bokstäver. Ord med bindestreck ger både delarna och hela ordet
 * utan bindestreck, så att "Midi-8" hittas både som "midi" och som "midi8".
 */
export function words(text: string): string[] {
  const out: string[] = [];
  for (const match of text.toLowerCase().normalize("NFC").matchAll(WORD)) {
    const token = match[0];
    if (/[-–]/.test(token)) {
      const parts = token.split(/[-–]/).filter(Boolean);
      out.push(...parts, parts.join(""));
    } else {
      out.push(token);
    }
  }
  return out;
}

/** Ordstammarna i en text, utan vanliga småord. Samma ord ger samma stam överallt. */
export function terms(text: string, cache?: Map<string, string>): string[] {
  const out: string[] = [];
  for (const word of words(text)) {
    if (STOPWORDS.has(word) || (word.length < 2 && !/\d/.test(word))) continue;
    let s = cache?.get(word);
    if (s === undefined) {
      s = stem(word);
      cache?.set(word, s);
    }
    out.push(s);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bitar
// ---------------------------------------------------------------------------

interface Block {
  heading: string;
  lines: string[];
}

function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  let current: Block = { heading: "", lines: [] };
  for (const line of text.split("\n")) {
    if (line.startsWith("#")) {
      if (current.lines.length) blocks.push(current);
      current = { heading: line.replace(/^#+\s*/, "").trim(), lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.length) blocks.push(current);
  return blocks;
}

/** Delar en för lång text vid radbrytningar, så att ingen del blir längre än `max`. */
function splitLong(lines: string[], max: number): string[][] {
  const parts: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const raw of lines) {
    // En enda rad som är längre än gränsen delas vid ett mellanslag.
    const pieces: string[] = [];
    let line = raw;
    while (line.length > max) {
      const cut = line.lastIndexOf(" ", max);
      const at = cut > max / 2 ? cut : max;
      pieces.push(line.slice(0, at));
      line = line.slice(at).trimStart();
    }
    pieces.push(line);
    for (const piece of pieces) {
      if (size + piece.length + 1 > max && current.length) {
        parts.push(current);
        current = [];
        size = 0;
      }
      current.push(piece);
      size += piece.length + 1;
    }
  }
  if (current.length) parts.push(current);
  return parts;
}

/**
 * Delar en sida i bitar efter rubrikerna. En sida som är kortare än gränsen blir en enda bit.
 * Korta avsnitt slås ihop med nästa, långa avsnitt delas vid radbrytningar.
 */
export function chunkSource(source: Pick<SourceText, "id" | "title" | "url" | "text">, max = CHUNK_MAX_CHARS): Chunk[] {
  const text = source.text.trim();
  if (!text) return [];
  const make = (heading: string, lines: string[]): Chunk => ({ source: source.id, title: source.title, url: source.url, heading, text: lines.join("\n").trim() });
  if (text.length <= max) return [make("", text.split("\n"))];

  const chunks: Chunk[] = [];
  let lines: string[] = [];
  let heading = "";
  let size = 0;
  const flush = () => {
    if (lines.join("").trim()) chunks.push(make(heading, lines));
    lines = [];
    size = 0;
  };
  for (const block of blocksOf(text)) {
    const blockSize = block.lines.join("\n").length + 1;
    if (blockSize > max) {
      flush();
      for (const part of splitLong(block.lines, max)) {
        heading = block.heading;
        lines = part;
        flush();
      }
      continue;
    }
    if (size + blockSize > max) flush();
    if (!lines.length) heading = block.heading;
    lines.push(...block.lines);
    size += blockSize;
  }
  flush();
  return chunks.filter((c) => c.text);
}

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

/** Ord i sidans titel väger tre gånger så mycket som ord i texten, ord i rubriken två gånger. */
const TITLE_WEIGHT = 3;
const HEADING_WEIGHT = 2;

export interface SearchInput {
  sources: Pick<SourceText, "id" | "title" | "url" | "text">[];
  /** Det som alltid ska följa med varje fråga. */
  fixed: string;
  now: Date;
  englishUrls?: Record<string, string>;
}

/** Bygger sökindexet av alla sidor. Görs när kunskapen byggs om, inte när någon frågar. */
export function buildSearchIndex(input: SearchInput): SearchIndex {
  const chunks = input.sources.flatMap((s) => chunkSource(s));
  const cache = new Map<string, string>();
  const postings: Record<string, number[]> = Object.create(null);
  const lengths: number[] = [];
  chunks.forEach((chunk, i) => {
    const weights = new Map<string, number>();
    const add = (text: string, weight: number) => {
      for (const term of terms(text, cache)) weights.set(term, (weights.get(term) ?? 0) + weight);
    };
    add(chunk.title, TITLE_WEIGHT);
    if (chunk.heading && chunk.heading !== chunk.title) add(chunk.heading, HEADING_WEIGHT);
    add(chunk.text, 1);
    let length = 0;
    for (const [term, weight] of weights) {
      (postings[term] ??= []).push(i, weight);
      length += weight;
    }
    lengths.push(length);
  });
  const english = input.englishUrls && Object.keys(input.englishUrls).length ? { englishUrls: input.englishUrls } : {};
  return { version: SEARCH_VERSION, builtAt: input.now.toISOString(), fixed: input.fixed, chunks, postings, lengths, ...english };
}

/**
 * Rubriker i produktsidornas tekniska uppgifter som är värda att ha med i sidkartan: kapacitet,
 * lyfthöjd, vikt, mått, volym, drift och artikelnummer. Andra rubriker hoppas över.
 */
const KEY_FACT = /^(maxlast|max last|lyftkapacitet|kapacitet|max lyfthöjd.*|lyfthöjd|arbetshöjd|vikt|maskinvikt|egenvikt|saxens egenvikt|bredd|maskinbredd|arbetsbredd|lastbredd.*|öppningsmått|längd|maskinlängd|höjd|maskinhöjd|volym|lastvolym|motor\/drift|artikel ?nr|artikelnummer)$/i;
/** Högst så många tekniska uppgifter per sida i sidkartan. */
const MAX_KEY_FACTS = 8;

/**
 * De viktigaste tekniska uppgifterna på en sida, till exempel "Maxlast 600 kg; Vikt 55 kg".
 * Uppgifterna står på produktsidorna som en rubrik med kolon och värdet på nästa rad
 * ("Maxlast:" och sedan "600 kg"), eller på samma rad ("Maxlast: 600 kg").
 */
export function keyFacts(text: string): string {
  const lines = text.split("\n").map((l) => l.replace(/\s+/g, " ").trim());
  const facts: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length && facts.length < MAX_KEY_FACTS; i++) {
    const line = lines[i]!;
    const same = line.match(/^([^:]{2,40}):\s*(\S.{0,48})$/);
    const label = same ? same[1]!.trim() : line.endsWith(":") ? line.slice(0, -1).trim() : "";
    if (!label || !KEY_FACT.test(label)) continue;
    const value = same ? same[2]!.trim() : (lines[i + 1] ?? "");
    if (!value || value.endsWith(":") || value.length > 50 || seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    facts.push(`${label} ${value}`);
  }
  // CE-märkningen står i löptext, inte som en teknisk uppgift. Med den kan AI:n lista alla CE-märkta produkter.
  if (/\bCE-märkt/i.test(text)) facts.push("CE-märkt");
  return facts.join("; ");
}

/**
 * Sidkartan: alla sidors titel och adress, sorterade efter adress så att till exempel alla
 * produkter hamnar tillsammans. AI:n kan då hänvisa till rätt sida även när sökningen inte hittade den.
 * Har sidan tekniska uppgifter kommer de viktigaste efter adressen, så att AI:n kan jämföra alla
 * produkter (till exempel vilken glaslyft som lyfter mest) även när sökningen bara hittade några.
 */
export function siteMap(sources: (Pick<SourceText, "title" | "url"> & { text?: string })[], categories?: Map<string, string[]>): string {
  const seen = new Set<string>();
  const rows: [string, string][] = [];
  for (const s of sources) {
    if (!s.url || seen.has(s.url)) continue;
    seen.add(s.url);
    // PDF-filernas uppgifter står redan på produktsidan. I sidkartan räcker titeln och adressen.
    const isPdf = /\.pdf$/i.test(s.url);
    const inCategories = categories?.get(s.url);
    const facts = [inCategories?.length ? `Kategori ${inCategories.join(", ")}` : "", s.text && !isPdf ? keyFacts(s.text) : ""].filter(Boolean).join("; ");
    rows.push([s.url, `- ${s.title.replace(/\s+/g, " ").trim()}: ${s.url}${facts ? ` (${facts})` : ""}`]);
  }
  rows.sort((a, b) => a[0].localeCompare(b[0], "sv"));
  return rows.map(([, row]) => row).join("\n");
}

/**
 * Vilka kategorier varje sida hör till, utifrån kategorisidorna. En kategorisida listar sina produkter
 * som "Glaslyft 400 (https://…/produkter/glaslyft-400/)". Länkar till andra kategorisidor räknas inte,
 * eftersom varje kategorisida också har en meny med alla kategorier.
 */
export function productCategories(sources: (Pick<SourceText, "title" | "url"> & { text?: string })[], categoryPath: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const known = new Set(sources.map((s) => s.url));
  const inCategory = (url: string) => {
    try {
      return new URL(url).pathname.startsWith(categoryPath);
    } catch {
      return false;
    }
  };
  for (const page of sources) {
    if (!page.text || !inCategory(page.url)) continue;
    const name = page.title.replace(/\s+/g, " ").trim();
    for (const match of page.text.matchAll(/\((https?:\/\/[^\s)]+)\)/g)) {
      const url = match[1]!;
      if (inCategory(url) || !known.has(url)) continue;
      const list = result.get(url) ?? [];
      if (!list.includes(name)) list.push(name);
      result.set(url, list);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Sökning
// ---------------------------------------------------------------------------

/** En text att söka efter, med hur mycket den väger. Den senaste frågan väger mest. */
export interface QueryPart {
  text: string;
  weight: number;
}

export interface SearchHit {
  chunk: Chunk;
  score: number;
}

export interface SearchOptions {
  /** Högst så många tecken text från bitarna. */
  maxChars?: number;
  maxHits?: number;
}

/** Var ett ord finns. Bara indexets egna ord räknas, aldrig namn som alla JavaScript-objekt har (till exempel "constructor"). */
function postingsOf(index: SearchIndex, term: string): number[] | undefined {
  return Object.hasOwn(index.postings, term) ? index.postings[term] : undefined;
}

// Orden i indexet, kortast först, så att närliggande ord hittas före långa sammansättningar.
const vocabularies = new WeakMap<SearchIndex, string[]>();

function vocabulary(index: SearchIndex): string[] {
  let vocab = vocabularies.get(index);
  if (!vocab) {
    vocab = Object.keys(index.postings).filter((w) => Object.hasOwn(index.postings, w)).sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
    vocabularies.set(index, vocab);
  }
  return vocab;
}

/** Hur mycket ett ord i frågan räknas för ett ord i indexet: helt för samma ord, mindre för sammansättningar. */
function expand(term: string, index: SearchIndex): [string, number][] {
  const out: [string, number][] = [];
  if (postingsOf(index, term)) out.push([term, 1]);
  // Ett tal skrivet med bokstaven o i stället för nollor: "4oo" och "1o00" söks också som "400" och "1000".
  if (/^\d[\do]*o[\do]*$/.test(term)) {
    const digits = term.replace(/o/g, "0");
    if (postingsOf(index, digits)) out.push([digits, 1]);
  }
  if (term.length < 4 || /\d/.test(term)) return out;
  let added = 0;
  for (const word of vocabulary(index)) {
    if (word.length <= term.length) continue;
    if (word.length > term.length + 16) break;
    if (word.startsWith(term)) {
      // "körkort" → "körkortet" är nästan samma ord. "plog" → "plogblad" är ett nytt ord.
      out.push([word, word.length - term.length <= 3 ? 0.9 : 0.5]);
    } else if (word.endsWith(term)) {
      // "plog" → "snöplog", "vikplog": samma sak med ett förled.
      out.push([word, 0.7]);
    } else continue;
    if (++added >= 40) break;
  }
  // Ett sammansatt ord i frågan som inte finns i indexet delas i två ord som finns:
  // "snöplogar" → "snö" + "plog", "körkortspaket" → "körkort" + "paket".
  if (!postingsOf(index, term) && term.length >= 7) {
    for (let cut = 3; cut <= term.length - 3; cut++) {
      const head = term.slice(0, cut);
      const tail = term.slice(cut);
      const heads = [head, head.endsWith("s") ? head.slice(0, -1) : ""].filter((h) => h.length >= 3);
      const tailStem = stem(tail);
      for (const h of heads) {
        if (postingsOf(index, h) && (postingsOf(index, tailStem) || postingsOf(index, tail))) {
          out.push([h, 0.4], [postingsOf(index, tailStem) ? tailStem : tail, 0.6]);
          return out;
        }
      }
    }
  }
  return out;
}

/** Söker fram de bitar som passar frågan bäst. Ger en tom lista om inget ord i frågan finns i indexet. */
export function search(index: SearchIndex, query: QueryPart[], options: SearchOptions = {}): SearchHit[] {
  const maxChars = options.maxChars ?? DEFAULT_CONTEXT_CHARS;
  const maxHits = options.maxHits ?? MAX_HITS;
  const n = index.chunks.length;
  if (!n) return [];

  // Varje ordstam räknas en gång, med den högsta vikten den har i någon del av frågan.
  const wanted = new Map<string, number>();
  for (const part of query) {
    for (const term of terms(part.text)) wanted.set(term, Math.max(wanted.get(term) ?? 0, part.weight));
  }
  if (!wanted.size) return [];

  const avg = index.lengths.reduce((sum, l) => sum + l, 0) / n || 1;
  const k1 = 1.2;
  const b = 0.75;
  const scores = new Float64Array(n);
  const best = new Float64Array(n);
  for (const [term, weight] of wanted) {
    // Ett ord i frågan räknas en gång per bit, med det bästa av ordet själv och dess böjningar och
    // sammansättningar. Annars skulle en sida med många ord på "lyft-" vinna över sidan som faktiskt
    // handlar om det besökaren frågar efter.
    best.fill(0);
    for (const [word, factor] of expand(term, index)) {
      const list = postingsOf(index, word)!;
      const df = list.length / 2;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      for (let i = 0; i < list.length; i += 2) {
        const chunk = list[i]!;
        const tf = list[i + 1]!;
        const norm = tf + k1 * (1 - b + (b * index.lengths[chunk]!) / avg);
        const value = factor * idf * ((tf * (k1 + 1)) / norm);
        if (value > best[chunk]!) best[chunk] = value;
      }
    }
    for (let i = 0; i < n; i++) if (best[i]! > 0) scores[i]! += weight * best[i]!;
  }

  const aboutDocuments = query.some((part) => part.weight >= 1 && DOCUMENT_QUESTION.test(part.text));
  const isLinkedPdf = (i: number) => index.chunks[i]!.source.startsWith("pdf:");
  if (!aboutDocuments) for (let i = 0; i < n; i++) if (scores[i]! > 0 && isLinkedPdf(i)) scores[i]! *= LINKED_PDF_FACTOR;

  const ranked = [...scores.keys()].filter((i) => scores[i]! > 0).sort((a, c) => scores[c]! - scores[a]!);
  if (!ranked.length) return [];
  const floor = scores[ranked[0]!]! * MIN_SHARE;
  const hits: SearchHit[] = [];
  const perSource = new Map<string, number>();
  let used = 0;
  let pdfHits = 0;
  for (const i of ranked) {
    if (hits.length >= maxHits || scores[i]! < floor) break;
    const chunk = index.chunks[i]!;
    const count = perSource.get(chunk.source) ?? 0;
    if (count >= MAX_PER_SOURCE) continue;
    if (!aboutDocuments && isLinkedPdf(i) && pdfHits >= MAX_LINKED_PDF_HITS) continue;
    // Den bästa biten följer alltid med, även om den ensam är längre än gränsen.
    if (hits.length && used + chunk.text.length > maxChars) continue;
    hits.push({ chunk, score: scores[i]! });
    if (isLinkedPdf(i)) pdfHits++;
    perSource.set(chunk.source, count + 1);
    used += chunk.text.length;
  }
  return hits;
}

/**
 * Vad som söks efter i ett samtal. Den senaste frågan väger mest. Tidigare frågor och det senaste
 * svaret väger mindre men gör att följdfrågor som "vad väger den?" hittar rätt produkt.
 */
export function queryFromHistory(history: { role: "user" | "assistant"; content: string }[], synonyms: SearchSynonym[] = []): QueryPart[] {
  const parts: QueryPart[] = [];
  // Synonymer för ord i den senaste frågan, till exempel "renoverade" → "remanufacturing".
  const question = (history[history.length - 1]?.role === "user" ? history[history.length - 1]!.content : "").toLowerCase();
  const words = question.split(/[^\p{L}\p{N}-]+/u).filter(Boolean);
  const extra = synonyms.filter((s) => words.some((w) => w.startsWith(s.word))).map((s) => s.also);
  if (extra.length) parts.push({ text: extra.join(" "), weight: 1 });
  const last = history.length - 1;
  const limit = parts.length + 4;
  for (let i = last; i >= 0 && parts.length < limit; i--) {
    const m = history[i]!;
    const age = last - i;
    if (m.role === "user") parts.push({ text: m.content, weight: age === 0 ? 1 : age <= 2 ? 0.45 : 0.25 });
    else if (age === 1) parts.push({ text: m.content, weight: 0.3 });
  }
  return parts;
}

/**
 * Byter länkar till svenska sidor mot sidornas engelska versioner, när de finns. Används när besökaren
 * skriver på ett annat språk än svenska, danska eller norska. Bara adresser som sidorna själva anger byts in.
 */
export function useEnglishLinks(reply: string, englishUrls: Record<string, string>): string {
  return reply.replace(/https?:\/\/[^\s<>()[\]"']+/g, (url) => {
    const trail = url.match(/[.,;:!?]+$/)?.[0] ?? "";
    const bare = trail ? url.slice(0, -trail.length) : url;
    const english = englishUrls[bare] ?? englishUrls[bare.endsWith("/") ? bare.slice(0, -1) : `${bare}/`];
    return english ? english + trail : url;
  });
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** Bitarna som text till AI:n, med sidans titel och adress. */
export function hitsText(hits: SearchHit[]): string {
  return hits
    .map(({ chunk }) => {
      const heading = chunk.heading && chunk.heading !== chunk.title ? ` avsnitt="${escapeAttr(chunk.heading)}"` : "";
      return `<utdrag titel="${escapeAttr(chunk.title)}"${heading} adress="${escapeAttr(chunk.url)}">\n${chunk.text}\n</utdrag>`;
    })
    .join("\n\n");
}
