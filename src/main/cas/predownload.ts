import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { PreDownloadState } from '../../shared/lifecycle';
import {
  DownloadCancelledError,
  DownloadPausedError,
  ResumableDownloadManager,
  type DownloadManagerOptions,
} from '../download-manager';
import { hashFile, noLinks, runConcurrent, safeDirectory } from '../files';
import { CasClient, decompressCasBlobToFile, type CasApplyResult } from './client';
import { verifyCasManifest, type VerifyCasManifestOptions } from './manifest';
import {
  CAS_MAX_FILE_SIZE,
  defaultBlobRelativePath,
  type CasChannel,
  type CasManifestFile,
  type CasManifestPayload,
  type CasTrustKeySet,
  type SignedCasManifestEnvelope,
  type VerifiedCasManifest,
} from './types';

interface PersistedPreDownloadState {
  schemaVersion: 1;
  phase: PreDownloadState['phase'];
  releaseId?: string;
  targetVersion?: string;
  totalBytes: number;
  bytesTransferred: number;
  paused: boolean;
  message: string;
  updatedAt: string;
}

async function durableWriteJson(filePath: string, value: unknown): Promise<void> {
  await safeDirectory(path.dirname(filePath));
  await noLinks(path.dirname(filePath));
  const temp = path.join(path.dirname(filePath), `.cas-pd-${randomUUID()}.tmp`);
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

export interface CasPreDownloadServiceOptions {
  /** Isolated pre-download directory (e.g. `<cacheRoot>/cas-predownload`). */
  preDownloadDir: string;
  /** Main CAS cache directory used by `CasClient` on apply (and read-only blob reuse check). */
  casCacheDir: string;
  baseUrl?: string;
  trustKeys: CasTrustKeySet;
  currentLauncherVersion?: string;
  revokedReleaseIds?: ReadonlySet<string> | readonly string[] | (() => ReadonlySet<string> | readonly string[]);
  expectedChannel?: CasChannel;
  concurrency?: number;
  maxFileSize?: number;
  maxExpansionRatio?: number;
  downloadManager?: ResumableDownloadManager;
  downloadOptions?: DownloadManagerOptions;
  isGameRunning?: () => boolean | Promise<boolean>;
  nowMs?: () => number;
  /** Optional provider called during `check()` if no envelope is passed directly. */
  fetchManifest?: () => Promise<SignedCasManifestEnvelope | null>;
}

export interface PreDownloadApplyOptions {
  /** Override/update trust keys at apply time (for revocation or rotation checks). */
  trustKeys?: CasTrustKeySet;
  /** Override/update revoked release IDs at apply time. */
  revokedReleaseIds?: ReadonlySet<string> | readonly string[];
  /** Optional release eligibility predicate evaluated at apply time. */
  checkEligible?: (payload: CasManifestPayload) => boolean | Promise<boolean>;
  /** Override current timestamp (for testing expiry / activateAfter). */
  nowMs?: number;
  /** Override game-running check at apply time. */
  isGameRunning?: () => boolean | Promise<boolean>;
  /** Optional mid-commit hook passed through to CasClient. */
  onBeforeCommitFile?: (relPath: string, index: number) => void | Promise<void>;
  /** Expected channel override for CasClient ledger verification. */
  expectedChannel?: CasChannel;
}

function initialPreDownloadState(): PreDownloadState {
  return {
    phase: 'idle',
    bytesTransferred: 0,
    totalBytes: 0,
    speedBps: 0,
    etaSeconds: null,
    message: 'No pre-download available',
    canDownload: false,
    canApply: false,
    paused: false,
  };
}

/**
 * Isolated Pre-Download Staging Service (W06 / FL-028):
 * - Stages a separately signed future CAS manifest + missing blobs into `cas-predownload/`
 *   WITHOUT mutating any active playable game files.
 * - Auto-pauses when `setGameRunning(true)` is called.
 * - Survives Launcher restart via persisted `staged-manifest.json` + `state.json` + `.part`/`.meta.json`.
 * - Re-verifies Ed25519 signature, expiry, revocation list, release eligibility (`activateAfter`/`eligible`),
 *   and `gameRunning() === false` before applying cleanly via `CasClient`.
 */
export class CasPreDownloadService {
  readonly preDownloadDir: string;
  readonly blobsDir: string;
  readonly stagedManifestPath: string;
  readonly statePath: string;
  readonly casCacheDir: string;
  readonly downloadManager: ResumableDownloadManager;

  private state: PreDownloadState = initialPreDownloadState();
  private stagedEnvelope: SignedCasManifestEnvelope | null = null;
  private stagedVerified: VerifiedCasManifest | null = null;
  private gameRunningFlag = false;
  private activeDownloadPromise: Promise<PreDownloadState> | null = null;
  private pauseRequested = false;
  private cancelRequested = false;
  private readonly listeners = new Set<(state: PreDownloadState) => void>();

  constructor(private readonly options: CasPreDownloadServiceOptions) {
    this.preDownloadDir = path.resolve(options.preDownloadDir);
    this.blobsDir = path.join(this.preDownloadDir, 'blobs');
    this.stagedManifestPath = path.join(this.preDownloadDir, 'staged-manifest.json');
    this.statePath = path.join(this.preDownloadDir, 'state.json');
    this.casCacheDir = path.resolve(options.casCacheDir);
    this.downloadManager =
      options.downloadManager ?? new ResumableDownloadManager(options.downloadOptions);
  }

  getState(): PreDownloadState {
    return { ...this.state };
  }

  onStateChange(listener: (state: PreDownloadState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private resolveNowMs(override?: number): number {
    if (override !== undefined) return override;
    return this.options.nowMs ? this.options.nowMs() : Date.now();
  }

  private resolveRevokedIds(
    override?: ReadonlySet<string> | readonly string[],
  ): ReadonlySet<string> | readonly string[] | undefined {
    if (override !== undefined) return override;
    if (typeof this.options.revokedReleaseIds === 'function') {
      return this.options.revokedReleaseIds();
    }
    return this.options.revokedReleaseIds;
  }

  private async checkGameRunningLive(override?: () => boolean | Promise<boolean>): Promise<boolean> {
    if (this.gameRunningFlag) return true;
    const provider = override ?? this.options.isGameRunning;
    if (!provider) return false;
    return Boolean(await provider());
  }

  private emitState(next: PreDownloadState): void {
    this.state = { ...next };
    for (const listener of this.listeners) {
      try {
        listener(this.getState());
      } catch {
        /* listener isolation */
      }
    }
  }

  private async persistState(): Promise<void> {
    const persisted: PersistedPreDownloadState = {
      schemaVersion: 1,
      phase: this.state.phase,
      releaseId: this.state.releaseId,
      targetVersion: this.state.targetVersion,
      totalBytes: this.state.totalBytes,
      bytesTransferred: this.state.bytesTransferred,
      paused: this.state.paused,
      message: this.state.message,
      updatedAt: new Date().toISOString(),
    };
    await durableWriteJson(this.statePath, persisted);
  }

  private uniqueBlobs(payload: CasManifestPayload): CasManifestFile[] {
    const seen = new Map<string, CasManifestFile>();
    for (const f of payload.files) {
      if (!seen.has(f.sha256)) seen.set(f.sha256, f);
    }
    return [...seen.values()];
  }

  private async isBlobVerifiedOnDisk(blobPathAbs: string, file: CasManifestFile): Promise<boolean> {
    try {
      await noLinks(blobPathAbs);
      const st = await fs.lstat(blobPathAbs);
      if (!st.isFile() || st.nlink !== 1 || st.size !== file.transportSize) return false;
      const h = await hashFile(blobPathAbs, this.options.maxFileSize ?? CAS_MAX_FILE_SIZE);
      return h.size === file.transportSize && h.sha256 === file.transportSha256;
    } catch {
      return false;
    }
  }

  private async findAlreadyStagedBlob(file: CasManifestFile): Promise<string | null> {
    const blobRel = file.blobPath ?? defaultBlobRelativePath(file.sha256, file.encoding);
    const fileName = path.basename(blobRel);
    const inPreDownload = path.join(this.blobsDir, fileName);
    if (await this.isBlobVerifiedOnDisk(inPreDownload, file)) {
      return inPreDownload;
    }
    const inCasCache = path.join(this.casCacheDir, 'blobs', fileName);
    if (await this.isBlobVerifiedOnDisk(inCasCache, file)) {
      return inCasCache;
    }
    return null;
  }

  private async inspectStagingProgress(payload: CasManifestPayload): Promise<{
    totalBytes: number;
    bytesTransferred: number;
    missingBlobs: CasManifestFile[];
  }> {
    const blobs = this.uniqueBlobs(payload);
    let totalBytes = 0;
    let bytesTransferred = 0;
    const missingBlobs: CasManifestFile[] = [];

    for (const blob of blobs) {
      totalBytes += blob.transportSize;
      const existing = await this.findAlreadyStagedBlob(blob);
      if (existing) {
        bytesTransferred += blob.transportSize;
      } else {
        // Count any verified `.part` prefix already on disk for accurate restart progress
        const blobRel = blob.blobPath ?? defaultBlobRelativePath(blob.sha256, blob.encoding);
        const partPath = `${path.join(this.blobsDir, path.basename(blobRel))}.part`;
        try {
          const st = await fs.lstat(partPath);
          if (st.isFile() && !st.isSymbolicLink()) {
            bytesTransferred += Math.min(st.size, blob.transportSize);
          }
        } catch {
          /* no partial */
        }
        missingBlobs.push(blob);
      }
    }

    return { totalBytes, bytesTransferred, missingBlobs };
  }

  /**
   * Restores staged pre-download metadata & progress after a Launcher restart.
   */
  async recoverFromDisk(): Promise<PreDownloadState> {
    let rawEnvelope: unknown;
    try {
      await noLinks(this.stagedManifestPath);
      rawEnvelope = JSON.parse(await fs.readFile(this.stagedManifestPath, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.stagedEnvelope = null;
        this.stagedVerified = null;
        this.emitState(initialPreDownloadState());
        return this.getState();
      }
      throw err;
    }

    let persistedState: PersistedPreDownloadState | null = null;
    try {
      await noLinks(this.statePath);
      persistedState = JSON.parse(await fs.readFile(this.statePath, 'utf8')) as PersistedPreDownloadState;
    } catch {
      /* optional */
    }

    try {
      const verified = verifyCasManifest(rawEnvelope, {
        trustKeys: this.options.trustKeys,
        nowMs: this.resolveNowMs(),
        expectedChannel: this.options.expectedChannel,
        currentLauncherVersion: this.options.currentLauncherVersion,
        revokedReleaseIds: this.resolveRevokedIds(),
        maxFileSize: this.options.maxFileSize,
        maxExpansionRatio: this.options.maxExpansionRatio,
      });

      this.stagedEnvelope = verified.envelope;
      this.stagedVerified = verified;

      const progress = await this.inspectStagingProgress(verified.payload);
      const isComplete = progress.missingBlobs.length === 0;
      const wasPaused =
        !isComplete &&
        (persistedState?.phase === 'paused' ||
          persistedState?.phase === 'downloading' ||
          progress.bytesTransferred > 0);

      const next: PreDownloadState = {
        phase: isComplete ? 'staged' : wasPaused ? 'paused' : 'available',
        targetVersion: verified.payload.version,
        releaseId: verified.payload.releaseId,
        bytesTransferred: progress.bytesTransferred,
        totalBytes: progress.totalBytes,
        speedBps: 0,
        etaSeconds: null,
        message: isComplete
          ? `Pre-download ${verified.payload.version} staged and ready`
          : wasPaused
            ? `Pre-download ${verified.payload.version} paused (${progress.bytesTransferred}/${progress.totalBytes} bytes)`
            : `Pre-download ${verified.payload.version} available`,
        canDownload: !isComplete,
        canApply: isComplete,
        paused: wasPaused,
      };
      this.emitState(next);
      await this.persistState();
      return this.getState();
    } catch (err) {
      // Staged manifest became expired/revoked/invalid after restart
      this.stagedEnvelope = rawEnvelope as SignedCasManifestEnvelope;
      this.stagedVerified = null;
      const next: PreDownloadState = {
        phase: 'error',
        targetVersion: persistedState?.targetVersion,
        releaseId: persistedState?.releaseId,
        bytesTransferred: persistedState?.bytesTransferred ?? 0,
        totalBytes: persistedState?.totalBytes ?? 0,
        speedBps: 0,
        etaSeconds: null,
        message: err instanceof Error ? err.message : 'Staged pre-download manifest invalid',
        canDownload: false,
        canApply: false,
        paused: false,
      };
      this.emitState(next);
      return this.getState();
    }
  }

  /**
   * Checks a signed future CAS manifest (either passed directly or via `fetchManifest`),
   * verifies signature/expiry/revocation, and stages the manifest metadata in `cas-predownload/`.
   */
  async check(rawEnvelope?: unknown): Promise<PreDownloadState> {
    const candidate =
      rawEnvelope !== undefined
        ? rawEnvelope
        : this.options.fetchManifest
          ? await this.options.fetchManifest()
          : null;

    if (!candidate) {
      this.emitState(initialPreDownloadState());
      return this.getState();
    }

    const verified = verifyCasManifest(candidate, {
      trustKeys: this.options.trustKeys,
      nowMs: this.resolveNowMs(),
      expectedChannel: this.options.expectedChannel,
      currentLauncherVersion: this.options.currentLauncherVersion,
      revokedReleaseIds: this.resolveRevokedIds(),
      maxFileSize: this.options.maxFileSize,
      maxExpansionRatio: this.options.maxExpansionRatio,
    });

    await safeDirectory(this.blobsDir);
    await durableWriteJson(this.stagedManifestPath, verified.envelope);
    this.stagedEnvelope = verified.envelope;
    this.stagedVerified = verified;

    const progress = await this.inspectStagingProgress(verified.payload);
    const isComplete = progress.missingBlobs.length === 0;

    const next: PreDownloadState = {
      phase: isComplete ? 'staged' : 'available',
      targetVersion: verified.payload.version,
      releaseId: verified.payload.releaseId,
      bytesTransferred: progress.bytesTransferred,
      totalBytes: progress.totalBytes,
      speedBps: 0,
      etaSeconds: null,
      message: isComplete
        ? `Pre-download ${verified.payload.version} already staged`
        : `Pre-download ${verified.payload.version} available`,
      canDownload: !isComplete,
      canApply: isComplete,
      paused: false,
    };

    this.emitState(next);
    await this.persistState();
    return this.getState();
  }

  /**
   * Starts (or resumes) staging missing blobs into `cas-predownload/blobs/` WITHOUT touching active game files.
   */
  async start(baseUrlOverride?: string): Promise<PreDownloadState> {
    if (this.activeDownloadPromise) {
      return this.activeDownloadPromise;
    }

    if (!this.stagedVerified) {
      await this.recoverFromDisk();
      if (!this.stagedVerified) {
        throw new Error('No verified pre-download manifest staged; call check() first');
      }
    }

    const verified = this.stagedVerified;
    const progress = await this.inspectStagingProgress(verified.payload);

    if (await this.checkGameRunningLive()) {
      const pausedState: PreDownloadState = {
        phase: 'paused',
        targetVersion: verified.payload.version,
        releaseId: verified.payload.releaseId,
        bytesTransferred: progress.bytesTransferred,
        totalBytes: progress.totalBytes,
        speedBps: 0,
        etaSeconds: null,
        message: 'Pre-download paused while game is running',
        canDownload: true,
        canApply: false,
        paused: true,
      };
      this.emitState(pausedState);
      await this.persistState();
      return this.getState();
    }

    this.pauseRequested = false;
    this.cancelRequested = false;

    const run = this.executeDownload(verified, baseUrlOverride).finally(() => {
      this.activeDownloadPromise = null;
    });
    this.activeDownloadPromise = run;
    return run;
  }

  private async executeDownload(
    verified: VerifiedCasManifest,
    baseUrlOverride?: string,
  ): Promise<PreDownloadState> {
    const payload = verified.payload;
    const initial = await this.inspectStagingProgress(payload);

    if (initial.missingBlobs.length === 0) {
      const stagedState: PreDownloadState = {
        phase: 'staged',
        targetVersion: payload.version,
        releaseId: payload.releaseId,
        bytesTransferred: initial.totalBytes,
        totalBytes: initial.totalBytes,
        speedBps: 0,
        etaSeconds: null,
        message: `Pre-download ${payload.version} staged and verified`,
        canDownload: false,
        canApply: true,
        paused: false,
      };
      this.emitState(stagedState);
      await this.persistState();
      return this.getState();
    }

    const baseUrl = baseUrlOverride ?? this.options.baseUrl;
    if (!baseUrl) {
      throw new Error('Pre-download baseUrl is required to fetch missing blobs');
    }
    const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    await safeDirectory(this.blobsDir);

    const completedFixedBytes =
      initial.totalBytes -
      initial.missingBlobs.reduce((acc, b) => acc + b.transportSize, 0);
    const liveBlobBytes = new Map<string, number>();

    this.emitState({
      phase: 'downloading',
      targetVersion: payload.version,
      releaseId: payload.releaseId,
      bytesTransferred: initial.bytesTransferred,
      totalBytes: initial.totalBytes,
      speedBps: 0,
      etaSeconds: null,
      message: `Pre-downloading ${payload.version}...`,
      canDownload: false,
      canApply: false,
      paused: false,
    });
    await this.persistState();

    try {
      await runConcurrent(
        initial.missingBlobs,
        this.options.concurrency ?? 4,
        async (blob) => {
          if (this.cancelRequested) throw new DownloadCancelledError();
          if (this.pauseRequested || (await this.checkGameRunningLive())) {
            throw new DownloadPausedError();
          }

          const blobRel = blob.blobPath ?? defaultBlobRelativePath(blob.sha256, blob.encoding);
          const blobDest = path.join(this.blobsDir, path.basename(blobRel));
          const blobUrl = new URL(blobRel, normalizedBase).href;

          await this.downloadManager.download({
            url: blobUrl,
            destinationPath: blobDest,
            operationId: `predl-${payload.releaseId}-${blob.sha256.slice(0, 8)}`,
            kind: 'predownload',
            expectedSha256: blob.transportSha256,
            expectedSize: blob.transportSize,
            maxBytes: this.options.maxFileSize ?? CAS_MAX_FILE_SIZE,
            onProgress: (p) => {
              liveBlobBytes.set(blob.sha256, p.bytesTransferred);
              let inFlightSum = 0;
              for (const v of liveBlobBytes.values()) inFlightSum += v;
              const transferred = Math.min(initial.totalBytes, completedFixedBytes + inFlightSum);
              if (!this.pauseRequested && !this.cancelRequested) {
                this.emitState({
                  phase: 'downloading',
                  targetVersion: payload.version,
                  releaseId: payload.releaseId,
                  bytesTransferred: transferred,
                  totalBytes: initial.totalBytes,
                  speedBps: p.speedBps,
                  etaSeconds:
                    initial.totalBytes > 0 && p.speedBps > 0
                      ? Math.ceil(Math.max(0, initial.totalBytes - transferred) / p.speedBps)
                      : null,
                  message: `Pre-downloading ${payload.version}`,
                  canDownload: false,
                  canApply: false,
                  paused: false,
                });
              }
            },
          });

          // Verify blob decompresses cleanly to exact uncompressed SHA-256 without touching active game dir
          const verifyTemp = path.join(this.preDownloadDir, `.verify-${randomUUID()}.tmp`);
          try {
            await decompressCasBlobToFile(
              blobDest,
              verifyTemp,
              {
                encoding: blob.encoding,
                size: blob.size,
                sha256: blob.sha256,
                transportSize: blob.transportSize,
                transportSha256: blob.transportSha256,
              },
              this.options.maxFileSize ?? CAS_MAX_FILE_SIZE,
            );
          } finally {
            await fs.unlink(verifyTemp).catch(() => {});
          }

          liveBlobBytes.set(blob.sha256, blob.transportSize);
        },
      );
    } catch (err) {
      if (this.cancelRequested || err instanceof DownloadCancelledError) {
        return this.getState();
      }
      if (this.pauseRequested || err instanceof DownloadPausedError) {
        const afterPause = await this.inspectStagingProgress(payload);
        this.emitState({
          phase: 'paused',
          targetVersion: payload.version,
          releaseId: payload.releaseId,
          bytesTransferred: afterPause.bytesTransferred,
          totalBytes: afterPause.totalBytes,
          speedBps: 0,
          etaSeconds: null,
          message: this.gameRunningFlag
            ? 'Pre-download auto-paused while game is running'
            : 'Pre-download paused',
          canDownload: true,
          canApply: false,
          paused: true,
        });
        await this.persistState();
        return this.getState();
      }
      this.emitState({
        phase: 'error',
        targetVersion: payload.version,
        releaseId: payload.releaseId,
        bytesTransferred: this.state.bytesTransferred,
        totalBytes: initial.totalBytes,
        speedBps: 0,
        etaSeconds: null,
        message: err instanceof Error ? err.message : 'Pre-download failed',
        canDownload: true,
        canApply: false,
        paused: false,
      });
      await this.persistState();
      throw err;
    }

    // All blobs downloaded and verified
    this.emitState({
      phase: 'verifying',
      targetVersion: payload.version,
      releaseId: payload.releaseId,
      bytesTransferred: initial.totalBytes,
      totalBytes: initial.totalBytes,
      speedBps: 0,
      etaSeconds: null,
      message: `Verifying staged release ${payload.version}...`,
      canDownload: false,
      canApply: false,
      paused: false,
    });

    const finalProgress = await this.inspectStagingProgress(payload);
    if (finalProgress.missingBlobs.length > 0) {
      throw new Error('Pre-download verification failed: missing staged blobs after download');
    }

    this.emitState({
      phase: 'staged',
      targetVersion: payload.version,
      releaseId: payload.releaseId,
      bytesTransferred: finalProgress.totalBytes,
      totalBytes: finalProgress.totalBytes,
      speedBps: 0,
      etaSeconds: null,
      message: `Pre-download ${payload.version} staged and ready to apply`,
      canDownload: false,
      canApply: true,
      paused: false,
    });
    await this.persistState();
    return this.getState();
  }

  async pause(): Promise<PreDownloadState> {
    this.pauseRequested = true;
    await this.downloadManager.pause(undefined, { detach: true });
    if (this.activeDownloadPromise) {
      await this.activeDownloadPromise.catch(() => {});
    }
    if (this.stagedVerified && this.state.phase !== 'staged' && this.state.phase !== 'cancelled') {
      const progress = await this.inspectStagingProgress(this.stagedVerified.payload);
      this.emitState({
        phase: 'paused',
        targetVersion: this.stagedVerified.payload.version,
        releaseId: this.stagedVerified.payload.releaseId,
        bytesTransferred: progress.bytesTransferred,
        totalBytes: progress.totalBytes,
        speedBps: 0,
        etaSeconds: null,
        message: this.gameRunningFlag
          ? 'Pre-download auto-paused while game is running'
          : 'Pre-download paused',
        canDownload: true,
        canApply: false,
        paused: true,
      });
      await this.persistState();
    }
    return this.getState();
  }

  async resume(baseUrlOverride?: string): Promise<PreDownloadState> {
    if (await this.checkGameRunningLive()) {
      return this.getState();
    }
    this.pauseRequested = false;
    return this.start(baseUrlOverride);
  }

  async cancel(): Promise<PreDownloadState> {
    this.cancelRequested = true;
    this.pauseRequested = false;
    this.downloadManager.cancel();
    if (this.activeDownloadPromise) {
      await this.activeDownloadPromise.catch(() => {});
    }
    await fs.rm(this.preDownloadDir, { recursive: true, force: true });
    this.stagedEnvelope = null;
    this.stagedVerified = null;
    this.emitState({
      phase: 'cancelled',
      bytesTransferred: 0,
      totalBytes: 0,
      speedBps: 0,
      etaSeconds: null,
      message: 'Pre-download cancelled and staging cleared',
      canDownload: false,
      canApply: false,
      paused: false,
    });
    return this.getState();
  }

  /**
   * Notifies the pre-download service of game running state changes.
   * Auto-pauses active pre-downloads immediately when the game starts.
   */
  async setGameRunning(running: boolean): Promise<void> {
    this.gameRunningFlag = running;
    if (running && (this.state.phase === 'downloading' || this.activeDownloadPromise !== null)) {
      await this.pause();
    }
  }

  /**
   * Applies the staged pre-download release into `targetDir`:
   * Re-verifies Ed25519 signature, expiry, revocation list, release eligibility
   * (`activateAfter` / `eligible` / `checkEligible`), and `gameRunning() === false`
   * BEFORE mutating any active game files.
   */
  async apply(targetDir: string, applyOptions: PreDownloadApplyOptions = {}): Promise<CasApplyResult> {
    const running = await this.checkGameRunningLive(applyOptions.isGameRunning);
    if (running) {
      throw new Error('Game is currently running; pre-download cutover refused');
    }

    // Reload staged manifest from disk to guarantee authenticity right before cutover
    let rawEnvelope: unknown = this.stagedEnvelope;
    try {
      await noLinks(this.stagedManifestPath);
      rawEnvelope = JSON.parse(await fs.readFile(this.stagedManifestPath, 'utf8'));
    } catch (err) {
      if (!rawEnvelope) {
        throw new Error('No staged pre-download manifest found on disk');
      }
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    const nowMs = this.resolveNowMs(applyOptions.nowMs);
    const trustKeys = applyOptions.trustKeys ?? this.options.trustKeys;
    const revokedReleaseIds = this.resolveRevokedIds(applyOptions.revokedReleaseIds);

    // Re-verify Ed25519 signature, expiry, revocation list, path safety, expansion bounds
    const verified = verifyCasManifest(rawEnvelope, {
      trustKeys,
      nowMs,
      expectedChannel: applyOptions.expectedChannel ?? this.options.expectedChannel,
      currentLauncherVersion: this.options.currentLauncherVersion,
      revokedReleaseIds,
      maxFileSize: this.options.maxFileSize,
      maxExpansionRatio: this.options.maxExpansionRatio,
    });

    // Re-verify release eligibility (`eligible` flag, `activateAfter`, and optional callback)
    if (verified.payload.eligible === false) {
      throw new Error(`Staged release "${verified.payload.releaseId}" is not yet eligible for activation`);
    }
    if (verified.payload.activateAfter !== undefined) {
      const activateAtMs = Date.parse(verified.payload.activateAfter);
      if (!Number.isFinite(activateAtMs) || nowMs < activateAtMs) {
        throw new Error(
          `Staged release "${verified.payload.releaseId}" cannot be activated before ${verified.payload.activateAfter}`,
        );
      }
    }
    if (applyOptions.checkEligible) {
      const eligible = await applyOptions.checkEligible(verified.payload);
      if (!eligible) {
        throw new Error(`Staged release "${verified.payload.releaseId}" failed eligibility check`);
      }
    }

    const progress = await this.inspectStagingProgress(verified.payload);
    if (progress.missingBlobs.length > 0) {
      throw new Error(
        `Pre-download "${verified.payload.releaseId}" is incomplete (${progress.missingBlobs.length} missing blob(s))`,
      );
    }

    this.emitState({
      phase: 'applying',
      targetVersion: verified.payload.version,
      releaseId: verified.payload.releaseId,
      bytesTransferred: progress.totalBytes,
      totalBytes: progress.totalBytes,
      speedBps: 0,
      etaSeconds: null,
      message: `Applying pre-downloaded release ${verified.payload.version}...`,
      canDownload: false,
      canApply: false,
      paused: false,
    });

    const client = new CasClient({
      cacheDir: this.casCacheDir,
      trustKeys,
      currentLauncherVersion: this.options.currentLauncherVersion,
      revokedReleaseIds,
      concurrency: this.options.concurrency,
      maxFileSize: this.options.maxFileSize,
      maxExpansionRatio: this.options.maxExpansionRatio,
      extraBlobDirs: [this.blobsDir],
      gameRunning: () => this.checkGameRunningLive(applyOptions.isGameRunning),
      nowMs: () => nowMs,
      onBeforeCommitFile: applyOptions.onBeforeCommitFile,
    });

    try {
      const result = await client.sync(verified.envelope, targetDir, {
        expectedChannel: applyOptions.expectedChannel ?? this.options.expectedChannel,
      });

      // Clean up pre-download staging after clean cutover
      await fs.rm(this.preDownloadDir, { recursive: true, force: true });
      this.stagedEnvelope = null;
      this.stagedVerified = null;
      this.emitState(initialPreDownloadState());
      return result;
    } catch (err) {
      this.emitState({
        phase: 'error',
        targetVersion: verified.payload.version,
        releaseId: verified.payload.releaseId,
        bytesTransferred: progress.totalBytes,
        totalBytes: progress.totalBytes,
        speedBps: 0,
        etaSeconds: null,
        message: err instanceof Error ? err.message : 'Pre-download apply failed',
        canDownload: false,
        canApply: true,
        paused: false,
      });
      throw err;
    }
  }
}
