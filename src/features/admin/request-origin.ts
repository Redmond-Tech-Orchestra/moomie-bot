import type { Request } from 'express';

/**
 * True for requests made directly to the container on loopback (e.g. the
 * deploy script's `curl localhost:3000` or the in-container coding agent).
 *
 * nginx proxies every public path here with `Host: $host` and
 * `X-Forwarded-For`, so a proxied request always carries a forwarding header
 * and a public Host and can't pass this check.
 */
export function isDirectLoopbackRequest(req: Request): boolean {
  if (req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers['x-real-ip']) return false;
  const host = (req.hostname || '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

/** Client key for rate limiting. nginx overwrites X-Real-IP with the peer address. */
export function clientKey(req: Request): string {
  const realIp = req.headers['x-real-ip'];
  return (Array.isArray(realIp) ? realIp[0] : realIp) || req.socket.remoteAddress || 'unknown';
}
