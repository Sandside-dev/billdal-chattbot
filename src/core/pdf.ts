/**
 * Läser texten ur en PDF-fil, till exempel en meny eller en prislista.
 *
 * Skriven utan externa bibliotek, så att den går att köra i en Cloudflare Worker och testa var som helst.
 * Den klarar vanliga PDF-filer från Canva, Word och liknande program: komprimerade flöden (FlateDecode),
 * typsnitt med teckentabell (ToUnicode), objektflöden och inbäddade delar (Form XObjects).
 * Bilder hoppas över, så en inskannad meny utan text ger ingen text.
 *
 * Texten sätts ihop rad för rad efter var den står på sidan, uppifrån och ned.
 */

export interface PdfTextOptions {
  /** Högsta antal sidor som läses. */
  maxPages?: number;
  /** Högsta antal tecken i resultatet. */
  maxChars?: number;
}

// ---------------------------------------------------------------------------
// PDF-objekt

class Name {
  constructor(readonly name: string) {}
}
class Ref {
  constructor(
    readonly num: number,
    readonly gen: number,
  ) {}
}
class PdfString {
  constructor(readonly bytes: Uint8Array) {}
}
class Op {
  constructor(readonly op: string) {}
}
type Dict = Map<string, PdfValue>;
class Stream {
  constructor(
    readonly dict: Dict,
    readonly raw: Uint8Array,
  ) {}
}
type PdfValue = number | boolean | null | Name | Ref | PdfString | Dict | PdfValue[] | Stream;

const isDict = (v: unknown): v is Dict => v instanceof Map;
const nameOf = (v: unknown): string | undefined => (v instanceof Name ? v.name : undefined);
const num = (v: unknown, fallback = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

// ---------------------------------------------------------------------------
// Läsning av tecken

const isWhite = (c: number) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
const isDelim = (c: number) =>
  c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;

function latin1(bytes: Uint8Array, start = 0, end = bytes.length): string {
  let out = "";
  for (let i = start; i < end; i += 8192) out += String.fromCharCode(...bytes.subarray(i, Math.min(end, i + 8192)));
  return out;
}

const HEX = (c: number): number => (c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x41 && c <= 0x46 ? c - 55 : c >= 0x61 && c <= 0x66 ? c - 87 : -1);

type Token =
  | { t: "num"; v: number }
  | { t: "name"; v: string }
  | { t: "str"; v: Uint8Array }
  | { t: "kw"; v: string }
  | { t: "<<" | ">>" | "[" | "]" | "{" | "}" };

class Lexer {
  constructor(
    readonly buf: Uint8Array,
    public pos = 0,
    readonly end = buf.length,
  ) {}

  skipWhite(): void {
    const { buf, end } = this;
    while (this.pos < end) {
      const c = buf[this.pos]!;
      if (isWhite(c)) this.pos++;
      else if (c === 0x25) {
        while (this.pos < end && buf[this.pos] !== 0x0a && buf[this.pos] !== 0x0d) this.pos++;
      } else break;
    }
  }

  next(): Token | null {
    // Ett tecken som inte hör hemma någonstans hoppas över. En loop i stället för ett nytt anrop,
    // så att en trasig fil med tusentals sådana tecken inte kan krascha läsaren.
    for (;;) {
      const token = this.read();
      if (token !== undefined) return token;
    }
  }

  /** Läser nästa ord. Ger undefined när ett ensamt tecken hoppades över. */
  private read(): Token | null | undefined {
    this.skipWhite();
    const { buf, end } = this;
    if (this.pos >= end) return null;
    const c = buf[this.pos]!;
    if (c === 0x5b) return this.pos++, { t: "[" };
    if (c === 0x5d) return this.pos++, { t: "]" };
    if (c === 0x7b) return this.pos++, { t: "{" };
    if (c === 0x7d) return this.pos++, { t: "}" };
    if (c === 0x3c) {
      if (buf[this.pos + 1] === 0x3c) return (this.pos += 2), { t: "<<" };
      return { t: "str", v: this.hexString() };
    }
    if (c === 0x3e) {
      this.pos += buf[this.pos + 1] === 0x3e ? 2 : 1;
      return { t: ">>" };
    }
    if (c === 0x28) return { t: "str", v: this.literalString() };
    if (c === 0x2f) {
      this.pos++;
      let name = "";
      let escaped = false;
      while (this.pos < end && !isWhite(buf[this.pos]!) && !isDelim(buf[this.pos]!)) {
        const b = buf[this.pos++]!;
        if (b === 0x23) escaped = true;
        name += String.fromCharCode(b);
      }
      if (escaped) name = name.replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
      return { t: "name", v: name };
    }
    // Tal läses direkt ur byten, eftersom de är de vanligaste orden i ett innehållsflöde.
    const start = this.pos;
    let value = 0;
    let sign = 1;
    let divisor = 0;
    let digits = 0;
    let numeric = true;
    while (this.pos < end) {
      const b = buf[this.pos]!;
      if (isWhite(b) || isDelim(b)) break;
      this.pos++;
      if (!numeric) continue;
      if (b >= 0x30 && b <= 0x39) {
        digits++;
        if (divisor) {
          divisor *= 10;
          value += (b - 0x30) / divisor;
        } else value = value * 10 + (b - 0x30);
      } else if (b === 0x2e && !divisor) divisor = 1;
      else if ((b === 0x2d || b === 0x2b) && this.pos - 1 === start) sign = b === 0x2d ? -1 : 1;
      else numeric = false;
    }
    if (this.pos === start) {
      this.pos++; // ett ensamt tecken som inte hör hemma här
      return undefined;
    }
    if (numeric && digits) return { t: "num", v: sign * value };
    let word = "";
    for (let i = start; i < this.pos; i++) word += String.fromCharCode(buf[i]!);
    return { t: "kw", v: word };
  }

  private hexString(): Uint8Array {
    const { buf, end } = this;
    this.pos++;
    const out: number[] = [];
    let half = -1;
    while (this.pos < end && buf[this.pos] !== 0x3e) {
      const h = HEX(buf[this.pos++]!);
      if (h < 0) continue;
      if (half < 0) half = h;
      else {
        out.push(half * 16 + h);
        half = -1;
      }
    }
    if (half >= 0) out.push(half * 16);
    this.pos++;
    return new Uint8Array(out);
  }

  private literalString(): Uint8Array {
    const { buf, end } = this;
    this.pos++;
    const out: number[] = [];
    let depth = 1;
    while (this.pos < end) {
      const c = buf[this.pos++]!;
      if (c === 0x5c) {
        const n = buf[this.pos++];
        if (n === undefined) break;
        if (n === 0x6e) out.push(0x0a);
        else if (n === 0x72) out.push(0x0d);
        else if (n === 0x74) out.push(0x09);
        else if (n === 0x62) out.push(0x08);
        else if (n === 0x66) out.push(0x0c);
        else if (n === 0x0d) {
          if (buf[this.pos] === 0x0a) this.pos++;
        } else if (n === 0x0a) {
          /* radbrytning som fortsätter strängen */
        } else if (n >= 0x30 && n <= 0x37) {
          let value = n - 0x30;
          for (let k = 0; k < 2 && buf[this.pos]! >= 0x30 && buf[this.pos]! <= 0x37; k++) value = value * 8 + (buf[this.pos++]! - 0x30);
          out.push(value & 0xff);
        } else out.push(n);
      } else if (c === 0x28) {
        depth++;
        out.push(c);
      } else if (c === 0x29) {
        if (--depth === 0) break;
        out.push(c);
      } else out.push(c);
    }
    return new Uint8Array(out);
  }
}

/**
 * Läser ett värde. `first` är en token som redan är läst.
 * Med `refs` tolkas "12 0 R" som en hänvisning till ett annat objekt.
 */
function parseValue(lex: Lexer, first: Token | null, refs: boolean, depth = 0): PdfValue | Op | undefined {
  if (!first || depth > 64) return undefined;
  switch (first.t) {
    case "num": {
      if (refs && Number.isInteger(first.v) && first.v >= 0) {
        const save = lex.pos;
        const second = lex.next();
        if (second?.t === "num" && Number.isInteger(second.v)) {
          const third = lex.next();
          if (third?.t === "kw" && third.v === "R") return new Ref(first.v, second.v);
        }
        lex.pos = save;
      }
      return first.v;
    }
    case "name":
      return new Name(first.v);
    case "str":
      return new PdfString(first.v);
    case "[": {
      const items: PdfValue[] = [];
      for (;;) {
        const token = lex.next();
        if (!token || token.t === "]") break;
        const value = parseValue(lex, token, refs, depth + 1);
        if (value !== undefined && !(value instanceof Op)) items.push(value);
      }
      return items;
    }
    case "<<": {
      const dict: Dict = new Map();
      for (;;) {
        const token = lex.next();
        if (!token || token.t === ">>") break;
        if (token.t !== "name") continue;
        const value = parseValue(lex, lex.next(), refs, depth + 1);
        if (value !== undefined && !(value instanceof Op)) dict.set(token.v, value);
      }
      return dict;
    }
    case "kw":
      if (first.v === "true") return true;
      if (first.v === "false") return false;
      if (first.v === "null") return null;
      return new Op(first.v);
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Uppackning

/** Gränser som skyddar mot filer som packas upp till orimliga storlekar. */
const MAX_STREAM_BYTES = 8_000_000;
const MAX_DOCUMENT_INFLATED = 40_000_000;
const MAX_FILE_BYTES = 30_000_000;

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new DecompressionStream("deflate");
  const writer = stream.writable.getWriter();
  writer.write(data).catch(() => undefined);
  writer.close().catch(() => undefined);
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
      if (total > MAX_STREAM_BYTES) break;
    }
  } catch {
    // Många PDF-filer har ett trasigt slut på flödet. Det som hann packas upp används ändå.
  }
  reader.cancel().catch(() => undefined);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk.subarray(0, Math.min(chunk.length, total - offset)), offset);
    offset += chunk.length;
  }
  return out;
}

/** PNG-filtren som används i bland annat xref-flöden ("Predictor" 10–15). */
function unpredict(data: Uint8Array, parms: Dict | undefined): Uint8Array {
  const predictor = num(parms?.get("Predictor"), 1);
  if (predictor < 10) return data;
  const colors = num(parms?.get("Colors"), 1);
  const bits = num(parms?.get("BitsPerComponent"), 8);
  const columns = num(parms?.get("Columns"), 1);
  const bpp = Math.max(1, Math.ceil((colors * bits) / 8));
  const rowLength = Math.ceil((colors * bits * columns) / 8);
  const rows = Math.floor(data.length / (rowLength + 1));
  const out = new Uint8Array(rows * rowLength);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (rowLength + 1)]!;
    const src = r * (rowLength + 1) + 1;
    const dst = r * rowLength;
    for (let i = 0; i < rowLength; i++) {
      const raw = data[src + i]!;
      const left = i >= bpp ? out[dst + i - bpp]! : 0;
      const up = r > 0 ? out[dst - rowLength + i]! : 0;
      const upLeft = r > 0 && i >= bpp ? out[dst - rowLength + i - bpp]! : 0;
      let value = raw;
      if (type === 1) value = raw + left;
      else if (type === 2) value = raw + up;
      else if (type === 3) value = raw + ((left + up) >> 1);
      else if (type === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
      }
      out[dst + i] = value & 0xff;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Dokumentet

class PdfDoc {
  private readonly offsets = new Map<number, number>();
  private readonly inStream = new Map<number, { stream: number; index: number }>();
  private readonly cache = new Map<number, PdfValue>();
  private readonly loading = new Set<number>();
  /** Sant när innehållsförteckningen saknades och objekten letades upp i hela filen. */
  private scanned = false;
  /** Uppackade inbäddade delar (Form XObjects), så att en del som används många gånger bara packas upp en gång. */
  readonly forms = new Map<number, Uint8Array | null>();
  /** Hur många byte som har packats upp totalt. Skyddar mot filer som packas upp till orimliga storlekar. */
  inflated = 0;
  trailer: Dict = new Map();

  constructor(readonly buf: Uint8Array) {}

  async open(): Promise<void> {
    let ok = false;
    try {
      ok = await this.readXref();
    } catch {
      ok = false;
    }
    if (!ok) await this.scan();
  }

  /** Läser innehållsförteckningen (xref) från slutet av filen. */
  private async readXref(): Promise<boolean> {
    const tail = latin1(this.buf, Math.max(0, this.buf.length - 2048));
    const matches = [...tail.matchAll(/startxref\s+(\d+)/g)];
    let offset = matches.length ? Number(matches[matches.length - 1]![1]) : NaN;
    const seen = new Set<number>();
    let first = true;
    while (Number.isFinite(offset) && offset > 0 && offset < this.buf.length && !seen.has(offset)) {
      seen.add(offset);
      const lex = new Lexer(this.buf, offset);
      const token = lex.next();
      let trailer: Dict | undefined;
      if (token?.t === "kw" && token.v === "xref") {
        trailer = this.readXrefTable(lex);
        const hybrid = trailer?.get("XRefStm");
        if (typeof hybrid === "number") await this.readXrefStream(hybrid);
      } else if (token?.t === "num") {
        trailer = await this.readXrefStream(offset);
      }
      if (!trailer) return false;
      if (first) this.trailer = trailer;
      first = false;
      offset = num(trailer.get("Prev"), NaN);
    }
    if (!this.trailer.get("Root")) return false;
    // En stickprovskontroll: stämmer adresserna i förteckningen?
    for (const [n, at] of [...this.offsets].slice(0, 3)) {
      const lex = new Lexer(this.buf, at);
      const a = lex.next();
      if (a?.t !== "num" || a.v !== n) return false;
    }
    return this.offsets.size > 0 || this.inStream.size > 0;
  }

  private readXrefTable(lex: Lexer): Dict | undefined {
    for (;;) {
      const token = lex.next();
      if (!token) return undefined;
      if (token.t === "kw" && token.v === "trailer") {
        const value = parseValue(lex, lex.next(), true);
        return isDict(value) ? value : undefined;
      }
      if (token.t !== "num") return undefined;
      const count = lex.next();
      if (count?.t !== "num") return undefined;
      for (let i = 0; i < count.v; i++) {
        const at = lex.next();
        const gen = lex.next();
        const kind = lex.next();
        if (at?.t !== "num" || gen?.t !== "num" || kind?.t !== "kw") return undefined;
        const id = token.v + i;
        if (kind.v === "n" && !this.offsets.has(id) && !this.inStream.has(id)) this.offsets.set(id, at.v);
      }
    }
  }

  private async readXrefStream(offset: number): Promise<Dict | undefined> {
    const object = this.parseObjectAt(offset);
    if (!(object instanceof Stream) || nameOf(object.dict.get("Type")) !== "XRef") return undefined;
    const data = await this.decode(object);
    if (!data) return undefined;
    const widths = (object.dict.get("W") as PdfValue[] | undefined)?.map((w) => num(w)) ?? [];
    if (widths.length < 3) return undefined;
    const size = num(object.dict.get("Size"));
    const index = ((object.dict.get("Index") as PdfValue[] | undefined) ?? [0, size]).map((v) => num(v));
    const rowLength = widths[0]! + widths[1]! + widths[2]!;
    let pos = 0;
    const field = (width: number, fallback: number) => {
      if (!width) return fallback;
      let value = 0;
      for (let k = 0; k < width; k++) value = value * 256 + (data[pos++] ?? 0);
      return value;
    };
    for (let s = 0; s + 1 < index.length; s += 2) {
      for (let i = 0; i < index[s + 1]! && pos + rowLength <= data.length; i++) {
        const type = field(widths[0]!, 1);
        const a = field(widths[1]!, 0);
        const b = field(widths[2]!, 0);
        const id = index[s]! + i;
        if (this.offsets.has(id) || this.inStream.has(id)) continue;
        if (type === 1) this.offsets.set(id, a);
        else if (type === 2) this.inStream.set(id, { stream: a, index: b });
      }
    }
    return object.dict;
  }

  /** Reservväg när förteckningen saknas eller är fel: leta upp alla objekt i filen. */
  private async scan(): Promise<void> {
    this.scanned = true;
    this.offsets.clear();
    this.inStream.clear();
    const text = latin1(this.buf);
    for (const m of text.matchAll(/(?:^|[^\d])(\d+)\s+\d+\s+obj\b/g)) {
      this.offsets.set(Number(m[1]), m.index + m[0].indexOf(m[1]!));
    }
    const trailerAt = text.lastIndexOf("trailer");
    if (trailerAt !== -1) {
      const lex = new Lexer(this.buf, trailerAt + "trailer".length);
      const value = parseValue(lex, lex.next(), true);
      if (isDict(value)) this.trailer = value;
    }
    // Objekt som ligger inne i objektflöden.
    for (const id of [...this.offsets.keys()]) {
      const object = await this.get(id);
      if (object instanceof Stream && nameOf(object.dict.get("Type")) === "ObjStm") await this.loadObjectStream(id, object);
      if (!this.trailer.get("Root") && isDict(object) && nameOf(object.get("Type")) === "Catalog") this.trailer.set("Root", new Ref(id, 0));
      if (!this.trailer.get("Root") && object instanceof Stream && nameOf(object.dict.get("Type")) === "XRef") {
        const root = object.dict.get("Root");
        if (root) this.trailer.set("Root", root);
      }
    }
    if (!this.trailer.get("Root")) {
      for (const [id, value] of this.cache) if (isDict(value) && nameOf(value.get("Type")) === "Catalog") this.trailer.set("Root", new Ref(id, 0));
    }
  }

  private parseObjectAt(offset: number): PdfValue | undefined {
    const lex = new Lexer(this.buf, offset);
    const a = lex.next();
    const b = lex.next();
    const c = lex.next();
    if (a?.t !== "num" || b?.t !== "num" || c?.t !== "kw" || c.v !== "obj") return undefined;
    const value = parseValue(lex, lex.next(), true);
    if (value === undefined || value instanceof Op) return undefined;
    if (!isDict(value)) return value;
    // Kommer ett flöde efter ordlistan?
    const save = lex.pos;
    const token = lex.next();
    if (token?.t !== "kw" || token.v !== "stream") {
      lex.pos = save;
      return value;
    }
    let start = lex.pos;
    if (this.buf[start] === 0x0d) start++;
    if (this.buf[start] === 0x0a) start++;
    let length = value.get("Length");
    if (length instanceof Ref) {
      const resolved = this.offsets.get(length.num);
      length = resolved !== undefined ? this.parseObjectAt(resolved) : undefined;
    }
    let end = typeof length === "number" ? start + length : -1;
    if (end < start || end > this.buf.length || !this.endstreamNear(end)) end = this.findEndstream(start);
    return new Stream(value, this.buf.subarray(start, end));
  }

  private endstreamNear(at: number): boolean {
    const probe = latin1(this.buf, at, Math.min(this.buf.length, at + 20));
    return /^\s*endstream/.test(probe);
  }

  private findEndstream(start: number): number {
    const marker = [0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d]; // "endstream"
    for (let i = start; i < this.buf.length - marker.length; i++) {
      if (this.buf[i] !== 0x65) continue;
      let k = 1;
      while (k < marker.length && this.buf[i + k] === marker[k]) k++;
      if (k === marker.length) {
        let end = i;
        if (this.buf[end - 1] === 0x0a) end--;
        if (this.buf[end - 1] === 0x0d) end--;
        return end;
      }
    }
    return this.buf.length;
  }

  private async loadObjectStream(id: number, stream: Stream): Promise<void> {
    const data = await this.decode(stream);
    if (!data) return;
    const count = num(stream.dict.get("N"));
    const first = num(stream.dict.get("First"));
    const lex = new Lexer(data, 0, Math.min(first, data.length));
    const entries: [number, number][] = [];
    for (let i = 0; i < count; i++) {
      const a = lex.next();
      const b = lex.next();
      if (a?.t !== "num" || b?.t !== "num") break;
      entries.push([a.v, b.v]);
    }
    for (const [objectId, offset] of entries) {
      if (this.cache.has(objectId) || this.offsets.has(objectId)) continue;
      // En fil som har sparats om kan ha en nyare version av objektet någon annanstans.
      // Förteckningen säger vilken version som gäller, så bara den tas med.
      if (!this.scanned && this.inStream.get(objectId)?.stream !== id) continue;
      const inner = new Lexer(data, first + offset);
      const value = parseValue(inner, inner.next(), true);
      if (value !== undefined && !(value instanceof Op)) this.cache.set(objectId, value);
    }
  }

  async get(id: number): Promise<PdfValue | undefined> {
    if (this.cache.has(id)) return this.cache.get(id);
    if (this.loading.has(id)) return undefined;
    this.loading.add(id);
    try {
      const offset = this.offsets.get(id);
      if (offset !== undefined) {
        const value = this.parseObjectAt(offset);
        if (value !== undefined) this.cache.set(id, value);
        return value;
      }
      const location = this.inStream.get(id);
      if (location) {
        const holder = await this.get(location.stream);
        if (holder instanceof Stream) await this.loadObjectStream(location.stream, holder);
        return this.cache.get(id);
      }
      return undefined;
    } finally {
      this.loading.delete(id);
    }
  }

  async resolve(value: PdfValue | undefined): Promise<PdfValue | undefined> {
    for (let i = 0; i < 8 && value instanceof Ref; i++) value = await this.get(value.num);
    return value instanceof Ref ? undefined : value;
  }

  async dict(value: PdfValue | undefined): Promise<Dict | undefined> {
    const resolved = await this.resolve(value);
    if (resolved instanceof Stream) return resolved.dict;
    return isDict(resolved) ? resolved : undefined;
  }

  /** Packar upp ett flöde. Ger undefined för format som inte går att läsa här (till exempel bilder). */
  async decode(stream: Stream): Promise<Uint8Array | undefined> {
    const filter = await this.resolve(stream.dict.get("Filter"));
    const filters = (Array.isArray(filter) ? filter : filter ? [filter] : []).map(nameOf);
    const parmsValue = await this.resolve(stream.dict.get("DecodeParms"));
    const parmsList = Array.isArray(parmsValue) ? parmsValue : [parmsValue];
    let data = stream.raw;
    for (let i = 0; i < filters.length; i++) {
      const name = filters[i];
      if (name === "FlateDecode" || name === "Fl") {
        if (this.inflated > MAX_DOCUMENT_INFLATED) throw new Error("PDF-filen är för stor att läsa");
        data = await inflate(data);
        this.inflated += data.length;
        const parms = await this.dict(parmsList[i] as PdfValue | undefined);
        data = unpredict(data, parms);
      } else return undefined;
    }
    return data;
  }
}

// ---------------------------------------------------------------------------
// Typsnitt: från teckenkoder till text

/** Glyfnamn som förekommer i /Differences, för typsnitt utan teckentabell. */
const GLYPH_NAMES: Record<string, string> = {
  space: " ", exclam: "!", quotedbl: '"', numbersign: "#", dollar: "$", percent: "%", ampersand: "&", quotesingle: "'",
  quoteright: "’", quoteleft: "‘", parenleft: "(", parenright: ")", asterisk: "*", plus: "+", comma: ",", hyphen: "-",
  period: ".", slash: "/", zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7",
  eight: "8", nine: "9", colon: ":", semicolon: ";", less: "<", equal: "=", greater: ">", question: "?", at: "@",
  bracketleft: "[", backslash: "\\", bracketright: "]", underscore: "_", braceleft: "{", bar: "|", braceright: "}",
  endash: "–", emdash: "—", bullet: "•", ellipsis: "…", quotedblleft: "“", quotedblright: "”", quotedblbase: "„",
  aring: "å", adieresis: "ä", odieresis: "ö", Aring: "Å", Adieresis: "Ä", Odieresis: "Ö", eacute: "é", Eacute: "É",
  udieresis: "ü", Udieresis: "Ü", egrave: "è", aacute: "á", agrave: "à", ccedil: "ç", oslash: "ø", Oslash: "Ø",
  ae: "æ", AE: "Æ", ntilde: "ñ", degree: "°", copyright: "©", registered: "®", trademark: "™", euro: "€",
  fi: "fi", fl: "fl", ff: "ff", ffi: "ffi", ffl: "ffl", section: "§", periodcentered: "·", multiply: "×", onehalf: "½",
};

/** Windows-1252, som de flesta enkla typsnitt utan teckentabell använder. */
const WIN_ANSI_HIGH = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";

function winAnsi(code: number): string {
  if (code >= 0x80 && code <= 0x9f) return WIN_ANSI_HIGH[code - 0x80]!;
  return String.fromCharCode(code);
}

interface Font {
  /** Antal byte per teckenkod. */
  bytes: 1 | 2;
  map(code: number): string;
  /** Teckenbredd i tusendelar av teckenstorleken. */
  width(code: number): number;
}

function utf16be(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
  return out;
}

function hexBytes(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-fA-F]/g, "");
  const out = new Uint8Array(Math.ceil(clean.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2).padEnd(2, "0"), 16);
  return out;
}

const hexNumber = (hex: string) => parseInt(hex.replace(/[^0-9a-fA-F]/g, "") || "0", 16);

/** Läser en ToUnicode-tabell (CMap). */
export function parseToUnicode(cmap: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1]!.matchAll(/<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]*)>/g)) map.set(hexNumber(m[1]!), utf16be(hexBytes(m[2]!)));
  }
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1]!.matchAll(/<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>\s*(?:<([0-9a-fA-F\s]*)>|\[([^\]]*)\])/g)) {
      const lo = hexNumber(m[1]!);
      const hi = Math.min(hexNumber(m[2]!), lo + 0xffff);
      if (m[3] !== undefined) {
        const base = hexBytes(m[3]);
        for (let code = lo; code <= hi; code++) {
          const bytes = base.slice();
          // Det sista tecknet räknas upp för varje kod i intervallet.
          let carry = code - lo;
          for (let i = bytes.length - 1; i >= 0 && carry > 0; i--) {
            const sum = bytes[i]! + carry;
            bytes[i] = sum & 0xff;
            carry = sum >> 8;
          }
          map.set(code, utf16be(bytes));
        }
      } else {
        const targets = [...m[4]!.matchAll(/<([0-9a-fA-F\s]*)>/g)].map((t) => utf16be(hexBytes(t[1]!)));
        targets.forEach((text, i) => {
          if (lo + i <= hi) map.set(lo + i, text);
        });
      }
    }
  }
  return map;
}

async function loadFont(doc: PdfDoc, value: PdfValue | undefined): Promise<Font> {
  const dict = (await doc.dict(value)) ?? new Map();
  const subtype = nameOf(dict.get("Subtype"));
  const composite = subtype === "Type0";

  let toUnicode: Map<number, string> | undefined;
  const cmapStream = await doc.resolve(dict.get("ToUnicode"));
  if (cmapStream instanceof Stream) {
    const data = await doc.decode(cmapStream);
    if (data) toUnicode = parseToUnicode(latin1(data));
  }

  let width: (code: number) => number = () => 500;
  if (composite) {
    const descendants = await doc.resolve(dict.get("DescendantFonts"));
    const cid = await doc.dict(Array.isArray(descendants) ? descendants[0] : undefined);
    const defaultWidth = num(cid?.get("DW"), 1000);
    const widths = new Map<number, number>();
    const w = await doc.resolve(cid?.get("W"));
    if (Array.isArray(w)) {
      for (let i = 0; i < w.length; ) {
        const first = num(await doc.resolve(w[i]));
        const next = await doc.resolve(w[i + 1]);
        if (Array.isArray(next)) {
          for (let k = 0; k < next.length; k++) widths.set(first + k, num(await doc.resolve(next[k])));
          i += 2;
        } else {
          const last = num(next);
          const value = num(await doc.resolve(w[i + 2]));
          for (let code = first; code <= last && code - first < 0x10000; code++) widths.set(code, value);
          i += 3;
        }
      }
    }
    width = (code) => widths.get(code) ?? defaultWidth;
  } else {
    const firstChar = num(dict.get("FirstChar"));
    const widths = await doc.resolve(dict.get("Widths"));
    const descriptor = await doc.dict(dict.get("FontDescriptor"));
    const missing = num(descriptor?.get("MissingWidth"), 500);
    if (Array.isArray(widths)) {
      const list = await Promise.all(widths.map(async (v) => num(await doc.resolve(v), missing)));
      width = (code) => list[code - firstChar] ?? missing;
    }
  }

  const differences = new Map<number, string>();
  const encoding = await doc.resolve(dict.get("Encoding"));
  if (isDict(encoding)) {
    const diff = await doc.resolve(encoding.get("Differences"));
    if (Array.isArray(diff)) {
      let code = 0;
      for (const item of diff) {
        if (typeof item === "number") code = item;
        else if (item instanceof Name) differences.set(code++, item.name);
      }
    }
  }

  const map = (code: number): string => {
    const mapped = toUnicode?.get(code);
    if (mapped !== undefined) return mapped;
    if (composite) return ""; // utan teckentabell går det inte att veta vilket tecken det är
    const glyph = differences.get(code);
    if (glyph !== undefined) {
      if (GLYPH_NAMES[glyph] !== undefined) return GLYPH_NAMES[glyph]!;
      if (/^[A-Za-z]$/.test(glyph)) return glyph;
      const uni = /^uni([0-9A-Fa-f]{4})$/.exec(glyph);
      if (uni) return String.fromCharCode(parseInt(uni[1]!, 16));
      return "";
    }
    return winAnsi(code);
  };
  return { bytes: composite ? 2 : 1, map, width };
}

// ---------------------------------------------------------------------------
// Sidornas innehåll

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

/** En bit text och var den står på sidan. */
interface Run {
  x: number;
  y: number;
  endX: number;
  size: number;
  text: string;
}

interface TextState {
  ctm: Matrix;
  font: Font | undefined;
  fontSize: number;
  charSpacing: number;
  wordSpacing: number;
  scale: number;
  leading: number;
  rise: number;
}

const MAX_FORM_DEPTH = 6;
/** Högsta antal ritkommandon per sida. En meny har några tusen. Stora vektorbilder kan ha hundratusentals. */
const MAX_OPERATIONS = 300_000;

const isSpace = (c: number | undefined) => c === undefined || isWhite(c);

/** Hittar slutet på en inbäddad bild ("BI … ID data EI") och ger platsen efter "EI". */
function skipInlineImage(content: Uint8Array, from: number): number {
  let i = from;
  // Hitta "ID" med blanksteg före och efter. Där börjar bilddatan.
  while (i + 2 < content.length && !(isSpace(content[i - 1]) && content[i] === 0x49 && content[i + 1] === 0x44 && isSpace(content[i + 2]))) i++;
  i += 3;
  // Hitta "EI" med blanksteg före och efter.
  while (i + 1 < content.length && !(isSpace(content[i - 1]) && content[i] === 0x45 && content[i + 1] === 0x49 && isSpace(content[i + 2]))) i++;
  return Math.min(content.length, i + 2);
}

class PageReader {
  readonly runs: Run[] = [];
  private operations = 0;

  constructor(
    private readonly doc: PdfDoc,
    private readonly fonts: Map<unknown, Font>,
  ) {}

  private async font(resources: Dict | undefined, name: string): Promise<Font | undefined> {
    const fonts = await this.doc.dict(resources?.get("Font"));
    const value = fonts?.get(name);
    if (value === undefined) return undefined;
    const key = value instanceof Ref ? `ref:${value.num}` : value;
    const cached = this.fonts.get(key);
    if (cached) return cached;
    const font = await loadFont(this.doc, value);
    this.fonts.set(key, font);
    return font;
  }

  async run(content: Uint8Array, resources: Dict | undefined, ctm: Matrix, depth: number, forms: Set<number>): Promise<void> {
    const lex = new Lexer(content);
    const operands: (PdfValue | Op)[] = [];
    const stack: TextState[] = [];
    let state: TextState = { ctm, font: undefined, fontSize: 12, charSpacing: 0, wordSpacing: 0, scale: 1, leading: 0, rise: 0 };
    let tm: Matrix = IDENTITY;
    let tlm: Matrix = IDENTITY;

    const show = (bytes: Uint8Array) => {
      const font = state.font;
      if (!font) return;
      const trm = multiply(tm, state.ctm);
      const size = Math.abs(state.fontSize) * Math.hypot(trm[2], trm[3]) || Math.abs(state.fontSize);
      const startX = trm[4] + state.rise * trm[2];
      const startY = trm[5] + state.rise * trm[3];
      let text = "";
      let advance = 0;
      for (let i = 0; i + font.bytes <= bytes.length; i += font.bytes) {
        const code = font.bytes === 2 ? (bytes[i]! << 8) | bytes[i + 1]! : bytes[i]!;
        text += font.map(code);
        const w = font.width(code) / 1000;
        advance += (w * state.fontSize + state.charSpacing + (font.bytes === 1 && code === 32 ? state.wordSpacing : 0)) * state.scale;
      }
      tm = multiply([1, 0, 0, 1, advance, 0], tm);
      const end = multiply(tm, state.ctm);
      if (text) this.runs.push({ x: startX, y: startY, endX: end[4], size, text });
    };

    const nextLine = (tx: number, ty: number) => {
      tlm = multiply([1, 0, 0, 1, tx, ty], tlm);
      tm = tlm;
    };

    for (;;) {
      const token = lex.next();
      if (!token) break;
      const value = parseValue(lex, token, false);
      if (value instanceof Op && ++this.operations > MAX_OPERATIONS) {
        throw new Error("PDF-filen har för mycket grafik för att läsas helt. Be om en enklare PDF eller lägg in menyn som text.");
      }
      if (!(value instanceof Op)) {
        if (value !== undefined) operands.push(value);
        if (operands.length > 64) operands.splice(0, operands.length - 64);
        continue;
      }
      const op = value.op;
      const args = operands.splice(0);
      const n = (i: number) => num(args[i]);
      switch (op) {
        case "q":
          stack.push({ ...state });
          break;
        case "Q":
          state = stack.pop() ?? state;
          break;
        case "cm":
          state.ctm = multiply([n(0), n(1), n(2), n(3), n(4), n(5)], state.ctm);
          break;
        case "BT":
          tm = IDENTITY;
          tlm = IDENTITY;
          break;
        case "Tf": {
          const name = nameOf(args[0]);
          state.font = name ? await this.font(resources, name) : undefined;
          state.fontSize = n(1) || state.fontSize;
          break;
        }
        case "Tc":
          state.charSpacing = n(0);
          break;
        case "Tw":
          state.wordSpacing = n(0);
          break;
        case "Tz":
          state.scale = n(0) / 100;
          break;
        case "TL":
          state.leading = n(0);
          break;
        case "Ts":
          state.rise = n(0);
          break;
        case "Td":
          nextLine(n(0), n(1));
          break;
        case "TD":
          state.leading = -n(1);
          nextLine(n(0), n(1));
          break;
        case "Tm":
          tlm = [n(0), n(1), n(2), n(3), n(4), n(5)];
          tm = tlm;
          break;
        case "T*":
          nextLine(0, -state.leading);
          break;
        case "Tj":
          if (args[0] instanceof PdfString) show(args[0].bytes);
          break;
        case "'":
          nextLine(0, -state.leading);
          if (args[0] instanceof PdfString) show(args[0].bytes);
          break;
        case '"':
          state.wordSpacing = n(0);
          state.charSpacing = n(1);
          nextLine(0, -state.leading);
          if (args[2] instanceof PdfString) show(args[2].bytes);
          break;
        case "TJ":
          if (Array.isArray(args[0])) {
            for (const item of args[0]) {
              if (item instanceof PdfString) show(item.bytes);
              else if (typeof item === "number") tm = multiply([1, 0, 0, 1, (-item / 1000) * state.fontSize * state.scale, 0], tm);
            }
          }
          break;
        case "BI":
          // En inbäddad bild: hoppa fram till "EI".
          lex.pos = skipInlineImage(content, lex.pos);
          break;
        case "Do": {
          const name = nameOf(args[0]);
          if (!name || depth >= MAX_FORM_DEPTH) break;
          const xobjects = await this.doc.dict(resources?.get("XObject"));
          const ref = xobjects?.get(name);
          const id = ref instanceof Ref ? ref.num : -1;
          if (forms.has(id)) break;
          const form = await this.doc.resolve(ref);
          if (!(form instanceof Stream) || nameOf(form.dict.get("Subtype")) !== "Form") break; // bilder hoppas över
          let data = id >= 0 ? this.doc.forms.get(id) : undefined;
          if (data === undefined) {
            data = (await this.doc.decode(form)) ?? null;
            if (id >= 0) this.doc.forms.set(id, data);
          }
          if (!data) break;
          const matrix = form.dict.get("Matrix");
          const m: Matrix = Array.isArray(matrix) && matrix.length === 6 ? (matrix.map((v) => num(v)) as Matrix) : IDENTITY;
          const formResources = (await this.doc.dict(form.dict.get("Resources"))) ?? resources;
          if (id >= 0) forms.add(id);
          await this.run(data, formResources, multiply(m, state.ctm), depth + 1, forms);
          if (id >= 0) forms.delete(id);
          break;
        }
        default:
          break;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Från textbitar till rader

/** Tecken som vissa typsnitt lägger in som ett enda tecken (fi, fl med flera). */
const LIGATURES: Record<number, string> = { 0xfb00: "ff", 0xfb01: "fi", 0xfb02: "fl", 0xfb03: "ffi", 0xfb04: "ffl", 0xfb05: "st", 0xfb06: "st" };

/** Tar bort styrtecken och tecken utan betydelse, och gör om specialmellanslag till vanliga. */
function cleanText(text: string): string {
  // De flesta bitar är vanliga bokstäver och behöver inte gås igenom tecken för tecken.
  if (/^[\x20-\x7e\u00c0-\u017f]*$/.test(text)) return text;
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (LIGATURES[c]) out += LIGATURES[c];
    else if (c === 0x09 || c === 0xa0 || (c >= 0x2000 && c <= 0x200a) || c === 0x202f) out += " ";
    else if (c < 0x20 || c === 0x7f || c === 0xfffd || (c >= 0xe000 && c <= 0xf8ff) || (c >= 0x200b && c <= 0x200f) || c === 0xfeff) continue;
    else out += ch;
  }
  return out;
}

/** Tal, priser och skiljetecken, till exempel "139", "• 55" eller "...... 39". */
const PRICE_LIKE = /^[\s\d.,:;•·\-–—/|()*+%]*(?:kr|sek|:-)?[\s.]*$/i;

/**
 * Vissa program (till exempel Canva) ritar fet eller skuggad text flera gånger på nästan samma ställe.
 * Det skulle ge "SSSIIIDDDEEE" i stället för "SIDE". Kopiorna tas bort.
 */
function removeCopies(runs: Run[]): Run[] {
  // Bitarna sorteras i ett rutnät, så att bara närliggande bitar behöver jämföras.
  const grid = new Map<string, Run[]>();
  const kept: Run[] = [];
  for (const run of runs) {
    const limit = run.size * 0.12;
    const cell = Math.max(0.5, run.size * 0.3);
    const gx = Math.round(run.x / cell);
    const gy = Math.round(run.y / cell);
    let copy = false;
    for (let dx = -1; dx <= 1 && !copy; dx++) {
      for (let dy = -1; dy <= 1 && !copy; dy++) {
        const near = grid.get(`${gx + dx},${gy + dy}`);
        if (!near) continue;
        // Kopiorna ligger tätare än två smala bokstäver efter varandra, till exempel "ll".
        for (const other of near) {
          if (other.text === run.text && Math.abs(other.x - run.x) < limit && Math.abs(other.y - run.y) < limit) {
            copy = true;
            break;
          }
        }
      }
    }
    if (copy) continue;
    kept.push(run);
    const key = `${gx},${gy}`;
    const list = grid.get(key);
    if (list) list.push(run);
    else grid.set(key, [run]);
  }
  return kept;
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)]! : 0;
};

/**
 * Delar en sida i kolumner, så att en meny i två spalter läses spalt för spalt.
 * En kolumn hittas där en tydlig lodrät lucka går genom nästan hela sidan och det finns ord på båda sidor.
 * En lucka som bara har priser till höger räknas inte, så att priserna stannar kvar hos sina rätter.
 */
function splitColumns(runs: Run[], depth = 0): Run[][] {
  if (runs.length < 8 || depth > 3) return [runs];
  const size = Math.max(1, median(runs.map((r) => r.size)));
  // Utan "..." i Math.min, som inte klarar hur många bitar som helst.
  let minX = Infinity;
  let maxX = -Infinity;
  for (const r of runs) {
    minX = Math.min(minX, r.x);
    maxX = Math.max(maxX, r.x, r.endX);
  }
  const bin = Math.max(0.5, size / 4);
  const bins = Math.min(20_000, Math.ceil((maxX - minX) / bin) + 1);
  const cover = new Int32Array(bins);
  for (const run of runs) {
    const from = Math.max(0, Math.floor((run.x - minX) / bin));
    const to = Math.min(bins - 1, Math.floor((Math.max(run.x, run.endX) - minX) / bin));
    for (let i = from; i <= to; i++) cover[i]!++;
  }

  /** Ungefär hur många rader som finns, så att en rubrik i stor stil inte delas mitt i. */
  const lineCount = (list: Run[]) => new Set(list.map((r) => Math.round(r.y / size))).size;
  const letters = (list: Run[]) => list.reduce((sum, r) => sum + (r.text.match(/\p{L}/gu)?.length ?? 0), 0);
  const total = letters(runs);
  const minWidth = Math.ceil((size * 1.5) / bin);
  let best: { cut: number; width: number } | undefined;
  for (let i = 0; i < bins; ) {
    if (cover[i]! > 2) {
      i++;
      continue;
    }
    let j = i;
    while (j < bins && cover[j]! <= 2) j++;
    const width = j - i;
    if (i > 0 && j < bins && width >= minWidth) {
      const cut = minX + ((i + j) / 2) * bin;
      const left = runs.filter((r) => (r.x + r.endX) / 2 < cut);
      const right = runs.filter((r) => (r.x + r.endX) / 2 >= cut);
      const rightWords = right.filter((r) => !PRICE_LIKE.test(r.text));
      const ok =
        letters(left) >= total * 0.15 &&
        letters(right) >= total * 0.15 &&
        rightWords.length >= right.length * 0.5 &&
        lineCount(left) >= 4 &&
        lineCount(right) >= 4;
      if (ok && (!best || width > best.width)) best = { cut, width };
    }
    i = j;
  }
  if (!best) return [runs];
  const cut = best.cut;
  return [
    ...splitColumns(runs.filter((r) => (r.x + r.endX) / 2 < cut), depth + 1),
    ...splitColumns(runs.filter((r) => (r.x + r.endX) / 2 >= cut), depth + 1),
  ];
}

/** Sätter ihop textbitar till rader, uppifrån och ned och från vänster till höger. */
function layoutLines(runs: Run[]): string[] {
  const items = [...runs].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: { y: number; size: number; runs: Run[] }[] = [];
  for (const run of items) {
    const line = lines[lines.length - 1];
    if (line && Math.abs(line.y - run.y) <= Math.max(1, Math.min(line.size, run.size) * 0.45)) line.runs.push(run);
    else lines.push({ y: run.y, size: run.size, runs: [run] });
  }

  const out: string[] = [];
  let previous: { y: number; size: number } | undefined;
  for (const line of lines) {
    line.runs.sort((a, b) => a.x - b.x);
    let text = "";
    let lastEnd = -Infinity;
    for (const run of line.runs) {
      const gap = run.x - lastEnd;
      const size = Math.max(1, run.size);
      if (text && !/\s$/.test(text) && !/^\s/.test(run.text)) {
        // En stor lucka på samma rad är oftast priset längst till höger.
        if (gap > size * 2.5) text += "   ";
        else if (gap > size * 0.18) text += " ";
      }
      text += run.text;
      lastEnd = Math.max(lastEnd, run.endX);
    }
    text = text.replace(/ {4,}/g, "   ").replace(/(?<! ) {2}(?! )/g, " ").trim();
    if (!text) continue;
    // En tydlig lucka mellan raderna blir en tom rad, så att stycken hålls isär.
    if (previous && previous.y - line.y > Math.max(previous.size, line.size) * 2.2 && out.length && out[out.length - 1] !== "") out.push("");
    out.push(text);
    previous = line;
  }
  return out;
}

/** Gör om textbitarna på en sida till rader. Kolumner läses var för sig, från vänster till höger. */
export function runsToLines(runs: Run[]): string[] {
  const items = runs.map((r) => ({ ...r, text: cleanText(r.text) })).filter((r) => r.text.length > 0);
  const columns = splitColumns(removeCopies(items).filter((r) => r.text.trim()));
  const out: string[] = [];
  for (const column of columns) {
    const lines = layoutLines(column);
    if (!lines.length) continue;
    if (out.length) out.push("");
    out.push(...lines);
  }
  return out;
}

/**
 * Läser texten ur en PDF-fil. Ger tom text om filen inte innehåller någon läsbar text
 * (till exempel en inskannad bild) och kastar ett fel om filen inte är en PDF.
 */
export async function pdfToText(data: Uint8Array, options: PdfTextOptions = {}): Promise<string> {
  const maxPages = options.maxPages ?? 40;
  const maxChars = options.maxChars ?? 200_000;
  if (data.length > MAX_FILE_BYTES) throw new Error("PDF-filen är för stor");
  const head = latin1(data, 0, Math.min(1024, data.length));
  if (!head.includes("%PDF-")) throw new Error("Filen är ingen PDF");

  const doc = new PdfDoc(data);
  await doc.open();
  if (doc.trailer.get("Encrypt")) throw new Error("PDF-filen är låst (krypterad) och kan inte läsas. Be om en olåst PDF eller lägg in menyn som text.");
  const root = await doc.dict(doc.trailer.get("Root"));
  if (!root) throw new Error("PDF-filen gick inte att läsa");

  // Samla sidorna i ordning. Resurser (typsnitt) kan ärvas från föräldern.
  const pages: { dict: Dict; resources: Dict | undefined }[] = [];
  const visited = new Set<Dict>();
  const walk = async (value: PdfValue | undefined, inherited: Dict | undefined, depth: number): Promise<void> => {
    const node = await doc.dict(value);
    if (!node || visited.has(node) || depth > 32 || pages.length >= maxPages) return;
    visited.add(node);
    const resources = (await doc.dict(node.get("Resources"))) ?? inherited;
    const kids = await doc.resolve(node.get("Kids"));
    if (Array.isArray(kids)) {
      for (const kid of kids) await walk(kid, resources, depth + 1);
    } else if (nameOf(node.get("Type")) !== "Pages") {
      pages.push({ dict: node, resources });
    }
  };
  await walk(root.get("Pages"), undefined, 0);

  const parts: string[] = [];
  const fonts = new Map<unknown, Font>();
  let total = 0;
  for (const page of pages) {
    const contents = await doc.resolve(page.dict.get("Contents"));
    const streams = Array.isArray(contents) ? await Promise.all(contents.map((c) => doc.resolve(c))) : [contents];
    const chunks: Uint8Array[] = [];
    for (const stream of streams) {
      if (!(stream instanceof Stream)) continue;
      const decoded = await doc.decode(stream);
      if (decoded) chunks.push(decoded, new Uint8Array([0x0a]));
    }
    const length = chunks.reduce((sum, c) => sum + c.length, 0);
    const content = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.length;
    }
    const reader = new PageReader(doc, fonts);
    await reader.run(content, page.resources, IDENTITY, 0, new Set());
    const text = runsToLines(reader.runs).join("\n").trim();
    if (!text) continue;
    parts.push(text);
    total += text.length;
    if (total >= maxChars) break;
  }
  return parts.join("\n\n").slice(0, maxChars).trim();
}
