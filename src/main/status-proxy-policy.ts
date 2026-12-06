/**
 * Least-privilege route allowlist contract for the public status reverse proxy.
 * SkyMP's local HTTP port 3000 shares GET /api/status with unauthenticated
 * POST /rpc/:rpcClassName and static serve("data"). Therefore raw port 3000 MUST
 * stay bound to 127.0.0.1 and NEVER be exposed publicly.
 * A public reverse proxy (Nginx/Caddy/Cloudflare) MUST allow ONLY GET/HEAD /api/status.
 */
export interface ProxyRouteDecision {
  allowed: boolean;
  statusCode: 200 | 403 | 405;
  reason: string;
  cacheControl?: string;
}

export function evaluatePublicStatusProxyRoute(method: string, rawPath: string): ProxyRouteDecision {
  const upper = method.toUpperCase();
  // Normalize decoded path and reject traversal or case-tricks
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath.split('?')[0] ?? '');
  } catch {
    return {allowed: false, statusCode: 403, reason: 'Malformed URI encoding denied'};
  }
  if (decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0')) {
    return {allowed: false, statusCode: 403, reason: 'Path traversal denied'};
  }
  const lower = decoded.toLowerCase();
  if (lower !== '/api/status') {
    return {allowed: false, statusCode: 403, reason: 'Only /api/status is exposed on public status proxy'};
  }
  if (upper !== 'GET' && upper !== 'HEAD') {
    return {allowed: false, statusCode: 405, reason: 'Only GET and HEAD methods are permitted'};
  }
  return {
    allowed: true,
    statusCode: 200,
    reason: 'Allowed read-only status endpoint',
    cacheControl: 'public, max-age=3, stale-while-revalidate=2',
  };
}
