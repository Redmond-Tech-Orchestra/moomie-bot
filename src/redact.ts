/**
 * Secret scrubbing for anything that leaves the process as text: console
 * output, the `logs` / `audit_log` tables, and MCP tool responses.
 *
 * Two layers:
 *  1. Pattern matching for well-known credential formats (GitHub, OpenAI,
 *     Google, Discord, JWTs, PEM keys, URL userinfo, Authorization headers).
 *  2. Exact-value matching for secrets loaded into this process's env, which
 *     catches formats the patterns don't know about.
 */

export const REDACTED = '[REDACTED]';

const PATTERNS: Array<[RegExp, string]> = [
  // PEM private keys (GitHub App key, etc.)
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, REDACTED],
  // Credentials embedded in URLs: https://x-access-token:ghs_xxx@github.com/...
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, `$1${REDACTED}@`],
  // Authorization headers / bearer tokens
  [/\b(authorization["']?\s*[:=]\s*["']?(?:bearer|token|basic)\s+)[^\s"',;]+/gi, `$1${REDACTED}`],
  [/\b(bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, `$1${REDACTED}`],
  // GitHub: classic PAT, OAuth, user-to-server, server-to-server, refresh
  [/\bgh[pousr]_[A-Za-z0-9]{20,255}\b/g, REDACTED],
  // GitHub fine-grained PAT
  [/\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g, REDACTED],
  // moomie MCP OAuth access/refresh tokens (src/features/admin/mcp-tokens.ts)
  [/\bmcp_(?:at|rt)\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, REDACTED],
  // OpenAI (sk-..., sk-proj-..., sk-svcacct-..., sk-admin-...)
  [/\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g, REDACTED],
  // Google API keys (Gemini)
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, REDACTED],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED],
  // Discord bot tokens: base64(user id).timestamp.hmac
  [/\b[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,40}\b/g, REDACTED],
];

const SECRET_ENV_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|CLIENT_SECRET|CREDENTIALS?)$/i;
const MIN_SECRET_LENGTH = 8;

let envSecretsCache: { signature: string; values: string[] } | null = null;

/** Values of secret-named env vars, longest first. */
export function envSecrets(): string[] {
  const entries = Object.entries(process.env)
    .filter(([name, value]) => SECRET_ENV_NAME.test(name) && typeof value === 'string' && value.length >= MIN_SECRET_LENGTH);
  const signature = entries.map(([name, value]) => `${name}:${value!.length}`).join('|');
  if (envSecretsCache?.signature !== signature) {
    const values = [...new Set(entries.map(([, value]) => value!))]
      // Longest first so a secret that contains another is fully replaced.
      .sort((a, b) => b.length - a.length);
    envSecretsCache = { signature, values };
  }
  return envSecretsCache.values;
}

/** Replace any credential-looking substrings with `[REDACTED]`. */
export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const secret of envSecrets()) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Redact a nullable string, preserving null/undefined. */
export function redactNullable<T extends string | null | undefined>(text: T): T {
  return (typeof text === 'string' ? redactSecrets(text) : text) as T;
}
