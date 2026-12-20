import { inflateSync } from 'node:zlib';
import PDFDocument from 'pdfkit';
import { vi } from 'vitest';

// Looking inside a PDF without a PDF reader (piece 36).

// Every text `work` draws, in order. Watched on its way into pdfkit, because in the file itself
// text is stored as glyph numbers of an embedded font.
export async function drawnBy<T>(
  work: () => PromiseLike<T>,
): Promise<{ result: T; texts: string[] }> {
  const spy = vi.spyOn(PDFDocument.prototype, 'text');
  try {
    const result = await work();
    return { result, texts: spy.mock.calls.map(([text]) => String(text)) };
  } finally {
    spy.mockRestore();
  }
}

export function pageCount(pdf: Buffer): number {
  return pdf.toString('latin1').match(/\/Type \/Page\b/g)?.length ?? 0;
}

// The glyph numbers of every text on the pages. 0 is "this font has no such character", which
// shows as an empty box.
export function glyphsIn(pdf: Buffer): number[] {
  const file = pdf.toString('latin1'); // one character per byte, so positions are byte positions
  const glyphs: number[] = [];
  for (const { index, 0: start } of file.matchAll(/stream\r?\n/g)) {
    const from = index + start.length;
    let content: string;
    try {
      content = inflateSync(pdf.subarray(from, file.indexOf('endstream', from))).toString('latin1');
    } catch {
      continue; // "endstream" itself, or a stream that isn't compressed
    }
    // A drawn text is [<0001002f…> 0] TJ: four hex digits for each glyph.
    for (const [drawn] of content.matchAll(/\[[^\]]*\] TJ/g)) {
      for (const [, hex] of drawn.matchAll(/<([0-9a-f]+)>/g)) {
        for (const glyph of hex!.match(/.{4}/g) ?? []) {
          glyphs.push(Number.parseInt(glyph, 16));
        }
      }
    }
  }
  return glyphs;
}
