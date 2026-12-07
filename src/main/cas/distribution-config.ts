import fs from 'node:fs/promises';
import path from 'node:path';
import {productionSource} from '../distribution/policy';
import {noLinks} from '../files';
import {hashCasPayload} from './manifest';
import type {CasChannel, CasMigrationPolicy, CasTrustKeySet, SignedCasManifestEnvelope} from './types';
import {DEFAULT_CAS_MIGRATION_POLICY} from './types';

export interface CasDistributionConfig {
  mode: 'production' | 'staging-test';
  enabled: boolean;
  baseUrl?: string;
  stableManifestPath: string;
  predownloadManifestPath: string;
  expectedChannel: CasChannel;
  trustKeys: CasTrustKeySet;
  revokedReleaseIds: readonly string[];
  allowLoopbackHttp: boolean;
  allowTestKeys: boolean;
  allowLegacyFallback: boolean;
  migrationPolicy: CasMigrationPolicy;
}

const PRODUCTION_CAS_PUBLISHER_KEY_ID = 'frostveil-modpack-publisher-20261016';
const PRODUCTION_CAS_PUBLISHER_KEY = productionSource.keys[PRODUCTION_CAS_PUBLISHER_KEY_ID]!;

export const PRODUCTION_CAS_CONFIG: Readonly<CasDistributionConfig> = Object.freeze({
  mode: 'production',
  enabled: true,
  baseUrl: 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/cas/',
  stableManifestPath: 'latest.json',
  predownloadManifestPath: 'latest-predownload.json',
  expectedChannel: 'stable',
  trustKeys: Object.freeze({
    [PRODUCTION_CAS_PUBLISHER_KEY_ID]: Object.freeze({
      publicKeyPem: PRODUCTION_CAS_PUBLISHER_KEY.publicKey,
      revoked: PRODUCTION_CAS_PUBLISHER_KEY.revoked,
      expiresAt: PRODUCTION_CAS_PUBLISHER_KEY.expiresAt,
    }),
  }),
  revokedReleaseIds: Object.freeze([]),
  allowLoopbackHttp: false,
  allowTestKeys: false,
  allowLegacyFallback: false,
  migrationPolicy: DEFAULT_CAS_MIGRATION_POLICY,
});

export class CasAvailabilityError extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number
  ) {
    super(message);
    this.name = 'CasAvailabilityError';
  }
}

export class CasSecurityRejectionError extends Error {
  constructor(
    message: string,
    readonly causeError?: unknown
  ) {
    super(message);
    this.name = 'CasSecurityRejectionError';
  }
}

const MAX_CAS_MANIFEST_BYTES = 8 * 1024 * 1024; // 8 MiB hard bound
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function validateCasBaseUrl(rawUrl: string, allowLoopbackHttp: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CasSecurityRejectionError(`Invalid CAS baseUrl: ${rawUrl}`);
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new CasSecurityRejectionError('Credentials or fragments in CAS baseUrl are prohibited');
  }
  if (parsed.protocol === 'https:') {
    return parsed;
  }
  if (allowLoopbackHttp && parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return parsed;
  }
  throw new CasSecurityRejectionError(`Disallowed CAS URL protocol/host: ${parsed.protocol}//${parsed.hostname}`);
}

export interface ResolveCasConfigInput {
  isPackaged: boolean;
  devMode: boolean;
  stagingConfigPath?: string;
}

/**
 * Resolves the active CAS distribution configuration fail-closed:
 * - Packaged retail builds (`isPackaged && !devMode`) ALWAYS return `PRODUCTION_CAS_CONFIG`
 *   and refuse any staging/test config file or test keys.
 * - Unpackaged development or test harnesses (`!isPackaged || devMode`) may load an explicit
 *   isolated staging JSON config (using disposable test keys & loopback HTTP fixtures).
 */
export async function resolveCasDistributionConfig(
  input: ResolveCasConfigInput
): Promise<CasDistributionConfig> {
  if (input.isPackaged && !input.devMode) {
    if (input.stagingConfigPath) {
      throw new CasSecurityRejectionError(
        'Packaged production build refuses external staging/test CAS configuration'
      );
    }
    return PRODUCTION_CAS_CONFIG;
  }

  const configPath = input.stagingConfigPath?.trim();
  if (!configPath) {
    return PRODUCTION_CAS_CONFIG;
  }

  const resolvedPath = path.resolve(configPath);
  await noLinks(resolvedPath);
  const st = await fs.lstat(resolvedPath);
  if (!st.isFile() || st.size > 256 * 1024) {
    throw new CasSecurityRejectionError('Unsafe or oversized CAS staging configuration file');
  }
  const raw = JSON.parse(await fs.readFile(resolvedPath, 'utf8')) as Record<string, unknown>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CasSecurityRejectionError('Invalid CAS staging configuration object');
  }
  if (typeof raw.baseUrl !== 'string' || !raw.baseUrl.trim()) {
    throw new CasSecurityRejectionError('CAS staging configuration requires baseUrl');
  }

  const allowLoopbackHttp = raw.allowLoopbackHttp === true;
  validateCasBaseUrl(raw.baseUrl, allowLoopbackHttp);

  const trustKeysRaw = raw.trustKeys;
  if (!trustKeysRaw || typeof trustKeysRaw !== 'object' || Array.isArray(trustKeysRaw)) {
    throw new CasSecurityRejectionError('CAS staging configuration requires trustKeys');
  }
  const trustKeys: Record<string, {publicKeyPem: string; revoked?: boolean; expiresAt?: string}> = {};
  for (const [keyId, entry] of Object.entries(trustKeysRaw as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || typeof (entry as {publicKeyPem?: unknown}).publicKeyPem !== 'string') {
      throw new CasSecurityRejectionError(`Invalid CAS trust key entry: ${keyId}`);
    }
    const e = entry as {publicKeyPem: string; revoked?: boolean; expiresAt?: string};
    trustKeys[keyId] = {
      publicKeyPem: e.publicKeyPem,
      revoked: e.revoked === true,
      expiresAt: typeof e.expiresAt === 'string' ? e.expiresAt : undefined,
    };
  }

  const revokedReleaseIds = Array.isArray(raw.revokedReleaseIds)
    ? raw.revokedReleaseIds.filter((x): x is string => typeof x === 'string')
    : [];

  return {
    mode: 'staging-test',
    enabled: raw.enabled !== false,
    baseUrl: raw.baseUrl.trim(),
    stableManifestPath:
      typeof raw.stableManifestPath === 'string' && raw.stableManifestPath.trim()
        ? raw.stableManifestPath.trim()
        : 'latest.json',
    predownloadManifestPath:
      typeof raw.predownloadManifestPath === 'string' && raw.predownloadManifestPath.trim()
        ? raw.predownloadManifestPath.trim()
        : 'latest-predownload.json',
    expectedChannel: raw.expectedChannel === 'beta' ? 'beta' : 'stable',
    trustKeys,
    revokedReleaseIds,
    allowLoopbackHttp,
    allowTestKeys: true,
    allowLegacyFallback: raw.allowLegacyFallback !== false,
    migrationPolicy: DEFAULT_CAS_MIGRATION_POLICY,
  };
}

/**
 * Fetches a signed CAS manifest JSON envelope (supporting either a direct SignedCasManifestEnvelope
 * or a CasLatestPointer that resolves to `manifestPath` with SHA-256 pointer binding).
 * - Network / 5xx failures throw `CasAvailabilityError` (potentially eligible for bounded legacy fallback).
 * - 404 returns `null` when `allowNotFound: true` (used for optional pre-download channel).
 * - Malformed JSON, oversized payloads, or pointer hash mismatches throw `CasSecurityRejectionError`
 *   (NEVER eligible for legacy fallback).
 */
export async function fetchSignedCasManifest(
  baseUrl: string,
  manifestRelativePath: string,
  options: {
    allowLoopbackHttp?: boolean;
    allowNotFound?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetcher?: typeof fetch;
  } = {}
): Promise<SignedCasManifestEnvelope | null> {
  const base = validateCasBaseUrl(baseUrl, Boolean(options.allowLoopbackHttp));
  const normalizedBase = base.href.endsWith('/') ? base.href : `${base.href}/`;
  const targetUrl = new URL(manifestRelativePath.replace(/^\/+/, ''), normalizedBase);
  validateCasBaseUrl(targetUrl.href, Boolean(options.allowLoopbackHttp));
  if (targetUrl.origin !== base.origin) {
    throw new CasSecurityRejectionError('CAS manifest path escaped base origin');
  }

  const fetchJsonBytes = async (url: URL): Promise<Buffer | null> => {
    const fetchFn = options.fetcher ?? globalThis.fetch;
    const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 15_000);
    const combined = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    let res: Response;
    try {
      res = await fetchFn(url.href, {
        redirect: 'error',
        headers: {'Cache-Control': 'no-cache', Accept: 'application/json'},
        signal: combined,
      });
    } catch (err) {
      if (options.signal?.aborted) throw err;
      throw new CasAvailabilityError(
        `CAS manifest endpoint unreachable: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    if (res.status === 404 && options.allowNotFound) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (res.status >= 500 || res.status === 429) {
      await res.body?.cancel().catch(() => {});
      throw new CasAvailabilityError(`CAS manifest endpoint HTTP ${res.status}`, res.status);
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      throw new CasSecurityRejectionError(`Unexpected CAS manifest HTTP status: ${res.status}`);
    }
    if (!res.body) {
      throw new CasSecurityRejectionError('Empty CAS manifest response body');
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > MAX_CAS_MANIFEST_BYTES) {
        throw new CasSecurityRejectionError('CAS manifest exceeds 8 MiB ceiling');
      }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  };

  const rawBytes = await fetchJsonBytes(targetUrl);
  if (!rawBytes) return null;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawBytes.toString('utf8')) as Record<string, unknown>;
  } catch (err) {
    throw new CasSecurityRejectionError('CAS manifest response is not valid JSON', err);
  }

  // If endpoint served a CasLatestPointer, follow its manifestPath and verify manifestSha256
  if (typeof parsed.manifestPath === 'string' && typeof parsed.manifestSha256 === 'string') {
    const manifestUrl = new URL(parsed.manifestPath.replace(/^\/+/, ''), normalizedBase);
    validateCasBaseUrl(manifestUrl.href, Boolean(options.allowLoopbackHttp));
    if (manifestUrl.origin !== base.origin) {
      throw new CasSecurityRejectionError('CAS pointer manifestPath escaped base origin');
    }
    const envBytes = await fetchJsonBytes(manifestUrl);
    if (!envBytes) {
      throw new CasSecurityRejectionError('CAS pointer references missing manifest');
    }
    let envelope: SignedCasManifestEnvelope;
    try {
      envelope = JSON.parse(envBytes.toString('utf8')) as SignedCasManifestEnvelope;
    } catch (err) {
      throw new CasSecurityRejectionError('CAS pointed manifest is not valid JSON', err);
    }
    if (!envelope?.payload || hashCasPayload(envelope.payload) !== parsed.manifestSha256) {
      throw new CasSecurityRejectionError('CAS pointer manifestSha256 mismatch');
    }
    return envelope;
  }

  return parsed as unknown as SignedCasManifestEnvelope;
}
