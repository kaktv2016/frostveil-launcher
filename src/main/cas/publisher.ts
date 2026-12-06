import { createHash, randomUUID, type KeyObject } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { contained, noLinks, safeDirectory } from '../files';
import {
  assertCasRightsClearance,
  hashCasPayload,
  isRestrictedCoreGamePath,
  signCasManifest,
} from './manifest';
import {
  CAS_MAX_FILE_SIZE,
  defaultBlobRelativePath,
  type CasChannel,
  type CasDeletePolicy,
  type CasEncoding,
  type CasLatestPointer,
  type CasManifestFile,
  type CasManifestPayload,
  type SignedCasManifestEnvelope,
} from './types';

export { assertCasRightsClearance, isRestrictedCoreGamePath };

export interface CasInventoryItem {
  relativePath: string;
  absolutePath: string;
  size: number;
  sha256: string;
  deletePolicy: CasDeletePolicy;
}

export interface CasInventoryReport {
  sourceDir: string;
  files: CasInventoryItem[];
  totalFiles: number;
  uniqueBlobs: number;
  deduplicatedFiles: number;
  totalUncompressedBytes: number;
  uniqueUncompressedBytes: number;
  deduplicatedBytes: number;
}

export interface PublishCasReleaseOptions {
  sourceDir: string;
  outputDir: string;
  releaseId: string;
  version: string;
  channel: CasChannel;
  sequence: number;
  keyId: string;
  privateKey?: string | KeyObject;
  minimumLauncherVersion: string;
  createdAt?: string;
  expiresAt?: string;
  expiresInDays?: number;
  activateAfter?: string;
  eligible?: boolean;
  removedPaths?: readonly string[];
  encoding?: CasEncoding;
  defaultDeletePolicy?: CasDeletePolicy;
  deletePolicyByPath?: Readonly<Record<string, CasDeletePolicy>>;
  dryRun?: boolean;
  maxFileSize?: number;
  /** Optional explicit pointer filename (defaults to `latest.json`). */
  pointerFileName?: string;
}

export interface PublishCasReleaseResult {
  dryRun: boolean;
  inventory: CasInventoryReport;
  manifestPayload: CasManifestPayload;
  envelope?: SignedCasManifestEnvelope;
  manifestPath?: string;
  pointerPath?: string;
  pointer?: CasLatestPointer;
  blobsWritten: number;
  blobsReused: number;
  totalTransportBytes: number;
  verifiedBlobs: number;
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function durableWriteBytes(filePath: string, bytes: Buffer): Promise<void> {
  await safeDirectory(path.dirname(filePath));
  await noLinks(path.dirname(filePath));
  const temp = path.join(path.dirname(filePath), `.cas-pub-${randomUUID()}.tmp`);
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
 * Deterministic inventory walk over `sourceDir`.
 * Rejects restricted Steam/Bethesda core files, symlinks, non-regular files,
 * path traversal, and case-insensitive path collisions.
 */
export async function inventoryCasSource(
  sourceDir: string,
  options: {
    defaultDeletePolicy?: CasDeletePolicy;
    deletePolicyByPath?: Readonly<Record<string, CasDeletePolicy>>;
    maxFileSize?: number;
  } = {},
): Promise<CasInventoryReport> {
  const root = path.resolve(sourceDir);
  await noLinks(root);
  const rootStat = await fs.lstat(root);
  if (!rootStat.isDirectory()) {
    throw new Error(`CAS publish source is not a directory: ${root}`);
  }

  const maxFileSize = options.maxFileSize ?? CAS_MAX_FILE_SIZE;
  const defaultDeletePolicy = options.defaultDeletePolicy ?? 'owned-only';
  const files: CasInventoryItem[] = [];
  const seenLower = new Map<string, string>();

  const walk = async (dirAbs: string, relPrefix: string): Promise<void> => {
    const entries = await fs.readdir(dirAbs, { withFileTypes: true });
    // Sort deterministically by raw entry name (lexicographic code-unit order)
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const childAbs = path.join(dirAbs, entry.name);
      if (!contained(root, childAbs)) {
        throw new Error(`Source entry escapes root directory: ${entry.name}`);
      }
      const stat = await fs.lstat(childAbs);
      if (stat.isSymbolicLink()) {
        throw new Error(`Symlink rejected during CAS publisher inventory: ${childAbs}`);
      }
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (stat.isDirectory()) {
        const lowerDir = rel.toLowerCase();
        const existing = seenLower.get(lowerDir);
        if (existing && existing !== rel) {
          throw new Error(`Case-insensitive directory collision: "${existing}" vs "${rel}"`);
        }
        seenLower.set(lowerDir, rel);
        await walk(childAbs, rel);
        continue;
      }

      if (!stat.isFile()) {
        throw new Error(`Unsupported non-regular filesystem entry in CAS source: ${rel}`);
      }
      if (stat.size > maxFileSize) {
        throw new Error(`Source file exceeds max CAS file size (${maxFileSize}): ${rel}`);
      }

      const checkedRel = assertCasRightsClearance(rel);
      const lower = checkedRel.toLowerCase();
      const collision = seenLower.get(lower);
      if (collision) {
        throw new Error(`Case-insensitive path collision in CAS source: "${collision}" vs "${checkedRel}"`);
      }
      seenLower.set(lower, checkedRel);

      const bytes = await fs.readFile(childAbs);
      if (bytes.length !== stat.size) {
        throw new Error(`Source file size changed while reading: ${checkedRel}`);
      }
      const sha256 = sha256Buffer(bytes);
      const deletePolicy = options.deletePolicyByPath?.[checkedRel] ?? defaultDeletePolicy;

      files.push({
        relativePath: checkedRel,
        absolutePath: childAbs,
        size: bytes.length,
        sha256,
        deletePolicy,
      });
    }
  };

  await walk(root, '');
  files.sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );

  const uniqueHashes = new Map<string, number>();
  let totalUncompressedBytes = 0;
  for (const f of files) {
    totalUncompressedBytes += f.size;
    if (!uniqueHashes.has(f.sha256)) {
      uniqueHashes.set(f.sha256, f.size);
    }
  }
  let uniqueUncompressedBytes = 0;
  for (const size of uniqueHashes.values()) {
    uniqueUncompressedBytes += size;
  }

  return {
    sourceDir: root,
    files,
    totalFiles: files.length,
    uniqueBlobs: uniqueHashes.size,
    deduplicatedFiles: files.length - uniqueHashes.size,
    totalUncompressedBytes,
    uniqueUncompressedBytes,
    deduplicatedBytes: totalUncompressedBytes - uniqueUncompressedBytes,
  };
}

async function verifyPublishedBlobOnDisk(
  outputDir: string,
  file: CasManifestFile,
): Promise<void> {
  const blobRel = file.blobPath ?? defaultBlobRelativePath(file.sha256, file.encoding);
  const blobAbs = path.join(outputDir, ...blobRel.split('/'));
  if (!contained(outputDir, blobAbs)) {
    throw new Error(`Blob path escapes output directory: ${blobRel}`);
  }
  await noLinks(blobAbs);
  const stat = await fs.lstat(blobAbs);
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new Error(`Published blob is not a regular file: ${blobRel}`);
  }
  const rawBytes = await fs.readFile(blobAbs);
  if (rawBytes.length !== file.transportSize) {
    throw new Error(
      `Published blob transport size mismatch for ${blobRel}: expected ${file.transportSize}, got ${rawBytes.length}`,
    );
  }
  const actualTransportSha = sha256Buffer(rawBytes);
  if (actualTransportSha !== file.transportSha256) {
    throw new Error(
      `Published blob transport SHA-256 mismatch for ${blobRel}: expected ${file.transportSha256}, got ${actualTransportSha}`,
    );
  }
  const uncompressed = file.encoding === 'zstd' ? zstdDecompressSync(rawBytes) : rawBytes;
  if (uncompressed.length !== file.size) {
    throw new Error(
      `Published blob decompressed size mismatch for ${blobRel}: expected ${file.size}, got ${uncompressed.length}`,
    );
  }
  const actualUncompressedSha = sha256Buffer(uncompressed);
  if (actualUncompressedSha !== file.sha256) {
    throw new Error(
      `Published blob decompressed SHA-256 mismatch for ${blobRel}: expected ${file.sha256}, got ${actualUncompressedSha}`,
    );
  }
}

/**
 * Publishes a CAS release into `outputDir`:
 * 1. Deterministic inventory + rights-clearance + symlink/collision checks.
 * 2. Deduplicates blobs across paths and across prior releases in `outputDir/blobs/`.
 * 3. Compresses with native Node zstd (`blobs/<sha256>.zst`) or identity.
 * 4. Signs canonical JSON manifest with Ed25519.
 * 5. Verifies EVERY referenced blob exists & decompresses to exact SHA-256 BEFORE writing `latest.json`.
 */
export async function publishCasRelease(
  options: PublishCasReleaseOptions,
): Promise<PublishCasReleaseResult> {
  const encoding: CasEncoding = options.encoding ?? 'zstd';
  const dryRun = options.dryRun === true;
  const outputDir = path.resolve(options.outputDir);

  const inventory = await inventoryCasSource(options.sourceDir, {
    defaultDeletePolicy: options.defaultDeletePolicy,
    deletePolicyByPath: options.deletePolicyByPath,
    maxFileSize: options.maxFileSize,
  });

  // Validate removedPaths against rights clearance and collisions with active files
  const activeLower = new Set(inventory.files.map((f) => f.relativePath.toLowerCase()));
  const removedPaths: string[] = [];
  const removedLower = new Set<string>();
  for (const rawRem of options.removedPaths ?? []) {
    const safeRem = assertCasRightsClearance(rawRem);
    const lower = safeRem.toLowerCase();
    if (activeLower.has(lower)) {
      throw new Error(`removedPath collides with active file in manifest: "${safeRem}"`);
    }
    if (removedLower.has(lower)) {
      throw new Error(`Duplicate case-insensitive removedPath: "${safeRem}"`);
    }
    removedLower.add(lower);
    removedPaths.push(safeRem);
  }
  removedPaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const createdAt = options.createdAt ?? new Date().toISOString();
  const expiresAt =
    options.expiresAt ??
    new Date(Date.parse(createdAt) + (options.expiresInDays ?? 30) * 86_400_000).toISOString();

  // Deduplicated blob cache in memory during publish
  const blobMetaByHash = new Map<
    string,
    { transportSha256: string; transportSize: number; blobPath: string }
  >();
  let blobsWritten = 0;
  let blobsReused = 0;
  let totalTransportBytes = 0;

  if (!dryRun) {
    await safeDirectory(path.join(outputDir, 'blobs'));
    await safeDirectory(path.join(outputDir, 'manifests'));
  }

  const manifestFiles: CasManifestFile[] = [];

  for (const item of inventory.files) {
    let blobMeta = blobMetaByHash.get(item.sha256);
    if (!blobMeta) {
      const blobRel = defaultBlobRelativePath(item.sha256, encoding);
      const blobAbs = path.join(outputDir, ...blobRel.split('/'));

      let reusedFromRepo = false;
      if (!dryRun) {
        try {
          await noLinks(blobAbs);
          const existingStat = await fs.lstat(blobAbs);
          if (existingStat.isFile() && existingStat.nlink === 1) {
            const existingRaw = await fs.readFile(blobAbs);
            const decompressed =
              encoding === 'zstd' ? zstdDecompressSync(existingRaw) : existingRaw;
            if (decompressed.length === item.size && sha256Buffer(decompressed) === item.sha256) {
              blobMeta = {
                transportSha256: sha256Buffer(existingRaw),
                transportSize: existingRaw.length,
                blobPath: blobRel,
              };
              blobsReused += 1;
              reusedFromRepo = true;
            }
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            // Corrupt or unreadable existing blob will be overwritten cleanly
          }
        }
      }

      if (!reusedFromRepo) {
        const uncompressed = await fs.readFile(item.absolutePath);
        if (uncompressed.length !== item.size || sha256Buffer(uncompressed) !== item.sha256) {
          throw new Error(`Source file changed during publish: ${item.relativePath}`);
        }
        const transportBytes = encoding === 'zstd' ? zstdCompressSync(uncompressed) : uncompressed;
        const transportSha256 = sha256Buffer(transportBytes);

        if (!dryRun) {
          await durableWriteBytes(blobAbs, transportBytes);
          blobsWritten += 1;
        }
        blobMeta = {
          transportSha256,
          transportSize: transportBytes.length,
          blobPath: blobRel,
        };
      }

      const resolvedMeta = blobMeta!;
      blobMetaByHash.set(item.sha256, resolvedMeta);
      totalTransportBytes += resolvedMeta.transportSize;
      blobMeta = resolvedMeta;
    }

    manifestFiles.push({
      path: item.relativePath,
      sha256: item.sha256,
      size: item.size,
      encoding,
      transportSha256: blobMeta.transportSha256,
      transportSize: blobMeta.transportSize,
      ownership: 'frostveil-managed',
      deletePolicy: item.deletePolicy,
      blobPath: blobMeta.blobPath,
    });
  }

  const manifestPayload: CasManifestPayload = {
    schemaVersion: 1,
    releaseId: options.releaseId,
    version: options.version,
    channel: options.channel,
    sequence: options.sequence,
    createdAt,
    expiresAt,
    minimumLauncherVersion: options.minimumLauncherVersion,
    ...(options.activateAfter !== undefined ? { activateAfter: options.activateAfter } : {}),
    ...(options.eligible !== undefined ? { eligible: options.eligible } : {}),
    files: manifestFiles,
    removedPaths,
  };

  if (dryRun) {
    return {
      dryRun: true,
      inventory,
      manifestPayload,
      blobsWritten: 0,
      blobsReused: 0,
      totalTransportBytes,
      verifiedBlobs: 0,
    };
  }

  if (!options.privateKey) {
    throw new Error('Ed25519 privateKey is required for non-dryRun CAS release publication');
  }

  const envelope = signCasManifest(manifestPayload, options.keyId, options.privateKey);
  const manifestSha256 = hashCasPayload(envelope.payload);
  const manifestRel = `manifests/${options.releaseId}.manifest.json`;
  const manifestAbs = path.join(outputDir, ...manifestRel.split('/'));
  await durableWriteBytes(manifestAbs, Buffer.from(JSON.stringify(envelope, null, 2), 'utf8'));

  // Verify EVERY unique referenced blob exists on disk and decompresses to exact SHA-256 BEFORE writing latest.json!
  const verifiedHashes = new Set<string>();
  for (const file of envelope.payload.files) {
    if (verifiedHashes.has(file.sha256)) continue;
    await verifyPublishedBlobOnDisk(outputDir, file);
    verifiedHashes.add(file.sha256);
  }

  const pointer: CasLatestPointer = {
    schemaVersion: 1,
    channel: envelope.payload.channel,
    releaseId: envelope.payload.releaseId,
    version: envelope.payload.version,
    sequence: envelope.payload.sequence,
    manifestPath: manifestRel,
    manifestSha256,
    publishedAt: new Date().toISOString(),
  };

  const pointerName = options.pointerFileName ?? 'latest.json';
  const pointerAbs = path.join(outputDir, pointerName);
  await durableWriteBytes(pointerAbs, Buffer.from(JSON.stringify(pointer, null, 2), 'utf8'));

  return {
    dryRun: false,
    inventory,
    manifestPayload: envelope.payload,
    envelope,
    manifestPath: manifestAbs,
    pointerPath: pointerAbs,
    pointer,
    blobsWritten,
    blobsReused,
    totalTransportBytes,
    verifiedBlobs: verifiedHashes.size,
  };
}
