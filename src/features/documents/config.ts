import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * Configuration for read-only access to one SharePoint/OneDrive document
 * library through Microsoft Graph, using app-only (client credentials) auth.
 * Setup: docs/onedrive-documents.md
 */

export type GraphCredential =
  | { kind: 'secret'; clientSecret: string }
  | { kind: 'certificate'; privateKey: crypto.KeyObject; thumbprintSha256: string };

export interface DocumentsConfig {
  tenantId: string;
  clientId: string;
  credential: GraphCredential;
  /** Graph site ID (`host,siteCollectionId,webId`). Used when no drive ID is set. */
  siteId?: string;
  /** Graph drive (document library) ID. Takes precedence over the site's default library. */
  driveId?: string;
}

export type DocumentsConfigResult =
  | { enabled: true; config: DocumentsConfig }
  | { enabled: false; reason: string; partial: boolean };

const ENV_KEYS = [
  'GRAPH_TENANT_ID',
  'GRAPH_CLIENT_ID',
  'GRAPH_CLIENT_SECRET',
  'GRAPH_CLIENT_CERTIFICATE_PATH',
  'GRAPH_SITE_ID',
  'GRAPH_DRIVE_ID',
] as const;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT_DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
// Site IDs look like `contoso.sharepoint.com,<guid>,<guid>`; drive IDs like `b!AbC-_...`.
const GRAPH_ID = /^[A-Za-z0-9!,.\-_]+$/;

type Env = Record<string, string | undefined>;

/**
 * Parse Graph document-library settings from env. Never throws: returns a
 * disabled result with a human-readable reason when anything is missing or
 * invalid, so the bot still starts without the feature.
 */
export function parseDocumentsConfig(
  env: Env,
  readFile: (filePath: string) => string = (filePath) => fs.readFileSync(filePath, 'utf8'),
): DocumentsConfigResult {
  const value = (key: (typeof ENV_KEYS)[number]) => env[key]?.trim() || undefined;
  const anySet = ENV_KEYS.some((key) => value(key));
  if (!anySet) {
    return { enabled: false, partial: false, reason: 'GRAPH_* env vars are not set' };
  }
  const disabled = (reason: string): DocumentsConfigResult => ({ enabled: false, partial: true, reason });

  const tenantId = value('GRAPH_TENANT_ID');
  const clientId = value('GRAPH_CLIENT_ID');
  const clientSecret = value('GRAPH_CLIENT_SECRET');
  const certificatePath = value('GRAPH_CLIENT_CERTIFICATE_PATH');
  const siteId = value('GRAPH_SITE_ID');
  const driveId = value('GRAPH_DRIVE_ID');

  const missing: string[] = [];
  if (!tenantId) missing.push('GRAPH_TENANT_ID');
  if (!clientId) missing.push('GRAPH_CLIENT_ID');
  if (!clientSecret && !certificatePath) missing.push('GRAPH_CLIENT_SECRET or GRAPH_CLIENT_CERTIFICATE_PATH');
  if (!siteId && !driveId) missing.push('GRAPH_DRIVE_ID or GRAPH_SITE_ID');
  if (missing.length > 0) return disabled(`missing ${missing.join(', ')}`);

  if (!GUID.test(tenantId!) && !TENANT_DOMAIN.test(tenantId!)) {
    return disabled('GRAPH_TENANT_ID must be a GUID or a domain such as redmondtechorchestra.org');
  }
  if (!GUID.test(clientId!)) return disabled('GRAPH_CLIENT_ID must be a GUID');
  if (siteId && !GRAPH_ID.test(siteId)) return disabled('GRAPH_SITE_ID has unexpected characters');
  if (driveId && !GRAPH_ID.test(driveId)) return disabled('GRAPH_DRIVE_ID has unexpected characters');

  let credential: GraphCredential;
  if (certificatePath) {
    // A certificate is preferred over a secret when both are present.
    let pem: string;
    try {
      pem = readFile(certificatePath);
    } catch {
      return disabled(`cannot read GRAPH_CLIENT_CERTIFICATE_PATH (${certificatePath})`);
    }
    const parsed = parseCertificatePem(pem);
    if ('error' in parsed) return disabled(`GRAPH_CLIENT_CERTIFICATE_PATH: ${parsed.error}`);
    credential = { kind: 'certificate', ...parsed };
  } else {
    credential = { kind: 'secret', clientSecret: clientSecret! };
  }

  return {
    enabled: true,
    config: { tenantId: tenantId!, clientId: clientId!, credential, siteId, driveId },
  };
}

/**
 * Read a PEM bundle holding both the certificate uploaded to the app
 * registration and its private key. Returns the key and the base64url SHA-256
 * thumbprint Entra expects in the client assertion's `x5t#S256` header.
 */
export function parseCertificatePem(pem: string): { privateKey: crypto.KeyObject; thumbprintSha256: string } | { error: string } {
  const certBlock = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
  const keyBlock = pem.match(/-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/);
  if (!certBlock) return { error: 'no CERTIFICATE block found' };
  if (!keyBlock) return { error: 'no unencrypted PRIVATE KEY block found' };
  try {
    const cert = new crypto.X509Certificate(certBlock[0]);
    const privateKey = crypto.createPrivateKey(keyBlock[0]);
    if (privateKey.asymmetricKeyType !== 'rsa') return { error: 'private key must be RSA' };
    if (!cert.checkPrivateKey(privateKey)) return { error: 'private key does not match the certificate' };
    const thumbprintSha256 = crypto.createHash('sha256').update(cert.raw).digest('base64url');
    return { privateKey, thumbprintSha256 };
  } catch {
    return { error: 'certificate or private key could not be parsed' };
  }
}
