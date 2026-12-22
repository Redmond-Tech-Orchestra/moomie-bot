import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moomie-documents-test-'));
process.env.DB_PATH = path.join(tmp, 'test.db');

// Load audit-store before logger (as the app does) to avoid their import cycle under tsx.
await import('../src/features/admin/audit-store.js');
const { parseDocumentsConfig } = await import('../src/features/documents/config.js');
const paths = await import('../src/features/documents/drive-paths.js');
const extract = await import('../src/features/documents/extract-text.js');
const { createGraphClient, buildClientAssertion, readLimited } = await import('../src/features/documents/graph-client.js');
const { readDocument, searchDocuments } = await import('../src/features/documents/chat-tools.js');

test.after(async () => {
  (await import('../src/db.js')).getDb().close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const DRIVE = 'b!AbC-123_xyz';

// ─── Config ─────────────────────────────────────────────────────────────────

test('config is disabled quietly when nothing is set, loudly when partially set', () => {
  assert.deepEqual(parseDocumentsConfig({}), { enabled: false, partial: false, reason: 'GRAPH_* env vars are not set' });
  const partial = parseDocumentsConfig({ GRAPH_TENANT_ID: TENANT, GRAPH_CLIENT_ID: '  ' });
  assert.equal(partial.enabled, false);
  assert.ok(!partial.enabled && partial.partial);
  assert.match(!partial.enabled ? partial.reason : '', /GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET or GRAPH_CLIENT_CERTIFICATE_PATH, GRAPH_DRIVE_ID or GRAPH_SITE_ID/);
});

test('config enables with a client secret and trims values', () => {
  const result = parseDocumentsConfig({
    GRAPH_TENANT_ID: ' redmondtechorchestra.org ',
    GRAPH_CLIENT_ID: CLIENT,
    GRAPH_CLIENT_SECRET: 'not-a-real-secret',
    GRAPH_DRIVE_ID: DRIVE,
  });
  assert.ok(result.enabled);
  assert.equal(result.config.tenantId, 'redmondtechorchestra.org');
  assert.deepEqual(result.config.credential, { kind: 'secret', clientSecret: 'not-a-real-secret' });
  assert.equal(result.config.driveId, DRIVE);
});

test('config rejects malformed IDs and unreadable or incomplete certificates', () => {
  const base = { GRAPH_TENANT_ID: TENANT, GRAPH_CLIENT_ID: CLIENT, GRAPH_SITE_ID: 'contoso.sharepoint.com,a,b' };
  const reason = (env: Record<string, string>, readFile?: (p: string) => string) => {
    const result = parseDocumentsConfig(env, readFile);
    return result.enabled ? '' : result.reason;
  };
  assert.match(reason({ ...base, GRAPH_CLIENT_ID: 'moomie', GRAPH_CLIENT_SECRET: 'x' }), /GRAPH_CLIENT_ID must be a GUID/);
  assert.match(reason({ ...base, GRAPH_DRIVE_ID: 'b!x/../y', GRAPH_CLIENT_SECRET: 'x' }), /GRAPH_DRIVE_ID has unexpected characters/);
  const missingFile = () => { throw new Error('ENOENT'); };
  assert.match(reason({ ...base, GRAPH_CLIENT_CERTIFICATE_PATH: '/nope.pem' }, missingFile), /cannot read GRAPH_CLIENT_CERTIFICATE_PATH/);
  const keyOnly = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.match(reason({ ...base, GRAPH_CLIENT_CERTIFICATE_PATH: '/key.pem' }, () => keyOnly), /no CERTIFICATE block/);
});

test('certificate client assertion is a PS256 JWT signed by the configured key', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const config = { tenantId: TENANT, clientId: CLIENT, driveId: DRIVE, credential: { kind: 'certificate' as const, privateKey, thumbprintSha256: 'thumb' } };
  const audience = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;
  const jwt = buildClientAssertion(config, audience, 1_700_000_000_000);
  const [header, payload, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'PS256', typ: 'JWT', 'x5t#S256': 'thumb' });
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  assert.equal(claims.aud, audience);
  assert.equal(claims.iss, CLIENT);
  assert.equal(claims.sub, CLIENT);
  assert.equal(claims.exp - claims.nbf, 600);
  const valid = crypto.verify('sha256', Buffer.from(`${header}.${payload}`), {
    key: publicKey,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  }, Buffer.from(signature, 'base64url'));
  assert.ok(valid);
});

// ─── Drive paths ────────────────────────────────────────────────────────────

test('drive paths are normalized, encoded and cannot escape the library', () => {
  assert.equal(paths.normalizeDrivePath(' /Concerts\\ 2027 Spring //Run of show.docx/ '), 'Concerts/2027 Spring/Run of show.docx');
  assert.equal(paths.normalizeDrivePath(undefined), '');
  assert.throws(() => paths.normalizeDrivePath('Concerts/../HR'), /invalid path segment/);
  assert.throws(() => paths.normalizeDrivePath('./x'), /invalid path segment/);

  assert.equal(paths.driveBasePath({ driveId: DRIVE, siteId: 'site' }), `/drives/${DRIVE}`);
  assert.equal(paths.driveBasePath({ siteId: 'host,a,b' }), '/sites/host,a,b/drive');
  assert.equal(paths.itemByPathUrl('/drives/d', ''), '/drives/d/root');
  assert.equal(paths.itemByPathUrl('/drives/d', 'Concerts/Set #2?.docx'), '/drives/d/root:/Concerts/Set%20%232%3F.docx:');
  assert.equal(paths.childrenByPathUrl('/drives/d', '/'), '/drives/d/root/children');
  assert.equal(paths.childrenByPathUrl('/drives/d', 'A B'), '/drives/d/root:/A%20B:/children');
});

test('drive items are summarized with library-relative paths', () => {
  assert.equal(paths.libraryPathFromParent('/drives/b!x/root:'), '');
  assert.equal(paths.libraryPathFromParent('/drives/b!x/root:/Concerts/2027%20Spring'), 'Concerts/2027 Spring');
  assert.equal(paths.libraryPathFromParent(undefined), '');

  const file = paths.summarizeItem({
    id: '01ABC',
    name: 'Setlist.xlsx',
    size: 1234,
    webUrl: 'https://contoso.sharepoint.com/Setlist.xlsx',
    lastModifiedDateTime: '2027-03-01T10:00:00Z',
    lastModifiedBy: { user: { displayName: 'Ada' } },
    parentReference: { path: '/drives/b!x/root:/Concerts/Spring' },
    file: { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  });
  assert.deepEqual(file, {
    id: '01ABC',
    name: 'Setlist.xlsx',
    type: 'file',
    path: 'Concerts/Spring/Setlist.xlsx',
    web_url: 'https://contoso.sharepoint.com/Setlist.xlsx',
    modified: '2027-03-01T10:00:00Z',
    modified_by: 'Ada',
    size_bytes: 1234,
  });
  const folder = paths.summarizeItem({ id: 'F', name: 'Spring', folder: { childCount: 3 }, parentReference: { path: '/drives/b!x/root:' } });
  assert.equal(folder.type, 'folder');
  assert.equal(folder.path, 'Spring');
  assert.equal(folder.child_count, 3);
  assert.deepEqual(paths.sortItems([
    { type: 'file' as const, name: 'b.docx' },
    { type: 'folder' as const, name: 'Z' },
    { type: 'file' as const, name: 'A.docx' },
  ]).map((i) => i.name), ['Z', 'A.docx', 'b.docx']);
});

test('name matching and file kind detection', () => {
  assert.ok(paths.nameMatchesQuery('2027_Spring-Run-of-Show.docx', 'run of show'));
  assert.ok(paths.nameMatchesQuery('Setlist FINAL.pdf', 'setlist'));
  assert.ok(!paths.nameMatchesQuery('Setlist.pdf', 'run of show'));
  assert.ok(!paths.nameMatchesQuery('Setlist.pdf', '  '));
  assert.equal(paths.documentKind('Run of show.DOCX'), 'docx');
  assert.equal(paths.documentKind('Times.xlsx'), 'xlsx');
  assert.equal(paths.documentKind('Deck.pptx'), 'pptx');
  assert.equal(paths.documentKind('Program.pdf'), 'pdf');
  assert.equal(paths.documentKind('notes.md'), 'text');
  assert.equal(paths.documentKind('README', 'text/plain'), 'text');
  assert.equal(paths.documentKind('Old.doc'), 'unsupported');
  assert.equal(paths.documentKind('photo.jpg'), 'unsupported');
});

// ─── Text extraction ────────────────────────────────────────────────────────

test('windowText truncates on a line break and reports the next offset', () => {
  const text = Array.from({ length: 20 }, (_, i) => `line ${String(i).padStart(2, '0')}`).join('\n');
  const first = extract.windowText(text, 0, 50);
  assert.equal(first.start, 0);
  assert.ok(first.text.endsWith('\n'));
  assert.ok(first.text.length <= 50 && first.text.length >= 40);
  assert.equal(first.next_offset, first.end);
  assert.equal(first.total, text.length);
  const last = extract.windowText(text, text.length - 10, 50);
  assert.equal(last.end, text.length);
  assert.equal(last.next_offset, undefined);
  const beyond = extract.windowText(text, 10_000, 50);
  assert.equal(beyond.text, '');
  assert.equal(beyond.start, text.length);
  // No usable line break: cut hard at the limit.
  assert.equal(extract.windowText('x'.repeat(100), 0, 30).end, 30);
});

const zip = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([name, body]) => [name, strToU8(body)])));

test('docx text keeps paragraphs, tabs and table rows', async () => {
  const xml = `<w:document><w:body>
    <w:p><w:r><w:t>Spring Concert &amp; Gala</w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">Call time </w:t></w:r><w:r><w:tab/><w:t>5:30 PM</w:t></w:r></w:p>
    <w:tbl><w:tblPr/><w:tr><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Overture</w:t></w:r></w:p></w:tc></w:tr>
    <w:tr><w:tc><w:p><w:r><w:t>2</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Suite</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    <w:p><w:r><w:delText>deleted</w:delText><w:t>End</w:t></w:r></w:p>
  </w:body></w:document>`;
  const { text } = await extract.extractDocumentText('docx', zip({ 'word/document.xml': xml }));
  assert.equal(text, 'Spring Concert & Gala\nCall time \t5:30 PM\n1 | Overture\n2 | Suite\n\nEnd');
});

test('xlsx text resolves shared strings and renders times and dates', async () => {
  const bytes = zip({
    'xl/workbook.xml': '<workbook><workbookPr/><sheets><sheet name="Run of show" sheetId="1" r:id="rId1"/><sheet name="Old" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>Time</t></si><si><r><t>What</t></r></si><si><t>Doors</t></si></sst>',
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="h:mm AM/PM"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="14"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
      <row r="2"><c r="A2" s="1"><v>0.75</v></c><c r="C2" t="s"><v>2</v></c></row>
      <row r="3"><c r="A3" s="2"><v>46447</v></c><c r="B3" t="inlineStr"><is><t>Concert &lt;day&gt;</t></is></c><c r="C3" t="b"><v>1</v></c></row>
      <row r="4"><c r="A4"><v>42</v></c></row>
    </sheetData></worksheet>`,
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData/></worksheet>',
  });
  const { text } = await extract.extractDocumentText('xlsx', bytes);
  assert.equal(text, [
    '--- Sheet: Run of show ---',
    '1: Time | What',
    '2: 6:00 PM |  | Doors',
    '3: 2027-03-01 | Concert <day> | TRUE',
    '4: 42',
    '',
    '--- Sheet: Old (hidden) ---',
    '(empty)',
  ].join('\n'));
});

test('number format classification', () => {
  assert.equal(extract.classifyNumberFormat(0), 'number');
  assert.equal(extract.classifyNumberFormat(20), 'time');
  assert.equal(extract.classifyNumberFormat(22), 'datetime');
  assert.equal(extract.classifyNumberFormat(164, '[$-409]h:mm AM/PM;@'), 'time');
  assert.equal(extract.classifyNumberFormat(165, 'yyyy-mm-dd'), 'date');
  assert.equal(extract.classifyNumberFormat(166, '#,##0.00 "mins"'), 'number');
  assert.equal(extract.classifyNumberFormat(167, '[Red]0.00'), 'number');
  assert.equal(extract.formatExcelSerial(46447.5, 'datetime'), '2027-03-01 12:00 PM');
});

test('pptx slides are read in numeric order', async () => {
  const slide = (text: string) => `<p:sld><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`;
  const { text } = await extract.extractDocumentText('pptx', zip({
    'ppt/slides/slide10.xml': slide('Ten'),
    'ppt/slides/slide2.xml': slide('Two'),
    'ppt/slides/slide1.xml': slide('One'),
  }));
  assert.equal(text, '--- Slide 1 ---\nOne\n\n--- Slide 2 ---\nTwo\n\n--- Slide 10 ---\nTen');
});

test('pdf text is extracted per page', async () => {
  const content = 'BT /F1 18 Tf 20 100 Td (Call time 6pm) Tj ET';
  const pdf = [
    '%PDF-1.4',
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
    `4 0 obj<</Length ${content.length}>>stream\n${content}\nendstream endobj`,
    '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
    'trailer<</Root 1 0 R>>',
    '%%EOF',
  ].join('\n');
  const { text } = await extract.extractDocumentText('pdf', strToU8(pdf));
  assert.match(text, /^--- Page 1 ---\nCall time 6pm/);
});

test('extraction rejects binary text files, non-zips and zip bombs', async () => {
  assert.equal(extract.decodeText(strToU8('\uFEFFhello')), 'hello');
  assert.throws(() => extract.decodeText(new Uint8Array([104, 0, 105])), /binary/);
  await assert.rejects(extract.extractDocumentText('docx', strToU8('not a zip')), /not a valid Office document/);
  const bomb = zipSync({ 'word/document.xml': new Uint8Array(extract.MAX_UNZIPPED_BYTES + 1) });
  await assert.rejects(extract.extractDocumentText('docx', bomb), /too large/);
});

// ─── Graph HTTP layer (mocked fetch) ────────────────────────────────────────

interface Call { url: string; init?: RequestInit }

function mockFetch(handler: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    return handler(call);
  };
  return { calls, fetchImpl };
}

const secretConfig = { tenantId: TENANT, clientId: CLIENT, driveId: DRIVE, credential: { kind: 'secret' as const, clientSecret: 'shh-secret' } };
const tokenResponse = () => Response.json({ access_token: 'token-1', expires_in: 3600 });
const authHeader = (call: Call) => (call.init?.headers as Record<string, string> | undefined)?.Authorization;

test('graph client caches the app token and sends it only to Graph', async () => {
  const { calls, fetchImpl } = mockFetch((call) =>
    call.url.startsWith('https://login.microsoftonline.com/') ? tokenResponse() : Response.json({ value: [] }));
  const graph = createGraphClient(secretConfig, fetchImpl);
  await graph.getJson('/drives/x/root/children');
  await graph.getJson('https://graph.microsoft.com/v1.0/drives/x/root/children?$skiptoken=2');
  const tokenCalls = calls.filter((c) => c.url.includes('login.microsoftonline.com'));
  assert.equal(tokenCalls.length, 1);
  assert.equal(tokenCalls[0].url, `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
  const form = new URLSearchParams(String(tokenCalls[0].init?.body));
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.equal(form.get('scope'), 'https://graph.microsoft.com/.default');
  assert.equal(form.get('client_secret'), 'shh-secret');
  assert.equal(authHeader(calls[1]), 'Bearer token-1');
  await assert.rejects(graph.getJson('https://evil.example.com/drives'), /non-Graph URL/);
});

test('graph client surfaces sign-in and permission errors without leaking tokens', async () => {
  const badSignIn = createGraphClient(secretConfig, mockFetch(() =>
    Response.json({ error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.\nTrace ID: x' }, { status: 401 })).fetchImpl);
  await assert.rejects(badSignIn.getJson('/drives/x'), /Microsoft sign-in failed: AADSTS7000215: Invalid client secret provided\.$/);

  const forbidden = createGraphClient(secretConfig, mockFetch((call) =>
    call.url.includes('login.microsoftonline.com') ? tokenResponse() : Response.json({ error: { code: 'accessDenied' } }, { status: 403 })).fetchImpl);
  await assert.rejects(forbidden.getJson('/drives/x'), (err: Error) => /read grant/.test(err.message) && !err.message.includes('token-1'));
});

test('graph download follows the redirect without the bearer token and enforces the size cap', async () => {
  const { calls, fetchImpl } = mockFetch((call) => {
    if (call.url.includes('login.microsoftonline.com')) return tokenResponse();
    if (call.url.endsWith('/content')) return new Response(null, { status: 302, headers: { Location: 'https://contoso.sharepoint.com/download?tempauth=abc' } });
    return new Response('hello world');
  });
  const graph = createGraphClient(secretConfig, fetchImpl);
  const bytes = await graph.download('/drives/x/items/1', 1024);
  assert.equal(new TextDecoder().decode(bytes), 'hello world');
  const contentCall = calls.find((c) => c.url.endsWith('/content'))!;
  assert.equal(contentCall.init?.redirect, 'manual');
  const downloadCall = calls.find((c) => c.url.startsWith('https://contoso.sharepoint.com/'))!;
  assert.equal(authHeader(downloadCall), undefined);

  await assert.rejects(graph.download('/drives/x/items/1', 5), /read limit/);
  await assert.rejects(readLimited(new Response('x', { headers: { 'content-length': '999' } }), 10), /read limit/);
});

test('graph client retries once after a dropped connection', async () => {
  let resets = 0;
  const { calls, fetchImpl } = mockFetch((call) => {
    if (call.url.includes('login.microsoftonline.com')) return tokenResponse();
    if (resets++ === 0) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    return Response.json({ value: [] });
  });
  const graph = createGraphClient(secretConfig, fetchImpl, Date.now, async () => {});
  assert.deepEqual(await graph.getJson('/drives/x/root/children'), { value: [] });
  assert.equal(calls.filter((c) => c.url.includes('/drives/x')).length, 2);

  const alwaysDown = createGraphClient(secretConfig, async () => { throw new TypeError('fetch failed'); }, Date.now, async () => {});
  await assert.rejects(alwaysDown.getJson('/drives/x'), /fetch failed/);
});

// ─── Tools against a fake Graph client ──────────────────────────────────────

function fakeGraph(items: Record<string, unknown>, files: Record<string, Uint8Array> = {}) {
  const requested: string[] = [];
  return {
    requested,
    graph: {
      async getJson<T>(url: string): Promise<T> {
        requested.push(url);
        const key = url.split('?')[0];
        if (!(key in items)) throw new Error(`unexpected ${key}`);
        return items[key] as T;
      },
      async download(itemPath: string): Promise<Uint8Array> {
        return files[itemPath] ?? new Uint8Array();
      },
    },
  };
}

test('read_document returns a cited, truncated window of live text', async () => {
  const body = Array.from({ length: 200 }, (_, i) => `${i}: cue`).join('\n');
  const { graph } = fakeGraph({
    [`/drives/${DRIVE}/root:/Concerts/Run%20of%20show.md:`]: {
      id: 'ITEM1', name: 'Run of show.md', size: body.length, webUrl: 'https://contoso.sharepoint.com/r',
      lastModifiedDateTime: '2027-03-01T10:00:00Z', parentReference: { path: `/drives/${DRIVE}/root:/Concerts` }, file: {},
    },
  }, { [`/drives/${DRIVE}/items/ITEM1`]: strToU8(body) });
  const result = await readDocument({ config: secretConfig, graph }, { path: 'Concerts/Run of show.md', max_chars: 500 }) as Record<string, unknown>;
  assert.equal(result.citation, '[Run of show.md](https://contoso.sharepoint.com/r)');
  assert.equal(result.path, 'Concerts/Run of show.md');
  assert.ok(String(result.text).startsWith('0: cue\n1: cue'));
  assert.ok(String(result.text).length <= 500);
  assert.equal(typeof result.next_offset, 'number');
  assert.deepEqual(Object.keys(result).at(-1), 'text');

  const folder = fakeGraph({ [`/drives/${DRIVE}/items/F`]: { id: 'F', name: 'Concerts', folder: { childCount: 1 } } });
  const folderResult = await readDocument({ config: secretConfig, graph: folder.graph }, { item_id: 'F' }) as Record<string, unknown>;
  assert.match(String(folderResult.error), /folder/);
});

test('search_documents matches names across the whole library from one delta walk', async () => {
  const root = { id: 'R', name: 'root', root: {}, folder: { childCount: 2 } };
  const { graph, requested } = fakeGraph({
    [`/drives/${DRIVE}/root/delta`]: { value: [
      root,
      { id: 'Y', name: '2027', folder: { childCount: 1 }, parentReference: { id: 'R' } },
      { id: 'C', name: 'Spring Concert', folder: { childCount: 2 }, parentReference: { id: 'Y' } },
    ], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/drives/x/root/delta?token=2' },
    'https://graph.microsoft.com/v1.0/drives/x/root/delta': { value: [
      { id: 'S', name: 'Spring setlist.xlsx', file: {}, parentReference: { id: 'C' } },
      { id: 'O', name: 'Old setlist.xlsx', file: {}, parentReference: { id: 'R' } },
      { id: 'D', name: 'Deleted setlist.xlsx', file: {}, deleted: {}, parentReference: { id: 'C' } },
    ] },
  });
  const deps = { config: secretConfig, graph };
  const all = await searchDocuments(deps, { query: 'setlist' }) as { matches: Array<{ path: string }>; note: string; total_matches: number };
  assert.deepEqual(all.matches.map((m) => m.path), ['2027/Spring Concert/Spring setlist.xlsx', 'Old setlist.xlsx']);
  assert.match(all.note, /names only/);
  const scoped = await searchDocuments(deps, { query: 'setlist', folder: '/2027/' }) as { matches: Array<{ path: string }> };
  assert.deepEqual(scoped.matches.map((m) => m.path), ['2027/Spring Concert/Spring setlist.xlsx']);
  assert.equal(requested.length, 2, 'the name index is reused within its TTL');
});

test('drive index rebuilds paths from parent ids', () => {
  const index = paths.indexDriveItems([
    { id: 'R', name: 'root', root: {} },
    { id: 'A', name: 'Concerts', folder: {}, parentReference: { id: 'R', path: '/drives/d/root:' } },
    // Stale path after a rename: the parent id wins.
    { id: 'B', name: 'Run of show.docx', file: {}, parentReference: { id: 'A', path: '/drives/d/root:/Old name' } },
    // Parent not in the listing: fall back to the reported path.
    { id: 'C', name: 'Orphan.pdf', file: {}, parentReference: { id: 'missing', path: '/drives/d/root:/Elsewhere' } },
  ]);
  assert.deepEqual(index.map((i) => i.path), ['Concerts', 'Concerts/Run of show.docx', 'Elsewhere/Orphan.pdf']);
  assert.ok(paths.isWithinFolder('Concerts/Run of show.docx', 'concerts'));
  assert.ok(!paths.isWithinFolder('Concerts', 'Concerts'));
  assert.ok(!paths.isWithinFolder('Concerts 2/x', 'Concerts'));
  assert.ok(paths.isWithinFolder('anything', ''));
});
