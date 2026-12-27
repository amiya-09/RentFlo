import { describe, expect, it } from 'vitest';
import { drawnBy, glyphsIn, pageCount } from '../test/pdfHelpers.js';
import { renderPdf } from './pdf.js';
import { writeText, type TextBox } from './pdfText.js';

// Text in Hindi, in English and in both. How it looks was checked by eye; these keep it so.

const STYLE = { font: 'regular', size: 10, color: 'black' } as const;

interface Drawn {
  text: string;
  x: number;
  baseline: number;
  font: string;
}

// Draws one text and reports each piece handed to pdfkit, with its place and font.
async function draw(text: string, box: Partial<TextBox> = {}) {
  const pieces: Drawn[] = [];
  let below = 0;
  const pdf = await renderPdf('x', (doc) => {
    const real = doc.text.bind(doc);
    let font = 'regular';
    const realFont = doc.font.bind(doc);
    doc.font = ((name: string) => {
      font = name;
      return realFont(name);
    }) as typeof doc.font;
    doc.text = ((piece: string, x: number, y: number, options: object) => {
      pieces.push({ text: piece, x, baseline: y, font });
      return real(piece, x, y, options);
    }) as typeof doc.text;
    below = writeText(doc, text, STYLE, { x: 50, y: 100, width: 200, ...box });
  });
  return { pdf, pieces, below, fonts: [...new Set(pieces.map((piece) => piece.font))].sort() };
}

const linesOf = (pieces: Drawn[]) => {
  const lines = new Map<number, string>();
  for (const { baseline, text } of pieces) {
    lines.set(baseline, (lines.get(baseline) ?? '') + text);
  }
  return [...lines.values()];
};

describe('writeText', () => {
  it('English goes to pdfkit in one piece, as before', async () => {
    const { pieces, fonts, pdf } = await draw('Priya Sharma, ₹15,000');
    expect(pieces.map(({ text }) => text)).toEqual(['Priya Sharma, ₹15,000']);
    expect(fonts).toEqual(['regular']);
    expect(pdf.toString('latin1')).not.toContain('Devanagari');
  });

  it('Hindi uses the Hindi font, with every letter', async () => {
    const { pieces, fonts, pdf } = await draw('प्रिया शर्मा, क्षत्रिय ज्ञानेश्वर');
    expect(linesOf(pieces)).toEqual(['प्रिया शर्मा, क्षत्रिय ज्ञानेश्वर']);
    expect(fonts).toEqual(['hindi-regular', 'regular']); // the spaces and the comma
    expect(glyphsIn(pdf)).not.toContain(0);
    expect(pdf.toString('latin1')).toContain('NotoSansDevanagari-Regular');
  });

  it('letters that join are joined: प्रि is three glyphs, not five characters', async () => {
    const { pdf } = await draw('प्रिया');
    expect('प्रिया').toHaveLength(6);
    expect(glyphsIn(pdf)).toHaveLength(4); // ि, प्र, य, ा
  });

  it('both in one line, even in one word, stand on the same line', async () => {
    const { pieces, pdf } = await draw('Priya प्रिया 101-बी Wing');
    expect(pieces.map(({ text, font }) => [text, font])).toEqual([
      ['Priya ', 'regular'],
      ['प्रिया', 'hindi-regular'],
      [' 101-', 'regular'],
      ['बी', 'hindi-regular'],
      [' Wing', 'regular'],
    ]);
    expect(new Set(pieces.map(({ baseline }) => baseline)).size).toBe(1);
    const xs = pieces.map(({ x }) => x);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect(glyphsIn(pdf)).not.toContain(0);
  });

  it('a long text is broken between words, and its lines go down the page', async () => {
    const text = 'लक्ष्मीनारायण Apartments '.repeat(12).trim();
    const { pieces, below } = await draw(text);
    const lines = linesOf(pieces);
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.join(' ')).toBe(text);
    expect(below).toBeGreaterThan(pieces.at(-1)!.baseline);
  });

  it('a word wider than the line is broken between letters, never inside one', async () => {
    const { pieces, pdf } = await draw('क्षत्रिय'.repeat(40));
    const lines = linesOf(pieces);
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.join('')).toBe('क्षत्रिय'.repeat(40));
    for (const line of lines) {
      expect(line).toMatch(/^[क-ह]/); // starts with a consonant, not a loose vowel sign
    }
    expect(glyphsIn(pdf)).not.toContain(0);
  });

  it('keeps the line breaks it was given', async () => {
    const { pieces } = await draw('101, सूर्योदय\nपुणे');
    expect(linesOf(pieces)).toEqual(['101, सूर्योदय', 'पुणे']);
  });

  it('past its height it ends in "…"', async () => {
    const { pieces, below } = await draw('लंबा नाम '.repeat(100), { height: 45 });
    const lines = linesOf(pieces);
    expect(lines).toHaveLength(3);
    expect(lines.at(-1)).toMatch(/…$/);
    expect(below).toBeLessThanOrEqual(145);
  });

  it('without a height it goes on to the next page', async () => {
    const { pdf, pieces } = await draw('लंबी शर्त '.repeat(100), { y: 700 });
    expect(pageCount(pdf)).toBe(2);
    expect(Math.max(...pieces.map(({ baseline }) => baseline))).toBeLessThan(792);
  });

  it('aligned right, it ends at the right edge', async () => {
    const { pieces } = await draw('कुल total', { align: 'right' });
    const { pieces: left } = await draw('कुल total');
    const moved = pieces[0]!.x - left[0]!.x;
    expect(moved).toBeGreaterThan(100);
    expect(pieces[1]!.x - left[1]!.x).toBeCloseTo(moved, 5);
  });
});

it('drawnBy still sees every piece', async () => {
  const { texts } = await drawnBy(() => draw('Priya प्रिया').then(({ pdf }) => pdf));
  expect(texts.join('')).toContain('प्रिया');
});
