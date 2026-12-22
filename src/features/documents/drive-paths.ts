/**
 * Pure helpers for addressing items in one Graph drive (document library) and
 * shaping drive items for the chat model. No I/O here, so it is unit-tested.
 */

/** Subset of a Graph driveItem that the document tools read. */
export interface DriveItem {
  id: string;
  name: string;
  size?: number;
  webUrl?: string;
  lastModifiedDateTime?: string;
  lastModifiedBy?: { user?: { displayName?: string }; application?: { displayName?: string } };
  parentReference?: { path?: string; id?: string };
  folder?: { childCount?: number };
  file?: { mimeType?: string };
<<<<<<< HEAD
  /** Present only on the library's root item (delta responses). */
  root?: object;
  /** Present on removed items in delta responses. */
  deleted?: object;
=======
>>>>>>> origin/main
}

export interface ItemSummary {
  id: string;
  name: string;
  type: 'folder' | 'file';
  /** Path inside the library, e.g. `Concerts/2027 Spring/Run of show.docx`. */
  path: string;
  web_url?: string;
  modified?: string;
  modified_by?: string;
  size_bytes?: number;
  child_count?: number;
}

export type DocumentKind = 'docx' | 'xlsx' | 'pptx' | 'pdf' | 'text' | 'unsupported';

/** Fields requested for every item listing/lookup. */
export const ITEM_SELECT = 'id,name,size,webUrl,lastModifiedDateTime,lastModifiedBy,parentReference,folder,file';

/** Base Graph path for the configured library. A drive ID wins over the site's default library. */
export function driveBasePath(target: { driveId?: string; siteId?: string }): string {
  if (target.driveId) return `/drives/${target.driveId}`;
  if (target.siteId) return `/sites/${target.siteId}/drive`;
  throw new Error('a drive ID or site ID is required');
}

/**
 * Normalize a user/model-supplied folder or file path relative to the library
 * root. Accepts `/Concerts/Spring/`, `Concerts\\Spring` etc. Returns `''` for
 * the root. Rejects `.`/`..` segments so a path can never step outside the
 * library's address space.
 */
export function normalizeDrivePath(input: string | undefined | null): string {
  if (!input) return '';
  const segments = input
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean);
  for (const segment of segments) {
    if (segment === '.' || segment === '..') throw new Error(`invalid path segment "${segment}"`);
    if ([...segment].some((char) => char.charCodeAt(0) < 0x20)) throw new Error('path contains control characters');
  }
  return segments.join('/');
}

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** Graph path addressing an item (file or folder) by its library-relative path. */
export function itemByPathUrl(base: string, path: string): string {
  const normalized = normalizeDrivePath(path);
  return normalized ? `${base}/root:/${encodePath(normalized)}:` : `${base}/root`;
}

/** Graph path for the children of a folder addressed by path. */
export function childrenByPathUrl(base: string, folderPath: string): string {
  const normalized = normalizeDrivePath(folderPath);
  return normalized ? `${base}/root:/${encodePath(normalized)}:/children` : `${base}/root/children`;
}

export function itemByIdUrl(base: string, itemId: string): string {
  return `${base}/items/${encodeURIComponent(itemId)}`;
}

/**
 * Convert a Graph `parentReference.path` (`/drives/{id}/root:/Concerts/Spring`)
 * into a library-relative folder path (`Concerts/Spring`). The root is `''`.
 */
export function libraryPathFromParent(parentPath: string | undefined): string {
  if (!parentPath) return '';
  const marker = parentPath.indexOf('root:');
  if (marker === -1) return '';
  const rest = parentPath.slice(marker + 'root:'.length);
  let decoded = rest;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    // Keep the raw value if it is not valid percent-encoding.
  }
  return decoded.replace(/^\/+|\/+$/g, '');
}

export function summarizeItem(item: DriveItem): ItemSummary {
  const parent = libraryPathFromParent(item.parentReference?.path);
  const summary: ItemSummary = {
    id: item.id,
    name: item.name,
    type: item.folder ? 'folder' : 'file',
    path: parent ? `${parent}/${item.name}` : item.name,
  };
  if (item.webUrl) summary.web_url = item.webUrl;
  if (item.lastModifiedDateTime) summary.modified = item.lastModifiedDateTime;
  const modifiedBy = item.lastModifiedBy?.user?.displayName || item.lastModifiedBy?.application?.displayName;
  if (modifiedBy) summary.modified_by = modifiedBy;
  if (item.folder) summary.child_count = item.folder.childCount;
  else if (typeof item.size === 'number') summary.size_bytes = item.size;
  return summary;
}

<<<<<<< HEAD
/**
 * Turn a flat drive delta listing into summaries with library-relative paths.
 * Paths are rebuilt from parent IDs, since `parentReference.path` in delta
 * results can be stale after a folder rename. The root and deleted items are
 * dropped.
 */
export function indexDriveItems(items: DriveItem[]): ItemSummary[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const rootIds = new Set(items.filter((item) => item.root).map((item) => item.id));
  const pathCache = new Map<string, string | null>();

  const pathOf = (item: DriveItem, depth = 0): string | null => {
    const cached = pathCache.get(item.id);
    if (cached !== undefined) return cached;
    let result: string | null;
    const parentId = item.parentReference?.id;
    const parent = parentId ? byId.get(parentId) : undefined;
    if (depth > 64) result = null;
    else if (parentId && rootIds.has(parentId)) result = item.name;
    else if (parent && !parent.deleted) {
      const parentPath = pathOf(parent, depth + 1);
      result = parentPath === null ? null : `${parentPath}/${item.name}`;
    } else {
      const fallback = libraryPathFromParent(item.parentReference?.path);
      result = fallback ? `${fallback}/${item.name}` : item.name;
    }
    pathCache.set(item.id, result);
    return result;
  };

  const out: ItemSummary[] = [];
  for (const item of items) {
    if (item.root || item.deleted) continue;
    const path = pathOf(item);
    if (path === null) continue;
    out.push({ ...summarizeItem(item), path });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: 'base', numeric: true }));
}

/** True when `path` is inside `folder` (case-insensitive). `''` means the whole library. */
export function isWithinFolder(path: string, folder: string): boolean {
  if (!folder) return true;
  const p = path.toLowerCase();
  const f = folder.toLowerCase();
  return p.startsWith(`${f}/`);
}

=======
>>>>>>> origin/main
/** Folders first, then files, each alphabetically (case-insensitive). */
export function sortItems<T extends { type: 'folder' | 'file'; name: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
  });
}

function nameTokens(text: string): string {
  return text.toLowerCase().replace(/[_\-.()[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** True when every whitespace-separated query term appears in the item name. */
export function nameMatchesQuery(name: string, query: string): boolean {
  const haystack = nameTokens(name);
  const terms = nameTokens(query).split(' ').filter(Boolean);
  return terms.length > 0 && terms.every((term) => haystack.includes(term));
}

const TEXT_EXTENSIONS = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'yaml', 'yml', 'log']);

/** How to turn a file into text, decided by extension (falling back to MIME type). */
export function documentKind(name: string, mimeType?: string): DocumentKind {
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  if (ext === 'docx' || ext === 'docm') return 'docx';
  if (ext === 'xlsx' || ext === 'xlsm') return 'xlsx';
  if (ext === 'pptx' || ext === 'pptm') return 'pptx';
  if (ext === 'pdf') return 'pdf';
  if (TEXT_EXTENSIONS.has(ext)) return 'text';
  if (!ext && mimeType?.startsWith('text/')) return 'text';
  return 'unsupported';
}
