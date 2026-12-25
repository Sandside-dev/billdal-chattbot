/**
 * Bygger små PDF-filer i testerna, så att PDF-läsaren kan provas utan riktiga filer.
 */

/** Text som byte, ett tecken per byte (latin1), som i en PDF-fil. */
export function bytes(text: string): Uint8Array {
  return Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Komprimerar som FlateDecode. */
export async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Ett objekt i filen. `body` är ordlistan utan << >> när objektet har ett flöde. */
export interface PdfObject {
  body: string;
  stream?: Uint8Array;
}

/**
 * Bygger en PDF-fil med en vanlig innehållsförteckning (xref). Objekt 1 ska vara katalogen.
 * Med `brokenXref` pekar förteckningen fel, så att läsaren måste leta upp objekten själv.
 */
export function buildPdf(objects: PdfObject[], options: { brokenXref?: boolean; trailerExtra?: string } = {}): Uint8Array {
  const parts: Uint8Array[] = [bytes("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")];
  let length = parts[0]!.length;
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(length);
    const chunk = object.stream
      ? concat([bytes(`${i + 1} 0 obj\n<< ${object.body} /Length ${object.stream.length} >>\nstream\n`), object.stream, bytes("\nendstream\nendobj\n")])
      : bytes(`${i + 1} 0 obj\n${object.body}\nendobj\n`);
    parts.push(chunk);
    length += chunk.length;
  });
  const shift = options.brokenXref ? 7 : 0;
  const rows = offsets.map((o) => `${String(o + shift).padStart(10, "0")} 00000 n \n`).join("");
  parts.push(bytes(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${rows}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${options.trailerExtra ?? ""} >>\nstartxref\n${length}\n%%EOF\n`));
  return concat(parts);
}

/** Ett enkelt dokument med en sida och typsnittet Helvetica. `content` är sidans innehållsflöde. */
export function simplePdf(content: string, options: { brokenXref?: boolean; extra?: PdfObject[]; xobjects?: string } = {}): Uint8Array {
  return buildPdf(
    [
      { body: "<< /Type /Catalog /Pages 2 0 R >>" },
      { body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
      {
        body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${options.xobjects ?? ""} >> >>`,
      },
      { body: "", stream: bytes(content) },
      { body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>" },
      ...(options.extra ?? []),
    ],
    options,
  );
}

/**
 * Bygger en PDF 1.5-fil där objekten ligger i ett komprimerat objektflöde och förteckningen
 * är ett xref-flöde med PNG-filter, som Word och många andra program gör.
 */
export async function compressedPdf(content: string): Promise<Uint8Array> {
  const inner = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  const ids = [1, 2, 4];
  let header = "";
  let bodies = "";
  inner.forEach((body, i) => {
    header += `${ids[i]} ${bodies.length} `;
    bodies += body + "\n";
  });
  const objStm = await deflate(bytes(header + bodies));
  const contentStream = await deflate(bytes(content));

  const parts: Uint8Array[] = [bytes("%PDF-1.5\n")];
  let length = parts[0]!.length;
  const offsets = new Map<number, number>();
  const add = (id: number, chunk: Uint8Array) => {
    offsets.set(id, length);
    parts.push(chunk);
    length += chunk.length;
  };
  add(3, bytes("3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 5 0 R /Resources << /Font << /F1 4 0 R >> >> >>\nendobj\n"));
  add(5, concat([bytes(`5 0 obj\n<< /Length ${contentStream.length} /Filter /FlateDecode >>\nstream\n`), contentStream, bytes("\nendstream\nendobj\n")]));
  add(6, concat([bytes(`6 0 obj\n<< /Type /ObjStm /N 3 /First ${header.length} /Length ${objStm.length} /Filter /FlateDecode >>\nstream\n`), objStm, bytes("\nendstream\nendobj\n")]));

  // Förteckningen: typ (1 byte), adress eller objektflöde (4 byte), index (2 byte). Objekt 0–7.
  const xrefAt = length;
  const rows: number[][] = [];
  const row = (type: number, a: number, b: number) => [type, (a >>> 24) & 255, (a >>> 16) & 255, (a >>> 8) & 255, a & 255, (b >>> 8) & 255, b & 255];
  rows.push(row(0, 0, 65535));
  rows.push(row(2, 6, 0));
  rows.push(row(2, 6, 1));
  rows.push(row(1, offsets.get(3)!, 0));
  rows.push(row(2, 6, 2));
  rows.push(row(1, offsets.get(5)!, 0));
  rows.push(row(1, offsets.get(6)!, 0));
  rows.push(row(1, xrefAt, 0));
  // PNG-filtret "Up": varje byte lagras som skillnaden mot byten ovanför.
  const predicted: number[] = [];
  rows.forEach((r, i) => {
    predicted.push(2);
    r.forEach((value, k) => predicted.push((value - (i > 0 ? rows[i - 1]![k]! : 0) + 256) & 255));
  });
  const xref = await deflate(Uint8Array.from(predicted));
  add(
    7,
    concat([
      bytes(`7 0 obj\n<< /Type /XRef /Size 8 /W [1 4 2] /Root 1 0 R /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 >> /Length ${xref.length} >>\nstream\n`),
      xref,
      bytes("\nendstream\nendobj\n"),
    ]),
  );
  parts.push(bytes(`startxref\n${xrefAt}\n%%EOF\n`));
  return concat(parts);
}

/**
 * Lägger till en ändring sist i en fil, som när ett program sparar om en PDF utan att skriva om den.
 * De nya objekten ersätter de gamla med samma nummer. Den gamla förteckningen pekas ut med /Prev.
 */
export function appendUpdate(base: Uint8Array, objects: Record<number, PdfObject>, size: number): Uint8Array {
  const tail = new TextDecoder("latin1").decode(base.subarray(Math.max(0, base.length - 64)));
  const prev = Number(/startxref\s+(\d+)/.exec(tail)![1]);
  const parts: Uint8Array[] = [base];
  let length = base.length;
  const offsets: [number, number][] = [];
  for (const [id, object] of Object.entries(objects).map(([k, v]) => [Number(k), v] as const)) {
    offsets.push([id, length]);
    const chunk = object.stream
      ? concat([bytes(`${id} 0 obj\n<< ${object.body} /Length ${object.stream.length} >>\nstream\n`), object.stream, bytes("\nendstream\nendobj\n")])
      : bytes(`${id} 0 obj\n${object.body}\nendobj\n`);
    parts.push(chunk);
    length += chunk.length;
  }
  const sections = offsets.map(([id, at]) => `${id} 1\n${String(at).padStart(10, "0")} 00000 n \n`).join("");
  parts.push(bytes(`xref\n${sections}trailer\n<< /Size ${size} /Root 1 0 R /Prev ${prev} >>\nstartxref\n${length}\n%%EOF\n`));
  return concat(parts);
}
