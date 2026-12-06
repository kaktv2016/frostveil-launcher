import fs from 'node:fs/promises';
import type {MetadataHealth, ServerEndpointProfile, ServerLiveStatus} from '../shared/server-contracts';

const MAX_STATUS_BYTES = 16 * 1024;
const STATUS_TIMEOUT_MS = 4000;
const EXPIRY_WARN_HOURS = 48;

// Reviewed server endpoint configuration. Switch this single profile when
// deploying to a public Frostveil domain; never accept arbitrary URLs from IPC.
export const defaultServerEndpoint: Readonly<ServerEndpointProfile> = Object.freeze({
  id: 'frostveil-main',
  name: 'Frostveil Realm',
  host: '127.0.0.1',
  gamePort: 7777,
  statusUrl: 'http://127.0.0.1:3000/api/status',
  mode: 'local-dev',
});

export function validateStatusUrl(raw: string): URL {
  const url = new URL(raw);
  const isLoopbackHttp = url.protocol === 'http:' && url.hostname === '127.0.0.1';
  const isHttps = url.protocol === 'https:';
  if (!isLoopbackHttp && !isHttps) {
    throw Error('Server status endpoint must use HTTPS or loopback 127.0.0.1');
  }
  if (url.username || url.password) {
    throw Error('Server status endpoint must not include credentials');
  }
  return url;
}

export function initialServerStatus(endpoint: ServerEndpointProfile = defaultServerEndpoint): ServerLiveStatus {
  return {
    endpointId: endpoint.id,
    name: endpoint.name,
    host: endpoint.host,
    gamePort: endpoint.gamePort,
    mode: endpoint.mode,
    state: 'not-tested',
  };
}

function sanitizeLabel(input: unknown, fallback: string, maxLen = 80): string {
  if (typeof input !== 'string') return fallback;
  const cleaned = input.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, maxLen);
  return cleaned || fallback;
}

function sanitizeIsoTimestamp(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length > 64) return undefined;
  const parsed = Date.parse(input);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

export async function probeServerStatus(
  endpoint: ServerEndpointProfile = defaultServerEndpoint,
  fetchImpl: typeof fetch = fetch
): Promise<ServerLiveStatus> {
  const base = initialServerStatus(endpoint);
  const checkedAt = new Date().toISOString();
  let url: URL;
  try {
    url = validateStatusUrl(endpoint.statusUrl);
  } catch (error) {
    return {
      ...base,
      state: 'offline',
      checkedAt,
      error: error instanceof Error ? error.message : 'Invalid status URL',
    };
  }

  const startedAt = performance.now();
  try {
    const response = await fetchImpl(url.toString(), {
      method: 'GET',
      redirect: 'error',
      headers: {Accept: 'application/json', 'Cache-Control': 'no-store'},
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
    const apiRttMs = Math.max(1, Math.round(performance.now() - startedAt));
    if (response.status === 503) {
      return {
        ...base,
        state: 'maintenance',
        apiRttMs,
        pingMs: apiRttMs,
        checkedAt,
        error: 'HTTP 503',
      };
    }
    if (!response.ok) {
      return {...base, state: 'offline', apiRttMs, pingMs: apiRttMs, checkedAt, error: `HTTP ${response.status}`};
    }
    const parts: Buffer[] = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > MAX_STATUS_BYTES) throw Error('Server status response exceeds bound');
        parts.push(Buffer.from(chunk));
      }
    } else {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.length > MAX_STATUS_BYTES) throw Error('Server status response exceeds bound');
      parts.push(buf);
    }
    const body = JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || body.schemaVersion !== 1) {
      return {...base, state: 'offline', checkedAt, error: 'Invalid server status payload'};
    }

    const maintenanceMessage =
      typeof body.maintenanceMessage === 'string' ? sanitizeLabel(body.maintenanceMessage, '', 200) || undefined : undefined;
    const scheduledRestartAt = sanitizeIsoTimestamp(body.scheduledRestartAt);
    const requiredPackVersion =
      typeof body.requiredPackVersion === 'string' ? sanitizeLabel(body.requiredPackVersion, '', 32) || undefined : undefined;

    if (body.status === 'maintenance') {
      return {
        ...base,
        name: sanitizeLabel(body.name, endpoint.name),
        state: 'maintenance',
        apiRttMs,
        pingMs: apiRttMs,
        maintenanceMessage,
        scheduledRestartAt,
        requiredPackVersion,
        checkedAt,
      };
    }

    if (body.status === 'offline' || body.online === false) {
      return {
        ...base,
        name: sanitizeLabel(body.name, endpoint.name),
        state: 'offline',
        apiRttMs,
        pingMs: apiRttMs,
        maintenanceMessage,
        scheduledRestartAt,
        checkedAt,
      };
    }

    if (
      body.online !== true ||
      typeof body.players !== 'number' ||
      !Number.isSafeInteger(body.players) ||
      body.players < 0 ||
      body.players > 10000 ||
      typeof body.maxPlayers !== 'number' ||
      !Number.isSafeInteger(body.maxPlayers) ||
      body.maxPlayers < 1 ||
      body.maxPlayers > 10000
    ) {
      return {...base, state: 'offline', checkedAt, error: 'Invalid server status payload'};
    }
    const gamePort =
      typeof body.gamePort === 'number' && Number.isSafeInteger(body.gamePort) && body.gamePort >= 1 && body.gamePort <= 65535
        ? body.gamePort
        : endpoint.gamePort;
    const uptimeSeconds =
      typeof body.uptimeSeconds === 'number' && Number.isSafeInteger(body.uptimeSeconds) && body.uptimeSeconds >= 0
        ? body.uptimeSeconds
        : undefined;
    return {
      ...base,
      name: sanitizeLabel(body.name, endpoint.name),
      gamePort,
      state: 'online',
      players: body.players,
      maxPlayers: body.maxPlayers,
      apiRttMs,
      pingMs: apiRttMs,
      uptimeSeconds,
      scheduledRestartAt,
      requiredPackVersion,
      checkedAt,
    };
  } catch (error) {
    const isBound = error instanceof Error && error.message.includes('bound');
    return {
      ...base,
      state: isBound ? 'offline' : 'unreachable',
      checkedAt,
      error: isBound ? error.message : 'Server offline or unreachable',
    };
  }
}

export async function inspectBundledMetadataHealth(bundledPolicyPath: string, nowMs = Date.now()): Promise<MetadataHealth> {
  try {
    const raw = JSON.parse(await fs.readFile(bundledPolicyPath, 'utf8')) as {payloadBase64?: unknown};
    if (typeof raw?.payloadBase64 !== 'string') return {runtimeStatus: 'unknown'};
    const payload = JSON.parse(Buffer.from(raw.payloadBase64, 'base64').toString('utf8')) as {expiresAt?: unknown};
    if (typeof payload?.expiresAt !== 'string') return {runtimeStatus: 'unknown'};
    const expMs = Date.parse(payload.expiresAt);
    if (!Number.isFinite(expMs)) return {runtimeStatus: 'unknown'};
    const hours = Number(((expMs - nowMs) / 3_600_000).toFixed(1));
    const runtimeStatus = hours <= 0 ? 'expired' : hours < EXPIRY_WARN_HOURS ? 'expiring-soon' : 'ok';
    return {
      runtimeExpiresAt: payload.expiresAt,
      runtimeHoursRemaining: hours,
      runtimeStatus,
    };
  } catch {
    return {runtimeStatus: 'unknown'};
  }
}
