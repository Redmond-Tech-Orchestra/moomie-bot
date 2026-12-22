import { unzipSync, type UnzipFileInfo } from 'fflate';
import type { DocumentKind } from './drive-paths.js';

/**
 * In-memory text extraction for documents fetched from the library. Nothing
 * is written to disk. Graph's `?format=` conversion needs write permission for
 * app-only callers, so Office formats are parsed locally instead.
 */

/** Uncompressed size cap for the zip entries read from an Office file. */
export const MAX_UNZIPPED_BYTES = 40 * 1024 * 1024;

export interface ExtractedText {
  text: string;
  note?: string;
}

export async function extractDocumentText(kind: DocumentKind, bytes: Uint8Array): Promise<ExtractedText> {
  switch (kind) {
    case 'text': return { text: decodeText(bytes) };
    case 'docx': return { text: docxToText(bytes) };
    case 'pptx': return { text: pptxToText(bytes) };
    case 'xlsx': return { text: xlsxToText(bytes) };
    case 'pdf': return pdfToText(bytes);
    default: throw new Error('unsupported file type');
  }
}

export function decodeText(bytes: Uint8Array): string {
  if (bytes.subarray(0, Math.min(bytes.length, 8000)).includes(0)) {
    throw new Error('file looks binary, not text');
  }
  return new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '');
}

// ─── Office Open XML ────────────────────────────────────────────────────────

function readZip(bytes: Uint8Array, wanted: (name: string) => boolean): Record<string, string> {
  let total = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (file: UnzipFileInfo) => {
        if (!wanted(file.name)) return false;
        total += file.originalSize;
        if (total > MAX_UNZIPPED_BYTES) throw new Error('document is too large to extract');
        return true;
      },
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'document is too large to extract') throw err;
    throw new Error('file is not a valid Office document', { cause: err });
  }
  const decoder = new TextDecoder('utf-8');
  return Object.fromEntries(Object.entries(files).map(([name, data]) => [name, decoder.decode(data)]));
}

export function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'amp') return '&';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    const code = lower.startsWith('#x') ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    try {
      return String.fromCodePoint(code);
    } catch {
      return match;
    }
  });
}

function tidy(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/(?: \| ?)+$/, '').replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Word body text with paragraphs on their own lines and table cells joined by ` | `. */
export function docxXmlToText(xml: string): string {
  const token = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:(?:br|cr)(?:\s[^>]*)?\/>|<\/w:p>|<\/w:tc>|<\/w:tr>|<w:tbl(?=[\s>])[^>]*>|<\/w:tbl>/g;
  let out = '';
  let tableDepth = 0;
  for (const match of xml.matchAll(token)) {
    const tag = match[0];
    if (match[1] !== undefined) out += decodeXmlEntities(match[1]);
    else if (tag === '<w:tab/>') out += '\t';
    else if (tag.startsWith('<w:br') || tag.startsWith('<w:cr')) out += '\n';
    else if (tag === '</w:p>') out += tableDepth > 0 ? ' ' : '\n';
    else if (tag === '</w:tc>') out = out.replace(/ +$/, '') + ' | ';
    else if (tag === '</w:tr>') out += '\n';
    else if (tag === '</w:tbl>') { tableDepth = Math.max(0, tableDepth - 1); out += '\n'; }
    else tableDepth += 1;
  }
  return tidy(out);
}

export function docxToText(bytes: Uint8Array): string {
  const files = readZip(bytes, (name) => name === 'word/document.xml');
  const xml = files['word/document.xml'];
  if (!xml) throw new Error('file is not a valid Word document');
  return docxXmlToText(xml);
}

export function pptxToText(bytes: Uint8Array): string {
  const files = readZip(bytes, (name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  const slides = Object.keys(files)
    .map((name) => ({ name, number: Number(name.match(/slide(\d+)\.xml$/)![1]) }))
    .sort((a, b) => a.number - b.number);
  if (slides.length === 0) throw new Error('file is not a valid PowerPoint document');
  return slides
    .map(({ name, number }) => {
      let body = '';
      for (const match of files[name].matchAll(/<a:t>([^<]*)<\/a:t>|<\/a:p>|<a:br\/>/g)) {
        body += match[1] !== undefined ? decodeXmlEntities(match[1]) : '\n';
      }
      return `--- Slide ${number} ---\n${tidy(body)}`;
    })
    .join('\n\n');
}

// ─── Excel ──────────────────────────────────────────────────────────────────

const MAX_ROWS_PER_SHEET = 2000;

function attr(attrs: string, name: string): string | undefined {
  const match = attrs.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`));
  return match ? decodeXmlEntities(match[1]) : undefined;
}

function textRuns(xml: string): string {
  // Skip phonetic runs (<rPh>) so Japanese furigana etc. aren't duplicated.
  const withoutPhonetic = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  return [...withoutPhonetic.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((m) => decodeXmlEntities(m[1])).join('');
}

export type CellFormat = 'date' | 'time' | 'datetime' | 'number';

/** Classify an Excel number format as a date/time so serial numbers can be rendered readably. */
export function classifyNumberFormat(numFmtId: number, formatCode?: string): CellFormat {
  if (numFmtId >= 14 && numFmtId <= 17) return 'date';
  if ((numFmtId >= 18 && numFmtId <= 21) || (numFmtId >= 45 && numFmtId <= 47)) return 'time';
  if (numFmtId === 22) return 'datetime';
  if (!formatCode) return 'number';
  const code = formatCode
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[(?![hms]+\])[^\]]*\]/gi, '')
    .toLowerCase();
  if (code === 'general' || /^[#0.,%e+\-\s;@?/]*$/.test(code)) return 'number';
  const hasDate = /[yd]/.test(code);
  const hasTime = /[hs]/.test(code);
  if (hasDate && hasTime) return 'datetime';
  if (hasTime) return 'time';
  if (hasDate || /m/.test(code)) return 'date';
  return 'number';
}

/** Render an Excel serial date/time. Times use 12-hour clock to match how rehearsal schedules are written. */
export function formatExcelSerial(serial: number, format: Exclude<CellFormat, 'number'>, date1904 = false): string {
  const days = serial + (date1904 ? 1462 : 0);
  const ms = Math.round((days - 25569) * 86400000);
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return String(serial);
  const iso = date.toISOString();
  const day = iso.slice(0, 10);
  const totalMinutes = Math.round((((serial % 1) + 1) % 1) * 1440) % 1440;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const time = `${hours % 12 === 0 ? 12 : hours % 12}:${String(minutes).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`;
  if (format === 'date') return day;
  if (format === 'time') return time;
  return `${day} ${time}`;
}

function columnIndex(ref: string): number {
  const letters = ref.match(/^[A-Z]+/i)?.[0].toUpperCase() ?? '';
  let index = 0;
  for (const char of letters) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

export function xlsxToText(bytes: Uint8Array): string {
  const files = readZip(bytes, (name) =>
    name === 'xl/workbook.xml'
    || name === 'xl/_rels/workbook.xml.rels'
    || name === 'xl/sharedStrings.xml'
    || name === 'xl/styles.xml'
    || /^xl\/worksheets\/[^/]+\.xml$/.test(name));
  const workbook = files['xl/workbook.xml'];
  if (!workbook) throw new Error('file is not a valid Excel workbook');

  const date1904 = /<workbookPr\b[^>]*\bdate1904="(?:1|true)"/.test(workbook);
  const rels = new Map<string, string>();
  for (const m of (files['xl/_rels/workbook.xml.rels'] ?? '').matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const id = attr(m[1], 'Id');
    const target = attr(m[1], 'Target');
    if (id && target) rels.set(id, target.startsWith('/') ? target.slice(1) : `xl/${target}`);
  }
  const sharedStrings = [...(files['xl/sharedStrings.xml'] ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textRuns(m[1]));

  const styles = files['xl/styles.xml'] ?? '';
  const customFormats = new Map<number, string>();
  for (const m of styles.matchAll(/<numFmt\b([^>]*)\/?>/g)) {
    const id = Number(attr(m[1], 'numFmtId'));
    const code = attr(m[1], 'formatCode');
    if (Number.isFinite(id) && code) customFormats.set(id, code);
  }
  const cellXfs = styles.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/)?.[1] ?? '';
  const styleFormats = [...cellXfs.matchAll(/<xf\b([^>]*?)\/?>/g)].map((m) => {
    const id = Number(attr(m[1], 'numFmtId') ?? 0);
    return classifyNumberFormat(id, customFormats.get(id));
  });

  const sheets = [...workbook.matchAll(/<sheet\b([^>]*)\/?>/g)].map((m) => ({
    name: attr(m[1], 'name') ?? 'Sheet',
    path: rels.get(attr(m[1], 'r:id') ?? ''),
    hidden: (attr(m[1], 'state') ?? 'visible') !== 'visible',
  }));

  const parts: string[] = [];
  for (const sheet of sheets) {
    const xml = sheet.path ? files[sheet.path] : undefined;
    if (!xml) continue;
    const lines: string[] = [];
    let rowsSeen = 0;
    for (const row of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
      if (rowsSeen >= MAX_ROWS_PER_SHEET) {
        lines.push(`[more rows omitted after ${MAX_ROWS_PER_SHEET}]`);
        break;
      }
      const cells: string[] = [];
      let nextColumn = 0;
      for (const cell of row[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = attr(cell[1], 'r');
        const column = ref ? columnIndex(ref) : nextColumn;
        nextColumn = column + 1;
        const value = cellValue(cell[1], cell[2] ?? '', sharedStrings, styleFormats, date1904);
        if (value === '') continue;
        cells[column] = value.replace(/\s*\n\s*/g, ' / ');
      }
      if (cells.length === 0) continue;
      rowsSeen += 1;
      const rowNumber = attr(row[1], 'r') ?? String(rowsSeen);
      lines.push(`${rowNumber}: ${Array.from(cells, (c) => c ?? '').join(' | ')}`);
    }
    parts.push(`--- Sheet: ${sheet.name}${sheet.hidden ? ' (hidden)' : ''} ---\n${lines.join('\n') || '(empty)'}`);
  }
  if (parts.length === 0) throw new Error('workbook has no readable sheets');
  return parts.join('\n\n');
}

function cellValue(attrs: string, inner: string, shared: string[], styleFormats: CellFormat[], date1904: boolean): string {
  const type = attr(attrs, 't') ?? 'n';
  if (type === 'inlineStr') return textRuns(inner.match(/<is>([\s\S]*?)<\/is>/)?.[1] ?? '');
  const raw = inner.match(/<v>([^<]*)<\/v>/)?.[1];
  if (raw === undefined) return '';
  const value = decodeXmlEntities(raw);
  if (type === 's') return shared[Number(value)] ?? '';
  if (type === 'b') return value === '1' ? 'TRUE' : 'FALSE';
  if (type !== 'n') return value;
  const format = styleFormats[Number(attr(attrs, 's') ?? 0)] ?? 'number';
  const serial = Number(value);
  if (format === 'number' || !Number.isFinite(serial)) return value;
  return formatExcelSerial(serial, format, date1904);
}

// ─── PDF ────────────────────────────────────────────────────────────────────

async function pdfToText(bytes: Uint8Array): Promise<ExtractedText> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  let pages: string[];
  try {
    const pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 });
    ({ text: pages } = await extractText(pdf, { mergePages: false }));
  } catch (err) {
    throw new Error('PDF could not be parsed (it may be encrypted or damaged)', { cause: err });
  }
  const text = pages
    .map((page, i) => `--- Page ${i + 1} ---\n${tidy(page)}`)
    .join('\n\n');
  if (!pages.some((page) => page.trim())) {
    return { text: '', note: 'This PDF has no extractable text (it is probably a scan). Share the link instead.' };
  }
  return { text };
}

// ─── Truncation ─────────────────────────────────────────────────────────────

export interface TextWindow {
  text: string;
  start: number;
  end: number;
  total: number;
  /** Offset to pass back for the next chunk, when more text remains. */
  next_offset?: number;
}

/**
 * Return at most `maxChars` characters starting at `offset`, preferring to end
 * on a line break in the last fifth of the window so rows aren't cut mid-line.
 */
export function windowText(text: string, offset = 0, maxChars = 12000): TextWindow {
  const total = text.length;
  const start = Math.min(Math.max(0, Math.floor(offset) || 0), total);
  const limit = Math.max(1, Math.floor(maxChars));
  let end = Math.min(total, start + limit);
  if (end < total) {
    const lastBreak = text.lastIndexOf('\n', end);
    if (lastBreak > start + Math.floor(limit * 0.8)) end = lastBreak + 1;
  }
  const window: TextWindow = { text: text.slice(start, end), start, end, total };
  if (end < total) window.next_offset = end;
  return window;
}
