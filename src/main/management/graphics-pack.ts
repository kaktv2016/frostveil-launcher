import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import cp from 'node:child_process';
import { createHash, createPublicKey, randomUUID, verify as cryptoVerify } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { lt as semverLt, valid as semverValid } from 'semver';
import { sourceVerifiesLegacyTarget } from '../navigation-repair-targets';
import { checkExistingAncestors, contained, noLinks, relativePath, safeDirectory } from '../files';
import { productionSource, type PublisherKey } from '../distribution/policy';
import { ByteRateLimiter, DownloadPausedError, PauseResumeGate } from '../download-manager';

export interface GraphicsManifest {
  schemaVersion?: number;
  version: string;
  sequence?: number;
  generatedAt: string;
  expiresAt?: string;
  packageName: string;
  downloadUrl: string;
  size: number;
  extractedSize?: number;
  sha256: string;
  integrityPatchUrl?: string;
  integrityPatchSize?: number;
  integrityPatchSha256?: string;
  activePlugins: string[];
  masterPlugins?: string[];
  forbiddenPlugins?: string[];
  integrityFiles?: Record<string, { size: number; sha256: string }>;
}

export interface SignedGraphicsManifestEnvelope {
  keyId: string;
  payloadBase64: string;
  signatureBase64: string;
}

export interface VerifySignedGraphicsManifestOptions {
  trustedKeys?: Readonly<Record<string, PublisherKey>>;
  allowTestKeys?: boolean;
  ledgerDir?: string;
  now?: number;
}

export interface GraphicsPackServiceOptions {
  documentsDir?: string;
  trustedManifestKeys?: Readonly<Record<string, PublisherKey>>;
  requireSignedManifest?: boolean;
  allowTestKeys?: boolean;
  manifestUrl?: string;
  maxBytesPerSecond?: number;
  pauseGate?: PauseResumeGate;
  rateLimiter?: ByteRateLimiter;
  stallTimeoutMs?: number;
  maxDownloadRetries?: number;
  throttle?: (bytes: number, signal?: AbortSignal) => Promise<void> | void;
  maxExpandedBytes?: number;
  maxExpansionRatio?: number;
  diskSafetyHeadroomBytes?: number;
  statfs?: (targetPath: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
  fetch?: typeof fetch;
}

export interface GraphicsPackState {
  phase: 'idle' | 'checking' | 'downloading' | 'paused' | 'extracting' | 'complete' | 'error' | 'cancelled';
  installed: boolean;
  version?: string;
  availableVersion?: string;
  message: string;
  bytes: number;
  totalBytes: number;
  speedMBps: number;
  pausable?: boolean;
  cancellable?: boolean;
  error?: string;
}

interface ManifestLedgerRecord {
  sequence?: number;
  version: string;
  generatedAt: number;
  payloadSha256: string;
}

interface PartialDownloadMeta {
  url: string;
  expectedSha256: string;
  expectedSize: number;
  etag?: string;
  lastModified?: string;
  prefixSize: number;
  prefixSha256: string;
  bytesWritten: number;
}

const R2_MANIFEST_URL = 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/frostveil-graphics-manifest.json';
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_HTTP_REDIRECTS = 5;
const PREFIX_HASH_LIMIT = 1024 * 1024; // 1 MiB
const DEFAULT_MAX_EXPANDED_BYTES = 32 * 1024 * 1024 * 1024; // 32 GiB
const DEFAULT_MAX_EXPANSION_RATIO = 25;
const MIN_BYTES_FOR_RATIO_CHECK = 1024 * 1024; // 1 MiB
const MAX_ARCHIVE_ENTRIES = 200_000;
const SHA256_RE = /^[a-f0-9]{64}$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const DEFAULT_MASTER_PLUGINS = [
  'unofficial skyrim special edition patch.esp',
  'Lux - Master plugin.esm',
  'Lux - Resources.esp',
  'Natural Waterfalls.esp',
  'Natural Waterfalls - Dawnguard.esp',
  'Natural Waterfalls - Dragonborn.esp',
  'Natural Waterfalls - Blackreach.esp',
];

const DEFAULT_ACTIVE_PLUGINS = [
  ...DEFAULT_MASTER_PLUGINS,
  'SMIM-SE-Merged-All.esp',
  'TerrainHelper.esp',
  'BlendedRoads.esp',
  'Parallax TXST Fixes.esp',
  'Tomato Landscape.esp',
  'Tomato Landscape - TPBF Patch.esp',
  'Parallax TXST Fixes - BlendedRoads.esp',
  "Freak's Floral Meadows.esp",
  'Ulvenwald.esp',
  'Azurite Weathers III.esp',
  'Particle Patch.esp',
  'Embers XD.esp',
  'Lux.esp',
  'Lux - USSEP patch.esp',
  'Lux - Embers XD patch.esp',
  'RaceMenu.esp',
];

export function getSystemTarPath(): string {
  if (process.platform === 'win32') {
    return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  }
  return '/usr/bin/tar';
}

function assertAllowedDownloadUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid graphics URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credentials in graphics URL are not allowed');
  }
  if (parsed.protocol === 'https:') {
    return parsed;
  }
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return parsed;
  }
  throw new Error(`Insecure or unsupported graphics URL protocol: ${parsed.protocol}`);
}

function isSignedEnvelope(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return 'signatureBase64' in obj || 'payloadBase64' in obj || 'keyId' in obj;
}

async function atomicWriteFile(filePath: string, data: Buffer | string): Promise<void> {
  const dir = path.dirname(filePath);
  await safeDirectory(dir);
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      throw new Error(`Refusing to overwrite unsafe target file: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const tempPath = path.join(dir, `.${path.basename(filePath)}.tmp-${randomUUID()}`);
  const fh = await fs.open(tempPath, 'wx', 0o600);
  try {
    await fh.writeFile(bytes);
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => {});
    await fs.unlink(tempPath).catch(() => {});
    throw err;
  }
  await fh.close();

  try {
    checkExistingAncestors(filePath);
    await fs.rename(tempPath, filePath);
  } catch (err) {
    await fs.unlink(tempPath).catch(() => {});
    throw err;
  }
}

async function fsyncExistingFile(filePath: string): Promise<void> {
  const fh = await fs.open(filePath, 'r+');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function hashFilePrefix(filePath: string, byteCount: number): Promise<string> {
  const fh = await fs.open(filePath, 'r');
  try {
    const hash = createHash('sha256');
    let remaining = byteCount;
    const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, byteCount)));
    let position = 0;
    while (remaining > 0) {
      const toRead = Math.min(chunkBuf.length, remaining);
      const { bytesRead } = await fh.read(chunkBuf, 0, toRead, position);
      if (bytesRead === 0) {
        throw new Error('Partial file shorter than recorded prefix length');
      }
      hash.update(chunkBuf.subarray(0, bytesRead));
      position += bytesRead;
      remaining -= bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await fh.close();
  }
}

function validateManifestSchema(raw: unknown, requireSignedFields: boolean, now: number): GraphicsManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid graphics manifest payload');
  }
  const m = raw as Record<string, unknown>;
  if (typeof m.version !== 'string' || !m.version.trim() || m.version.length > 128) {
    throw new Error('Invalid graphics manifest version');
  }
  if (typeof m.generatedAt !== 'string' || !Number.isFinite(Date.parse(m.generatedAt))) {
    throw new Error('Invalid graphics manifest generatedAt');
  }
  const generatedMs = Date.parse(m.generatedAt);
  if (requireSignedFields && generatedMs > now + 300_000) {
    throw new Error('Graphics manifest generatedAt is in the future');
  }

  if (requireSignedFields) {
    if (typeof m.expiresAt !== 'string' || !Number.isFinite(Date.parse(m.expiresAt))) {
      throw new Error('Signed graphics manifest missing valid expiresAt');
    }
    const expiresMs = Date.parse(m.expiresAt);
    if (expiresMs <= now) {
      throw new Error('Signed graphics manifest has expired');
    }
    if (expiresMs <= generatedMs) {
      throw new Error('Signed graphics manifest expiresAt must be after generatedAt');
    }
  } else if (m.expiresAt !== undefined) {
    if (typeof m.expiresAt !== 'string' || !Number.isFinite(Date.parse(m.expiresAt))) {
      throw new Error('Invalid graphics manifest expiresAt');
    }
  }

  if (m.sequence !== undefined) {
    if (!Number.isSafeInteger(m.sequence) || (m.sequence as number) < 0) {
      throw new Error('Invalid graphics manifest sequence');
    }
  }

  if (typeof m.packageName !== 'string' || !m.packageName) {
    throw new Error('Invalid graphics manifest packageName');
  }
  const safePkgName = relativePath(m.packageName);
  if (safePkgName.includes('/')) {
    throw new Error('Graphics manifest packageName must be a filename');
  }

  if (typeof m.downloadUrl !== 'string') {
    throw new Error('Invalid graphics manifest downloadUrl');
  }
  assertAllowedDownloadUrl(m.downloadUrl);

  if (typeof m.size !== 'number' || !Number.isSafeInteger(m.size) || m.size < 0) {
    throw new Error('Invalid graphics manifest size');
  }
  if (m.extractedSize !== undefined && (typeof m.extractedSize !== 'number' || !Number.isSafeInteger(m.extractedSize) || m.extractedSize < 0)) {
    throw new Error('Invalid graphics manifest extractedSize');
  }
  if (typeof m.sha256 !== 'string' || !SHA256_RE.test(m.sha256)) {
    throw new Error('Invalid graphics manifest sha256');
  }

  if (m.integrityPatchUrl !== undefined) {
    if (typeof m.integrityPatchUrl !== 'string') throw new Error('Invalid integrityPatchUrl');
    assertAllowedDownloadUrl(m.integrityPatchUrl);
  }
  if (m.integrityPatchSize !== undefined && (typeof m.integrityPatchSize !== 'number' || !Number.isSafeInteger(m.integrityPatchSize) || m.integrityPatchSize < 0)) {
    throw new Error('Invalid integrityPatchSize');
  }
  if (m.integrityPatchSha256 !== undefined && (typeof m.integrityPatchSha256 !== 'string' || !SHA256_RE.test(m.integrityPatchSha256))) {
    throw new Error('Invalid integrityPatchSha256');
  }

  if (!Array.isArray(m.activePlugins) || m.activePlugins.some(p => typeof p !== 'string')) {
    throw new Error('Invalid graphics manifest activePlugins');
  }
  if (m.masterPlugins !== undefined && (!Array.isArray(m.masterPlugins) || m.masterPlugins.some(p => typeof p !== 'string'))) {
    throw new Error('Invalid graphics manifest masterPlugins');
  }
  if (m.forbiddenPlugins !== undefined && (!Array.isArray(m.forbiddenPlugins) || m.forbiddenPlugins.some(p => typeof p !== 'string'))) {
    throw new Error('Invalid graphics manifest forbiddenPlugins');
  }

  if (m.integrityFiles !== undefined) {
    if (!m.integrityFiles || typeof m.integrityFiles !== 'object' || Array.isArray(m.integrityFiles)) {
      throw new Error('Invalid graphics manifest integrityFiles');
    }
    for (const [rel, meta] of Object.entries(m.integrityFiles as Record<string, unknown>)) {
      relativePath(rel);
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
        throw new Error(`Invalid integrity file metadata for ${rel}`);
      }
      const entry = meta as Record<string, unknown>;
      if (typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 0 || typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
        throw new Error(`Invalid integrity file hash/size for ${rel}`);
      }
    }
  }

  return m as unknown as GraphicsManifest;
}

async function checkAndUpdateManifestLedger(
  ledgerDir: string,
  manifest: GraphicsManifest,
  payloadSha256: string
): Promise<void> {
  await safeDirectory(ledgerDir);
  const ledgerPath = path.join(ledgerDir, 'graphics-manifest-ledger.json');

  let prev: ManifestLedgerRecord | undefined;
  try {
    await noLinks(ledgerPath);
    const stat = await fs.lstat(ledgerPath);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65_536) {
      throw new Error('Unsafe graphics manifest ledger file');
    }
    const parsed = JSON.parse(await fs.readFile(ledgerPath, 'utf8')) as Partial<ManifestLedgerRecord>;
    if (
      typeof parsed.version !== 'string' ||
      typeof parsed.generatedAt !== 'number' ||
      !Number.isFinite(parsed.generatedAt) ||
      typeof parsed.payloadSha256 !== 'string' ||
      !SHA256_RE.test(parsed.payloadSha256) ||
      (parsed.sequence !== undefined && (!Number.isSafeInteger(parsed.sequence) || parsed.sequence < 0))
    ) {
      throw new Error('Corrupt graphics manifest ledger');
    }
    prev = parsed as ManifestLedgerRecord;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const generatedAt = Date.parse(manifest.generatedAt);

  if (prev) {
    if (prev.sequence !== undefined) {
      if (manifest.sequence === undefined) {
        throw new Error('Graphics manifest rollback rejected: missing monotonic sequence');
      }
      if (manifest.sequence < prev.sequence) {
        throw new Error(`Graphics manifest rollback rejected: sequence ${manifest.sequence} < ${prev.sequence}`);
      }
      if (manifest.sequence === prev.sequence && payloadSha256 !== prev.payloadSha256) {
        throw new Error('Graphics manifest conflict rejected: same sequence with different payload');
      }
    }

    const nextSemver = semverValid(manifest.version);
    const prevSemver = semverValid(prev.version);
    if (nextSemver && prevSemver) {
      if (semverLt(nextSemver, prevSemver)) {
        throw new Error(`Graphics manifest rollback rejected: version ${manifest.version} < ${prev.version}`);
      }
    }
    if (
      manifest.version === prev.version &&
      (manifest.sequence === undefined || manifest.sequence === prev.sequence) &&
      payloadSha256 !== prev.payloadSha256
    ) {
      throw new Error('Graphics manifest conflict rejected: same version with different payload');
    }

    if (generatedAt < prev.generatedAt) {
      throw new Error('Graphics manifest rollback rejected: generatedAt older than ledger');
    }
    if (
      generatedAt === prev.generatedAt &&
      (manifest.sequence === undefined || manifest.sequence === prev.sequence) &&
      payloadSha256 !== prev.payloadSha256
    ) {
      throw new Error('Graphics manifest conflict rejected: same timestamp with different payload');
    }

    if (
      prev.payloadSha256 === payloadSha256 &&
      prev.sequence === manifest.sequence &&
      prev.version === manifest.version &&
      prev.generatedAt === generatedAt
    ) {
      return;
    }
  }

  const nextRecord: ManifestLedgerRecord = {
    ...(manifest.sequence !== undefined ? { sequence: manifest.sequence } : {}),
    version: manifest.version,
    generatedAt,
    payloadSha256,
  };
  await atomicWriteFile(ledgerPath, JSON.stringify(nextRecord, null, 2));
}

export async function verifySignedGraphicsManifest(
  envelope: unknown,
  options: VerifySignedGraphicsManifestOptions = {}
): Promise<GraphicsManifest> {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('Missing signed graphics manifest envelope');
  }
  const e = envelope as Record<string, unknown>;
  if (
    Object.keys(e).sort().join(',') !== 'keyId,payloadBase64,signatureBase64' ||
    typeof e.keyId !== 'string' ||
    typeof e.payloadBase64 !== 'string' ||
    typeof e.signatureBase64 !== 'string' ||
    e.payloadBase64.length === 0 ||
    e.payloadBase64.length > MAX_MANIFEST_BYTES
  ) {
    throw new Error('Invalid signed graphics manifest envelope');
  }

  const now = options.now ?? Date.now();
  const keys = options.trustedKeys ?? productionSource.keys;
  const pin = Object.hasOwn(keys, e.keyId) ? keys[e.keyId] : undefined;
  if (
    !pin ||
    pin.revoked ||
    (!options.allowTestKeys && pin.environment !== 'production') ||
    (pin.expiresAt !== undefined && (!Number.isFinite(Date.parse(pin.expiresAt)) || Date.parse(pin.expiresAt) <= now))
  ) {
    throw new Error('Untrusted or revoked graphics manifest publisher key');
  }

  const payloadBytes = Buffer.from(e.payloadBase64, 'base64');
  const signatureBytes = Buffer.from(e.signatureBase64, 'base64');
  if (
    payloadBytes.toString('base64') !== e.payloadBase64 ||
    signatureBytes.toString('base64') !== e.signatureBase64 ||
    signatureBytes.length !== 64
  ) {
    throw new Error('Invalid graphics manifest signature encoding');
  }

  const publicKey = createPublicKey(pin.publicKey);
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Unsupported graphics manifest publisher key algorithm');
  }
  if (!cryptoVerify(null, payloadBytes, publicKey, signatureBytes)) {
    throw new Error('Graphics manifest signature invalid');
  }

  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(payloadBytes.toString('utf8'));
  } catch {
    throw new Error('Signed graphics manifest contains invalid JSON');
  }

  const manifest = validateManifestSchema(parsedPayload, true, now);
  const payloadSha256 = createHash('sha256').update(payloadBytes).digest('hex');

  if (options.ledgerDir) {
    await checkAndUpdateManifestLedger(options.ledgerDir, manifest, payloadSha256);
  }

  return manifest;
}

function validateArchiveEntryPath(rawName: string, isDirectory: boolean): string | null {
  if (rawName.includes('\0')) {
    throw new Error('Archive entry contains NUL byte');
  }
  let name = rawName;
  if (name === '.' || name === './' || name === '.\\') {
    return null;
  }
  if (name.startsWith('./') || name.startsWith('.\\')) {
    name = name.slice(2);
  }
  if (isDirectory) {
    name = name.replace(/[\\/]+$/, '');
    if (!name) return null;
  }
  if (!name) {
    throw new Error('Archive contains empty entry path');
  }
  if (name.startsWith('/') || name.startsWith('\\') || /^[A-Za-z]:/.test(name)) {
    throw new Error(`Archive entry uses absolute path: ${rawName}`);
  }
  const normalized = name.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.some(p => p === '..' || p === '.' || p === '')) {
    throw new Error(`Archive entry uses path traversal: ${rawName}`);
  }
  return relativePath(normalized);
}

function checkExpansionLimits(
  totalUncompressedBytes: number,
  archiveSize: number,
  maxExpandedBytes: number,
  maxExpansionRatio: number
): void {
  if (totalUncompressedBytes > maxExpandedBytes) {
    throw new Error(
      `Archive decompressed size (${totalUncompressedBytes} bytes) exceeds limit (${maxExpandedBytes} bytes)`
    );
  }
  if (
    totalUncompressedBytes > MIN_BYTES_FOR_RATIO_CHECK &&
    archiveSize > 0 &&
    totalUncompressedBytes > archiveSize * maxExpansionRatio
  ) {
    throw new Error(
      `Archive expansion ratio exceeds safety limit (${totalUncompressedBytes} bytes from ${archiveSize} byte archive)`
    );
  }
}

async function inspectZipCentralDirectory(
  archivePath: string,
  archiveSize: number,
  maxExpandedBytes: number,
  maxExpansionRatio: number
): Promise<{ entryCount: number; totalUncompressedBytes: number }> {
  const fh = await fs.open(archivePath, 'r');
  try {
    const tailLen = Math.min(archiveSize, 65_557);
    const tailOffset = archiveSize - tailLen;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const { bytesRead: tailRead } = await fh.read(tailBuf, 0, tailLen, tailOffset);
    if (tailRead !== tailLen) throw new Error('Failed to read ZIP tail');

    let eocdPos = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailLen) {
          eocdPos = i;
          break;
        }
      }
    }
    if (eocdPos < 0) {
      throw new Error('Corrupt ZIP archive: missing End of Central Directory');
    }

    let totalEntries = BigInt(tailBuf.readUInt16LE(eocdPos + 10));
    let cdSize = BigInt(tailBuf.readUInt32LE(eocdPos + 12));
    let cdOffset = BigInt(tailBuf.readUInt32LE(eocdPos + 16));

    // Check for ZIP64 EOCD Locator immediately preceding EOCD
    if (eocdPos >= 20 && tailBuf.readUInt32LE(eocdPos - 20) === 0x07064b50) {
      const zip64EocdOffset = tailBuf.readBigUInt64LE(eocdPos - 12);
      if (zip64EocdOffset > BigInt(archiveSize - 56)) {
        throw new Error('Corrupt ZIP64 EOCD offset');
      }
      const z64 = Buffer.allocUnsafe(56);
      const { bytesRead } = await fh.read(z64, 0, 56, Number(zip64EocdOffset));
      if (bytesRead !== 56 || z64.readUInt32LE(0) !== 0x06064b50) {
        throw new Error('Corrupt ZIP64 EOCD record');
      }
      totalEntries = z64.readBigUInt64LE(32);
      cdSize = z64.readBigUInt64LE(40);
      cdOffset = z64.readBigUInt64LE(48);
    }

    if (totalEntries > BigInt(MAX_ARCHIVE_ENTRIES)) {
      throw new Error(`Archive entry count exceeds limit (${MAX_ARCHIVE_ENTRIES})`);
    }
    if (cdSize > 128n * 1024n * 1024n || cdOffset + cdSize > BigInt(archiveSize)) {
      throw new Error('Corrupt ZIP Central Directory bounds');
    }

    const cdBuf = Buffer.allocUnsafe(Number(cdSize));
    const { bytesRead: cdRead } = await fh.read(cdBuf, 0, Number(cdSize), Number(cdOffset));
    if (cdRead !== Number(cdSize)) {
      throw new Error('Truncated ZIP Central Directory');
    }

    const seenFiles = new Map<string, string>();
    const seenDirs = new Set<string>();
    let cursor = 0;
    let totalUncompressed = 0;
    let entryCount = 0;

    while (cursor < cdBuf.length) {
      if (cursor + 46 > cdBuf.length || cdBuf.readUInt32LE(cursor) !== 0x02014b50) {
        throw new Error('Corrupt ZIP Central Directory entry header');
      }
      const versionMadeBy = cdBuf.readUInt16LE(cursor + 4);
      const hostOS = versionMadeBy >>> 8;
      let compressedSize = BigInt(cdBuf.readUInt32LE(cursor + 20));
      let uncompressedSize = BigInt(cdBuf.readUInt32LE(cursor + 24));
      const nameLen = cdBuf.readUInt16LE(cursor + 28);
      const extraLen = cdBuf.readUInt16LE(cursor + 30);
      const commentLen = cdBuf.readUInt16LE(cursor + 32);
      const externalAttrs = cdBuf.readUInt32LE(cursor + 38);

      const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
      if (headerEnd > cdBuf.length) {
        throw new Error('Truncated ZIP Central Directory entry');
      }

      const rawName = cdBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
      const extraStart = cursor + 46 + nameLen;
      const extraEnd = extraStart + extraLen;

      if (uncompressedSize === 0xffffffffn || compressedSize === 0xffffffffn) {
        let ex = extraStart;
        while (ex + 4 <= extraEnd) {
          const headerId = cdBuf.readUInt16LE(ex);
          const dataSize = cdBuf.readUInt16LE(ex + 2);
          if (ex + 4 + dataSize > extraEnd) break;
          if (headerId === 0x0001) {
            let off = ex + 4;
            if (uncompressedSize === 0xffffffffn && off + 8 <= ex + 4 + dataSize) {
              uncompressedSize = cdBuf.readBigUInt64LE(off);
              off += 8;
            }
            if (compressedSize === 0xffffffffn && off + 8 <= ex + 4 + dataSize) {
              compressedSize = cdBuf.readBigUInt64LE(off);
            }
            break;
          }
          ex += 4 + dataSize;
        }
      }

      const unixType = (externalAttrs >>> 16) & 0o170000;
      if (unixType === 0o120000) {
        throw new Error(`Archive contains forbidden symlink entry: ${rawName}`);
      }
      if (
        unixType === 0o010000 ||
        unixType === 0o020000 ||
        unixType === 0o060000 ||
        unixType === 0o140000
      ) {
        throw new Error(`Archive contains forbidden special file entry: ${rawName}`);
      }
      if ((hostOS === 0 || hostOS === 10 || hostOS === 11 || hostOS === 14) && (externalAttrs & 0x0400) !== 0) {
        throw new Error(`Archive contains forbidden Windows reparse/symlink entry: ${rawName}`);
      }

      const isDir = rawName.endsWith('/') || rawName.endsWith('\\') || unixType === 0o040000;
      const safeRel = validateArchiveEntryPath(rawName, isDir);
      if (safeRel !== null) {
        const lower = safeRel.toLowerCase();
        if (isDir) {
          if (seenFiles.has(lower)) {
            throw new Error(`Archive path collision between file and directory: ${safeRel}`);
          }
          seenDirs.add(lower);
        } else {
          if (seenFiles.has(lower)) {
            throw new Error(`Archive Windows case-insensitive path collision: ${seenFiles.get(lower)} vs ${safeRel}`);
          }
          if (seenDirs.has(lower)) {
            throw new Error(`Archive path collision between directory and file: ${safeRel}`);
          }
          seenFiles.set(lower, safeRel);
          // Track implicit parent directories to detect file-vs-dir collisions
          const parts = lower.split('/');
          for (let i = 1; i < parts.length; i++) {
            const parentLower = parts.slice(0, i).join('/');
            if (seenFiles.has(parentLower)) {
              throw new Error(`Archive path collision between file and parent directory: ${safeRel}`);
            }
            seenDirs.add(parentLower);
          }

          if (uncompressedSize > BigInt(maxExpandedBytes)) {
            throw new Error(`Archive entry exceeds decompressed size limit: ${safeRel}`);
          }
          totalUncompressed += Number(uncompressedSize);
          checkExpansionLimits(totalUncompressed, archiveSize, maxExpandedBytes, maxExpansionRatio);
        }
      }

      entryCount++;
      if (entryCount > MAX_ARCHIVE_ENTRIES) {
        throw new Error(`Archive entry count exceeds limit (${MAX_ARCHIVE_ENTRIES})`);
      }
      cursor = headerEnd;
    }

    return { entryCount, totalUncompressedBytes: totalUncompressed };
  } finally {
    await fh.close();
  }
}

async function inspectTarListing(
  archivePath: string,
  archiveSize: number,
  maxExpandedBytes: number,
  maxExpansionRatio: number,
  signal?: AbortSignal
): Promise<{ entryCount: number; totalUncompressedBytes: number }> {
  signal?.throwIfAborted();
  const output = await new Promise<string>((resolve, reject) => {
    const child = cp.spawn(getSystemTarPath(), ['-tvf', archivePath], {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const onAbort = () => {
      child.kill();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', chunk => {
      stdout += String(chunk);
    });
    child.stderr.on('data', chunk => {
      stderr = (stderr + String(chunk)).slice(-2000);
    });
    child.on('error', err => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', code => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        reject(new Error('Archive inspection cancelled'));
      } else if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`Archive inspection failed (exit ${code}): ${stderr}`));
      }
    });
  });

  const seenFiles = new Map<string, string>();
  const seenDirs = new Set<string>();
  let totalUncompressed = 0;
  let entryCount = 0;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const typeChar = line[0];
    if (typeChar === 'l' || typeChar === 'h' || typeChar === 'c' || typeChar === 'b' || typeChar === 'p') {
      throw new Error(`Archive contains forbidden link or special entry: ${line}`);
    }
    const isDir = typeChar === 'd';
    // bsdtar -tvf format: perms links owner group size month day time/year name
    const match = line.match(/^\S+\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+(.+)$/);
    if (!match) {
      throw new Error(`Unable to parse archive entry: ${line}`);
    }
    const entrySize = Number(match[1]);
    const entryName = match[2]!;
    const safeRel = validateArchiveEntryPath(entryName, isDir);
    if (safeRel !== null) {
      const lower = safeRel.toLowerCase();
      if (isDir) {
        if (seenFiles.has(lower)) {
          throw new Error(`Archive path collision between file and directory: ${safeRel}`);
        }
        seenDirs.add(lower);
      } else {
        if (seenFiles.has(lower)) {
          throw new Error(`Archive Windows case-insensitive path collision: ${seenFiles.get(lower)} vs ${safeRel}`);
        }
        if (seenDirs.has(lower)) {
          throw new Error(`Archive path collision between directory and file: ${safeRel}`);
        }
        seenFiles.set(lower, safeRel);
        totalUncompressed += entrySize;
        checkExpansionLimits(totalUncompressed, archiveSize, maxExpandedBytes, maxExpansionRatio);
      }
    }
    entryCount++;
    if (entryCount > MAX_ARCHIVE_ENTRIES) {
      throw new Error(`Archive entry count exceeds limit (${MAX_ARCHIVE_ENTRIES})`);
    }
  }

  return { entryCount, totalUncompressedBytes: totalUncompressed };
}

export async function inspectArchiveEntries(
  archivePath: string,
  options: { maxExpandedBytes?: number; maxExpansionRatio?: number; signal?: AbortSignal } = {}
): Promise<{ entryCount: number; totalUncompressedBytes: number }> {
  const maxExpandedBytes = options.maxExpandedBytes ?? DEFAULT_MAX_EXPANDED_BYTES;
  const maxExpansionRatio = options.maxExpansionRatio ?? DEFAULT_MAX_EXPANSION_RATIO;
  const stat = await fs.stat(archivePath);
  const fh = await fs.open(archivePath, 'r');
  let magic = Buffer.alloc(4);
  try {
    await fh.read(magic, 0, 4, 0);
  } finally {
    await fh.close();
  }
  const sig = magic.readUInt32LE(0);
  if (sig === 0x04034b50 || sig === 0x06054b50 || sig === 0x08074b50) {
    return inspectZipCentralDirectory(archivePath, stat.size, maxExpandedBytes, maxExpansionRatio);
  }
  return inspectTarListing(archivePath, stat.size, maxExpandedBytes, maxExpansionRatio, options.signal);
}

async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Download cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class GraphicsPackService {
  private state: GraphicsPackState = {
    phase: 'idle',
    installed: false,
    message: 'Mandatory Graphics & World Pack ready to verify from Cloudflare R2.',
    bytes: 0,
    totalBytes: 7270769508,
    speedMBps: 0,
  };
  private listeners = new Set<(state: GraphicsPackState) => void>();
  private controller?: AbortController;
  private manifestCache?: GraphicsManifest;
  private sourceRepairTargets = new Set<string>();
  private options: GraphicsPackServiceOptions;
  private maxBytesPerSecond?: number;
  private readonly pauseGate: PauseResumeGate;
  private readonly rateLimiter: ByteRateLimiter;
  private committing = false;

  /** These assets have a second, hash-pinned source verifier before Play. */
  setSourceRepairTargets(targets: string[]) {
    if (targets.some(p => !sourceVerifiesLegacyTarget(p))) {
      throw new Error('Only reviewed graphics/navigation assets may use source repair targets');
    }
    this.sourceRepairTargets = new Set(targets.map(p => p.toLowerCase()));
  }

  /** Optional bandwidth cap hook for Download Manager integration. */
  setMaxBytesPerSecond(bytesPerSecond?: number) {
    if (bytesPerSecond !== undefined && (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0)) {
      this.maxBytesPerSecond = undefined;
      this.rateLimiter.setLimit(0);
    } else {
      this.maxBytesPerSecond = bytesPerSecond;
      this.rateLimiter.setLimit(bytesPerSecond ?? 0);
    }
  }

  pause(): boolean {
    if (this.committing) return false;
    this.pauseGate.pause();
    if (this.state.phase === 'downloading') {
      this.update({
        phase: 'paused',
        speedMBps: 0,
        pausable: true,
        cancellable: true,
        message: 'Graphics download paused; verified partial state preserved',
      });
    }
    return true;
  }

  resume(): void {
    this.pauseGate.resume();
    if (this.state.phase === 'paused') {
      this.update({
        phase: 'downloading',
        pausable: true,
        cancellable: true,
        message: 'Resuming graphics download…',
      });
    }
  }

  isPaused(): boolean {
    return this.pauseGate.isPaused();
  }

  isCommitting(): boolean {
    return this.committing;
  }

  reportSourceRepair(message: string, complete = false) {
    this.update({ phase: complete ? 'complete' : 'checking', pausable: false, cancellable: !complete, message });
  }

  constructor(private storageDir: string, options: GraphicsPackServiceOptions = {}) {
    this.options = options;
    this.pauseGate = options.pauseGate ?? new PauseResumeGate();
    const initialCap =
      options.maxBytesPerSecond && Number.isFinite(options.maxBytesPerSecond) && options.maxBytesPerSecond > 0
        ? options.maxBytesPerSecond
        : 0;
    this.maxBytesPerSecond = initialCap > 0 ? initialCap : undefined;
    this.rateLimiter = options.rateLimiter ?? new ByteRateLimiter(initialCap);
  }

  snapshot(): GraphicsPackState {
    return structuredClone(this.state);
  }

  subscribe(listener: (state: GraphicsPackState) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private update(patch: Partial<GraphicsPackState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      try {
        listener(this.snapshot());
      } catch {
        /* listener error ignored */
      }
    }
  }

  private async fetchWithRedirects(
    rawUrl: string,
    init: RequestInit = {}
  ): Promise<Response> {
    const fetchFn = this.options.fetch ?? globalThis.fetch;
    let currentUrl = assertAllowedDownloadUrl(rawUrl).toString();
    let redirects = 0;

    for (;;) {
      const res = await fetchFn(currentUrl, {
        ...init,
        redirect: 'manual',
      });
      if (REDIRECT_STATUSES.has(res.status)) {
        await res.body?.cancel().catch(() => {});
        redirects++;
        if (redirects > MAX_HTTP_REDIRECTS) {
          throw new Error(`Too many HTTP redirects (exceeded limit of ${MAX_HTTP_REDIRECTS})`);
        }
        const location = res.headers.get('location');
        if (!location) {
          throw new Error(`HTTP ${res.status} redirect missing Location header`);
        }
        currentUrl = assertAllowedDownloadUrl(new URL(location, currentUrl).toString()).toString();
        continue;
      }
      return res;
    }
  }

  async fetchManifest(signal?: AbortSignal, forceRefresh = false): Promise<GraphicsManifest> {
    if (this.manifestCache && !forceRefresh) return this.manifestCache;
    const url = this.options.manifestUrl ?? R2_MANIFEST_URL;
    const res = await this.fetchWithRedirects(url, {
      signal: signal ?? AbortSignal.timeout(8000),
      headers: { 'Cache-Control': 'no-cache' },
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Could not fetch graphics manifest: HTTP ${res.status} ${res.statusText}`.trim());
    }
    if (!res.body) {
      throw new Error('Could not fetch graphics manifest: empty response body');
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > MAX_MANIFEST_BYTES) {
        throw new Error('Graphics manifest exceeds maximum allowed size');
      }
      chunks.push(Buffer.from(chunk));
    }
    const raw = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;

    let manifest: GraphicsManifest;
    const ledgerExists = fsSync.existsSync(path.join(this.storageDir, 'graphics-manifest-ledger.json'));
    if (isSignedEnvelope(raw) || this.options.requireSignedManifest || ledgerExists) {
      manifest = await verifySignedGraphicsManifest(raw, {
        trustedKeys: this.options.trustedManifestKeys,
        allowTestKeys: this.options.allowTestKeys,
        ledgerDir: this.storageDir,
      });
    } else {
      manifest = validateManifestSchema(raw, false, Date.now());
    }

    this.manifestCache = manifest;
    return manifest;
  }

  private hasBaseAssets(gameDirectory: string): boolean {
    return (
      fsSync.existsSync(path.join(gameDirectory, 'd3dx9_42.dll')) &&
      fsSync.existsSync(path.join(gameDirectory, 'Data', 'Lux.esp')) &&
      fsSync.existsSync(path.join(gameDirectory, 'Data', 'Ulvenwald.esp')) &&
      fsSync.existsSync(path.join(gameDirectory, 'Data', 'BlendedRoads.esp'))
    );
  }

  async inspect(gameDirectory?: string) {
    if (!gameDirectory) {
      this.update({ installed: false, message: 'Select Skyrim folder first' });
      return this.snapshot();
    }

    let installed = false;
    let version: string | undefined;

    try {
      const verPath = path.join(gameDirectory, 'Data', 'frostveil-graphics-version.json');
      if (fsSync.existsSync(verPath)) {
        const raw = JSON.parse(await fs.readFile(verPath, 'utf8'));
        version = raw.version;
        const hasBase = this.hasBaseAssets(gameDirectory);
        const hasParallaxFix = fsSync.existsSync(path.join(gameDirectory, 'Data', 'Parallax TXST Fixes.esp'));
        if (hasBase && hasParallaxFix) {
          installed = true;
        }
      }
    } catch {
      installed = false;
    }

    try {
      const manifest = await this.fetchManifest();
      const upToDate = installed && version === manifest.version;
      this.update({
        installed: upToDate,
        version,
        availableVersion: manifest.version,
        totalBytes: manifest.size,
        message: upToDate
          ? `Mandatory Graphics & World Pack v${version} verified (Anti-Cheat active)`
          : this.hasBaseAssets(gameDirectory)
            ? `Graphics & Anti-Cheat Integrity update v${manifest.version} ready (auto-applies on Play)`
            : `Mandatory Graphics & World Pack v${manifest.version} required (6.77 GB)`,
      });
    } catch {
      this.update({
        installed,
        version,
        message: installed ? `Mandatory Graphics & World Pack installed` : `Ready to check Cloudflare R2`,
      });
    }

    return this.snapshot();
  }

  private volumeKey(targetPath: string): string {
    return path.parse(path.resolve(targetPath)).root.toLowerCase();
  }

  private async existingAncestor(targetPath: string): Promise<string> {
    let current = path.resolve(targetPath);
    for (;;) {
      try {
        await fs.stat(current);
        return current;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        const parent = path.dirname(current);
        if (parent === current) return current;
        current = parent;
      }
    }
  }

  private async preflightDiskSpace(
    cacheDir: string,
    gameDirectory: string,
    archiveBytes: number,
    extractedBytes: number,
    needsDownload: boolean,
    headroomBytes?: number
  ): Promise<void> {
    const headroom = headroomBytes ?? this.options.diskSafetyHeadroomBytes ?? 512 * 1024 * 1024;
    const downloadPart = needsDownload ? archiveBytes : 0;
    const stagingBytes = extractedBytes;
    const cacheVol = this.volumeKey(cacheDir);
    const gameVol = this.volumeKey(gameDirectory);

    const checks: Array<{ path: string; volume: string; required: number }> =
      cacheVol === gameVol
        ? [{ path: cacheDir, volume: cacheVol, required: downloadPart + stagingBytes + extractedBytes + headroom }]
        : [
            { path: cacheDir, volume: cacheVol, required: downloadPart + stagingBytes + headroom },
            { path: gameDirectory, volume: gameVol, required: extractedBytes + headroom },
          ];

    const statfsFn = this.options.statfs ?? ((p: string) => fs.statfs(p));
    for (const check of checks) {
      const probePath = await this.existingAncestor(check.path);
      const stats = await statfsFn(probePath);
      const freeBytes = Number(stats.bavail) * Number(stats.bsize);
      if (!Number.isFinite(freeBytes) || freeBytes < check.required) {
        const reqMB = (check.required / (1024 * 1024)).toFixed(1);
        const availMB = (Math.max(0, freeBytes) / (1024 * 1024)).toFixed(1);
        throw new Error(
          `Insufficient disk space for graphics pack download and extraction on ${check.volume || probePath} (need ${reqMB} MB, available ${availMB} MB)`
        );
      }
    }
  }

  private async readPartialMeta(metaFile: string): Promise<PartialDownloadMeta | undefined> {
    try {
      await noLinks(metaFile);
      const st = await fs.lstat(metaFile);
      if (!st.isFile() || st.nlink !== 1 || st.size > 16_384) return undefined;
      const parsed = JSON.parse(await fs.readFile(metaFile, 'utf8')) as Partial<PartialDownloadMeta>;
      if (
        typeof parsed.url !== 'string' ||
        typeof parsed.expectedSha256 !== 'string' ||
        typeof parsed.expectedSize !== 'number' ||
        typeof parsed.prefixSize !== 'number' ||
        typeof parsed.prefixSha256 !== 'string' ||
        !SHA256_RE.test(parsed.prefixSha256)
      ) {
        return undefined;
      }
      return parsed as PartialDownloadMeta;
    } catch {
      return undefined;
    }
  }

  private async downloadVerifiedArchive(params: {
    url: string;
    targetArchive: string;
    expectedSize: number;
    expectedSha256: string;
    label: string;
    signal?: AbortSignal;
    progressFormatter: (bytesDownloaded: number, totalBytes: number, speedMBps: number) => string;
  }): Promise<void> {
    const { url, targetArchive, expectedSize, expectedSha256, label, signal, progressFormatter } = params;
    assertAllowedDownloadUrl(url);

    const partFile = targetArchive + '.part';
    const metaFile = targetArchive + '.part.meta.json';
    const discardPartial = async () => {
      await fs.unlink(partFile).catch(() => {});
      await fs.unlink(metaFile).catch(() => {});
    };

    let startByte = 0;
    let meta: PartialDownloadMeta | undefined;

    if (fsSync.existsSync(partFile)) {
      try {
        const st = await fs.lstat(partFile);
        if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
          await discardPartial();
        } else {
          meta = await this.readPartialMeta(metaFile);
          if (meta) {
            const metaMatchesTarget =
              meta.expectedSha256 === expectedSha256 &&
              meta.expectedSize === expectedSize &&
              meta.prefixSize > 0 &&
              st.size >= meta.prefixSize &&
              (expectedSize === 0 || st.size <= expectedSize);
            if (!metaMatchesTarget) {
              await discardPartial();
              meta = undefined;
            } else {
              const actualPrefixHash = await hashFilePrefix(partFile, meta.prefixSize).catch(() => '');
              if (actualPrefixHash !== meta.prefixSha256) {
                await discardPartial();
                meta = undefined;
              } else {
                startByte = st.size;
              }
            }
          } else {
            // Legacy/untracked partial without sidecar: allow Range request so 416 or ETag recovery handles it cleanly.
            startByte = st.size;
          }
        }
      } catch {
        await discardPartial();
        startByte = 0;
        meta = undefined;
      }
    }

    const maxRetries = Math.max(1, Math.min(4, this.options.maxDownloadRetries ?? 3));
    const stallTimeoutMs = this.options.stallTimeoutMs ?? 30_000;
    let retriesUsed = 0;
    let reset416Used = false;

    for (;;) {
      signal?.throwIfAborted();
      if (this.pauseGate.isPaused()) {
        this.update({
          phase: 'paused',
          bytes: startByte,
          totalBytes: expectedSize || startByte,
          speedMBps: 0,
          pausable: true,
          cancellable: true,
          message: 'Graphics download paused; verified partial state preserved',
        });
        await this.pauseGate.waitIfPaused(signal);
        signal?.throwIfAborted();
      }

      // Re-inspect partial file on disk before each resumed/retried attempt so byte offset is exact
      if (fsSync.existsSync(partFile)) {
        try {
          const st = await fs.lstat(partFile);
          if (!st.isSymbolicLink() && st.isFile() && st.size > 0 && (expectedSize === 0 || st.size <= expectedSize)) {
            meta = await this.readPartialMeta(metaFile);
            if (meta && meta.expectedSha256 === expectedSha256 && meta.expectedSize === expectedSize && meta.prefixSize > 0 && st.size >= meta.prefixSize) {
              const actualPrefixHash = await hashFilePrefix(partFile, meta.prefixSize).catch(() => '');
              if (actualPrefixHash === meta.prefixSha256) {
                startByte = st.size;
              } else {
                await discardPartial();
                startByte = 0;
                meta = undefined;
              }
            }
          }
        } catch {
          await discardPartial();
          startByte = 0;
          meta = undefined;
        }
      }

      const headers: Record<string, string> = {};
      if (startByte > 0) {
        headers['Range'] = `bytes=${startByte}-`;
        if (meta?.etag) {
          headers['If-Range'] = meta.etag;
        } else if (meta?.lastModified) {
          headers['If-Range'] = meta.lastModified;
        }
      }

      const attemptController = new AbortController();
      let pausedThisAttempt = false;
      let stalledThisAttempt = false;
      const onOuterAbort = () => attemptController.abort(signal?.reason ?? new Error('Download cancelled'));
      if (signal) {
        if (signal.aborted) attemptController.abort(signal.reason);
        else signal.addEventListener('abort', onOuterAbort, { once: true });
      }
      const unsubPause = this.pauseGate.onChange(paused => {
        if (paused) {
          pausedThisAttempt = true;
          attemptController.abort(new DownloadPausedError());
        }
      });

      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      const resetStallTimer = () => {
        if (stallTimer) clearTimeout(stallTimer);
        if (stallTimeoutMs > 0) {
          stallTimer = setTimeout(() => {
            stalledThisAttempt = true;
            attemptController.abort(new Error(`Download stalled after ${stallTimeoutMs}ms`));
          }, stallTimeoutMs);
        }
      };

      try {
        resetStallTimer();
        const res = await this.fetchWithRedirects(url, { headers, signal: attemptController.signal });

        if (res.status === 416) {
          await res.body?.cancel().catch(() => {});
          await discardPartial();
          startByte = 0;
          meta = undefined;
          if (!reset416Used) {
            reset416Used = true;
            continue;
          }
          throw new Error(`Failed to download ${label}: HTTP 416 Range Not Satisfiable`);
        }

        if (startByte > 0 && res.status === 206) {
          const contentRange = res.headers.get('content-range');
          const rangeMatch = contentRange?.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
          const rangeStart = rangeMatch ? Number(rangeMatch[1]) : -1;
          const rangeTotal = rangeMatch && rangeMatch[3] !== '*' ? Number(rangeMatch[3]) : null;
          const responseEtag = res.headers.get('etag');
          const etagMismatch = Boolean(meta?.etag && responseEtag && responseEtag !== meta.etag);
          const rangeInvalid =
            !rangeMatch ||
            rangeStart !== startByte ||
            (rangeTotal !== null && expectedSize > 0 && rangeTotal !== expectedSize);

          if (etagMismatch || rangeInvalid) {
            await res.body?.cancel().catch(() => {});
            await discardPartial();
            startByte = 0;
            meta = undefined;
            if (!reset416Used) {
              reset416Used = true;
              continue;
            }
            throw new Error(`Failed to resume ${label}: range or ETag mismatch`);
          }
        } else if (startByte > 0 && res.status === 200) {
          await discardPartial();
          startByte = 0;
          meta = undefined;
        } else if (startByte === 0 && res.status === 200) {
          // Fresh download from byte 0.
        } else {
          await res.body?.cancel().catch(() => {});
          const httpErr = Object.assign(new Error(`Failed to download ${label}: HTTP ${res.status}`), {
            httpStatus: res.status,
          });
          throw httpErr;
        }

        if (!res.body) {
          throw new Error(`Failed to download ${label}: response body is null`);
        }

        const contentLengthHeader = res.headers.get('content-length');
        if (contentLengthHeader !== null && expectedSize > 0) {
          const contentLength = Number(contentLengthHeader);
          if (Number.isFinite(contentLength) && startByte + contentLength > expectedSize) {
            await res.body.cancel().catch(() => {});
            throw new Error(`Download size exceeds manifest size for ${label}`);
          }
        }

        const responseEtag = res.headers.get('etag') ?? meta?.etag ?? undefined;
        const responseLastModified = res.headers.get('last-modified') ?? meta?.lastModified ?? undefined;
        const prefixTarget = Math.min(PREFIX_HASH_LIMIT, expectedSize > 0 ? expectedSize : PREFIX_HASH_LIMIT);
        const prefixHash = startByte === 0 ? createHash('sha256') : undefined;
        let prefixCollected = 0;

        let bytesDownloaded = startByte;
        let lastTime = Date.now();
        let bytesSinceLast = 0;

        const self = this;
        const meterAndThrottle = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            (async () => {
              resetStallTimer();
              if (attemptController.signal.aborted) {
                throw attemptController.signal.reason ?? new Error('Download cancelled');
              }
              bytesDownloaded += chunk.length;
              if (expectedSize > 0 && bytesDownloaded > expectedSize) {
                throw new Error(`Download exceeded expected size for ${label}`);
              }

              if (prefixHash && prefixCollected < prefixTarget) {
                const take = Math.min(chunk.length, prefixTarget - prefixCollected);
                prefixHash.update(chunk.subarray(0, take));
                prefixCollected += take;
              }

              if (self.options.throttle) {
                await self.options.throttle(chunk.length, attemptController.signal);
              }
              if (self.rateLimiter.getLimit() > 0) {
                await self.rateLimiter.consume(chunk.length, attemptController.signal);
              }

              bytesSinceLast += chunk.length;
              const now = Date.now();
              if (now - lastTime >= 250 || bytesDownloaded === expectedSize) {
                const elapsedSec = Math.max((now - lastTime) / 1000, 0.001);
                const speedMBps = bytesSinceLast / (1024 * 1024) / elapsedSec;
                const total = expectedSize || bytesDownloaded;
                self.update({
                  phase: 'downloading',
                  bytes: bytesDownloaded,
                  totalBytes: total,
                  speedMBps: Math.round(speedMBps * 10) / 10,
                  pausable: true,
                  cancellable: true,
                  message: progressFormatter(bytesDownloaded, total, speedMBps),
                });
                lastTime = now;
                bytesSinceLast = 0;
              }
            })()
              .then(() => callback(null, chunk))
              .catch(err => callback(err instanceof Error ? err : new Error(String(err))));
          },
        });

        const fileStream = fsSync.createWriteStream(partFile, { flags: startByte > 0 ? 'a' : 'w' });
        try {
          await pipeline(Readable.fromWeb(res.body as never), meterAndThrottle, fileStream, {
            signal: attemptController.signal,
          });
        } catch (err) {
          // Persist partial metadata so a future resume can validate prefix hash and ETag.
          if (fsSync.existsSync(partFile)) {
            const actualDiskSize = (await fs.stat(partFile).catch(() => ({ size: 0 }))).size;
            if (actualDiskSize > 0) {
              const pSize = Math.min(PREFIX_HASH_LIMIT, actualDiskSize);
              const pSha =
                startByte === 0 && prefixHash && prefixCollected === pSize
                  ? prefixHash.digest('hex')
                  : await hashFilePrefix(partFile, pSize).catch(() => '');
              if (pSha) {
                const partialMeta: PartialDownloadMeta = {
                  url,
                  expectedSha256,
                  expectedSize,
                  etag: responseEtag,
                  lastModified: responseLastModified,
                  prefixSize: pSize,
                  prefixSha256: pSha,
                  bytesWritten: actualDiskSize,
                };
                await atomicWriteFile(metaFile, JSON.stringify(partialMeta)).catch(() => {});
                meta = partialMeta;
                startByte = actualDiskSize;
              }
            }
          }
          throw err;
        }

        await fsyncExistingFile(partFile);

        if (expectedSize > 0) {
          const finalStat = await fs.stat(partFile);
          if (finalStat.size !== expectedSize) {
            await discardPartial();
            throw new Error(`Size mismatch for ${label}: expected ${expectedSize}, got ${finalStat.size}`);
          }
        }

        const downloadedHash = await this.computeHash(partFile);
        if (downloadedHash !== expectedSha256) {
          await discardPartial();
          throw new Error(`Hash mismatch: expected ${expectedSha256}, got ${downloadedHash}`);
        }

        if (fsSync.existsSync(targetArchive)) {
          await fs.unlink(targetArchive).catch(() => {});
        }
        await fs.rename(partFile, targetArchive);
        await fs.unlink(metaFile).catch(() => {});
        return;
      } catch (err) {
        if (signal?.aborted) {
          throw signal.reason ?? new Error('Download cancelled');
        }
        if (pausedThisAttempt || this.pauseGate.isPaused() || err instanceof DownloadPausedError) {
          // Live pause cleanly yields to pauseGate and resumes via Range/If-Range without burning retry budget
          continue;
        }
        const status = (err as { httpStatus?: number })?.httpStatus;
        const isTransient =
          stalledThisAttempt ||
          (typeof status === 'number' && [429, 500, 502, 503, 504].includes(status)) ||
          /ECONNRESET|ETIMEDOUT|fetch failed|terminated|stalled/i.test(
            err instanceof Error ? err.message : String(err)
          );
        if (isTransient && retriesUsed < maxRetries - 1) {
          retriesUsed++;
          await abortableDelay(Math.min(2000, 150 * 2 ** (retriesUsed - 1)), signal);
          continue;
        }
        throw err;
      } finally {
        if (stallTimer) clearTimeout(stallTimer);
        unsubPause();
        if (signal) signal.removeEventListener('abort', onOuterAbort);
      }
    }
  }

  private async verifyIntegrityFiles(
    gameDirectory: string,
    manifest: GraphicsManifest
  ): Promise<{ valid: boolean; mismatched: string[] }> {
    if (!manifest.integrityFiles) return { valid: true, mismatched: [] };

    // Source repair runs after any legacy base extraction. It verifies every
    // excluded asset and prevents old hashes from reintroducing the v106 meshes.
    const entries = Object.entries(manifest.integrityFiles)
      .filter(([p]) => !this.sourceRepairTargets.has(p.toLowerCase()));
    const results = await Promise.all(
      entries.map(async ([relPath, expected]) => {
        const safeRel = relativePath(relPath);
        const fullPath = path.join(gameDirectory, ...safeRel.split('/'));
        if (!contained(gameDirectory, fullPath)) return relPath;
        try {
          const st = await fs.lstat(fullPath);
          if (st.isSymbolicLink() || !st.isFile() || st.size !== expected.size) return relPath;
          const actualHash = await this.computeHash(fullPath);
          return actualHash === expected.sha256 ? null : relPath;
        } catch {
          return relPath;
        }
      })
    );
    const mismatched = results.filter((r): r is string => r !== null);
    return { valid: mismatched.length === 0, mismatched };
  }

  private async applyIntegrityPatch(
    gameDirectory: string,
    manifest: GraphicsManifest,
    signal?: AbortSignal
  ): Promise<void> {
    if (!manifest.integrityPatchUrl || !manifest.integrityPatchSha256) {
      throw new Error('Integrity patch URL is missing from manifest');
    }

    const cacheFolder = path.join(this.storageDir, 'r2-cache');
    await safeDirectory(cacheFolder);
    const safeVersion = manifest.version.replace(/[^A-Za-z0-9._-]/g, '_');
    const patchArchive = path.join(cacheFolder, `frostveil-integrity-patch-v${safeVersion}.zip`);

    let needsDownload = true;
    if (fsSync.existsSync(patchArchive)) {
      const hash = await this.computeHash(patchArchive).catch(() => '');
      if (hash === manifest.integrityPatchSha256) {
        needsDownload = false;
      }
    }

    const patchArchiveBytes = manifest.integrityPatchSize || 0;
    const patchExtractedBytes = Math.ceil(patchArchiveBytes * 1.5);
    await this.preflightDiskSpace(
      cacheFolder,
      gameDirectory,
      patchArchiveBytes,
      patchExtractedBytes,
      needsDownload,
      this.options.diskSafetyHeadroomBytes ?? 64 * 1024 * 1024
    );

    if (needsDownload) {
      this.update({
        phase: 'downloading',
        bytes: 0,
        totalBytes: patchArchiveBytes,
        message: `Downloading anti-cheat & world integrity patch v${manifest.version}...`,
      });

      const downloadSignal = signal ?? AbortSignal.timeout(900_000);
      await this.downloadVerifiedArchive({
        url: manifest.integrityPatchUrl,
        targetArchive: patchArchive,
        expectedSize: patchArchiveBytes,
        expectedSha256: manifest.integrityPatchSha256,
        label: 'integrity patch',
        signal: downloadSignal,
        progressFormatter: (bytesDownloaded, totalBytes) => {
          const pct = totalBytes > 0 ? Math.round((bytesDownloaded / totalBytes) * 100) : 0;
          return `Downloading integrity patch v${manifest.version} (${pct}%)...`;
        },
      });
    }

    this.update({
      phase: 'extracting',
      message: 'Restoring verified plugins, SKSE DLLs & anti-cheat INI configurations...',
    });
    await this.repairNestedEmbersFolders(gameDirectory);
    await this.extractToGame(patchArchive, gameDirectory, signal);
    // Remove verified patch ZIP from r2-cache after successful extraction so disk space is not doubled.
    await fs.unlink(patchArchive).catch(() => {});
  }

  private async repairNestedEmbersFolders(gameDirectory: string): Promise<void> {
    const copyRecursive = async (srcDir: string, destDir: string): Promise<void> => {
      if (!fsSync.existsSync(srcDir)) return;
      const entries = await fs.readdir(srcDir, { withFileTypes: true });
      for (const entry of entries) {
        const s = path.join(srcDir, entry.name);
        const d = path.join(destDir, entry.name);
        if (entry.isDirectory()) {
          await fs.mkdir(d, { recursive: true });
          await copyRecursive(s, d);
        } else if (entry.isFile()) {
          await fs.mkdir(path.dirname(d), { recursive: true });
          await fs.copyFile(s, d);
        }
      }
    };

    const texRoot = path.join(gameDirectory, 'Data', 'textures');
    for (const v of ['hd', 'common', 'embers', 'new', 'cs']) {
      await copyRecursive(path.join(texRoot, v, 'textures'), texRoot).catch(() => {});
    }
    // Retain source folders and existing normal textures. Flattening must never
    // delete another mod's files, even when a copy fails.
  }

  /**
   * AAA Mandatory Pre-Play Enforcement:
   * 1. Requires the Graphics & World Pack to be installed (auto-downloads if missing).
   * 2. Preserves existing enabled plugins omitted from the manifest.
   * 3. Verifies SHA-256 hashes of all 27 plugins, SKSE DLLs, and hardened INI/TOML configs.
   *    Source-managed assets are verified separately after the legacy patch.
   * 4. Enforces the exact Master-First topological load order in both plugins.txt and loadorder.txt.
   */
  async verifyAndEnforceForPlay(gameDirectory: string, orderDirectory: string, externalSignal?: AbortSignal): Promise<GraphicsPackState> {
    if (!gameDirectory) throw new Error('Game directory is required');

    if (!this.hasBaseAssets(gameDirectory)) {
      return this.downloadAndInstall(gameDirectory, orderDirectory);
    }

    if (this.controller) throw new Error('A download is already in progress');
    const controller = new AbortController();
    this.controller = controller;
    const onExternalAbort = () => controller.abort(externalSignal?.reason ?? new Error('Cancelled'));
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort(externalSignal.reason);
      else externalSignal.addEventListener('abort', onExternalAbort, {once: true});
    }

    try {
      controller.signal.throwIfAborted();
      this.update({
        phase: 'checking',
        message: 'Verifying anti-cheat SHA-256 hashes for 27 world plugins & configs...',
      });

      const manifest = await this.fetchManifest(controller.signal, true);
      controller.signal.throwIfAborted();
      const check = await this.verifyIntegrityFiles(gameDirectory, manifest);

      if (!check.valid) {
        await this.applyIntegrityPatch(gameDirectory, manifest, controller.signal);
        controller.signal.throwIfAborted();
        const recheck = await this.verifyIntegrityFiles(gameDirectory, manifest);
        if (!recheck.valid) {
          throw new Error(`Anti-cheat integrity verification failed for: ${recheck.mismatched.slice(0, 5).join(', ')}`);
        }
      }

      this.committing = true;
      try {
        this.update({ pausable: false, cancellable: false });
        await this.activatePlugins(manifest, orderDirectory);
        await this.enforceSkyrimPrefs();
      } finally {
        this.committing = false;
      }

      this.update({
        phase: 'complete',
        installed: true,
        pausable: false,
        cancellable: false,
        version: manifest.version,
        availableVersion: manifest.version,
        message: `✓ Graphics & Anti-Cheat Integrity v${manifest.version} verified (100% match)`,
      });

      return this.snapshot();
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      if (this.controller === controller) this.controller = undefined;
    }
  }

  async downloadAndInstall(gameDirectory: string, orderDirectory: string): Promise<GraphicsPackState> {
    if (this.controller) throw new Error('A download is already in progress');
    if (!gameDirectory) throw new Error('Game directory is required');

    const controller = new AbortController();
    this.controller = controller;

    try {
      this.update({ phase: 'checking', message: 'Checking manifest from Cloudflare R2...' });
      const manifest = await this.fetchManifest(controller.signal, true);

      // Fast path: if the 6.77 GB base assets are already present on disk, only apply the integrity patch!
      if (this.hasBaseAssets(gameDirectory) && manifest.integrityPatchUrl) {
        await this.applyIntegrityPatch(gameDirectory, manifest, controller.signal);
        const check = await this.verifyIntegrityFiles(gameDirectory, manifest);
        if (!check.valid) {
          throw new Error(`Integrity verification failed after patch: ${check.mismatched.slice(0, 5).join(', ')}`);
        }
        this.committing = true;
        try {
          this.update({ pausable: false, cancellable: false });
          await this.activatePlugins(manifest, orderDirectory);
          await this.enforceSkyrimPrefs();
        } finally {
          this.committing = false;
        }
        this.update({
          phase: 'complete',
          installed: true,
          pausable: false,
          cancellable: false,
          version: manifest.version,
          availableVersion: manifest.version,
          message: `✓ Graphics & Anti-Cheat Pack v${manifest.version} verified & active!`,
        });
        return this.snapshot();
      }

      const cacheFolder = path.join(this.storageDir, 'r2-cache');
      await safeDirectory(cacheFolder);
      const targetArchive = path.join(cacheFolder, relativePath(manifest.packageName));

      // Check if already downloaded and verified
      let needsDownload = true;
      if (fsSync.existsSync(targetArchive)) {
        const stat = await fs.stat(targetArchive);
        if (stat.size === manifest.size) {
          this.update({ message: 'Verifying cached package hash...' });
          const hash = await this.computeHash(targetArchive);
          if (hash === manifest.sha256) {
            needsDownload = false;
          }
        }
      }

      const estimatedExtracted = manifest.extractedSize ?? Math.ceil(manifest.size * 1.35);
      await this.preflightDiskSpace(
        cacheFolder,
        gameDirectory,
        manifest.size,
        estimatedExtracted,
        needsDownload
      );

      if (needsDownload) {
        this.update({
          phase: 'downloading',
          totalBytes: manifest.size,
          bytes: 0,
          message: 'Downloading mandatory graphics pack from Cloudflare R2...',
        });

        await this.downloadVerifiedArchive({
          url: manifest.downloadUrl,
          targetArchive,
          expectedSize: manifest.size,
          expectedSha256: manifest.sha256,
          label: 'graphics package',
          signal: controller.signal,
          progressFormatter: (bytesDownloaded, totalBytes, speedMBps) =>
            `Downloading: ${(bytesDownloaded / (1024 * 1024)).toFixed(0)} MB / ${(totalBytes / (1024 * 1024)).toFixed(0)} MB (${speedMBps.toFixed(1)} MB/s)`,
        });
      }

      // Extract base archive into isolated staging, verify entries, then atomically commit to Skyrim directory
      this.update({ phase: 'extracting', pausable: false, cancellable: true, message: 'Extracting graphics pack to Skyrim SE...' });
      await this.extractToGame(targetArchive, gameDirectory, controller.signal);

      // Apply anti-cheat integrity patch
      if (manifest.integrityPatchUrl) {
        await this.applyIntegrityPatch(gameDirectory, manifest, controller.signal);
      }

      // Verify all integrity files
      const check = await this.verifyIntegrityFiles(gameDirectory, manifest);
      if (!check.valid) {
        throw new Error(`Integrity verification failed: ${check.mismatched.slice(0, 5).join(', ')}`);
      }

      // Atomic activation phase: non-cancellable to prevent partial plugins.txt / INI state
      this.committing = true;
      try {
        this.update({ pausable: false, cancellable: false, message: 'Locking canonical Master-First load order in plugins.txt...' });
        await this.activatePlugins(manifest, orderDirectory);
        await this.enforceSkyrimPrefs();
      } finally {
        this.committing = false;
      }

      // Auto-clean extracted base ZIP archive from r2-cache after full SHA-256 verification succeeds.
      await fs.unlink(targetArchive).catch(() => {});

      this.update({
        phase: 'complete',
        installed: true,
        pausable: false,
        cancellable: false,
        version: manifest.version,
        availableVersion: manifest.version,
        message: `✓ Graphics & Anti-Cheat Pack v${manifest.version} installed & locked! Ready to play.`,
      });

      return this.snapshot();
    } catch (err: any) {
      const isCancelled = controller.signal.aborted || /cancel|abort/i.test(err?.message ?? '');
      this.update({
        phase: isCancelled ? 'cancelled' : 'error',
        pausable: false,
        cancellable: false,
        message: isCancelled ? 'Download cancelled' : `Error: ${err?.message ?? String(err)}`,
        error: err?.message ?? String(err),
      });
      throw err;
    } finally {
      this.committing = false;
      this.pauseGate.resume();
      this.controller = undefined;
    }
  }

  cancel(): boolean {
    if (this.committing) {
      // Protect atomic commit phase from unsafe mid-write cancellation
      return false;
    }
    this.pauseGate.resume();
    this.controller?.abort(new Error('Download cancelled'));
    return true;
  }

  private async computeHash(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = createHash('sha256');
      const stream = fsSync.createReadStream(filePath);
      stream.on('data', d => hash.update(d));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
  }

  private async commitStagedFile(stagedFile: string, destFile: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    checkExistingAncestors(destFile);
    await safeDirectory(path.dirname(destFile));
    try {
      const existing = await fs.lstat(destFile);
      if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1) {
        throw new Error(`Refusing to overwrite unsafe game file: ${destFile}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    await fsyncExistingFile(stagedFile);
    try {
      await fs.rename(stagedFile, destFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
      const tmpDest = path.join(path.dirname(destFile), `.${path.basename(destFile)}.frostveil-${randomUUID()}`);
      try {
        await pipeline(
          fsSync.createReadStream(stagedFile),
          fsSync.createWriteStream(tmpDest, { flags: 'wx' }),
          { signal }
        );
        await fsyncExistingFile(tmpDest);
        checkExistingAncestors(destFile);
        await fs.rename(tmpDest, destFile);
      } catch (copyErr) {
        await fs.unlink(tmpDest).catch(() => {});
        throw copyErr;
      }
    }
  }

  private async extractToGame(archivePath: string, gameDirectory: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await safeDirectory(gameDirectory);

    const maxExpandedBytes = this.options.maxExpandedBytes ?? DEFAULT_MAX_EXPANDED_BYTES;
    const maxExpansionRatio = this.options.maxExpansionRatio ?? DEFAULT_MAX_EXPANSION_RATIO;
    const archiveStat = await fs.stat(archivePath);

    // Pre-extraction audit: reject zip-slip, absolute paths, symlinks, case collisions, and expansion bombs.
    await inspectArchiveEntries(archivePath, {
      maxExpandedBytes,
      maxExpansionRatio,
      signal,
    });

    const stagingRoot = path.join(this.storageDir, 'r2-staging');
    await safeDirectory(stagingRoot);
    const stagingDir = path.join(stagingRoot, randomUUID());
    await safeDirectory(stagingDir);

    try {
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const child = cp.spawn(getSystemTarPath(), ['-xf', archivePath, '-C', stagingDir], {
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        const onAbort = () => {
          child.kill();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        child.stderr?.on('data', chunk => {
          stderr = (stderr + String(chunk)).slice(-2000);
        });
        child.on('error', err => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        });
        child.on('close', code => {
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted) {
            reject(new Error('Extraction cancelled'));
          } else if (code === 0) {
            resolve();
          } else {
            reject(new Error(`Extraction failed with exit code ${code}${stderr ? `: ${stderr}` : ''}`));
          }
        });
      });

      signal?.throwIfAborted();
      await noLinks(stagingDir);

      // Post-extraction audit inside isolated staging before touching the live game directory.
      const stagedFiles: Array<{ rel: string; full: string }> = [];
      const seenLower = new Set<string>();
      let actualExpandedBytes = 0;

      const walk = async (dir: string, relPrefix: string): Promise<void> => {
        signal?.throwIfAborted();
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (!contained(stagingDir, full)) {
            throw new Error(`Staged entry escapes staging root: ${entry.name}`);
          }
          const st = await fs.lstat(full);
          if (st.isSymbolicLink()) {
            throw new Error(`Extracted archive contains forbidden symlink: ${entry.name}`);
          }
          const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          const checkedRel = relativePath(rel);
          if (st.isDirectory()) {
            await walk(full, checkedRel);
          } else if (st.isFile()) {
            if (st.nlink !== 1) {
              throw new Error(`Extracted archive contains forbidden hardlink: ${checkedRel}`);
            }
            const lower = checkedRel.toLowerCase();
            if (seenLower.has(lower)) {
              throw new Error(`Extracted archive case-insensitive collision: ${checkedRel}`);
            }
            seenLower.add(lower);
            actualExpandedBytes += st.size;
            checkExpansionLimits(actualExpandedBytes, archiveStat.size, maxExpandedBytes, maxExpansionRatio);
            stagedFiles.push({ rel: checkedRel, full });
          } else {
            throw new Error(`Extracted archive contains unsupported file type: ${checkedRel}`);
          }
        }
      };

      await walk(stagingDir, '');

      // Atomic commit from verified staging to game directory (non-cancellable).
      const prevCommitting = this.committing;
      this.committing = true;
      this.update({ pausable: false, cancellable: false });
      try {
        for (const file of stagedFiles) {
          const dest = path.resolve(gameDirectory, ...file.rel.split('/'));
          if (!contained(gameDirectory, dest)) {
            throw new Error(`Target path escapes game directory: ${file.rel}`);
          }
          await this.commitStagedFile(file.full, dest);
        }
      } finally {
        this.committing = prevCommitting;
      }
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async activatePlugins(manifest: GraphicsManifest, orderDirectory: string): Promise<void> {
    await safeDirectory(orderDirectory);
    const pluginsFile = path.join(orderDirectory, 'plugins.txt');
    const loadorderFile = path.join(orderDirectory, 'loadorder.txt');

    let existingText = '';
    try {
      existingText = await fs.readFile(pluginsFile, 'utf8');
    } catch {
      existingText = '';
    }

    const bom = existingText.startsWith('\uFEFF') ? '\uFEFF' : '';
    const masterList = manifest.masterPlugins ?? DEFAULT_MASTER_PLUGINS;
    const masterSet = new Set(masterList.map(p => p.toLowerCase()));
    const nonMasterList = manifest.activePlugins.filter(p => !masterSet.has(p.toLowerCase()));

    // Canonical Master-First order:
    // 1. All 8 ESM-flagged masters in topological order
    // 2. FrostveilCourierNavigation.esp (server-required full plugin immediately after masters)
    // 3. All 19 non-master Graphics & World plugins in topological order
    // 4. SkyUI_SE.esp (client-only required UI plugin)
    const canonicalOrder = [
      ...masterList,
      'FrostveilCourierNavigation.esp',
      ...nonMasterList,
      'SkyUI_SE.esp',
    ];

    // Retain enabled mods absent from the remote canonical list. A manifest is
    // not permission to disable the player's unrelated installed plugins.
    const canonicalNames = new Set(canonicalOrder.map(p => p.toLowerCase()));
    const retained = existingText.replace(/^\uFEFF/, '').split(/\r?\n/)
      .map(line => line.trim()).filter(line => line.startsWith('*'))
      .map(line => line.slice(1).trim())
      .filter(name => !canonicalNames.has(name.toLowerCase()));
    for (const name of retained) {
      if (!canonicalNames.has(name.toLowerCase())) {
        canonicalOrder.push(name);
        canonicalNames.add(name.toLowerCase());
      }
    }
    const pluginsLines = [
      '# This file is used by Skyrim to keep track of your downloaded content.',
      '# Please do not modify this file.',
      ...canonicalOrder.map(p => `*${p}`),
    ];
    const loadorderLines = [
      'Skyrim.esm',
      'Update.esm',
      'Dawnguard.esm',
      'HearthFires.esm',
      'Dragonborn.esm',
      'ccBGSSSE001-Fish.esm',
      'ccQDRSSE001-SurvivalMode.esl',
      'ccBGSSSE037-Curios.esl',
      'ccBGSSSE025-AdvDSGS.esm',
      '_ResourcePack.esl',
      ...canonicalOrder,
    ];

    const nextPluginsText = bom + pluginsLines.join('\r\n') + '\r\n';
    if (existingText !== nextPluginsText) {
      await atomicWriteFile(pluginsFile, nextPluginsText);
    }

    let existingLoadorder = '';
    try {
      existingLoadorder = await fs.readFile(loadorderFile, 'utf8');
    } catch {
      existingLoadorder = '';
    }
    const nextLoadorderText = loadorderLines.join('\r\n') + '\r\n';
    if (existingLoadorder !== nextLoadorderText) {
      await atomicWriteFile(loadorderFile, nextLoadorderText);
    }
  }

  /**
   * Reflects live Per-File CAS inspection status inside GraphicsPackState without fetching
   * the superseded legacy monolithic graphics manifest.
   */
  markCasStatus(info: {
    installed: boolean;
    version?: string;
    availableVersion?: string;
    filesToStage?: number;
    bytesToDownload?: number;
  }): void {
    const version = info.version ?? info.availableVersion;
    const filesToStage = info.filesToStage ?? 0;
    const bytesToDownload = info.bytesToDownload ?? 0;
    this.update({
      phase: info.installed ? 'complete' : 'idle',
      installed: info.installed,
      version: info.installed ? version : undefined,
      availableVersion: info.availableVersion ?? version,
      bytes: 0,
      totalBytes: bytesToDownload,
      speedMBps: 0,
      pausable: false,
      cancellable: false,
      error: undefined,
      message: info.installed
        ? `✓ Frostveil Per-File CAS v${version ?? 'active'} verified (0 files pending)`
        : `Frostveil Per-File CAS v${version ?? 'available'} ready (${filesToStage} files, ${(bytesToDownload / 1048576).toFixed(1)} MiB)`,
    });
  }

  /**
   * Applies canonical Frostveil plugin load order (only for plugins present in Data/)
   * and SkyrimPrefs.ini safety settings after Per-File CAS installation/update.
   */
  async applyCasPostInstallConfig(gameDirectory: string, orderDirectory: string): Promise<void> {
    await noLinks(gameDirectory);
    const dataDir = path.join(gameDirectory, 'Data');
    await noLinks(dataDir).catch(() => {});
    const presentMasters = DEFAULT_MASTER_PLUGINS.filter(plugin => fsSync.existsSync(path.join(dataDir, plugin)));
    const presentActive = DEFAULT_ACTIVE_PLUGINS.filter(plugin => fsSync.existsSync(path.join(dataDir, plugin)));
    if (presentActive.length > 0 || presentMasters.length > 0) {
      await this.activatePlugins(
        {
          version: 'cas',
          generatedAt: new Date().toISOString(),
          packageName: 'cas',
          downloadUrl: '',
          size: 0,
          sha256: '',
          activePlugins: presentActive,
          masterPlugins: presentMasters,
        },
        orderDirectory
      );
    }
    await this.enforceSkyrimPrefs();
  }

  private async enforceSkyrimPrefs(): Promise<void> {
    try {
      const documentsDir = this.options.documentsDir ?? path.join(os.homedir(), 'Documents');
      const prefsPath = path.join(documentsDir, 'My Games', 'Skyrim Special Edition', 'SkyrimPrefs.ini');
      if (fsSync.existsSync(prefsPath)) {
        let content = await fs.readFile(prefsPath, 'utf8');
        let changed = false;

        // Ensure 3D skinned tree limit is at least 300 for dense Ulvenwald forests
        if (/uiMaxSkinnedTreesToRender=\d+/i.test(content)) {
          const match = content.match(/uiMaxSkinnedTreesToRender=(\d+)/i);
          if (match && parseInt(match[1]!, 10) < 300) {
            content = content.replace(/uiMaxSkinnedTreesToRender=\d+/i, 'uiMaxSkinnedTreesToRender=300');
            changed = true;
          }
        } else if (content.includes('[Trees]')) {
          content = content.replace('[Trees]', '[Trees]\r\nuiMaxSkinnedTreesToRender=300');
          changed = true;
        }

        // Disable vanilla buggy SAO on alpha grass/flowers
        if (content.includes('bSAOEnable=1')) {
          content = content.replace(/bSAOEnable=1/g, 'bSAOEnable=0');
          changed = true;
        }

        // Enable land shadows
        if (content.includes('bDrawLandShadows=0')) {
          content = content.replace(/bDrawLandShadows=0/g, 'bDrawLandShadows=1');
          changed = true;
        }

        if (changed) {
          await atomicWriteFile(prefsPath, content);
        }
      }
    } catch {
      /* ignore if Documents folder is unavailable */
    }
  }
}
