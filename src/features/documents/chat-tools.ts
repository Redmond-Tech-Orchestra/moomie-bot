import { tool, type Tool } from 'ai';
import { z } from 'zod';
import { createLogger } from '../../logger.js';
import { parseDocumentsConfig, type DocumentsConfig, type DocumentsConfigResult } from './config.js';
import { createGraphClient, GraphError, type GraphClient } from './graph-client.js';
import {
  childrenByPathUrl,
  documentKind,
  driveBasePath,
<<<<<<< HEAD
  indexDriveItems,
  isWithinFolder,
=======
>>>>>>> origin/main
  ITEM_SELECT,
  itemByIdUrl,
  itemByPathUrl,
  nameMatchesQuery,
  normalizeDrivePath,
  sortItems,
  summarizeItem,
  type DriveItem,
  type ItemSummary,
} from './drive-paths.js';
import { extractDocumentText, windowText } from './extract-text.js';

/**
 * Chat tools that live-query the orchestra's SharePoint/OneDrive document
<<<<<<< HEAD
 * library. Document contents are fetched on demand and held in memory only for
 * the current tool call. The only thing cached is a short-lived in-memory
 * index of file names for search; nothing is persisted.
=======
 * library. Documents are fetched on demand and held in memory only for the
 * current tool call; nothing is cached or persisted.
>>>>>>> origin/main
 */

const log = createLogger('Documents');

export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const DEFAULT_READ_CHARS = 12_000;
const MAX_READ_CHARS = 30_000;
const LIST_LIMIT = 200;
const SEARCH_RESULT_LIMIT = 25;
<<<<<<< HEAD
const NAME_INDEX_TTL_MS = 60_000;
const NAME_INDEX_MAX_ITEMS = 50_000;
=======
const SEARCH_FOLDER_LIMIT = 150;
const SEARCH_MAX_DEPTH = 6;
>>>>>>> origin/main

let status: DocumentsConfigResult | null = null;
let client: GraphClient | null = null;

export function documentsStatus(): DocumentsConfigResult {
  status ??= parseDocumentsConfig(process.env);
  return status;
}

/** One startup line saying whether the feature is on, and why not if it is off. */
export function logDocumentsStartup(): void {
  const current = documentsStatus();
  if (current.enabled) {
    const target = current.config.driveId ? `drive ${current.config.driveId}` : `site ${current.config.siteId}`;
    log.info(`OneDrive/SharePoint document tools enabled (${target}, ${current.config.credential.kind} auth)`);
  } else if (current.partial) {
    log.warn(`OneDrive/SharePoint document tools disabled: ${current.reason}. See docs/onedrive-documents.md`);
  } else {
    log.info(`OneDrive/SharePoint document tools disabled: ${current.reason}`);
  }
}

function getClient(config: DocumentsConfig): GraphClient {
  client ??= createGraphClient(config);
  return client;
}

interface Children {
  value: DriveItem[];
  '@odata.nextLink'?: string;
}

async function listChildren(graph: GraphClient, firstUrl: string, limit: number): Promise<{ items: DriveItem[]; more: boolean }> {
  const items: DriveItem[] = [];
  let url: string | undefined = `${firstUrl}?$select=${ITEM_SELECT}&$top=${Math.min(limit, 200)}`;
  while (url && items.length < limit) {
    const page: Children = await graph.getJson<Children>(url);
    items.push(...page.value);
    url = page['@odata.nextLink'];
  }
  return { items: items.slice(0, limit), more: Boolean(url) || items.length > limit };
}

export interface DocumentToolDeps {
  config: DocumentsConfig;
  graph: GraphClient;
}

export async function listDocuments(deps: DocumentToolDeps, args: { folder?: string }): Promise<object> {
  const base = driveBasePath(deps.config);
  const folder = normalizeDrivePath(args.folder);
  const { items, more } = await listChildren(deps.graph, childrenByPathUrl(base, folder), LIST_LIMIT);
  return {
    folder: folder || '(library root)',
    items: sortItems(items.map(summarizeItem)),
    ...(more ? { note: `Only the first ${LIST_LIMIT} items are shown. Narrow down with search_documents.` } : {}),
  };
}

<<<<<<< HEAD
interface DeltaPage {
  value: DriveItem[];
  '@odata.nextLink'?: string;
}

const nameIndexes = new WeakMap<GraphClient, { at: number; base: string; items: ItemSummary[]; truncated: boolean }>();

/**
 * Names and paths of every item in the library, via one drive delta walk (a
 * few 999-item pages). Graph's search API doesn't support Sites.Selected, and
 * walking folders one request at a time trips SharePoint throttling.
 */
async function loadNameIndex(deps: DocumentToolDeps, now = Date.now()): Promise<{ items: ItemSummary[]; truncated: boolean }> {
  const base = driveBasePath(deps.config);
  const cached = nameIndexes.get(deps.graph);
  if (cached && cached.base === base && now - cached.at < NAME_INDEX_TTL_MS) return cached;
  const raw: DriveItem[] = [];
  let url: string | undefined = `${base}/root/delta?$select=${ITEM_SELECT},root,deleted&$top=999`;
  while (url && raw.length < NAME_INDEX_MAX_ITEMS) {
    const page: DeltaPage = await deps.graph.getJson<DeltaPage>(url);
    raw.push(...page.value);
    url = page['@odata.nextLink'];
  }
  const index = { at: now, base, items: indexDriveItems(raw), truncated: Boolean(url) };
  nameIndexes.set(deps.graph, index);
  return index;
}

/** Name search across the whole library, optionally limited to a folder. */
export async function searchDocuments(deps: DocumentToolDeps, args: { query: string; folder?: string }): Promise<object> {
  const folder = normalizeDrivePath(args.folder);
  const { items, truncated } = await loadNameIndex(deps);
  const matches = items.filter((item) => isWithinFolder(item.path, folder) && nameMatchesQuery(item.name, args.query));
  return {
    query: args.query,
    searched_folder: folder || '(library root)',
    total_matches: matches.length,
    matches: matches.slice(0, SEARCH_RESULT_LIMIT),
    note: [
      'Matches file and folder names only, not file contents.',
      matches.length > SEARCH_RESULT_LIMIT ? `Showing the first ${SEARCH_RESULT_LIMIT}; pass a folder or more specific words to narrow it down.` : '',
      truncated ? `Only the first ${NAME_INDEX_MAX_ITEMS} items in the library were searched.` : '',
=======
/**
 * Name search. Graph's drive search API does not support Sites.Selected, so
 * this walks the folder tree breadth-first with hard limits and matches names.
 */
export async function searchDocuments(deps: DocumentToolDeps, args: { query: string; folder?: string }): Promise<object> {
  const base = driveBasePath(deps.config);
  const start = normalizeDrivePath(args.folder);
  const matches: ItemSummary[] = [];
  const queue: Array<{ url: string; depth: number }> = [{ url: childrenByPathUrl(base, start), depth: 0 }];
  let foldersScanned = 0;
  let incomplete = false;
  while (queue.length > 0 && matches.length < SEARCH_RESULT_LIMIT) {
    if (foldersScanned >= SEARCH_FOLDER_LIMIT) {
      incomplete = true;
      break;
    }
    const { url, depth } = queue.shift()!;
    foldersScanned += 1;
    const { items, more } = await listChildren(deps.graph, url, 500);
    if (more) incomplete = true;
    for (const item of items) {
      if (nameMatchesQuery(item.name, args.query)) matches.push(summarizeItem(item));
      if (item.folder && (item.folder.childCount ?? 1) > 0) {
        if (depth + 1 < SEARCH_MAX_DEPTH) queue.push({ url: `${itemByIdUrl(base, item.id)}/children`, depth: depth + 1 });
        else incomplete = true;
      }
    }
  }
  return {
    query: args.query,
    searched_folder: start || '(library root)',
    matches: matches.slice(0, SEARCH_RESULT_LIMIT),
    note: [
      'Matches file and folder names only, not file contents.',
      incomplete || matches.length >= SEARCH_RESULT_LIMIT
        ? 'Search stopped early; pass a narrower folder or more specific words to see everything.'
        : '',
>>>>>>> origin/main
    ].filter(Boolean).join(' '),
  };
}

export async function readDocument(
  deps: DocumentToolDeps,
  args: { path?: string; item_id?: string; offset?: number; max_chars?: number },
): Promise<object> {
  const base = driveBasePath(deps.config);
  if (!args.item_id && !args.path) throw new Error('pass path or item_id');
  const itemUrl = args.item_id ? itemByIdUrl(base, args.item_id) : itemByPathUrl(base, args.path!);
  const item = await deps.graph.getJson<DriveItem>(`${itemUrl}?$select=${ITEM_SELECT}`);
  const summary = summarizeItem(item);
  const citation = summary.web_url ? `[${summary.name}](${summary.web_url})` : summary.name;
  if (item.folder) {
    return { ...summary, error: 'That is a folder. Use list_documents to see what is inside.' };
  }
  const kind = documentKind(item.name, item.file?.mimeType);
  if (kind === 'unsupported') {
    return { ...summary, citation, error: 'Moomie can only read .docx, .xlsx, .pptx, .pdf and plain-text files. Share the link instead.' };
  }
  if ((item.size ?? 0) > MAX_DOWNLOAD_BYTES) {
    return { ...summary, citation, error: `File is over the ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB read limit. Share the link instead.` };
  }

  const bytes = await deps.graph.download(itemByIdUrl(base, item.id), MAX_DOWNLOAD_BYTES);
  const extracted = await extractDocumentText(kind, bytes);
  const maxChars = Math.min(MAX_READ_CHARS, Math.max(500, args.max_chars ?? DEFAULT_READ_CHARS));
  const window = windowText(extracted.text, args.offset ?? 0, maxChars);
  return {
    ...summary,
    citation,
    fetched_at: new Date().toISOString(),
    chars: { start: window.start, end: window.end, total: window.total },
    ...(window.next_offset !== undefined
      ? { next_offset: window.next_offset, note: `Truncated. Call read_document again with offset=${window.next_offset} for more.` }
      : {}),
    ...(extracted.note ? { extraction_note: extracted.note } : {}),
    // Keep the text last so short progress summaries show metadata, not contents.
    text: window.text,
  };
}

function describeError(err: unknown): string {
  if (err instanceof GraphError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

async function run(name: string, fn: (deps: DocumentToolDeps) => Promise<object>): Promise<string> {
  const current = documentsStatus();
  if (!current.enabled) return JSON.stringify({ error: 'The document library is not connected.' });
  try {
    return JSON.stringify(await fn({ config: current.config, graph: getClient(current.config) }));
  } catch (err) {
    log.warn(`${name} failed: ${describeError(err)}`);
    return JSON.stringify({ error: describeError(err) });
  }
}

const folderParam = z.string().optional()
  .describe('Folder path inside the library, e.g. "Concerts/2027 Spring". Omit for the library root.');

/** AI SDK tools for the document library, or none when the feature is not configured. */
export function buildDocumentTools(): Record<string, Tool> {
  if (!documentsStatus().enabled) return {};
  return {
    list_documents: tool({
      description: 'List files and folders in the orchestra\'s shared OneDrive/SharePoint document library (setlists, run-of-show, rehearsal schedules, concert logistics). Optionally within a folder. Read-only, always live.',
      inputSchema: z.object({ folder: folderParam }),
      execute: async (args) => run('list_documents', (deps) => listDocuments(deps, args)),
    }),
    search_documents: tool({
      description: 'Find files or folders in the orchestra\'s OneDrive/SharePoint document library by name (e.g. "setlist", "run of show", a concert name). Matches names only, not contents. Optionally limit to a folder.',
      inputSchema: z.object({
        query: z.string().min(1).describe('Words that should appear in the file or folder name'),
        folder: folderParam,
      }),
      execute: async (args) => run('search_documents', (deps) => searchDocuments(deps, args)),
    }),
    read_document: tool({
      description: 'Read the current text of a file from the orchestra\'s OneDrive/SharePoint document library (.docx, .xlsx, .pptx, .pdf, .txt, .md, .csv). Fetched live every time, so it reflects the latest edits. Long files are truncated; use next_offset to continue. Cite the returned citation link in your answer.',
      inputSchema: z.object({
        path: z.string().optional().describe('File path inside the library, e.g. "Concerts/2027 Spring/Run of show.docx"'),
        item_id: z.string().optional().describe('Item id from list_documents or search_documents (preferred when known)'),
        offset: z.number().int().min(0).optional().describe('Character offset to continue from (next_offset of a previous call)'),
        max_chars: z.number().int().min(500).max(MAX_READ_CHARS).optional().describe(`Maximum characters to return (default ${DEFAULT_READ_CHARS})`),
      }),
      execute: async (args) => run('read_document', (deps) => readDocument(deps, args)),
    }),
  };
}
