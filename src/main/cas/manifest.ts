import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { lt, valid as validSemver } from 'semver';
import { noLinks, relativePath, safeDirectory } from '../files';
import {
  CAS_EXPANSION_FLOOR_BYTES,
  CAS_MAX_EXPANSION_RATIO,
  CAS_MAX_FILES,
  CAS_MAX_FILE_SIZE,
  CAS_MAX_REMOVED_PATHS,
  CAS_SCHEMA_VERSION,
  CAS_SIGNING_DOMAIN,
  defaultBlobRelativePath,
  type CasChannel,
  type CasDeletePolicy,
  type CasEncoding,
  type CasManifestFile,
  type CasManifestLedgerData,
  type CasManifestLedgerEntry,
  type CasManifestPayload,
  type CasTrustKeySet,
  type SignedCasManifestEnvelope,
  type VerifiedCasManifest,
} from './types';

const SHA256_RE = /^[a-f0-9]{64}$/;
const KEY_ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const RELEASE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const CHANNELS: ReadonlySet<CasChannel> = new Set(['stable', 'beta', 'predownload']);
const ENCODINGS: ReadonlySet<CasEncoding> = new Set(['zstd', 'identity']);
const DELETE_POLICIES: ReadonlySet<CasDeletePolicy> = new Set(['owned-only', 'retain']);

const RESTRICTED_EXACT_BASENAMES = new Set([
  'skyrimse.exe',
  'skyrimselauncher.exe',
  'skyrimvr.exe',
  'tesv.exe',
  'creationkit.exe',
  'bink2w64.dll',
  'binkw64.dll',
  'steam_api64.dll',
  'steam_api.dll',
  'd3dx9_42.dll',
  'amd_ags_x64.dll',
  'gfsdk_godrayslib.x64.dll',
  'gfsdk_shadowlib.x64.dll',
  'skyrim.esm',
  'update.esm',
  'dawnguard.esm',
  'hearthfires.esm',
  'dragonborn.esm',
  '_resourcepack.esl',
  '_resourcepack.bsa',
  'skyrim.ccc',
  'skyrimreservedaddonindexes.txt',
  'skyrim_default.ini',
  'installscript.vdf',
]);

const RESTRICTED_ROOT_FILES = new Set(['high.ini', 'low.ini', 'medium.ini', 'ultra.ini']);

/**
 * Checks whether a relative path targets a restricted Steam/Bethesda core game file
 * that Frostveil CAS MUST NEVER package or redistribute.
 */
export function isRestrictedCoreGamePath(rawPath: string): boolean {
  const normalized = rawPath.replace(/\\/g, '/').toLowerCase();
  const parts = normalized.split('/');
  const basename = parts[parts.length - 1] ?? '';

  if (RESTRICTED_EXACT_BASENAMES.has(basename)) {
    return true;
  }
  if (parts.length === 1 && RESTRICTED_ROOT_FILES.has(basename)) {
    return true;
  }
  if (/^skyrim\s*-\s*.+\.bsa$/i.test(basename)) {
    return true;
  }
  if (parts.length === 2 && parts[0] === 'data' && /^cc[a-z0-9_-]+(?:\s*-\s*[a-z0-9 _-]+)?\.(?:esm|esp|esl|bsa)$/i.test(basename)) {
    return true;
  }
  return false;
}

/**
 * Enforces canonical relative path safety and Steam/Bethesda rights-clearance guard.
 */
export function assertCasRightsClearance(rawPath: unknown): string {
  const safe = relativePath(rawPath);
  if (isRestrictedCoreGamePath(safe)) {
    throw new Error(`Rights-clearance refusal: restricted Steam/Bethesda core file "${safe}" cannot be distributed via CAS`);
  }
  return safe;
}

/**
 * Deterministic canonical JSON (recursively sorted object keys, UTF-8).
 */
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new Error('Canonical JSON cannot serialize non-finite numbers');
      return v;
    }
    if (Array.isArray(v)) {
      return v.map((item) => {
        if (item === undefined) throw new Error('Canonical JSON cannot serialize undefined array elements');
        return sort(item);
      });
    }
    if (typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(obj).sort()) {
        const val = obj[key];
        if (val !== undefined) {
          out[key] = sort(val);
        }
      }
      return out;
    }
    throw new Error(`Canonical JSON unsupported value type: ${typeof v}`);
  };
  return JSON.stringify(sort(value));
}

export function canonicalJsonBytes(value: unknown): Buffer {
  return Buffer.from(canonicalJson(value), 'utf8');
}

export function signingBytesForCasPayload(payload: CasManifestPayload): Buffer {
  return Buffer.concat([Buffer.from(CAS_SIGNING_DOMAIN, 'utf8'), canonicalJsonBytes(payload)]);
}

export function hashCasPayload(payload: CasManifestPayload): string {
  return createHash('sha256').update(canonicalJsonBytes(payload)).digest('hex');
}

export interface ManifestValidationOptions {
  maxFiles?: number;
  maxFileSize?: number;
  maxExpansionRatio?: number;
  expansionFloorBytes?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function validateCasManifestPayload(
  raw: unknown,
  options: ManifestValidationOptions = {},
): CasManifestPayload {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid CAS manifest payload: expected object');
  }
  const maxFiles = options.maxFiles ?? CAS_MAX_FILES;
  const maxFileSize = options.maxFileSize ?? CAS_MAX_FILE_SIZE;
  const maxExpansionRatio = options.maxExpansionRatio ?? CAS_MAX_EXPANSION_RATIO;
  const expansionFloorBytes = options.expansionFloorBytes ?? CAS_EXPANSION_FLOOR_BYTES;

  if (raw.schemaVersion !== CAS_SCHEMA_VERSION) {
    throw new Error(`Unsupported CAS manifest schemaVersion: ${String(raw.schemaVersion)}`);
  }
  if (typeof raw.releaseId !== 'string' || !RELEASE_ID_RE.test(raw.releaseId)) {
    throw new Error('Invalid CAS manifest releaseId');
  }
  if (typeof raw.version !== 'string' || !validSemver(raw.version)) {
    throw new Error(`Invalid CAS manifest semver version: ${String(raw.version)}`);
  }
  if (typeof raw.channel !== 'string' || !CHANNELS.has(raw.channel as CasChannel)) {
    throw new Error(`Invalid CAS manifest channel: ${String(raw.channel)}`);
  }
  if (
    typeof raw.sequence !== 'number' ||
    !Number.isSafeInteger(raw.sequence) ||
    raw.sequence < 1
  ) {
    throw new Error('Invalid CAS manifest sequence: must be a positive integer');
  }
  if (typeof raw.createdAt !== 'string' || !Number.isFinite(Date.parse(raw.createdAt))) {
    throw new Error('Invalid CAS manifest createdAt timestamp');
  }
  if (typeof raw.expiresAt !== 'string' || !Number.isFinite(Date.parse(raw.expiresAt))) {
    throw new Error('Invalid CAS manifest expiresAt timestamp');
  }
  if (Date.parse(raw.expiresAt) <= Date.parse(raw.createdAt)) {
    throw new Error('Invalid CAS manifest: expiresAt must be after createdAt');
  }
  if (
    typeof raw.minimumLauncherVersion !== 'string' ||
    !validSemver(raw.minimumLauncherVersion)
  ) {
    throw new Error('Invalid CAS manifest minimumLauncherVersion');
  }
  if (
    raw.activateAfter !== undefined &&
    (typeof raw.activateAfter !== 'string' || !Number.isFinite(Date.parse(raw.activateAfter)))
  ) {
    throw new Error('Invalid CAS manifest activateAfter timestamp');
  }
  if (raw.eligible !== undefined && typeof raw.eligible !== 'boolean') {
    throw new Error('Invalid CAS manifest eligible flag');
  }
  if (!Array.isArray(raw.files) || raw.files.length > maxFiles) {
    throw new Error('Invalid CAS manifest files array');
  }
  if (!Array.isArray(raw.removedPaths) || raw.removedPaths.length > CAS_MAX_REMOVED_PATHS) {
    throw new Error('Invalid CAS manifest removedPaths array');
  }

  const seenPathsLower = new Set<string>();
  const validatedFiles: CasManifestFile[] = [];

  for (const item of raw.files) {
    if (!isPlainObject(item)) {
      throw new Error('Invalid CAS manifest file entry');
    }
    const safePath = assertCasRightsClearance(item.path);
    const lower = safePath.toLowerCase();
    if (seenPathsLower.has(lower)) {
      throw new Error(`Case-insensitive path collision in CAS manifest: "${safePath}"`);
    }
    seenPathsLower.add(lower);

    if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) {
      throw new Error(`Invalid uncompressed sha256 for "${safePath}"`);
    }
    if (
      typeof item.size !== 'number' ||
      !Number.isSafeInteger(item.size) ||
      item.size < 0 ||
      item.size > maxFileSize
    ) {
      throw new Error(`Invalid uncompressed size for "${safePath}"`);
    }
    if (typeof item.encoding !== 'string' || !ENCODINGS.has(item.encoding as CasEncoding)) {
      throw new Error(`Unsupported blob encoding for "${safePath}": ${String(item.encoding)}`);
    }
    const encoding = item.encoding as CasEncoding;
    if (typeof item.transportSha256 !== 'string' || !SHA256_RE.test(item.transportSha256)) {
      throw new Error(`Invalid transportSha256 for "${safePath}"`);
    }
    if (
      typeof item.transportSize !== 'number' ||
      !Number.isSafeInteger(item.transportSize) ||
      item.transportSize < 0 ||
      item.transportSize > maxFileSize
    ) {
      throw new Error(`Invalid transportSize for "${safePath}"`);
    }
    if (encoding === 'identity') {
      if (item.transportSize !== item.size || item.transportSha256 !== item.sha256) {
        throw new Error(`Identity-encoded file "${safePath}" transport metadata must match uncompressed metadata`);
      }
    } else {
      // Zstd decompression bomb / expansion ratio guard
      if (item.transportSize === 0 && item.size > 0) {
        throw new Error(`Decompression bomb rejected: zero-byte compressed blob for "${safePath}"`);
      }
      const allowedExpanded = Math.max(expansionFloorBytes, item.transportSize * maxExpansionRatio);
      if (item.size > allowedExpanded) {
        throw new Error(
          `Decompression expansion ratio exceeded for "${safePath}" (${item.size} bytes from ${item.transportSize} compressed bytes)`,
        );
      }
    }

    if (item.ownership !== 'frostveil-managed') {
      throw new Error(`Invalid ownership policy for "${safePath}": expected "frostveil-managed"`);
    }
    if (
      typeof item.deletePolicy !== 'string' ||
      !DELETE_POLICIES.has(item.deletePolicy as CasDeletePolicy)
    ) {
      throw new Error(`Invalid deletePolicy for "${safePath}"`);
    }

    let blobPath: string | undefined;
    if (item.blobPath !== undefined) {
      const safeBlobPath = relativePath(item.blobPath);
      const expectedDefault = defaultBlobRelativePath(item.sha256, encoding);
      if (safeBlobPath !== expectedDefault) {
        throw new Error(`Unexpected blobPath "${safeBlobPath}" for "${safePath}"`);
      }
      blobPath = safeBlobPath;
    }

    validatedFiles.push({
      path: safePath,
      sha256: item.sha256,
      size: item.size,
      encoding,
      transportSha256: item.transportSha256,
      transportSize: item.transportSize,
      ownership: 'frostveil-managed',
      deletePolicy: item.deletePolicy as CasDeletePolicy,
      ...(blobPath ? { blobPath } : {}),
    });
  }

  const validatedRemoved: string[] = [];
  for (const rem of raw.removedPaths) {
    const safeRemoved = assertCasRightsClearance(rem);
    const lower = safeRemoved.toLowerCase();
    if (seenPathsLower.has(lower)) {
      throw new Error(
        `Case-insensitive path collision between removedPaths and manifest paths: "${safeRemoved}"`,
      );
    }
    seenPathsLower.add(lower);
    validatedRemoved.push(safeRemoved);
  }

  return {
    schemaVersion: 1,
    releaseId: raw.releaseId,
    version: raw.version,
    channel: raw.channel as CasChannel,
    sequence: raw.sequence,
    createdAt: raw.createdAt,
    expiresAt: raw.expiresAt,
    minimumLauncherVersion: raw.minimumLauncherVersion,
    ...(raw.activateAfter !== undefined ? { activateAfter: raw.activateAfter as string } : {}),
    ...(raw.eligible !== undefined ? { eligible: raw.eligible as boolean } : {}),
    files: validatedFiles,
    removedPaths: validatedRemoved,
  };
}

export function signCasManifest(
  payload: CasManifestPayload,
  keyId: string,
  privateKey: string | KeyObject,
): SignedCasManifestEnvelope {
  if (!KEY_ID_RE.test(keyId)) {
    throw new Error(`Invalid CAS signing keyId: "${keyId}"`);
  }
  const validated = validateCasManifestPayload(payload);
  const keyObj = typeof privateKey === 'string' ? createPrivateKey(privateKey) : privateKey;
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error('CAS manifest signing requires an Ed25519 private key');
  }
  const signature = sign(null, signingBytesForCasPayload(validated), keyObj);
  return {
    schemaVersion: 1,
    keyId,
    algorithm: 'ed25519',
    payload: validated,
    signatureBase64: signature.toString('base64'),
  };
}

export interface VerifyCasManifestOptions extends ManifestValidationOptions {
  trustKeys: CasTrustKeySet;
  nowMs?: number;
  maxClockSkewMs?: number;
  expectedChannel?: CasChannel;
  currentLauncherVersion?: string;
  revokedReleaseIds?: ReadonlySet<string> | readonly string[];
}

export function verifyCasManifest(
  rawEnvelope: unknown,
  options: VerifyCasManifestOptions,
): VerifiedCasManifest {
  if (!isPlainObject(rawEnvelope)) {
    throw new Error('Invalid CAS manifest envelope');
  }
  if (rawEnvelope.schemaVersion !== CAS_SCHEMA_VERSION) {
    throw new Error('Unsupported CAS manifest envelope schemaVersion');
  }
  if (rawEnvelope.algorithm !== 'ed25519') {
    throw new Error(`Unsupported CAS manifest signature algorithm: ${String(rawEnvelope.algorithm)}`);
  }
  if (typeof rawEnvelope.keyId !== 'string' || !KEY_ID_RE.test(rawEnvelope.keyId)) {
    throw new Error('Invalid CAS manifest keyId');
  }
  if (typeof rawEnvelope.signatureBase64 !== 'string' || rawEnvelope.signatureBase64.length === 0) {
    throw new Error('Missing CAS manifest signature');
  }

  const trustEntry = Object.hasOwn(options.trustKeys, rawEnvelope.keyId)
    ? options.trustKeys[rawEnvelope.keyId]
    : undefined;
  if (!trustEntry) {
    throw new Error(`Untrusted CAS manifest signing key: "${rawEnvelope.keyId}"`);
  }
  if (trustEntry.revoked) {
    throw new Error(`Revoked CAS manifest signing key: "${rawEnvelope.keyId}"`);
  }
  const nowMs = options.nowMs ?? Date.now();
  const maxClockSkewMs = options.maxClockSkewMs ?? 5 * 60_000;
  if (trustEntry.expiresAt !== undefined) {
    const keyExp = Date.parse(trustEntry.expiresAt);
    if (!Number.isFinite(keyExp) || keyExp <= nowMs) {
      throw new Error(`Expired CAS manifest signing key: "${rawEnvelope.keyId}"`);
    }
  }

  const signature = Buffer.from(rawEnvelope.signatureBase64, 'base64');
  if (signature.length !== 64 || signature.toString('base64') !== rawEnvelope.signatureBase64) {
    throw new Error('Malformed Ed25519 signature encoding');
  }

  // Verify signature over canonical JSON bytes of the raw payload BEFORE trusting any fields
  const publicKey = createPublicKey(trustEntry.publicKeyPem);
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Trust key is not Ed25519');
  }

  const rawPayload = rawEnvelope.payload;
  if (!isPlainObject(rawPayload)) {
    throw new Error('Invalid CAS manifest payload');
  }
  const signedInput = Buffer.concat([
    Buffer.from(CAS_SIGNING_DOMAIN, 'utf8'),
    canonicalJsonBytes(rawPayload),
  ]);
  const validSig = verify(null, signedInput, publicKey, signature);
  if (!validSig) {
    throw new Error('CAS manifest Ed25519 signature verification failed (tampered or wrong key)');
  }

  const payload = validateCasManifestPayload(rawPayload, options);

  if (options.expectedChannel && payload.channel !== options.expectedChannel) {
    throw new Error(
      `CAS manifest channel mismatch: expected "${options.expectedChannel}", got "${payload.channel}"`,
    );
  }

  const createdAtMs = Date.parse(payload.createdAt);
  const expiresAtMs = Date.parse(payload.expiresAt);
  if (expiresAtMs <= nowMs) {
    throw new Error(`CAS manifest expired at ${payload.expiresAt}`);
  }
  if (createdAtMs > nowMs + maxClockSkewMs) {
    throw new Error(`CAS manifest createdAt (${payload.createdAt}) is too far in the future`);
  }

  if (options.revokedReleaseIds) {
    const revokedSet =
      options.revokedReleaseIds instanceof Set
        ? options.revokedReleaseIds
        : new Set(options.revokedReleaseIds);
    if (revokedSet.has(payload.releaseId)) {
      throw new Error(`CAS release "${payload.releaseId}" has been revoked`);
    }
  }

  if (options.currentLauncherVersion !== undefined) {
    if (!validSemver(options.currentLauncherVersion)) {
      throw new Error(`Invalid currentLauncherVersion: ${options.currentLauncherVersion}`);
    }
    if (lt(options.currentLauncherVersion, payload.minimumLauncherVersion)) {
      throw new Error(
        `Launcher version ${options.currentLauncherVersion} is below minimum required ${payload.minimumLauncherVersion}`,
      );
    }
  }

  const manifestSha256 = hashCasPayload(payload);
  return {
    envelope: {
      schemaVersion: 1,
      keyId: rawEnvelope.keyId,
      algorithm: 'ed25519',
      payload,
      signatureBase64: rawEnvelope.signatureBase64,
    },
    payload,
    manifestSha256,
    keyId: rawEnvelope.keyId,
  };
}

async function durableWriteFile(filePath: string, bytes: Buffer): Promise<void> {
  await safeDirectory(path.dirname(filePath));
  await noLinks(path.dirname(filePath));
  const temp = path.join(path.dirname(filePath), `.cas-ledger-${randomUUID()}.tmp`);
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await noLinks(path.dirname(filePath));
    await fs.rename(temp, filePath);
  } catch (err) {
    await fs.unlink(temp).catch(() => {});
    throw err;
  }
}

/**
 * Anti-rollback sequence ledger (`cas-manifest-ledger.json`), written atomically with fsync.
 * - Rejects any manifest whose `sequence` is lower than the last accepted sequence for that channel.
 * - Rejects same-sequence manifest mutations (different `manifestSha256`).
 * - Allows compensating-release rollbacks ONLY via a strictly higher monotonic `sequence`
 *   that references prior known-good blob hashes.
 */
export class CasManifestLedger {
  readonly filePath: string;

  constructor(ledgerDirectory: string, fileName = 'cas-manifest-ledger.json') {
    this.filePath = path.join(path.resolve(ledgerDirectory), fileName);
  }

  async read(): Promise<CasManifestLedgerData> {
    try {
      await noLinks(this.filePath);
      const stat = await fs.lstat(this.filePath);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024) {
        throw new Error('Unsafe CAS manifest ledger file');
      }
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown;
      if (!isPlainObject(parsed) || parsed.schemaVersion !== 1 || !isPlainObject(parsed.channels)) {
        throw new Error('Invalid CAS manifest ledger schema');
      }
      const channels: Record<string, CasManifestLedgerEntry> = {};
      for (const [channel, rawEntry] of Object.entries(parsed.channels)) {
        if (!CHANNELS.has(channel as CasChannel) || !isPlainObject(rawEntry)) {
          throw new Error('Corrupt CAS manifest ledger entry');
        }
        if (
          rawEntry.channel !== channel ||
          typeof rawEntry.sequence !== 'number' ||
          !Number.isSafeInteger(rawEntry.sequence) ||
          rawEntry.sequence < 1 ||
          typeof rawEntry.releaseId !== 'string' ||
          typeof rawEntry.version !== 'string' ||
          typeof rawEntry.manifestSha256 !== 'string' ||
          !SHA256_RE.test(rawEntry.manifestSha256) ||
          typeof rawEntry.updatedAt !== 'string'
        ) {
          throw new Error('Corrupt CAS manifest ledger entry fields');
        }
        channels[channel] = {
          channel: channel as CasChannel,
          sequence: rawEntry.sequence,
          releaseId: rawEntry.releaseId,
          version: rawEntry.version,
          manifestSha256: rawEntry.manifestSha256,
          updatedAt: rawEntry.updatedAt,
        };
      }
      return { schemaVersion: 1, channels };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { schemaVersion: 1, channels: {} };
      }
      throw err;
    }
  }

  async check(payload: CasManifestPayload, manifestSha256: string): Promise<void> {
    const ledger = await this.read();
    const prev = ledger.channels[payload.channel];
    if (!prev) return;
    if (payload.sequence < prev.sequence) {
      throw new Error(
        `CAS manifest anti-rollback rejection: channel "${payload.channel}" sequence ${payload.sequence} < accepted sequence ${prev.sequence}`,
      );
    }
    if (payload.sequence === prev.sequence && prev.manifestSha256 !== manifestSha256) {
      throw new Error(
        `CAS manifest replay/mutation rejection: channel "${payload.channel}" sequence ${payload.sequence} has a different manifest hash`,
      );
    }
  }

  async record(payload: CasManifestPayload, manifestSha256: string): Promise<CasManifestLedgerData> {
    const ledger = await this.read();
    const prev = ledger.channels[payload.channel];
    if (prev) {
      if (payload.sequence < prev.sequence) {
        throw new Error(
          `CAS manifest anti-rollback rejection: channel "${payload.channel}" sequence ${payload.sequence} < accepted sequence ${prev.sequence}`,
        );
      }
      if (payload.sequence === prev.sequence && prev.manifestSha256 !== manifestSha256) {
        throw new Error(
          `CAS manifest replay/mutation rejection: channel "${payload.channel}" sequence ${payload.sequence} has a different manifest hash`,
        );
      }
      if (payload.sequence === prev.sequence && prev.manifestSha256 === manifestSha256) {
        return ledger;
      }
    }

    ledger.channels[payload.channel] = {
      channel: payload.channel,
      sequence: payload.sequence,
      releaseId: payload.releaseId,
      version: payload.version,
      manifestSha256,
      updatedAt: new Date().toISOString(),
    };
    await durableWriteFile(this.filePath, Buffer.from(JSON.stringify(ledger, null, 2), 'utf8'));
    return ledger;
  }
}
