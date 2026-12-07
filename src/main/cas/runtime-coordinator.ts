import path from 'node:path';
import type {OperationProgress} from '../../shared/lifecycle';
import {ResumableDownloadManager} from '../download-manager';
import {CasClient, gcCasCache, type CasApplyResult, type CasGcReport, type CasRecoveryReport, type CasSyncPlan} from './client';
import {
  CasAvailabilityError,
  CasSecurityRejectionError,
  fetchSignedCasManifest,
  type CasDistributionConfig,
} from './distribution-config';
import {CasPreDownloadService} from './predownload';
import {canFallbackToLegacy, type LegacyFallbackReason} from './types';

export interface CasRuntimeCoordinatorOptions {
  storageDir: string;
  config: CasDistributionConfig;
  currentLauncherVersion: string;
  downloadManager: ResumableDownloadManager;
  isGameRunning: () => boolean | Promise<boolean>;
  onProgress?: (progress: OperationProgress) => void;
  nowMs?: () => number;
  fetcher?: typeof fetch;
}

export type CasPlaySyncOutcome =
  | {
      usedCas: true;
      fallbackAllowed: false;
      result: CasApplyResult;
      recovered: CasRecoveryReport;
    }
  | {
      usedCas: false;
      fallbackAllowed: true;
      reason: LegacyFallbackReason;
      detail: string;
    };

/**
 * Production-shaped coordinator connecting the existing `CasClient` and `CasPreDownloadService`
 * into the real Launcher orchestration (`play`, `prepare`, `repair`, `update check`, `storage GC`,
 * interrupted-transaction recovery, and bounded legacy compatibility fallback).
 *
 * Security Invariant:
 * - Legacy fallback is allowed ONLY for explicit availability/rollout reasons (`canFallbackToLegacy`).
 * - Signature, key trust, expiry, revocation, anti-rollback sequence, path containment, decompression
 *   limit, or SHA-256 integrity failures ALWAYS throw and NEVER fall back to legacy content.
 */
export class CasRuntimeCoordinator {
  readonly casCacheDir: string;
  readonly preDownloadDir: string;
  readonly client: CasClient;
  readonly preDownloadManager: ResumableDownloadManager;
  readonly preDownload: CasPreDownloadService;

  constructor(private readonly options: CasRuntimeCoordinatorOptions) {
    this.casCacheDir = path.join(path.resolve(options.storageDir), 'cache', 'cas');
    this.preDownloadDir = path.join(path.resolve(options.storageDir), 'cache', 'cas-predownload');

    const cfg = options.config;
    this.client = new CasClient({
      cacheDir: this.casCacheDir,
      extraBlobDirs: [path.join(this.preDownloadDir, 'blobs')],
      baseUrl: cfg.baseUrl,
      trustKeys: cfg.trustKeys,
      currentLauncherVersion: options.currentLauncherVersion,
      revokedReleaseIds: cfg.revokedReleaseIds,
      downloadManager: options.downloadManager,
      downloadOptions: {allowLoopbackHttp: cfg.allowLoopbackHttp},
      gameRunning: options.isGameRunning,
      nowMs: options.nowMs,
      onProgress: options.onProgress,
    });

    // Dedicated ResumableDownloadManager for pre-download staging so detaching/pausing
    // background pre-downloads NEVER aborts or detaches an active foreground CasClient.sync().
    this.preDownloadManager = new ResumableDownloadManager({
      limitBytesPerSec: options.downloadManager.getBandwidthLimit(),
      allowLoopbackHttp: cfg.allowLoopbackHttp,
    });

    this.preDownload = new CasPreDownloadService({
      preDownloadDir: this.preDownloadDir,
      casCacheDir: this.casCacheDir,
      baseUrl: cfg.baseUrl,
      trustKeys: cfg.trustKeys,
      currentLauncherVersion: options.currentLauncherVersion,
      revokedReleaseIds: cfg.revokedReleaseIds,
      expectedChannel: 'predownload',
      downloadManager: this.preDownloadManager,
      downloadOptions: {allowLoopbackHttp: cfg.allowLoopbackHttp},
      isGameRunning: options.isGameRunning,
      nowMs: options.nowMs,
      fetchManifest:
        cfg.enabled && cfg.baseUrl
          ? async () =>
              fetchSignedCasManifest(cfg.baseUrl!, cfg.predownloadManifestPath, {
                allowLoopbackHttp: cfg.allowLoopbackHttp,
                allowNotFound: true,
                fetcher: options.fetcher,
              })
          : undefined,
    });
  }

  setBandwidthLimit(bytesPerSecond: number): void {
    this.preDownloadManager.setBandwidthLimit(bytesPerSecond);
  }

  get config(): CasDistributionConfig {
    return this.options.config;
  }

  isEnabled(): boolean {
    return Boolean(this.options.config.enabled && this.options.config.baseUrl);
  }

  async recoverOnStartup(): Promise<{transactions: CasRecoveryReport; preDownloadRecovered: boolean}> {
    const transactions = await this.client.recoverInterruptedTransactions();
    let preDownloadRecovered = false;
    try {
      await this.preDownload.recoverFromDisk();
      preDownloadRecovered = true;
    } catch {
      /* retain safe idle state if no staged pre-download */
    }
    return {transactions, preDownloadRecovered};
  }

  async inspectUpdate(
    targetDir: string,
    opts: {forceFullVerify?: boolean; signal?: AbortSignal} = {}
  ): Promise<{available: boolean; plan?: CasSyncPlan; reason?: string}> {
    const cfg = this.options.config;
    if (!cfg.enabled || !cfg.baseUrl) {
      return {available: false, reason: 'cas-disabled'};
    }
    const envelope = await fetchSignedCasManifest(cfg.baseUrl, cfg.stableManifestPath, {
      allowLoopbackHttp: cfg.allowLoopbackHttp,
      signal: opts.signal,
      fetcher: this.options.fetcher,
    });
    if (!envelope) {
      return {available: false, reason: 'no-manifest'};
    }
    const {plan} = await this.client.plan(envelope, targetDir, {
      expectedChannel: cfg.expectedChannel,
      forceFullVerify: opts.forceFullVerify,
    });
    return {
      available: plan.filesToStage.length > 0 || plan.removals.length > 0,
      plan,
    };
  }

  async syncForPlayOrRepair(
    targetDir: string,
    opts: {mode: 'play' | 'prepare' | 'repair'; signal?: AbortSignal; operationId?: string}
  ): Promise<CasPlaySyncOutcome> {
    const cfg = this.options.config;
    const recovered = await this.client.recoverInterruptedTransactions();

    if (!cfg.enabled || !cfg.baseUrl) {
      if (cfg.allowLegacyFallback && canFallbackToLegacy('cas-disabled-by-policy')) {
        return {
          usedCas: false,
          fallbackAllowed: true,
          reason: 'cas-disabled-by-policy',
          detail: 'CAS distribution is not yet enabled; using signed legacy compatibility path.',
        };
      }
      throw new CasSecurityRejectionError('CAS distribution disabled and legacy fallback disallowed by policy');
    }

    let envelope;
    try {
      envelope = await fetchSignedCasManifest(cfg.baseUrl, cfg.stableManifestPath, {
        allowLoopbackHttp: cfg.allowLoopbackHttp,
        signal: opts.signal,
        fetcher: this.options.fetcher,
      });
    } catch (err) {
      if (
        err instanceof CasAvailabilityError &&
        cfg.allowLegacyFallback &&
        canFallbackToLegacy('cas-endpoint-unavailable')
      ) {
        return {
          usedCas: false,
          fallbackAllowed: true,
          reason: 'cas-endpoint-unavailable',
          detail: err.message,
        };
      }
      // Security rejection or disallowed fallback MUST abort immediately — NEVER fall back to legacy!
      throw err;
    }

    if (!envelope) {
      throw new CasSecurityRejectionError('Signed CAS manifest missing at configured endpoint');
    }

    // Any verification, signature, expiry, revocation, anti-rollback, rights-clearance, path, or
    // hash failure inside CasClient.sync() throws directly with ZERO legacy fallback!
    const result = await this.client.sync(envelope, targetDir, {
      baseUrl: cfg.baseUrl,
      expectedChannel: cfg.expectedChannel,
      forceFullVerify: opts.mode === 'repair',
      signal: opts.signal,
      operationId: opts.operationId,
    });

    return {
      usedCas: true,
      fallbackAllowed: false,
      result,
      recovered,
    };
  }

  async garbageCollect(dryRun: boolean, maxCacheBytes?: number): Promise<CasGcReport> {
    return gcCasCache({
      cacheDir: this.casCacheDir,
      preDownloadDir: this.preDownloadDir,
      dryRun,
      maxCacheBytes,
    });
  }
}
