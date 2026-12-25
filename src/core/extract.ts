/**
 * Gör om en webbsidas HTML till ren text som chatten kan läsa.
 *
 * Skriven utan externa bibliotek och utan Cloudflare-specifika funktioner,
 * så att den går att köra och testa var som helst.
 */

export interface ExtractOptions {
  /** Sidans adress. Används för att göra relativa länkar fullständiga. */
  baseUrl: string;
  /**
   * Vilken del av sidan som ska läsas:
   * - "page": innehållet mellan sidhuvud och sidfot
   * - "footer": bara sidfoten
   * - "all": hela sidan
   */
  region?: "page" | "footer" | "all";
  /** Element vars class eller id innehåller något av orden hoppas över helt. */
  skipClassOrId?: string[];
  /** Taggar som hoppas över helt (utöver script, style med flera). */
  skipTags?: string[];
  /** Läs även element som är markerade som dolda, till exempel villkor som visas i en ruta. */
  includeHidden?: boolean;
  /** Behåll bara texten efter den första raden som börjar så här. */
  startAfterLine?: string;
  /** Behåll texten från och med den första raden som börjar så här. */
  startAtLine?: string;
  /** Behåll bara texten före den första raden (efter starten) som börjar så här. */
  endBeforeLine?: string;
  /** Rader som matchar något av mönstren tas bort. Mönstren får skrivas som text, så att de kan sparas. */
  dropLines?: (RegExp | string)[];
}

const ALWAYS_SKIP_TAGS = new Set(["script", "style", "noscript", "svg", "template", "iframe", "select", "button", "head"]);
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "dd", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "h1", "h2", "h3",
  "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul", "br",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rarr: "→", larr: "←",
  aring: "å", auml: "ä", ouml: "ö", Aring: "Å", Auml: "Ä", Ouml: "Ö", eacute: "é", Eacute: "É", uuml: "ü", Uuml: "Ü",
  laquo: "«", raquo: "»", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", bdquo: "„", bull: "•", middot: "·", copy: "©", shy: "",
  sect: "§", para: "¶", deg: "°", euro: "€", pound: "£", times: "×", frac12: "½", reg: "®", trade: "™", prime: "′",
  aacute: "á", agrave: "à", egrave: "è", ccedil: "ç", ntilde: "ñ", oslash: "ø", Oslash: "Ø", aelig: "æ", AElig: "Æ",
  iacute: "í", oacute: "ó", uacute: "ú", ecirc: "ê", ocirc: "ô", acirc: "â", euml: "ë", iuml: "ï",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    }
    return NAMED_ENTITIES[code] ?? whole;
  });
}

const ATTR_PATTERNS = new Map<string, RegExp>();

function attr(attrs: string, name: string): string | undefined {
  if (!attrs.includes(name)) return undefined;
  let pattern = ATTR_PATTERNS.get(name);
  if (!pattern) {
    pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
    ATTR_PATTERNS.set(name, pattern);
  }
  const m = pattern.exec(attrs);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? "") : undefined;
}

/** Väljer ut den del av sidan som ska läsas. */
function selectRegion(html: string, region: ExtractOptions["region"]): string {
  if (region === "all") return html;
  const lower = html.toLowerCase();
  const footerStart = lower.lastIndexOf("<footer");
  if (region === "footer") {
    if (footerStart === -1) return "";
    const footerEnd = lower.indexOf("</footer>", footerStart);
    return html.slice(footerStart, footerEnd === -1 ? undefined : footerEnd);
  }
  const mainStart = lower.indexOf("<main");
  if (mainStart !== -1) {
    const mainEnd = lower.lastIndexOf("</main>");
    return html.slice(mainStart, mainEnd === -1 ? undefined : mainEnd);
  }
  const headerEnd = lower.indexOf("</header>");
  const bodyStart = lower.indexOf("<body");
  const start = headerEnd !== -1 ? headerEnd + "</header>".length : Math.max(bodyStart, 0);
  const end = footerStart > start ? footerStart : html.length;
  return html.slice(start, end);
}

/**
 * Cloudflare kan dölja e-postadresser för robotar ("[email protected]"). Adressen står kodad
 * i sidan och avkodas här, så att chatten ser den precis som en besökare gör.
 */
function decodeCloudflareEmail(hex: string): string {
  const key = parseInt(hex.slice(0, 2), 16);
  let out = "";
  for (let i = 2; i + 1 < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
  return /^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(out) ? out : "";
}

function revealEmails(html: string): string {
  if (!html.includes("data-cfemail") && !html.includes("email-protection#")) return html;
  return html
    .replace(/<(span|a)\b[^>]*?data-cfemail\s*=\s*["']([0-9a-fA-F]+)["'][^>]*>[\s\S]*?<\/\1>/gi, (whole, _tag: string, hex: string) => decodeCloudflareEmail(hex) || whole)
    .replace(/<a\b[^>]*?href\s*=\s*["'][^"']*\/cdn-cgi\/l\/email-protection#([0-9a-fA-F]+)["'][^>]*>([\s\S]*?)<\/a>/gi, (whole, hex: string, inner: string) => {
      const email = decodeCloudflareEmail(hex);
      if (!email) return whole;
      return inner.includes(email) ? inner : `${inner} (${email})`;
    });
}

function resolveUrl(href: string, baseUrl: string): string | undefined {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#") || /^(mailto|tel|javascript|data):/i.test(trimmed)) return undefined;
  if (trimmed.includes("/cdn-cgi/l/email-protection")) return undefined;
  try {
    const url = new URL(trimmed, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    // En länk till samma sida (bara ett ankare) tillför inget.
    const base = new URL(baseUrl);
    if (url.origin === base.origin && url.pathname === base.pathname && url.search === base.search) return undefined;
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

/** Gör om HTML till textrader med rubriker (#), punktlistor (-) och länkar inom parentes. */
export function htmlToLines(html: string, options: ExtractOptions): string[] {
  const source = selectRegion(revealEmails(html), options.region ?? "page");
  const skipTags = new Set([...ALWAYS_SKIP_TAGS, ...(options.skipTags ?? []).map((t) => t.toLowerCase())]);
  const skipWords = (options.skipClassOrId ?? []).map((w) => w.toLowerCase());

  const lowerSource = source.toLowerCase();

  const lines: string[] = [];
  let current = "";
  let prefix = "";
  const flush = () => {
    const text = current.replace(/[ \t\r\n ]+/g, " ").trim();
    // Prefixet (rubrik eller punkt) ligger kvar tills det finns text att sätta det på.
    if (text) {
      lines.push(prefix + text);
      prefix = "";
    }
    current = "";
  };

  // När vi är inne i ett element som ska hoppas över räknar vi bara taggar med samma namn.
  // Det tål HTML där p- eller li-taggar inte stängs.
  let skipTag = "";
  let skipDepth = 0;
  /** Sant när en frågeknapp själv satte rubrikmarkeringen. */
  let accordionPrefix = false;
  const links: (string | undefined)[] = [];
  let linkTextStart = 0;

  const tagPattern = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|<|[^<]+/g;
  let m: RegExpExecArray | null;
  while ((m = tagPattern.exec(source)) !== null) {
    const whole = m[0];
    if (whole.startsWith("<!--")) continue;
    const name = m[2]?.toLowerCase();

    if (!name) {
      if (!skipDepth) current += decodeEntities(whole);
      continue;
    }
    const closing = m[1] === "/";
    const attrs = m[3] ?? "";
    const selfClosing = VOID_TAGS.has(name) || attrs.trimEnd().endsWith("/");

    if (skipDepth) {
      if (name === skipTag && !selfClosing) skipDepth += closing ? -1 : 1;
      continue;
    }

    if (!closing) {
      // Råtextelement: hoppa direkt till sluttaggen så att innehållet aldrig tolkas som HTML.
      if (name === "script" || name === "style") {
        const end = lowerSource.indexOf(`</${name}`, tagPattern.lastIndex);
        tagPattern.lastIndex = end === -1 ? source.length : end;
        continue;
      }
      const classAndId = `${attr(attrs, "class") ?? ""} ${attr(attrs, "id") ?? ""}`.toLowerCase();
      const hidden = !options.includeHidden && (/(?:^|\s)hidden(?:\s|=|$)/i.test(attrs) || attr(attrs, "aria-hidden") === "true");
      // En knapp som fäller ut ett svar (vanliga frågor) innehåller frågan. Den läses som en rubrik.
      // Bara knappar som ligger i en rubrik eller är märkta som fråga eller dragspel räknas,
      // så att menyknappar och "Visa mer" fortfarande hoppas över.
      const accordion =
        name === "button" &&
        attr(attrs, "aria-expanded") !== undefined &&
        (prefix.startsWith("#") || /accordion|faq|collaps|question|fraga/.test(classAndId));
      if (accordion && !hidden && !skipWords.some((w) => classAndId.includes(w))) {
        flush();
        accordionPrefix = !prefix;
        if (!prefix) prefix = "### ";
        continue;
      }
      if (skipTags.has(name) || hidden || skipWords.some((w) => classAndId.includes(w))) {
        if (!selfClosing) {
          skipTag = name;
          skipDepth = 1;
        }
        continue;
      }
    }

    if (name === "a") {
      if (!closing) {
        links.push(resolveUrl(attr(attrs, "href") ?? "", options.baseUrl));
        linkTextStart = current.length;
      } else {
        const url = links.pop();
        const text = current.slice(linkTextStart).trim();
        if (url && text && !text.includes(url)) current += ` (${url})`;
      }
      continue;
    }

    if (name === "button" && closing) {
      // En knapp utan text (till exempel bara en pil) får inte göra nästa stycke till en rubrik.
      const empty = !current.trim();
      flush();
      if (empty && accordionPrefix) prefix = "";
      accordionPrefix = false;
      continue;
    }

    if (BLOCK_TAGS.has(name)) {
      flush();
      if (!closing) {
        const heading = /^h([1-6])$/.exec(name);
        if (heading) prefix = "#".repeat(Number(heading[1])) + " ";
        else if (name === "li") prefix = "- ";
      } else if (/^h[1-6]$/.test(name) || name === "li") {
        prefix = "";
      }
    }
  }
  flush();

  return applyLineOptions(lines, options);
}

/** Radens text utan rubrik- eller punktmarkering. */
function bare(line: string): string {
  return line.replace(/^(?:#+|-)\s+/, "");
}

/** Filtrerar rader enligt start-, slut- och borttagningsreglerna. Används också för text ur PDF-filer. */
export function applyLineOptions(lines: string[], options: Omit<ExtractOptions, "baseUrl">): string[] {
  let result = lines;
  const indexOf = (marker: string, from: string[]) => from.findIndex((l) => bare(l).startsWith(marker));
  if (options.startAfterLine) {
    const i = indexOf(options.startAfterLine, result);
    result = i === -1 ? [] : result.slice(i + 1);
  }
  if (options.startAtLine) {
    const i = indexOf(options.startAtLine, result);
    result = i === -1 ? [] : result.slice(i);
  }
  if (options.endBeforeLine) {
    const i = indexOf(options.endBeforeLine, result);
    if (i !== -1) result = result.slice(0, i);
  }
  if (options.dropLines?.length) {
    const patterns = options.dropLines.flatMap((p) => {
      if (typeof p !== "string") return [p];
      try {
        return [new RegExp(p)];
      } catch {
        return []; // ett felskrivet mönster hoppas över
      }
    });
    result = result.filter((l) => !patterns.some((p) => p.test(bare(l))));
  }
  // Ta bort rader som upprepas direkt efter varandra.
  return result.filter((l, i) => i === 0 || l !== result[i - 1]);
}

export function htmlToText(html: string, options: ExtractOptions): string {
  return htmlToLines(html, options).join("\n");
}

/**
 * Hittar adressen i den första länken vars text innehåller `text` (oavsett stora och små bokstäver).
 * Används för att hitta en PDF-fil via knappen som pekar på den, till exempel "SE MENY".
 */
export function findLink(html: string, baseUrl: string, text: string): string | undefined {
  const wanted = text.trim().toLowerCase();
  if (!wanted) return undefined;
  // Bortkommenterade länkar (till exempel en gammal meny) räknas inte.
  const visible = html.replace(/<!--[\s\S]*?-->/g, "");
  for (const m of visible.matchAll(/<a\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/a>/gi)) {
    const label = decodeEntities(m[2]!.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim().toLowerCase();
    if (!label.includes(wanted)) continue;
    const href = attr(m[1]!, "href");
    if (!href) continue;
    try {
      const url = new URL(href.trim(), baseUrl);
      if (url.protocol === "http:" || url.protocol === "https:") return url.toString();
    } catch {
      /* en trasig länk hoppas över */
    }
  }
  return undefined;
}

/** Hämtar adresserna ur en sitemap (XML). */
export function sitemapUrls(xml: string): string[] {
  return [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => decodeEntities(m[1]!));
}
