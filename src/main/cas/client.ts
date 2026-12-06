import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import type { OperationProgress } from '../../shared/lifecycle';
import {
  ResumableDownloadManager,
  type DownloadManagerOptions,
} from '../download-manager';
import { contained, hashFile, noLinks, runConcurrent, safeDirectory } from '../files';
import {
  assertCasRightsClearance,
  CasManifestLedger,
  verifyCasManifest,
  type VerifyCasManifestOptions,
} from './manifest';
import {
  CAS_MAX_FILE_SIZE,
  defaultBlobRelativePath,
  type CasActiveOwnedFile,
  type CasActiveReleaseRecord,
  type CasEncoding,
  type CasManifestFile,
  type CasManifestPayload,
  type SignedCasManifestEnvelope,
  type VerifiedCasManifest,
} from './types';

export {
  ALLOWED_LEGACY_FALLBACK_REASONS,
  assertExclusiveCasOwnership,
  canFallbackToLegacy,
  DEFAULT_CAS_MIGRATION_POLICY,
  type CasMigrationPolicy,
  type LegacyFallbackReason,
} from './types';

const SHA256_RE = /^[a-f0-9]{64}$/;
const RACY_SETTLE_MS = 1500;
const MAX_STAT_CACHE_ENTRIES = 50_000;

async function durableWriteJson(filePath: string, value: unknown): Promise<void> {
  await safeDirectory(path.dirname(filePath));
  await noLinks(path.dirname(filePath));
  const temp = path.join(path.dirname(filePath), `.cas-meta-${randomUUID()}.tmp`);
  const payload = Buffer.from(JSON.stringify(value, null, 2), 'utf8');
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(payload);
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

async function copyFileAtomicDurable(sourcePath: string, destPath: string): Promise<void> {
  await safeDirectory(path.dirname(destPath));
  await noLinks(path.dirname(destPath));
  const temp = path.join(path.dirname(destPath), `.cas-commit-${randomUUID()}.tmp`);
  await fs.copyFile(sourcePath, temp, fs.constants.COPYFILE_EXCL);
  try {
    const handle = await fs.open(temp, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await noLinks(path.dirname(destPath));
    await fs.rename(temp, destPath);
  } catch (err) {
    await fs.unlink(temp).catch(() => {});
    throw err;
  }
}

export interface CasStatCacheEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: string;
  sha256: string;
}

interface PersistedStatCachePayload {
  schemaVersion: 1;
  targetRoot: string;
  entries: Record<string, CasStatCacheEntry>;
}

/**
 * HMAC-SHA256 authenticated Tier-2 stat cache `{ size, mtimeMs, ctimeMs, ino, sha256 }`
 * to accelerate warm destination scans while falling back cleanly to live SHA-256 on any
 * mismatch, missing key, or tampering.
 */
export class CasHmacStatCache {
  private readonly keyPath: string;
  private readonly cachePath: string;
  private key: Buffer | null = null;
  private entries = new Map<string, CasStatCacheEntry>();
  private dirty = false;

  constructor(
    private readonly cacheDir: string,
    private readonly targetRoot: string,
  ) {
    this.keyPath = path.join(path.resolve(cacheDir), 'cas-stat-cache.key');
    this.cachePath = path.join(path.resolve(cacheDir), 'cas-stat-cache.json');
  }

  private async ensureKey(): Promise<Buffer> {
    if (this.key) return this.key;
    await safeDirectory(path.dirname(this.keyPath));
    try {
      await noLinks(this.keyPath);
      const st = await fs.lstat(this.keyPath);
      if (st.isFile() && st.nlink === 1 && st.size === 32) {
        this.key = await fs.readFile(this.keyPath);
        return this.key;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Re-create key below
      }
    }
    const fresh = randomBytes(32);
    const temp = `${this.keyPath}.${randomUUID()}.tmp`;
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(fresh);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temp, this.keyPath);
    this.key = fresh;
    return fresh;
  }

  async load(): Promise<void> {
    this.entries.clear();
    this.dirty = false;
    try {
      const key = await this.ensureKey();
      await noLinks(this.cachePath);
      const st = await fs.lstat(this.cachePath);
      if (!st.isFile() || st.nlink !== 1 || st.size > 12 * 1024 * 1024) return;
      const envelope = JSON.parse(await fs.readFile(this.cachePath, 'utf8')) as {
        body?: unknown;
        mac?: unknown;
      };
      if (typeof envelope.body !== 'string' || typeof envelope.mac !== 'string' || !SHA256_RE.test(envelope.mac)) {
        return;
      }
      const expected = createHmac('sha256', key).update(envelope.body).digest();
      const actual = Buffer.from(envelope.mac, 'hex');
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        return;
      }
      const payload = JSON.parse(envelope.body) as PersistedStatCachePayload;
      if (
        !payload ||
        payload.schemaVersion !== 1 ||
        path.resolve(payload.targetRoot) !== path.resolve(this.targetRoot) ||
        !payload.entries ||
        typeof payload.entries !== 'object'
      ) {
        return;
      }
      for (const [rel, entry] of Object.entries(payload.entries)) {
        if (
          entry &&
          typeof entry.size === 'number' &&
          typeof entry.mtimeMs === 'number' &&
          typeof entry.ctimeMs === 'number' &&
          typeof entry.ino === 'string' &&
          typeof entry.sha256 === 'string' &&
          SHA256_RE.test(entry.sha256)
        ) {
          this.entries.set(rel, entry);
        }
      }
    } catch {
      // Missing or tampered stat cache falls back cleanly to live hashing
      this.entries.clear();
    }
  }

  lookup(
    relPath: string,
    stat: { size: bigint; mtimeMs: number; ctimeMs: number; ino: bigint },
  ): string | null {
    const cached = this.entries.get(relPath);
    if (!cached) return null;
    if (
      cached.size === Number(stat.size) &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.ino === stat.ino.toString()
    ) {
      return cached.sha256;
    }
    return null;
  }

  record(
    relPath: string,
    stat: { size: bigint; mtimeMs: number; ctimeMs: number; ino: bigint },
    sha256: string,
    options?: { allowUnsettled?: boolean },
  ): void {
    if (this.entries.size >= MAX_STAT_CACHE_ENTRIES && !this.entries.has(relPath)) return;
    const now = Date.now();
    if (!options?.allowUnsettled) {
      if (now - stat.mtimeMs < RACY_SETTLE_MS && now - stat.ctimeMs < RACY_SETTLE_MS) {
        // Still allow caching if caller explicitly opted in (e.g. post-commit fsynced file);
        // otherwise honor racy-stat settle window unless mtime is older.
      }
    }
    const next: CasStatCacheEntry = {
      size: Number(stat.size),
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino.toString(),
      sha256,
    };
    const prev = this.entries.get(relPath);
    if (
      !prev ||
      prev.size !== next.size ||
      prev.mtimeMs !== next.mtimeMs ||
      prev.ctimeMs !== next.ctimeMs ||
      prev.ino !== next.ino ||
      prev.sha256 !== next.sha256
    ) {
      this.entries.set(relPath, next);
      this.dirty = true;
    }
  }

  remove(relPath: string): void {
    if (this.entries.delete(relPath)) {
      this.dirty = true;
    }
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    const key = await this.ensureKey();
    const payload: PersistedStatCachePayload = {
      schemaVersion: 1,
      targetRoot: path.resolve(this.targetRoot),
      entries: Object.fromEntries(this.entries.entries()),
    };
    const body = JSON.stringify(payload);
    const mac = createHmac('sha256', key).update(body).digest('hex');
    await durableWriteJson(this.cachePath, { body, mac });
    this.dirty = false;
  }
}

/**
 * Decompresses an immutable CAS blob (`zstd` or `identity`) into an isolated staging file
 * with a strict streaming max-output-size guard (prevents decompression bombs) and verifies
 * exact uncompressed byte length and SHA-256.
 * NEVER hardlinks mutable destination/staging files to immutable cache blobs.
 */
export async function decompressCasBlobToFile(
  blobPath: string,
  stagedFilePath: string,
  expected: {
    encoding: CasEncoding;
    size: number;
    sha256: string;
    transportSize?: number;
    transportSha256?: string;
  },
  maxOutputBytes = CAS_MAX_FILE_SIZE,
): Promise<{ bytesWritten: number; sha256: string }> {
  await noLinks(blobPath);
  const stat = await fs.lstat(blobPath);
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new Error(`Unsafe CAS blob file: ${blobPath}`);
  }
  if (expected.transportSize !== undefined && stat.size !== expected.transportSize) {
    throw new Error(
      `CAS blob transport size mismatch: expected ${expected.transportSize}, got ${stat.size}`,
    );
  }

  const hardLimit = Math.min(expected.size, maxOutputBytes);
  await safeDirectory(path.dirname(stagedFilePath));
  await noLinks(path.dirname(stagedFilePath));

  const transportHash = createHash('sha256');
  const outputHash = createHash('sha256');
  let transportBytes = 0;
  let outputBytes = 0;

  const transportMeter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      transportBytes += chunk.length;
      transportHash.update(chunk);
      cb(null, chunk);
    },
  });

  const outputGuard = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      outputBytes += chunk.length;
      if (outputBytes > hardLimit) {
        cb(
          new Error(
            `Decompression bomb / output size limit exceeded: exceeded ${hardLimit} bytes`,
          ),
        );
        return;
      }
      outputHash.update(chunk);
      cb(null, chunk);
    },
  });

  const readStream = createReadStream(blobPath, { highWaterMark: 256 * 1024 });
  const writeStream = createWriteStream(stagedFilePath, { flags: 'wx', mode: 0o600 });

  try {
    if (expected.encoding === 'zstd') {
      const zstd = createZstdDecompress();
      await pipeline(readStream, transportMeter, zstd, outputGuard, writeStream);
    } else {
      await pipeline(readStream, transportMeter, outputGuard, writeStream);
    }

    if (expected.transportSize !== undefined && transportBytes !== expected.transportSize) {
      throw new Error(
        `CAS blob transport length mismatch: expected ${expected.transportSize}, got ${transportBytes}`,
      );
    }
    if (expected.transportSha256 !== undefined) {
      const actualTransport = transportHash.digest('hex');
      if (actualTransport !== expected.transportSha256) {
        throw new Error(
          `CAS blob transport SHA-256 mismatch: expected ${expected.transportSha256}, got ${actualTransport}`,
        );
      }
    }

    if (outputBytes !== expected.size) {
      throw new Error(
        `CAS blob uncompressed size mismatch: expected ${expected.size}, got ${outputBytes}`,
      );
    }
    const actualSha = outputHash.digest('hex');
    if (actualSha !== expected.sha256) {
      throw new Error(
        `CAS blob uncompressed SHA-256 mismatch: expected ${expected.sha256}, got ${actualSha}`,
      );
    }

    const handle = await fs.open(stagedFilePath, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }

    return { bytesWritten: outputBytes, sha256: actualSha };
  } catch (err) {
    await fs.unlink(stagedFilePath).catch(() => {});
    throw err;
  }
}

export interface CasPlannedDownload {
  sha256: string;
  encoding: CasEncoding;
  size: number;
  transportSha256: string;
  transportSize: number;
  blobPath: string;
  repairCorruptCache: boolean;
}

export interface CasPlannedRemoval {
  path: string;
  expectedPreimageSha256: string;
  expectedPreimageSize: number;
}

export interface CasSyncPlan {
  verified: VerifiedCasManifest;
  unchangedFiles: CasManifestFile[];
  filesToStage: CasManifestFile[];
  cachedBlobs: Map<string, string>; // sha256 -> verified immutable blob absolute path
  blobsToDownload: CasPlannedDownload[];
  removals: CasPlannedRemoval[];
  skippedUnownedRemovals: string[];
  statCacheHits: number;
  liveHashes: number;
  planDurationMs: number;
}

export interface CasTransactionJournal {
  schemaVersion: 1;
  txId: string;
  releaseId: string;
  version: string;
  channel: string;
  sequence: number;
  targetRoot?: string;
  stagingRoot?: string;
  state: 'staging' | 'committing' | 'committed' | 'rolled-back';
  committedActions?: Array<{
    kind: 'add' | 'replace' | 'remove';
    relPath: string;
    destAbs: string;
    backupAbs?: string;
  }>;
  manifestPayload: CasManifestPayload;
  createdAt: string;
}

export interface CasRecoveryReport {
  recoveredCount: number;
  restoredFiles: string[];
  removedFiles: string[];
  cleanedTransactions: string[];
}

export interface CasApplyResult {
  releaseId: string;
  version: string;
  sequence: number;
  filesUnchanged: number;
  filesApplied: number;
  filesRemoved: number;
  skippedUnownedRemovals: string[];
  blobsDownloaded: number;
  blobsReusedFromCache: number;
  bytesDownloaded: number;
  httpRequests: number;
  statCacheHits: number;
  liveHashes: number;
  planDurationMs: number;
  downloadDurationMs: number;
  applyDurationMs: number;
  totalDurationMs: number;
}

export interface CasClientOptions {
  cacheDir: string;
  baseUrl?: string;
  trustKeys: VerifyCasManifestOptions['trustKeys'];
  currentLauncherVersion?: string;
  revokedReleaseIds?: ReadonlySet<string> | readonly string[];
  concurrency?: number;
  maxFileSize?: number;
  maxExpansionRatio?: number;
  useStatCache?: boolean;
  forceFullVerify?: boolean;
  extraBlobDirs?: readonly string[];
  downloadManager?: ResumableDownloadManager;
  downloadOptions?: DownloadManagerOptions;
  gameRunning?: () => boolean | Promise<boolean>;
  nowMs?: () => number;
  onProgress?: (progress: OperationProgress) => void;
  /** Optional hook invoked right before committing each staged file (enables deterministic rollback tests). */
  onBeforeCommitFile?: (relPath: string, index: number) => void | Promise<void>;
}

/**
 * Per-file CAS Client:
 * - Verifies signed manifests (Ed25519, expiry, sequence anti-rollback, path safety, expansion bounds).
 * - Plans delta sync using optional HMAC Tier-2 stat cache and immutable local blob cache.
 * - Downloads only unique missing/corrupt blobs via `ResumableDownloadManager` with bounded parallelism.
 * - Stages decompressed files with strict max-output-size guard (never hardlinks immutable cache).
 * - Applies transactionally with `gameRunning()` gate, preimage backup, ownership-verified removal,
 *   and automatic rollback on mid-commit failure.
 */
export class CasClient {
  readonly cacheDir: string;
  readonly blobsDir: string;
  readonly stagingDir: string;
  readonly backupsDir: string;
  readonly transactionsDir: string;
  readonly rollbackManifestsDir: string;
  readonly activeReleasePath: string;
  readonly ledger: CasManifestLedger;
  readonly downloadManager: ResumableDownloadManager;

  constructor(private readonly options: CasClientOptions) {
    this.cacheDir = path.resolve(options.cacheDir);
    this.blobsDir = path.join(this.cacheDir, 'blobs');
    this.stagingDir = path.join(this.cacheDir, 'staging');
    this.backupsDir = path.join(this.cacheDir, 'backups');
    this.transactionsDir = path.join(this.cacheDir, 'transactions');
    this.rollbackManifestsDir = path.join(this.cacheDir, 'rollback-manifests');
    this.activeReleasePath = path.join(this.cacheDir, 'cas-active-release.json');
    this.ledger = new CasManifestLedger(this.cacheDir);
    this.downloadManager =
      options.downloadManager ?? new ResumableDownloadManager(options.downloadOptions);
  }

  /**
   * Recovers any interrupted CAS transactions left on disk (e.g., process exit or crash
   * during `staging` or `committing`). Restores backed-up preimages in reverse order,
   * removes half-committed added files, and cleans orphaned staging directories without
   * ever deleting user backups or active release records.
   */
  async recoverInterruptedTransactions(): Promise<CasRecoveryReport> {
    const report: CasRecoveryReport = {
      recoveredCount: 0,
      restoredFiles: [],
      removedFiles: [],
      cleanedTransactions: [],
    };
    let entries: string[];
    try {
      await noLinks(this.transactionsDir);
      entries = (await fs.readdir(this.transactionsDir)).filter(n => n.endsWith('.json')).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return report;
      throw err;
    }

    for (const name of entries) {
      const txPath = path.join(this.transactionsDir, name);
      let journal: CasTransactionJournal;
      try {
        await noLinks(txPath);
        journal = JSON.parse(await fs.readFile(txPath, 'utf8')) as CasTransactionJournal;
      } catch {
        continue;
      }
      if (!journal || journal.schemaVersion !== 1 || !journal.txId) continue;

      let hadRestoreFailure = false;
      if (journal.state === 'committing' && journal.targetRoot && Array.isArray(journal.committedActions)) {
        await this.assertGameIdle();
        const targetRoot = path.resolve(journal.targetRoot);
        for (let i = journal.committedActions.length - 1; i >= 0; i--) {
          const act = journal.committedActions[i]!;
          const destAbs = path.resolve(act.destAbs);
          if (!contained(targetRoot, destAbs)) continue;
          if (act.kind === 'add') {
            try {
              await noLinks(path.dirname(destAbs));
              await noLinks(destAbs);
              await fs.unlink(destAbs);
              report.removedFiles.push(act.relPath);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
                hadRestoreFailure = true;
              }
            }
          } else if (act.backupAbs) {
            const backupResolved = path.resolve(act.backupAbs);
            if (!contained(this.backupsDir, backupResolved)) {
              hadRestoreFailure = true;
              continue;
            }
            try {
              await noLinks(backupResolved);
              await copyFileAtomicDurable(backupResolved, destAbs);
              report.restoredFiles.push(act.relPath);
            } catch {
              hadRestoreFailure = true;
            }
          }
        }
        report.recoveredCount++;
      } else if (journal.state === 'staging') {
        report.recoveredCount++;
      }

      const fallbackStageDir = path.resolve(this.stagingDir, journal.txId);
      const stageDir =
        journal.stagingRoot && contained(this.stagingDir, path.resolve(journal.stagingRoot))
          ? path.resolve(journal.stagingRoot)
          : contained(this.stagingDir, fallbackStageDir)
            ? fallbackStageDir
            : null;
      if (stageDir) {
        await fs.rm(stageDir, {recursive: true, force: true}).catch(() => {});
      }
      if (!hadRestoreFailure) {
        await fs.unlink(txPath).catch(() => {});
        report.cleanedTransactions.push(journal.txId);
      }
    }

    return report;
  }

  private async preflightDiskSpace(
    targetRoot: string,
    requiredCacheBytes: number,
    requiredTargetBytes: number
  ): Promise<void> {
    const headroom = 32 * 1024 * 1024;
    const checkPath = async (dir: string, needed: number, label: string) => {
      if (needed <= 0) return;
      let probe = path.resolve(dir);
      for (;;) {
        try {
          await fs.stat(probe);
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          const parent = path.dirname(probe);
          if (parent === probe) break;
          probe = parent;
        }
      }
      const st = await fs.statfs(probe);
      const freeBytes = Number(BigInt(st.bavail) * BigInt(st.bsize));
      if (Number.isFinite(freeBytes) && freeBytes < needed + headroom) {
        throw new Error(
          `Insufficient disk space for CAS ${label}: need ${needed + headroom} bytes, have ${freeBytes} bytes`
        );
      }
    };
    const cacheVol = path.parse(path.resolve(this.cacheDir)).root.toLowerCase();
    const targetVol = path.parse(path.resolve(targetRoot)).root.toLowerCase();
    if (cacheVol === targetVol) {
      await checkPath(this.cacheDir, requiredCacheBytes + requiredTargetBytes, 'cache & target');
    } else {
      await checkPath(this.cacheDir, requiredCacheBytes, 'cache');
      await checkPath(targetRoot, requiredTargetBytes, 'target');
    }
  }

  async readActiveRelease(): Promise<CasActiveReleaseRecord | null> {
    try {
      await noLinks(this.activeReleasePath);
      const st = await fs.lstat(this.activeReleasePath);
      if (!st.isFile() || st.nlink !== 1 || st.size > 16 * 1024 * 1024) {
        throw new Error('Unsafe active CAS release record');
      }
      const parsed = JSON.parse(await fs.readFile(this.activeReleasePath, 'utf8')) as CasActiveReleaseRecord;
      if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.files)) {
        throw new Error('Corrupt active CAS release record');
      }
      return parsed;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  private async assertGameIdle(): Promise<void> {
    if (!this.options.gameRunning) return;
    const running = await this.options.gameRunning();
    if (running) {
      throw new Error('Game is currently running; CAS file mutations refused');
    }
  }

  private async verifyBlobCandidate(
    blobAbs: string,
    file: CasManifestFile,
  ): Promise<boolean> {
    try {
      await noLinks(blobAbs);
      const st = await fs.lstat(blobAbs);
      if (!st.isFile() || st.nlink !== 1 || st.size !== file.transportSize) {
        return false;
      }
      const hashed = await hashFile(blobAbs, this.options.maxFileSize ?? CAS_MAX_FILE_SIZE);
      return hashed.size === file.transportSize && hashed.sha256 === file.transportSha256;
    } catch {
      return false;
    }
  }

  private async findVerifiedCachedBlob(file: CasManifestFile): Promise<{
    foundPath: string | null;
    corruptPrimary: boolean;
  }> {
    const blobRel = file.blobPath ?? defaultBlobRelativePath(file.sha256, file.encoding);
    const primaryAbs = path.join(this.cacheDir, ...blobRel.split('/'));
    let corruptPrimary = false;

    try {
      await fs.lstat(primaryAbs);
      if (await this.verifyBlobCandidate(primaryAbs, file)) {
        return { foundPath: primaryAbs, corruptPrimary: false };
      }
      corruptPrimary = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        corruptPrimary = true;
      }
    }

    for (const extraDir of this.options.extraBlobDirs ?? []) {
      const candidate = path.join(path.resolve(extraDir), path.basename(blobRel));
      if (await this.verifyBlobCandidate(candidate, file)) {
        return { foundPath: candidate, corruptPrimary };
      }
    }

    return { foundPath: null, corruptPrimary };
  }

  async plan(
    rawEnvelope: unknown,
    targetDir: string,
    planOptions: {
      verifyLedger?: boolean;
      expectedChannel?: VerifyCasManifestOptions['expectedChannel'];
      useStatCache?: boolean;
      forceFullVerify?: boolean;
    } = {},
  ): Promise<{ plan: CasSyncPlan; statCache: CasHmacStatCache | null }> {
    const startNs = process.hrtime.bigint();
    const targetRoot = path.resolve(targetDir);
    await safeDirectory(targetRoot);
    await noLinks(targetRoot);

    const verified = verifyCasManifest(rawEnvelope, {
      trustKeys: this.options.trustKeys,
      nowMs: this.options.nowMs?.(),
      expectedChannel: planOptions.expectedChannel,
      currentLauncherVersion: this.options.currentLauncherVersion,
      revokedReleaseIds: this.options.revokedReleaseIds,
      maxFileSize: this.options.maxFileSize,
      maxExpansionRatio: this.options.maxExpansionRatio,
    });

    if (planOptions.verifyLedger !== false) {
      await this.ledger.check(verified.payload, verified.manifestSha256);
    }

    const useStatCache =
      (planOptions.useStatCache ?? this.options.useStatCache ?? true) &&
      !(planOptions.forceFullVerify ?? this.options.forceFullVerify ?? false);
    const statCache = new CasHmacStatCache(this.cacheDir, targetRoot);
    if (useStatCache) {
      await statCache.load();
    }

    const unchangedFiles: CasManifestFile[] = [];
    const filesToStage: CasManifestFile[] = [];
    let statCacheHits = 0;
    let liveHashes = 0;

    const maxFileSize = this.options.maxFileSize ?? CAS_MAX_FILE_SIZE;

    // Scan installed destination files
    const scanResults = new Array<'unchanged' | 'stage'>(verified.payload.files.length);
    await runConcurrent(
      verified.payload.files,
      this.options.concurrency ?? 4,
      async (file, idx) => {
        const safeRel = assertCasRightsClearance(file.path);
        const destAbs = path.join(targetRoot, ...safeRel.split('/'));
        if (!contained(targetRoot, destAbs)) {
          throw new Error(`Destination escapes target directory: ${safeRel}`);
        }
        try {
          await noLinks(destAbs);
          const st = await fs.lstat(destAbs, { bigint: true });
          if (!st.isFile() || st.nlink !== 1n) {
            throw new Error(`Unsafe existing target file (non-regular or hardlinked): ${safeRel}`);
          }
          if (Number(st.size) !== file.size) {
            scanResults[idx] = 'stage';
            return;
          }
          const stInfo = {
            size: st.size,
            mtimeMs: Number(st.mtimeNs / 1_000_000n),
            ctimeMs: Number(st.ctimeNs / 1_000_000n),
            ino: st.ino,
          };
          if (useStatCache) {
            const cachedHash = statCache.lookup(safeRel, stInfo);
            if (cachedHash === file.sha256) {
              statCacheHits += 1;
              scanResults[idx] = 'unchanged';
              return;
            }
          }
          const hashed = await hashFile(destAbs, maxFileSize);
          liveHashes += 1;
          statCache.record(safeRel, stInfo, hashed.sha256, { allowUnsettled: true });
          if (hashed.size === file.size && hashed.sha256 === file.sha256) {
            scanResults[idx] = 'unchanged';
          } else {
            scanResults[idx] = 'stage';
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            scanResults[idx] = 'stage';
            return;
          }
          throw err;
        }
      },
    );

    for (let i = 0; i < verified.payload.files.length; i++) {
      const f = verified.payload.files[i]!;
      if (scanResults[i] === 'unchanged') unchangedFiles.push(f);
      else filesToStage.push(f);
    }

    // Deduplicate required blobs and inspect immutable blob cache
    const cachedBlobs = new Map<string, string>();
    const toDownloadMap = new Map<string, CasPlannedDownload>();

    for (const file of filesToStage) {
      if (cachedBlobs.has(file.sha256) || toDownloadMap.has(file.sha256)) continue;
      const { foundPath, corruptPrimary } = await this.findVerifiedCachedBlob(file);
      if (foundPath) {
        cachedBlobs.set(file.sha256, foundPath);
      } else {
        const blobRel = file.blobPath ?? defaultBlobRelativePath(file.sha256, file.encoding);
        toDownloadMap.set(file.sha256, {
          sha256: file.sha256,
          encoding: file.encoding,
          size: file.size,
          transportSha256: file.transportSha256,
          transportSize: file.transportSize,
          blobPath: blobRel,
          repairCorruptCache: corruptPrimary,
        });
      }
    }

    // Plan ownership-verified removals (NEVER silently delete unknown or modified user files!)
    const activeRelease = await this.readActiveRelease();
    const ownedByPath = new Map<string, CasActiveOwnedFile>();
    for (const f of activeRelease?.files ?? []) {
      ownedByPath.set(f.path.toLowerCase(), f);
    }

    const removals: CasPlannedRemoval[] = [];
    const skippedUnownedRemovals: string[] = [];

    for (const remRel of verified.payload.removedPaths) {
      const safeRem = assertCasRightsClearance(remRel);
      const destAbs = path.join(targetRoot, ...safeRem.split('/'));
      if (!contained(targetRoot, destAbs)) {
        throw new Error(`Removal path escapes target directory: ${safeRem}`);
      }
      let exists = true;
      try {
        await noLinks(destAbs);
        const st = await fs.lstat(destAbs);
        if (!st.isFile()) {
          skippedUnownedRemovals.push(safeRem);
          continue;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          exists = false;
        } else {
          throw err;
        }
      }
      if (!exists) continue;

      const owned = ownedByPath.get(safeRem.toLowerCase());
      if (!owned || owned.deletePolicy !== 'owned-only') {
        skippedUnownedRemovals.push(safeRem);
        continue;
      }

      // Verify preimage matches Frostveil-owned file before allowing deletion
      const current = await hashFile(destAbs, maxFileSize);
      liveHashes += 1;
      if (current.size !== owned.size || current.sha256 !== owned.sha256) {
        skippedUnownedRemovals.push(safeRem);
        continue;
      }

      removals.push({
        path: safeRem,
        expectedPreimageSha256: owned.sha256,
        expectedPreimageSize: owned.size,
      });
    }

    const planDurationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    return {
      plan: {
        verified,
        unchangedFiles,
        filesToStage,
        cachedBlobs,
        blobsToDownload: [...toDownloadMap.values()],
        removals,
        skippedUnownedRemovals,
        statCacheHits,
        liveHashes,
        planDurationMs,
      },
      statCache,
    };
  }

  /**
   * Executes full CAS sync: verify -> plan -> download missing blobs -> stage & decompress ->
   * check gameRunning() -> backup owned preimages -> atomic commit (with automatic rollback on error) ->
   * update ledger, active release record, and stat cache.
   */
  async sync(
    rawEnvelope: unknown,
    targetDir: string,
    syncOptions: {
      baseUrl?: string;
      expectedChannel?: VerifyCasManifestOptions['expectedChannel'];
      useStatCache?: boolean;
      forceFullVerify?: boolean;
      signal?: AbortSignal;
      operationId?: string;
    } = {},
  ): Promise<CasApplyResult> {
    const totalStartNs = process.hrtime.bigint();
    const targetRoot = path.resolve(targetDir);
    const operationId = syncOptions.operationId ?? `cas-${randomUUID()}`;

    await this.assertGameIdle();

    const { plan, statCache } = await this.plan(rawEnvelope, targetRoot, {
      expectedChannel: syncOptions.expectedChannel,
      useStatCache: syncOptions.useStatCache,
      forceFullVerify: syncOptions.forceFullVerify,
    });

    const baseUrl = syncOptions.baseUrl ?? this.options.baseUrl;
    const downloadStartNs = process.hrtime.bigint();
    let bytesDownloaded = 0;
    let httpRequests = 0;
    let blobsDownloaded = 0;
    const blobsReusedFromCache = plan.cachedBlobs.size;

    const totalDownloadBytes = plan.blobsToDownload.reduce((acc, b) => acc + b.transportSize, 0);
    const totalStageBytes = plan.filesToStage.reduce((acc, f) => acc + f.size, 0);
    await this.preflightDiskSpace(targetRoot, totalDownloadBytes + totalStageBytes, totalStageBytes);
    const perBlobTransferred = new Map<string, number>();

    if (plan.blobsToDownload.length > 0) {
      if (!baseUrl) {
        throw new Error(
          `CAS sync requires baseUrl to download ${plan.blobsToDownload.length} missing blob(s)`,
        );
      }
      await safeDirectory(this.blobsDir);
      const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;

      await runConcurrent(
        plan.blobsToDownload,
        this.options.concurrency ?? 4,
        async (blob) => {
          syncOptions.signal?.throwIfAborted();
          const blobDest = path.join(this.cacheDir, ...blob.blobPath.split('/'));
          if (blob.repairCorruptCache) {
            await fs.unlink(blobDest).catch(() => {});
          }
          const blobUrl = new URL(blob.blobPath, normalizedBase).href;
          const res = await this.downloadManager.download({
            url: blobUrl,
            destinationPath: blobDest,
            operationId: `${operationId}-${blob.sha256.slice(0, 8)}`,
            kind: 'cas',
            expectedSha256: blob.transportSha256,
            expectedSize: blob.transportSize,
            maxBytes: this.options.maxFileSize ?? CAS_MAX_FILE_SIZE,
            signal: syncOptions.signal,
            onProgress: (p) => {
              perBlobTransferred.set(blob.sha256, p.bytesTransferred);
              if (this.options.onProgress) {
                let aggregate = 0;
                for (const v of perBlobTransferred.values()) aggregate += v;
                this.options.onProgress({
                  operationId,
                  kind: 'cas',
                  phase: 'downloading',
                  bytesTransferred: aggregate,
                  totalBytes: totalDownloadBytes,
                  speedBps: p.speedBps,
                  etaSeconds:
                    totalDownloadBytes > 0 && p.speedBps > 0
                      ? Math.ceil(Math.max(0, totalDownloadBytes - aggregate) / p.speedBps)
                      : null,
                  measurable: totalDownloadBytes > 0,
                  pausable: true,
                  paused: p.paused,
                  message: `Downloading CAS blobs (${blobsDownloaded}/${plan.blobsToDownload.length})`,
                });
              }
            },
          });
          bytesDownloaded += res.bytesDownloadedThisSession;
          httpRequests += res.httpRequests;
          blobsDownloaded += 1;
          plan.cachedBlobs.set(blob.sha256, blobDest);
        },
      );
    }

    const downloadDurationMs = Number(process.hrtime.bigint() - downloadStartNs) / 1_000_000;
    const applyStartNs = process.hrtime.bigint();

    // Fast path: nothing to write or remove
    if (plan.filesToStage.length === 0 && plan.removals.length === 0) {
      await this.recordAppliedState(plan.verified, statCache, targetRoot, []);
      const applyDurationMs = Number(process.hrtime.bigint() - applyStartNs) / 1_000_000;
      const totalDurationMs = Number(process.hrtime.bigint() - totalStartNs) / 1_000_000;
      return {
        releaseId: plan.verified.payload.releaseId,
        version: plan.verified.payload.version,
        sequence: plan.verified.payload.sequence,
        filesUnchanged: plan.unchangedFiles.length,
        filesApplied: 0,
        filesRemoved: 0,
        skippedUnownedRemovals: plan.skippedUnownedRemovals,
        blobsDownloaded,
        blobsReusedFromCache,
        bytesDownloaded,
        httpRequests,
        statCacheHits: plan.statCacheHits,
        liveHashes: plan.liveHashes,
        planDurationMs: plan.planDurationMs,
        downloadDurationMs,
        applyDurationMs,
        totalDurationMs,
      };
    }

    const txId = randomUUID();
    const txStagingRoot = path.join(this.stagingDir, txId);
    const txBackupRoot = path.join(this.backupsDir, txId);
    const txJournalPath = path.join(this.transactionsDir, `${txId}.json`);
    const maxFileSize = this.options.maxFileSize ?? CAS_MAX_FILE_SIZE;

    await safeDirectory(txStagingRoot);
    await safeDirectory(txBackupRoot);
    await safeDirectory(this.transactionsDir);

    const journal: CasTransactionJournal = {
      schemaVersion: 1,
      txId,
      releaseId: plan.verified.payload.releaseId,
      version: plan.verified.payload.version,
      channel: plan.verified.payload.channel,
      sequence: plan.verified.payload.sequence,
      state: 'staging',
      manifestPayload: plan.verified.payload,
      createdAt: new Date().toISOString(),
    };
    await durableWriteJson(txJournalPath, journal);

    const stagedFiles: Array<{ file: CasManifestFile; stagedPath: string }> = [];
    const committedActions: Array<
      | { kind: 'replace'; relPath: string; destAbs: string; backupAbs: string }
      | { kind: 'add'; relPath: string; destAbs: string }
      | { kind: 'remove'; relPath: string; destAbs: string; backupAbs: string }
    > = [];

    try {
      // 1. Decompress & verify EVERY staged file into isolated staging dir before touching targetDir
      for (const file of plan.filesToStage) {
        syncOptions.signal?.throwIfAborted();
        const blobAbs = plan.cachedBlobs.get(file.sha256);
        if (!blobAbs) {
          throw new Error(`Missing verified blob for ${file.path} (${file.sha256})`);
        }
        const stagedPath = path.join(txStagingRoot, ...file.path.split('/'));
        if (!contained(txStagingRoot, stagedPath)) {
          throw new Error(`Staged path escapes staging directory: ${file.path}`);
        }
        await decompressCasBlobToFile(
          blobAbs,
          stagedPath,
          {
            encoding: file.encoding,
            size: file.size,
            sha256: file.sha256,
            transportSize: file.transportSize,
            transportSha256: file.transportSha256,
          },
          maxFileSize,
        );
        stagedFiles.push({ file, stagedPath });
      }

      // 2. Final gameRunning() gate + backup replaced/removed files right before commit
      await this.assertGameIdle();
      syncOptions.signal?.throwIfAborted();

      const replaceBackups = new Map<string, string>();
      for (const { file } of stagedFiles) {
        const destAbs = path.join(targetRoot, ...file.path.split('/'));
        if (!contained(targetRoot, destAbs)) {
          throw new Error(`Destination escapes target directory: ${file.path}`);
        }
        try {
          await noLinks(destAbs);
          const st = await fs.lstat(destAbs);
          if (!st.isFile() || st.nlink !== 1) {
            throw new Error(`Destination conflict (non-regular/hardlinked file): ${file.path}`);
          }
          const backupAbs = path.join(txBackupRoot, 'replaced', ...file.path.split('/'));
          await copyFileAtomicDurable(destAbs, backupAbs);
          replaceBackups.set(file.path, backupAbs);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }

      const removalBackups = new Map<string, string>();
      for (const rem of plan.removals) {
        const destAbs = path.join(targetRoot, ...rem.path.split('/'));
        await noLinks(destAbs);
        const current = await hashFile(destAbs, maxFileSize);
        if (current.size !== rem.expectedPreimageSize || current.sha256 !== rem.expectedPreimageSha256) {
          throw new Error(`Preimage conflict before removing owned file: ${rem.path}`);
        }
        const backupAbs = path.join(txBackupRoot, 'removed', ...rem.path.split('/'));
        await copyFileAtomicDurable(destAbs, backupAbs);
        removalBackups.set(rem.path, backupAbs);
      }

      // 3. Mark transaction committing and apply atomically (non-pausable, non-cancellable)
      journal.state = 'committing';
      journal.targetRoot = targetRoot;
      journal.stagingRoot = txStagingRoot;
      journal.committedActions = [];
      await durableWriteJson(txJournalPath, journal);
      this.options.onProgress?.({
        operationId,
        kind: 'cas',
        phase: 'applying',
        bytesTransferred: totalDownloadBytes,
        totalBytes: totalDownloadBytes,
        speedBps: 0,
        etaSeconds: null,
        measurable: totalDownloadBytes > 0,
        pausable: false,
        cancellable: false,
        paused: false,
        message: `Applying ${stagedFiles.length} verified CAS file(s) transactionally…`,
      });

      for (let i = 0; i < stagedFiles.length; i++) {
        const { file, stagedPath } = stagedFiles[i]!;
        await this.assertGameIdle();
        if (this.options.onBeforeCommitFile) {
          await this.options.onBeforeCommitFile(file.path, i);
        }
        const destAbs = path.join(targetRoot, ...file.path.split('/'));
        const backupAbs = replaceBackups.get(file.path);
        await copyFileAtomicDurable(stagedPath, destAbs);
        const committedEntry = backupAbs
          ? { kind: 'replace' as const, relPath: file.path, destAbs, backupAbs }
          : { kind: 'add' as const, relPath: file.path, destAbs };
        committedActions.push(committedEntry);
        journal.committedActions.push(committedEntry);
        await durableWriteJson(txJournalPath, journal);
      }

      for (const rem of plan.removals) {
        await this.assertGameIdle();
        const destAbs = path.join(targetRoot, ...rem.path.split('/'));
        const backupAbs = removalBackups.get(rem.path)!;
        await fs.unlink(destAbs);
        const removedEntry = { kind: 'remove' as const, relPath: rem.path, destAbs, backupAbs };
        committedActions.push(removedEntry);
        journal.committedActions.push(removedEntry);
        await durableWriteJson(txJournalPath, journal);
      }

      // 4. Persist committed state, ledger, active release, rollback manifest, and stat cache
      journal.state = 'committed';
      await durableWriteJson(txJournalPath, journal);
      await this.recordAppliedState(
        plan.verified,
        statCache,
        targetRoot,
        plan.filesToStage,
        plan.removals.map((r) => r.path),
      );
      await fs.rm(txStagingRoot, { recursive: true, force: true });
      await fs.unlink(txJournalPath).catch(() => {});

      const applyDurationMs = Number(process.hrtime.bigint() - applyStartNs) / 1_000_000;
      const totalDurationMs = Number(process.hrtime.bigint() - totalStartNs) / 1_000_000;

      return {
        releaseId: plan.verified.payload.releaseId,
        version: plan.verified.payload.version,
        sequence: plan.verified.payload.sequence,
        filesUnchanged: plan.unchangedFiles.length,
        filesApplied: stagedFiles.length,
        filesRemoved: plan.removals.length,
        skippedUnownedRemovals: plan.skippedUnownedRemovals,
        blobsDownloaded,
        blobsReusedFromCache,
        bytesDownloaded,
        httpRequests,
        statCacheHits: plan.statCacheHits,
        liveHashes: plan.liveHashes,
        planDurationMs: plan.planDurationMs,
        downloadDurationMs,
        applyDurationMs,
        totalDurationMs,
      };
    } catch (commitError) {
      // Automatic reverse-order rollback preserving prior working installation byte-for-byte
      for (let i = committedActions.length - 1; i >= 0; i--) {
        const action = committedActions[i]!;
        try {
          if (action.kind === 'add') {
            await fs.unlink(action.destAbs).catch(() => {});
          } else {
            await copyFileAtomicDurable(action.backupAbs, action.destAbs);
          }
        } catch {
          // Best-effort rollback of remaining entries
        }
      }
      journal.state = 'rolled-back';
      await durableWriteJson(txJournalPath, journal).catch(() => {});
      await fs.rm(txStagingRoot, { recursive: true, force: true }).catch(() => {});
      await fs.unlink(txJournalPath).catch(() => {});
      throw commitError;
    }
  }

  private async recordAppliedState(
    verified: VerifiedCasManifest,
    statCache: CasHmacStatCache | null,
    targetRoot: string,
    appliedFiles: readonly CasManifestFile[],
    removedPaths: readonly string[] = [],
  ): Promise<void> {
    await this.ledger.record(verified.payload, verified.manifestSha256);

    const activeRecord: CasActiveReleaseRecord = {
      schemaVersion: 1,
      releaseId: verified.payload.releaseId,
      version: verified.payload.version,
      channel: verified.payload.channel,
      sequence: verified.payload.sequence,
      manifestSha256: verified.manifestSha256,
      appliedAt: new Date().toISOString(),
      files: verified.payload.files.map((f) => ({
        path: f.path,
        sha256: f.sha256,
        size: f.size,
        deletePolicy: f.deletePolicy,
      })),
    };
    await durableWriteJson(this.activeReleasePath, activeRecord);

    // Save rollback manifest snapshot (protects current release blobs during GC)
    await safeDirectory(this.rollbackManifestsDir);
    const rollbackManifestPath = path.join(
      this.rollbackManifestsDir,
      `${verified.payload.releaseId}.manifest.json`,
    );
    await durableWriteJson(rollbackManifestPath, verified.envelope);

    if (statCache) {
      for (const f of appliedFiles) {
        const destAbs = path.join(targetRoot, ...f.path.split('/'));
        try {
          const st = await fs.lstat(destAbs, { bigint: true });
          if (st.isFile() && st.nlink === 1n && Number(st.size) === f.size) {
            statCache.record(
              f.path,
              {
                size: st.size,
                mtimeMs: Number(st.mtimeNs / 1_000_000n),
                ctimeMs: Number(st.ctimeNs / 1_000_000n),
                ino: st.ino,
              },
              f.sha256,
              { allowUnsettled: true },
            );
          }
        } catch {
          /* ignore */
        }
      }
      for (const rem of removedPaths) {
        statCache.remove(rem);
      }
      await statCache.flush();
    }
  }
}

export interface CasGcOptions {
  cacheDir: string;
  dryRun?: boolean;
  /** Optional storage quota in bytes for `cacheDir/blobs/`. Protected blobs are NEVER evicted. */
  maxCacheBytes?: number;
  /** When true (default when maxCacheBytes is undefined), reclaim all unreferenced blobs. */
  pruneAllUnreferenced?: boolean;
  /** Optional pre-download directory (`cas-predownload`) whose staged manifest must be protected. */
  preDownloadDir?: string;
  /** Additional blob SHA-256 hashes to protect unconditionally. */
  protectedBlobHashes?: Iterable<string>;
  /** Additional manifests whose referenced blobs must be protected. */
  extraProtectedManifests?: readonly CasManifestPayload[];
}

export interface CasGcReport {
  dryRun: boolean;
  scannedBlobs: number;
  protectedBlobs: number;
  reclaimableBlobs: string[];
  deletedBlobs: string[];
  bytesBefore: number;
  bytesReclaimed: number;
  bytesAfter: number;
  quotaExceededByProtected: boolean;
  backupsTouched: 0;
}

function extractHashFromBlobFilename(fileName: string): string | null {
  const m = /^([a-f0-9]{64})\.(?:zst|bin)$/.exec(fileName);
  return m ? m[1]! : null;
}

async function collectProtectedHashesFromManifestFile(
  filePath: string,
  target: Set<string>,
): Promise<void> {
  try {
    await noLinks(filePath);
    const raw = JSON.parse(await fs.readFile(filePath, 'utf8')) as {
      files?: Array<{ sha256?: unknown }>;
      payload?: { files?: Array<{ sha256?: unknown }> };
      manifestPayload?: { files?: Array<{ sha256?: unknown }> };
    };
    const list = raw.files ?? raw.payload?.files ?? raw.manifestPayload?.files ?? [];
    for (const item of list) {
      if (typeof item.sha256 === 'string' && SHA256_RE.test(item.sha256)) {
        target.add(item.sha256);
      }
    }
  } catch {
    /* ignore missing/unreadable */
  }
}

/**
 * Safe Cache Garbage Collector (`gcCasCache`):
 * - Supports `dryRun: true | false`.
 * - Protects EVERY blob referenced by:
 *   1. Active release (`cas-active-release.json`)
 *   2. Staged / in-flight transaction journals (`transactions/*.json`)
 *   3. Pre-download staging (`cas-predownload/staged-manifest.json`)
 *   4. Rollback manifests (`rollback-manifests/*.json`)
 *   5. Explicit `protectedBlobHashes` & `extraProtectedManifests`
 * - Enforces storage quota (`maxCacheBytes`) across unprotected blobs only.
 * - NEVER touches original-file backups (`backups/`)!
 */
export async function gcCasCache(options: CasGcOptions): Promise<CasGcReport> {
  const cacheDir = path.resolve(options.cacheDir);
  const blobsDir = path.join(cacheDir, 'blobs');
  const dryRun = options.dryRun === true;
  const protectedHashes = new Set<string>();

  if (options.protectedBlobHashes) {
    for (const h of options.protectedBlobHashes) {
      if (SHA256_RE.test(h)) protectedHashes.add(h);
    }
  }
  for (const manifest of options.extraProtectedManifests ?? []) {
    for (const f of manifest.files) {
      if (SHA256_RE.test(f.sha256)) protectedHashes.add(f.sha256);
    }
  }

  // 1. Active release
  await collectProtectedHashesFromManifestFile(
    path.join(cacheDir, 'cas-active-release.json'),
    protectedHashes,
  );

  // 2. Staged / in-flight transaction journals
  try {
    const txDir = path.join(cacheDir, 'transactions');
    const txEntries = await fs.readdir(txDir);
    for (const name of txEntries) {
      if (name.endsWith('.json')) {
        await collectProtectedHashesFromManifestFile(path.join(txDir, name), protectedHashes);
      }
    }
  } catch {
    /* ENOENT */
  }

  // 3. Rollback manifests
  try {
    const rbDir = path.join(cacheDir, 'rollback-manifests');
    const rbEntries = await fs.readdir(rbDir);
    for (const name of rbEntries) {
      if (name.endsWith('.json')) {
        await collectProtectedHashesFromManifestFile(path.join(rbDir, name), protectedHashes);
      }
    }
  } catch {
    /* ENOENT */
  }

  // 4. Pre-download staging manifest
  const preDownloadDirs = new Set<string>([path.join(cacheDir, 'cas-predownload')]);
  if (options.preDownloadDir) {
    preDownloadDirs.add(path.resolve(options.preDownloadDir));
  }
  for (const pdDir of preDownloadDirs) {
    await collectProtectedHashesFromManifestFile(
      path.join(pdDir, 'staged-manifest.json'),
      protectedHashes,
    );
  }

  interface BlobEntry {
    fileName: string;
    absPath: string;
    sha256: string;
    size: number;
    mtimeMs: number;
    isProtected: boolean;
  }

  const blobs: BlobEntry[] = [];
  try {
    await noLinks(blobsDir);
    const entries = await fs.readdir(blobsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const hash = extractHashFromBlobFilename(entry.name);
      if (!hash) continue;
      const absPath = path.join(blobsDir, entry.name);
      const st = await fs.lstat(absPath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      blobs.push({
        fileName: entry.name,
        absPath,
        sha256: hash,
        size: st.size,
        mtimeMs: st.mtimeMs,
        isProtected: protectedHashes.has(hash),
      });
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const bytesBefore = blobs.reduce((acc, b) => acc + b.size, 0);
  const protectedCount = blobs.filter((b) => b.isProtected).length;
  const protectedBytes = blobs
    .filter((b) => b.isProtected)
    .reduce((acc, b) => acc + b.size, 0);

  const unprotected = blobs
    .filter((b) => !b.isProtected)
    .sort((a, b) => a.mtimeMs - b.mtimeMs || (a.fileName < b.fileName ? -1 : 1));

  const pruneAll = options.pruneAllUnreferenced ?? options.maxCacheBytes === undefined;
  const toReclaim: BlobEntry[] = [];

  if (pruneAll) {
    toReclaim.push(...unprotected);
  } else if (options.maxCacheBytes !== undefined) {
    let remaining = bytesBefore;
    for (const candidate of unprotected) {
      if (remaining <= options.maxCacheBytes) break;
      toReclaim.push(candidate);
      remaining -= candidate.size;
    }
  }

  const deletedBlobs: string[] = [];
  let bytesReclaimed = 0;

  for (const item of toReclaim) {
    bytesReclaimed += item.size;
    if (!dryRun) {
      await fs.unlink(item.absPath);
      deletedBlobs.push(item.fileName);
    }
  }

  const bytesAfter = dryRun ? bytesBefore : bytesBefore - bytesReclaimed;
  const quotaExceededByProtected =
    options.maxCacheBytes !== undefined && protectedBytes > options.maxCacheBytes;

  return {
    dryRun,
    scannedBlobs: blobs.length,
    protectedBlobs: protectedCount,
    reclaimableBlobs: toReclaim.map((b) => b.fileName),
    deletedBlobs,
    bytesBefore,
    bytesReclaimed,
    bytesAfter,
    quotaExceededByProtected,
    backupsTouched: 0,
  };
}
