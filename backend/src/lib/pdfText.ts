import type { PdfFont } from './pdf.js';

// Text in a PDF that may be in English, in Hindi, or both in one line (group G).
//
// Noto Sans has no Devanagari letters and Noto Sans Devanagari has no Latin ones, and pdfkit
// draws a whole text in one font. So a text with Hindi in it is cut into stretches of one script
// each ("runs"), and each run is drawn with its own font. pdfkit's own line wrapping can't do
// that, so this file also breaks the lines. Text without Devanagari goes to pdfkit as before.
//
// Joining letters (प् + र + ि = प्रि) is not done here: fontkit, inside pdfkit, follows the rules
// in the font. It only needs each run whole, which is why a run is never cut inside a letter.
//
// Other Indian scripts (Tamil, Bengali…) have no font here yet and still print as empty boxes.

export interface TextStyle {
  font: PdfFont;
  size: number;
  color: string;
}

export interface TextBox {
  x: number;
  y: number;
  width: number;
  align?: 'left' | 'right';
  // The most room it may take; past it, the text ends in "…". Without it, a long text goes on
  // to the next page.
  height?: number;
}

// A stretch of Devanagari: any character Unicode says is used in it, and the two invisible ones
// (ZWNJ, ZWJ) that say whether letters join. The outer brackets make split() keep what it split on.
const DEVANAGARI = /((?:\p{Script_Extensions=Devanagari}|\u200C|\u200D)+)/u;

// Of the font size: how far above the baseline Noto Sans reaches, and how far below it
// Noto Sans Devanagari does. The larger of each, so a line fits both.
const ASCENT = 1.069;
const DESCENT = 0.408;

// What a reader sees as one letter: क्षि is one, though it's four characters.
const letters = new Intl.Segmenter('hi', { granularity: 'grapheme' });
const lettersOf = (text: string): string[] =>
  [...letters.segment(text)].map(({ segment }) => segment);

interface Run {
  text: string;
  font: PdfFont | `hindi-${PdfFont}`;
}

// "Priya प्रिया" → [{ "Priya ", regular }, { "प्रिया", hindi-regular }]
function runsOf(line: string, font: PdfFont): Run[] {
  // split() with brackets in the pattern alternates: outside, match, outside, match…
  return line
    .split(DEVANAGARI)
    .map((text, i): Run => ({ text, font: i % 2 === 1 ? `hindi-${font}` : font }))
    .filter(({ text }) => text !== '');
}

function widthOf(doc: PDFKit.PDFDocument, line: string, { font, size }: TextStyle): number {
  return runsOf(line, font).reduce(
    (sum, run) => sum + doc.font(run.font).fontSize(size).widthOfString(run.text),
    0,
  );
}

function linesOf(doc: PDFKit.PDFDocument, text: string, style: TextStyle, width: number): string[] {
  const fits = (line: string) => widthOf(doc, line, style) <= width;
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/)) {
      const longer = line === '' ? word : `${line} ${word}`;
      if (fits(longer)) {
        line = longer;
        continue;
      }
      if (line !== '') {
        lines.push(line);
      }
      // A word wider than the whole line is cut between letters.
      line = '';
      for (const letter of lettersOf(word)) {
        if (line !== '' && !fits(line + letter)) {
          lines.push(line);
          line = '';
        }
        line += letter;
      }
    }
    lines.push(line);
  }
  return lines;
}

function endInDots(doc: PDFKit.PDFDocument, line: string, style: TextStyle, width: number): string {
  const kept = lettersOf(line);
  while (kept.length > 0 && widthOf(doc, `${kept.join('')}…`, style) > width) {
    kept.pop();
  }
  return `${kept.join('')}…`;
}

// Draws `text` in its box and returns the y just below it.
export function writeText(
  doc: PDFKit.PDFDocument,
  text: string,
  style: TextStyle,
  { x, y, width, align = 'left', height }: TextBox,
): number {
  if (!DEVANAGARI.test(text)) {
    doc.font(style.font).fontSize(style.size).fillColor(style.color);
    doc.text(text, x, y, { width, align, ...(height !== undefined && { height, ellipsis: true }) });
    return doc.y;
  }

  const lineHeight = (ASCENT + DESCENT) * style.size;
  let lines = linesOf(doc, text, style, width);
  const most = height === undefined ? Infinity : Math.max(1, Math.floor(height / lineHeight));
  if (lines.length > most) {
    lines = lines.slice(0, most);
    lines.push(endInDots(doc, lines.pop()!, style, width));
  }

  let top = y;
  for (const line of lines) {
    if (height === undefined && top + lineHeight > doc.page.maxY()) {
      doc.addPage();
      top = doc.page.margins.top;
    }
    let left = align === 'right' ? x + width - widthOf(doc, line, style) : x;
    for (const run of runsOf(line, style.font)) {
      doc.font(run.font).fontSize(style.size).fillColor(style.color);
      // 'alphabetic': y is the line the letters stand on, not their top. The two fonts have
      // different tops, so aligning those would set the Hindi higher than the English.
      const baseline = top + ASCENT * style.size;
      doc.text(run.text, left, baseline, { lineBreak: false, baseline: 'alphabetic' });
      left += doc.widthOfString(run.text);
    }
    top += lineHeight;
  }
  doc.x = x;
  doc.y = top;
  return top;
}
