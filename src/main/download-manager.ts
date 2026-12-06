import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { OperationProgress } from '../shared/lifecycle';
import { noLinks, safeDirectory } from './files';

export const MIN_THROTTLE_BPS = 256 * 1024; // 256 KiB/s
export const MAX_THROTTLE_BPS = 500 * 1024 * 1024; // 500 MiB/s
export const DEFAULT_MAX_REDIRECTS = 5;
export const DEFAULT_STALL_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const SHA256_RE = /^[a-f0-9]{64}$/;
const META_CHECKPOINT_BYTES = 256 * 1024;
const META_CHECKPOINT_MS = 250;

export function normalizeThrottleBps(limitBytesPerSec: number): number {
  if (!Number.isFinite(limitBytesPerSec) || limitBytesPerSec < 0) {
    throw new Error(`Invalid bandwidth limit: ${String(limitBytesPerSec)}`);
  }
  if (limitBytesPerSec === 0) return 0;
  return Math.max(MIN_THROTTLE_BPS, Math.min(MAX_THROTTLE_BPS, Math.floor(limitBytesPerSec)));
}

export class DownloadHttpError extends Error {
  constructor(
    readonly status: number,
    message?: string,
  ) {
    super(message ?? `HTTP ${status}`);
    this.name = 'DownloadHttpError';
  }
}

export class DownloadCancelledError extends Error {
  constructor(message = 'Download cancelled') {
    super(message);
    this.name = 'DownloadCancelledError';
  }
}

export class DownloadPausedError extends Error {
  constructor(message = 'Download paused; verified partial state preserved') {
    super(message);
    this.name = 'DownloadPausedError';
  }
}

export class DownloadStallError extends Error {
  constructor(timeoutMs: number) {
    super(`Download stalled after ${timeoutMs}ms without incoming data`);
    this.name = 'DownloadStallError';
  }
}

/**
 * Shared pause/resume coordination primitive reused across ResumableDownloadManager,
 * GraphicsPackService, ProductionDownloads, CasClient, and CasPreDownloadService.
 */
export class PauseResumeGate {
  private paused = false;
  private waiters = new Set<() => void>();
  private listeners = new Set<(paused: boolean) => void>();

  isPaused(): boolean {
    return this.paused;
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    for (const listener of this.listeners) {
      try {
        listener(true);
      } catch {
        /* ignore listener errors */
      }
    }
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    const pending = [...this.waiters];
    this.waiters.clear();
    for (const wake of pending) wake();
    for (const listener of this.listeners) {
      try {
        listener(false);
      } catch {
        /* ignore listener errors */
      }
    }
  }

  onChange(listener: (paused: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async waitIfPaused(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new DownloadCancelledError();
    }
    if (!this.paused) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        this.waiters.delete(onResume);
        signal?.removeEventListener('abort', onAbort);
      };
      const onResume = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(new DownloadCancelledError());
      };
      this.waiters.add(onResume);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, {once: true});
      }
    });
  }
}

/**
 * Shared token-bucket byte-rate limiter using the exact same `[256 KiB/s, 500 MiB/s]`
 * clamp and dynamic `setLimit()` semantics as `TokenBucketThrottle`, usable by both
 * stream-based and async chunk-reader transports (`PackageDownloader`, `GraphicsPackService`).
 */
export class ByteRateLimiter {
  private limitBps: number;
  private tokens: number;
  private lastRefillNs: bigint;

  constructor(limitBytesPerSec = 0) {
    this.limitBps = normalizeThrottleBps(limitBytesPerSec);
    this.tokens = this.capacity();
    this.lastRefillNs = process.hrtime.bigint();
  }

  getLimit(): number {
    return this.limitBps;
  }

  setLimit(limitBytesPerSec: number): void {
    this.refill();
    this.limitBps = normalizeThrottleBps(limitBytesPerSec);
    this.tokens = this.limitBps === 0 ? 0 : Math.min(this.tokens, this.capacity());
  }

  private capacity(): number {
    if (this.limitBps === 0) return 0;
    return Math.max(8 * 1024, Math.min(64 * 1024, Math.floor(this.limitBps / 16)));
  }

  private refill(): void {
    const now = process.hrtime.bigint();
    const elapsedNs = now - this.lastRefillNs;
    this.lastRefillNs = now;
    if (this.limitBps === 0 || elapsedNs <= 0n) return;
    const added = (Number(elapsedNs) / 1_000_000_000) * this.limitBps;
    this.tokens = Math.min(this.capacity(), this.tokens + added);
  }

  async consume(byteCount: number, signal?: AbortSignal): Promise<void> {
    if (this.limitBps === 0 || byteCount <= 0) return;
    let remaining = byteCount;
    while (remaining > 0) {
      if (signal?.aborted) throw new DownloadCancelledError();
      if (this.limitBps === 0) return;
      this.refill();
      const cap = Math.max(1, this.capacity());
      const take = Math.min(remaining, cap);
      if (this.tokens >= take) {
        this.tokens -= take;
        remaining -= take;
        continue;
      }
      const deficit = take - this.tokens;
      const waitMs = Math.max(4, Math.ceil((deficit / this.limitBps) * 1000));
      await delay(Math.min(waitMs, 250), undefined, {signal});
    }
  }
}

export interface DownloadSidecarMeta {
  schemaVersion: 1;
  url: string;
  etag: string | null;
  totalBytes: number | null;
  prefixBytes: number;
  prefixHash: string;
  transportSha256?: string;
  updatedAt: string;
}

export interface DownloadRequest {
  url: string;
  destinationPath: string;
  operationId?: string;
  kind?: OperationProgress['kind'];
  expectedSha256?: string;
  expectedSize?: number;
  maxBytes?: number;
  maxRedirects?: number;
  stallTimeoutMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  limitBytesPerSec?: number;
  allowLoopbackHttp?: boolean;
  allowedHostnames?: readonly string[];
  headers?: Record<string, string>;
  signal?: AbortSignal;
  onProgress?: (progress: OperationProgress) => void;
}

export interface DownloadResult {
  operationId: string;
  destinationPath: string;
  bytesTransferred: number;
  bytesDownloadedThisSession: number;
  totalBytes: number;
  sha256: string;
  etag: string | null;
  resumedFromBytes: number;
  httpRequests: number;
}

export interface DownloadManagerOptions {
  limitBytesPerSec?: number;
  allowLoopbackHttp?: boolean;
  maxRedirects?: number;
  stallTimeoutMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxBytes?: number;
  userAgent?: string;
}

/**
 * Token-bucket Transform stream capping throughput at `limitBytesPerSec`.
 * - `0` = unlimited pass-through.
 * - Otherwise clamped to `[256 KiB/s, 500 MiB/s]`.
 * - Supports dynamic runtime updates via `setLimit()`.
 */
export class TokenBucketThrottle extends Transform {
  private limitBps: number;
  private tokens: number;
  private lastRefillNs: bigint;
  private timer: NodeJS.Timeout | null = null;
  private wakeWaiter: (() => void) | null = null;

  constructor(limitBytesPerSec = 0) {
    super();
    this.limitBps = normalizeThrottleBps(limitBytesPerSec);
    this.tokens = this.bucketCapacity();
    this.lastRefillNs = process.hrtime.bigint();
  }

  getLimit(): number {
    return this.limitBps;
  }

  setLimit(limitBytesPerSec: number): void {
    const next = normalizeThrottleBps(limitBytesPerSec);
    this.refill();
    this.limitBps = next;
    if (next === 0) {
      this.tokens = 0;
    } else {
      this.tokens = Math.min(this.tokens, this.bucketCapacity());
    }
    if (this.wakeWaiter) {
      const wake = this.wakeWaiter;
      this.wakeWaiter = null;
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      wake();
    }
  }

  private bucketCapacity(): number {
    if (this.limitBps === 0) return 0;
    // Small burst (62.5ms worth of tokens, bounded to 8 KiB..64 KiB) keeps rate steady and accurate.
    return Math.max(8 * 1024, Math.min(64 * 1024, Math.floor(this.limitBps / 16)));
  }

  private sliceSize(): number {
    if (this.limitBps === 0) return 64 * 1024;
    return Math.max(4 * 1024, Math.min(32 * 1024, Math.floor(this.limitBps / 16)));
  }

  private refill(): void {
    const now = process.hrtime.bigint();
    const elapsedNs = now - this.lastRefillNs;
    this.lastRefillNs = now;
    if (this.limitBps === 0 || elapsedNs <= 0n) return;
    const added = (Number(elapsedNs) / 1_000_000_000) * this.limitBps;
    this.tokens = Math.min(this.bucketCapacity(), this.tokens + added);
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    if (this.destroyed) {
      callback();
      return;
    }
    if (this.limitBps === 0 || chunk.length === 0) {
      this.push(chunk);
      callback();
      return;
    }

    let offset = 0;
    const step = (): void => {
      if (this.destroyed) {
        callback();
        return;
      }
      if (this.limitBps === 0) {
        if (offset < chunk.length) {
          this.push(chunk.subarray(offset));
        }
        callback();
        return;
      }

      while (offset < chunk.length) {
        this.refill();
        const remaining = chunk.length - offset;
        const want = Math.min(remaining, this.sliceSize());
        if (this.tokens >= want) {
          this.tokens -= want;
          this.push(chunk.subarray(offset, offset + want));
          offset += want;
          continue;
        }
        const deficit = want - this.tokens;
        const waitMs = Math.max(1, Math.ceil((deficit / this.limitBps) * 1000));
        this.wakeWaiter = step;
        this.timer = setTimeout(() => {
          this.timer = null;
          const wake = this.wakeWaiter;
          this.wakeWaiter = null;
          wake?.();
        }, waitMs);
        return;
      }
      callback();
    };

    step();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.wakeWaiter = null;
    callback(error);
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]';
}

export function validateDownloadUrl(
  rawUrl: string,
  options: { allowLoopbackHttp?: boolean; allowedHostnames?: readonly string[] } = {},
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid download URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Download URL must not embed credentials');
  }
  if (parsed.protocol === 'https:') {
    // Allowed
  } else if (parsed.protocol === 'http:') {
    if (!options.allowLoopbackHttp || !isLoopbackHostname(parsed.hostname)) {
      throw new Error(`Disallowed download URL scheme: ${parsed.protocol}`);
    }
  } else {
    throw new Error(`Disallowed download URL scheme: ${parsed.protocol}`);
  }
  if (options.allowedHostnames && options.allowedHostnames.length > 0) {
    const host = parsed.hostname.toLowerCase();
    const ok = options.allowedHostnames.some((h) => h.toLowerCase() === host);
    if (!ok) {
      throw new Error(`Disallowed download host: ${parsed.hostname}`);
    }
  }
  return parsed;
}

function parseContentRange(header: string): { start: number; end: number; total: number } | null {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    total <= end
  ) {
    return null;
  }
  return { start, end, total };
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await safeDirectory(path.dirname(filePath));
  const temp = `${filePath}.tmp-${randomUUID()}`;
  const payload = Buffer.from(JSON.stringify(data, null, 2), 'utf8');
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

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

async function hashPrefix(
  filePath: string,
  byteCount: number,
): Promise<{ hash: ReturnType<typeof createHash>; hex: string }> {
  const hash = createHash('sha256');
  if (byteCount === 0) {
    return { hash, hex: EMPTY_SHA256 };
  }
  let remaining = byteCount;
  for await (const chunk of createReadStream(filePath, {
    start: 0,
    end: byteCount - 1,
    highWaterMark: 256 * 1024,
  })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
    hash.update(slice);
    remaining -= slice.length;
    if (remaining <= 0) break;
  }
  if (remaining !== 0) {
    throw new Error('Partial file truncated unexpectedly while verifying prefix');
  }
  return { hash, hex: hash.copy().digest('hex') };
}

interface VerifiedPartialState {
  offset: number;
  etag: string | null;
  totalBytes: number | null;
  prefixHash: string;
  digest: ReturnType<typeof createHash>;
}

async function loadVerifiedPartial(
  partPath: string,
  metaPath: string,
  expectedUrl: string,
  maxBytes: number,
): Promise<VerifiedPartialState> {
  const empty = (): VerifiedPartialState => ({
    offset: 0,
    etag: null,
    totalBytes: null,
    prefixHash: EMPTY_SHA256,
    digest: createHash('sha256'),
  });

  let rawMeta: string;
  try {
    await noLinks(metaPath);
    const metaStat = await fs.lstat(metaPath);
    if (!metaStat.isFile() || metaStat.nlink !== 1 || metaStat.size > 65_536) {
      return empty();
    }
    rawMeta = await fs.readFile(metaPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return empty();
    return empty();
  }

  let meta: DownloadSidecarMeta;
  try {
    meta = JSON.parse(rawMeta) as DownloadSidecarMeta;
  } catch {
    return empty();
  }

  if (
    !meta ||
    meta.schemaVersion !== 1 ||
    meta.url !== expectedUrl ||
    !Number.isSafeInteger(meta.prefixBytes) ||
    meta.prefixBytes < 0 ||
    meta.prefixBytes > maxBytes ||
    typeof meta.prefixHash !== 'string' ||
    !SHA256_RE.test(meta.prefixHash) ||
    (meta.etag !== null && typeof meta.etag !== 'string') ||
    (meta.totalBytes !== null &&
      (!Number.isSafeInteger(meta.totalBytes) || meta.totalBytes < meta.prefixBytes || meta.totalBytes > maxBytes))
  ) {
    return empty();
  }

  if (meta.prefixBytes === 0) {
    return empty();
  }

  try {
    await noLinks(partPath);
    const partStat = await fs.lstat(partPath);
    if (!partStat.isFile() || partStat.nlink !== 1 || partStat.size < meta.prefixBytes) {
      return empty();
    }
    const { hash, hex } = await hashPrefix(partPath, meta.prefixBytes);
    if (hex !== meta.prefixHash) {
      return empty();
    }
    if (partStat.size > meta.prefixBytes) {
      const handle = await fs.open(partPath, 'r+');
      try {
        await handle.truncate(meta.prefixBytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    return {
      offset: meta.prefixBytes,
      etag: meta.etag,
      totalBytes: meta.totalBytes,
      prefixHash: meta.prefixHash,
      digest: hash,
    };
  } catch {
    return empty();
  }
}

export interface DownloadTask {
  readonly operationId: string;
  readonly promise: Promise<DownloadResult>;
  pause(options?: { detach?: boolean }): Promise<void>;
  resume(): void;
  cancel(): void;
  setLimit(limitBytesPerSec: number): void;
  isPaused(): boolean;
}

interface InternalTaskControl {
  operationId: string;
  paused: boolean;
  detached: boolean;
  cancelled: boolean;
  throttle: TokenBucketThrottle;
  abortCurrentAttempt: ((reason: 'pause' | 'cancel' | 'detach') => void) | null;
  waitPausedFlushed: (() => Promise<void>) | null;
  resumeResolvers: Array<() => void>;
}

/**
 * Resumable HTTP/HTTPS download manager with `.part` + `.meta.json` sidecar verification,
 * `Range` + `If-Range`/ETag resume, 200/206/416/5xx handling, stall inactivity timeout,
 * dynamic TokenBucket throttling, and explicit pause/resume/cancel controls.
 */
export class ResumableDownloadManager {
  private globalLimitBps: number;
  private readonly defaultAllowLoopbackHttp: boolean;
  private readonly defaultMaxRedirects: number;
  private readonly defaultStallTimeoutMs: number;
  private readonly defaultMaxRetries: number;
  private readonly defaultBaseBackoffMs: number;
  private readonly defaultMaxBackoffMs: number;
  private readonly defaultMaxBytes: number;
  private readonly userAgent: string;
  private readonly activeTasks = new Map<string, { task: DownloadTask; control: InternalTaskControl }>();

  constructor(options: DownloadManagerOptions = {}) {
    this.globalLimitBps = normalizeThrottleBps(options.limitBytesPerSec ?? 0);
    this.defaultAllowLoopbackHttp = options.allowLoopbackHttp ?? false;
    this.defaultMaxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    this.defaultStallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    this.defaultMaxRetries = options.maxRetries ?? 3;
    this.defaultBaseBackoffMs = options.baseBackoffMs ?? 150;
    this.defaultMaxBackoffMs = options.maxBackoffMs ?? 4_000;
    this.defaultMaxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.userAgent = options.userAgent ?? 'Frostveil-Launcher/2';
  }

  getBandwidthLimit(): number {
    return this.globalLimitBps;
  }

  setBandwidthLimit(limitBytesPerSec: number): void {
    this.globalLimitBps = normalizeThrottleBps(limitBytesPerSec);
    for (const entry of this.activeTasks.values()) {
      entry.control.throttle.setLimit(this.globalLimitBps);
    }
  }

  async pause(operationId?: string, options?: { detach?: boolean }): Promise<void> {
    if (operationId) {
      const entry = this.activeTasks.get(operationId);
      if (entry) await entry.task.pause(options);
      return;
    }
    await Promise.all([...this.activeTasks.values()].map((e) => e.task.pause(options)));
  }

  resume(operationId?: string): void {
    if (operationId) {
      this.activeTasks.get(operationId)?.task.resume();
      return;
    }
    for (const entry of this.activeTasks.values()) {
      entry.task.resume();
    }
  }

  cancel(operationId?: string): void {
    if (operationId) {
      this.activeTasks.get(operationId)?.task.cancel();
      return;
    }
    for (const entry of this.activeTasks.values()) {
      entry.task.cancel();
    }
  }

  async download(request: DownloadRequest): Promise<DownloadResult> {
    const task = this.start(request);
    return task.promise;
  }

  start(request: DownloadRequest): DownloadTask {
    const operationId = request.operationId ?? `dl-${randomUUID()}`;
    const effectiveLimit =
      request.limitBytesPerSec !== undefined
        ? normalizeThrottleBps(request.limitBytesPerSec)
        : this.globalLimitBps;
    const throttle = new TokenBucketThrottle(effectiveLimit);

    const control: InternalTaskControl = {
      operationId,
      paused: false,
      detached: false,
      cancelled: false,
      throttle,
      abortCurrentAttempt: null,
      waitPausedFlushed: null,
      resumeResolvers: [],
    };

    const onExternalAbort = (): void => {
      control.cancelled = true;
      control.abortCurrentAttempt?.('cancel');
      for (const r of control.resumeResolvers.splice(0)) r();
    };

    if (request.signal) {
      if (request.signal.aborted) {
        control.cancelled = true;
      } else {
        request.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const promise = this.execute(request, control).finally(() => {
      request.signal?.removeEventListener('abort', onExternalAbort);
      control.throttle.destroy();
      this.activeTasks.delete(operationId);
    });

    const task: DownloadTask = {
      operationId,
      promise,
      pause: async (opts?: { detach?: boolean }) => {
        if (control.cancelled) return;
        control.paused = true;
        if (opts?.detach) {
          control.detached = true;
        }
        control.abortCurrentAttempt?.(opts?.detach ? 'detach' : 'pause');
        if (control.waitPausedFlushed) {
          await control.waitPausedFlushed();
        }
        if (opts?.detach) {
          for (const r of control.resumeResolvers.splice(0)) r();
        }
      },
      resume: () => {
        if (control.cancelled || control.detached) return;
        control.paused = false;
        for (const r of control.resumeResolvers.splice(0)) r();
      },
      cancel: () => {
        control.cancelled = true;
        control.paused = false;
        control.abortCurrentAttempt?.('cancel');
        for (const r of control.resumeResolvers.splice(0)) r();
      },
      setLimit: (bps: number) => {
        control.throttle.setLimit(bps);
      },
      isPaused: () => control.paused,
    };

    this.activeTasks.set(operationId, { task, control });
    return task;
  }

  private async execute(request: DownloadRequest, control: InternalTaskControl): Promise<DownloadResult> {
    const allowLoopbackHttp = request.allowLoopbackHttp ?? this.defaultAllowLoopbackHttp;
    const maxRedirects = request.maxRedirects ?? this.defaultMaxRedirects;
    const stallTimeoutMs = request.stallTimeoutMs ?? this.defaultStallTimeoutMs;
    const maxRetries = Math.max(0, request.maxRetries ?? this.defaultMaxRetries);
    const baseBackoffMs = request.baseBackoffMs ?? this.defaultBaseBackoffMs;
    const maxBackoffMs = request.maxBackoffMs ?? this.defaultMaxBackoffMs;
    const maxBytes = request.maxBytes ?? this.defaultMaxBytes;
    const kind = request.kind ?? 'cas';

    const expectedSha256 = request.expectedSha256?.toLowerCase();
    if (expectedSha256 !== undefined && !SHA256_RE.test(expectedSha256)) {
      throw new Error('Invalid expectedSha256 format');
    }
    if (
      request.expectedSize !== undefined &&
      (!Number.isSafeInteger(request.expectedSize) || request.expectedSize < 0 || request.expectedSize > maxBytes)
    ) {
      throw new Error('Invalid expectedSize');
    }

    validateDownloadUrl(request.url, {
      allowLoopbackHttp,
      allowedHostnames: request.allowedHostnames,
    });

    const destPath = path.resolve(request.destinationPath);
    await safeDirectory(path.dirname(destPath));
    await noLinks(path.dirname(destPath));

    const partPath = `${destPath}.part`;
    const metaPath = `${destPath}.meta.json`;

    const emitProgress = (
      phase: string,
      bytesTransferred: number,
      totalBytes: number | null,
      speedBps: number,
      paused: boolean,
      message: string,
    ): void => {
      if (!request.onProgress) return;
      const measurable = totalBytes !== null && totalBytes > 0;
      const etaSeconds =
        measurable && !paused && speedBps > 0
          ? Math.ceil(Math.max(0, totalBytes - bytesTransferred) / speedBps)
          : null;
      request.onProgress({
        operationId: control.operationId,
        kind,
        phase,
        bytesTransferred,
        totalBytes: totalBytes ?? 0,
        speedBps: paused ? 0 : Math.max(0, Math.round(speedBps)),
        etaSeconds,
        measurable,
        pausable: true,
        paused,
        message,
      });
    };

    const waitIfPaused = async (bytesNow: number, totalNow: number | null): Promise<void> => {
      while (control.paused && !control.cancelled) {
        emitProgress('paused', bytesNow, totalNow, 0, true, 'Download paused');
        if (control.detached) {
          throw new DownloadPausedError();
        }
        await new Promise<void>((resolve) => {
          control.resumeResolvers.push(resolve);
        });
      }
      if (control.cancelled) {
        await safeUnlink(partPath);
        await safeUnlink(metaPath);
        throw new DownloadCancelledError();
      }
    };

    if (control.cancelled) {
      throw new DownloadCancelledError();
    }

    let state = await loadVerifiedPartial(partPath, metaPath, request.url, maxBytes);
    const resumedFromBytes = state.offset;
    let bytesDownloadedThisSession = 0;
    let httpRequests = 0;
    let restartedAfter416 = false;
    let attempt = 0;

    const persistMeta = async (): Promise<void> => {
      const meta: DownloadSidecarMeta = {
        schemaVersion: 1,
        url: request.url,
        etag: state.etag,
        totalBytes: state.totalBytes,
        prefixBytes: state.offset,
        prefixHash: state.prefixHash,
        ...(expectedSha256 ? { transportSha256: expectedSha256 } : {}),
        updatedAt: new Date().toISOString(),
      };
      await atomicWriteJson(metaPath, meta);
    };

    // If partial is already complete on disk, verify and promote directly.
    const declaredTotal = request.expectedSize ?? state.totalBytes;
    if (declaredTotal !== null && state.offset > 0 && state.offset === declaredTotal) {
      if (!expectedSha256 || state.prefixHash === expectedSha256) {
        await fs.rename(partPath, destPath);
        await safeUnlink(metaPath);
        emitProgress('completed', state.offset, declaredTotal, 0, false, 'Verified existing partial');
        return {
          operationId: control.operationId,
          destinationPath: destPath,
          bytesTransferred: state.offset,
          bytesDownloadedThisSession: 0,
          totalBytes: declaredTotal,
          sha256: state.prefixHash,
          etag: state.etag,
          resumedFromBytes,
          httpRequests: 0,
        };
      }
      // Hash mismatch on complete partial -> restart clean
      state = {
        offset: 0,
        etag: null,
        totalBytes: null,
        prefixHash: EMPTY_SHA256,
        digest: createHash('sha256'),
      };
      await safeUnlink(partPath);
      await safeUnlink(metaPath);
    }

    while (true) {
      await waitIfPaused(state.offset, request.expectedSize ?? state.totalBytes);

      const attemptHeaders: Record<string, string> = {
        'User-Agent': this.userAgent,
        'Accept-Encoding': 'identity',
        ...(request.headers ?? {}),
      };
      if (state.offset > 0) {
        attemptHeaders['Range'] = `bytes=${state.offset}-`;
        if (state.etag) {
          attemptHeaders['If-Range'] = state.etag;
        }
      }

      try {
        const result = await this.runSingleAttempt({
          request,
          control,
          state,
          partPath,
          attemptHeaders,
          allowLoopbackHttp,
          maxRedirects,
          stallTimeoutMs,
          maxBytes,
          persistMeta,
          emitProgress,
          onHttpRequest: () => {
            httpRequests += 1;
          },
          onBytesDelta: (n: number) => {
            bytesDownloadedThisSession += n;
          },
        });

        if (result.kind === 'paused') {
          if (control.detached) {
            throw new DownloadPausedError();
          }
          await waitIfPaused(state.offset, request.expectedSize ?? state.totalBytes);
          continue;
        }

        if (result.kind === 'range-not-satisfiable') {
          if (restartedAfter416) {
            throw new DownloadHttpError(416, 'HTTP 416 Range Not Satisfiable after clean restart');
          }
          restartedAfter416 = true;
          state = {
            offset: 0,
            etag: null,
            totalBytes: null,
            prefixHash: EMPTY_SHA256,
            digest: createHash('sha256'),
          };
          await safeUnlink(partPath);
          await safeUnlink(metaPath);
          continue;
        }

        // Completed stream — verify size and SHA-256 before atomic promotion
        const finalSize = state.offset;
        const finalSha256 = state.prefixHash;
        if (request.expectedSize !== undefined && finalSize !== request.expectedSize) {
          await safeUnlink(partPath);
          await safeUnlink(metaPath);
          throw new Error(
            `Downloaded size mismatch: expected ${request.expectedSize}, got ${finalSize}`,
          );
        }
        if (state.totalBytes !== null && finalSize !== state.totalBytes) {
          throw new Error(`Incomplete download: expected ${state.totalBytes} bytes, got ${finalSize}`);
        }
        if (expectedSha256 && finalSha256 !== expectedSha256) {
          await safeUnlink(partPath);
          await safeUnlink(metaPath);
          throw new Error(
            `Download SHA-256 mismatch: expected ${expectedSha256}, got ${finalSha256}`,
          );
        }

        await noLinks(partPath);
        await fs.rename(partPath, destPath);
        await safeUnlink(metaPath);
        emitProgress('completed', finalSize, finalSize, 0, false, 'Download complete');

        return {
          operationId: control.operationId,
          destinationPath: destPath,
          bytesTransferred: finalSize,
          bytesDownloadedThisSession,
          totalBytes: finalSize,
          sha256: finalSha256,
          etag: state.etag,
          resumedFromBytes,
          httpRequests,
        };
      } catch (err) {
        if (err instanceof DownloadCancelledError) {
          await safeUnlink(partPath);
          await safeUnlink(metaPath);
          throw err;
        }
        if (err instanceof DownloadPausedError) {
          if (control.detached) {
            throw err;
          }
          await waitIfPaused(state.offset, request.expectedSize ?? state.totalBytes);
          continue;
        }

        const retryable = isRetryableDownloadError(err);
        attempt += 1;
        if (!retryable || attempt > maxRetries) {
          throw err;
        }

        const backoff = Math.min(maxBackoffMs, baseBackoffMs * 2 ** (attempt - 1));
        emitProgress(
          'retrying',
          state.offset,
          request.expectedSize ?? state.totalBytes,
          0,
          false,
          `Retrying download (attempt ${attempt}/${maxRetries})`,
        );
        await delay(backoff, undefined, { signal: request.signal }).catch(() => {
          throw new DownloadCancelledError();
        });
      }
    }
  }

  private async runSingleAttempt(ctx: {
    request: DownloadRequest;
    control: InternalTaskControl;
    state: VerifiedPartialState;
    partPath: string;
    attemptHeaders: Record<string, string>;
    allowLoopbackHttp: boolean;
    maxRedirects: number;
    stallTimeoutMs: number;
    maxBytes: number;
    persistMeta: () => Promise<void>;
    emitProgress: (
      phase: string,
      bytesTransferred: number,
      totalBytes: number | null,
      speedBps: number,
      paused: boolean,
      message: string,
    ) => void;
    onHttpRequest: () => void;
    onBytesDelta: (n: number) => void;
  }): Promise<{ kind: 'completed' } | { kind: 'paused' } | { kind: 'range-not-satisfiable' }> {
    const {
      request,
      control,
      state,
      partPath,
      attemptHeaders,
      allowLoopbackHttp,
      maxRedirects,
      stallTimeoutMs,
      maxBytes,
      persistMeta,
      emitProgress,
      onHttpRequest,
      onBytesDelta,
    } = ctx;

    // Resolve redirects manually
    let currentUrl = validateDownloadUrl(request.url, {
      allowLoopbackHttp,
      allowedHostnames: request.allowedHostnames,
    });

    let response: http.IncomingMessage | null = null;
    let activeReq: http.ClientRequest | null = null;

    for (let redirectCount = 0; ; redirectCount++) {
      onHttpRequest();
      const fetched = await this.openRequest(currentUrl, attemptHeaders, stallTimeoutMs, control);
      activeReq = fetched.req;
      response = fetched.res;

      const status = response.statusCode ?? 0;
      if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
        const location = response.headers.location;
        response.resume();
        response.destroy();
        if (!location) {
          throw new Error(`HTTP ${status} redirect missing Location header`);
        }
        if (redirectCount >= maxRedirects) {
          throw new Error(`Redirect limit exceeded (max ${maxRedirects} hops)`);
        }
        const nextUrl = new URL(location, currentUrl);
        currentUrl = validateDownloadUrl(nextUrl.href, {
          allowLoopbackHttp,
          allowedHostnames: request.allowedHostnames,
        });
        continue;
      }
      break;
    }

    const res = response!;
    const req = activeReq!;
    const status = res.statusCode ?? 0;

    if (status === 416) {
      res.resume();
      res.destroy();
      return { kind: 'range-not-satisfiable' };
    }

    if (status !== 200 && status !== 206) {
      res.resume();
      res.destroy();
      throw new DownloadHttpError(status);
    }

    const contentEncoding = res.headers['content-encoding'];
    if (contentEncoding && contentEncoding.toLowerCase() !== 'identity') {
      res.destroy();
      throw new Error(`Unexpected Content-Encoding on binary download: ${contentEncoding}`);
    }

    const responseEtag = typeof res.headers.etag === 'string' && res.headers.etag.length > 0 ? res.headers.etag : null;
    const rawContentLength = res.headers['content-length'];
    let contentLength: number | null = null;
    if (rawContentLength !== undefined) {
      if (!/^\d+$/.test(rawContentLength)) {
        res.destroy();
        throw new Error('Invalid Content-Length header');
      }
      contentLength = Number(rawContentLength);
      if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > maxBytes) {
        res.destroy();
        throw new Error('Content-Length exceeds maximum allowed size');
      }
    }

    let expectedTotalBytes: number | null = null;

    if (status === 206) {
      if (state.offset === 0) {
        res.destroy();
        throw new Error('Unexpected HTTP 206 Partial Content without Range request');
      }
      const rawContentRange = res.headers['content-range'];
      const parsedRange = typeof rawContentRange === 'string' ? parseContentRange(rawContentRange) : null;
      if (!parsedRange || parsedRange.start !== state.offset) {
        res.destroy();
        throw new Error(`Invalid Content-Range on HTTP 206: ${String(rawContentRange)}`);
      }
      if (parsedRange.total > maxBytes) {
        res.destroy();
        throw new Error('Declared Content-Range total exceeds maximum allowed size');
      }
      if (state.totalBytes !== null && parsedRange.total !== state.totalBytes) {
        res.destroy();
        throw new Error(
          `Content-Range total mismatch on HTTP 206: expected ${state.totalBytes}, got ${parsedRange.total}`,
        );
      }
      if (state.etag && responseEtag && responseEtag !== state.etag) {
        res.destroy();
        throw new Error('ETag changed on HTTP 206 partial response');
      }
      const expectedSliceLength = parsedRange.end - parsedRange.start + 1;
      if (contentLength !== null && contentLength !== expectedSliceLength) {
        res.destroy();
        throw new Error('Content-Length disagrees with Content-Range');
      }
      expectedTotalBytes = parsedRange.total;
      state.totalBytes = expectedTotalBytes;
      if (responseEtag) state.etag = responseEtag;
    } else {
      // HTTP 200: full body from byte 0 (fresh download or If-Range fallback after ETag change)
      if (res.headers['content-range']) {
        res.destroy();
        throw new Error('Unexpected Content-Range header on HTTP 200');
      }
      state.offset = 0;
      state.digest = createHash('sha256');
      state.prefixHash = EMPTY_SHA256;
      state.etag = responseEtag;
      expectedTotalBytes = contentLength;
      state.totalBytes = expectedTotalBytes;
    }

    if (
      request.expectedSize !== undefined &&
      expectedTotalBytes !== null &&
      expectedTotalBytes !== request.expectedSize
    ) {
      res.destroy();
      throw new Error(
        `Declared size mismatch: expected ${request.expectedSize}, server declared ${expectedTotalBytes}`,
      );
    }

    if (expectedTotalBytes !== null && expectedTotalBytes > maxBytes) {
      res.destroy();
      throw new Error('Download exceeds maximum allowed size');
    }

    // Open `.part` file: truncate on 200, keep existing prefix on 206
    const openFlags = state.offset === 0 ? 'w' : 'r+';
    const fileHandle = await fs.open(partPath, openFlags, 0o600);
    try {
      if (state.offset === 0) {
        await fileHandle.truncate(0);
      }
      await fileHandle.sync();
      await persistMeta();
    } catch (initErr) {
      await fileHandle.close().catch(() => {});
      req.destroy();
      res.destroy();
      throw initErr;
    }

    // Fresh per-attempt throttle instance that inherits current limit from control.throttle
    const attemptThrottle = new TokenBucketThrottle(control.throttle.getLimit());
    const origSetLimit = control.throttle.setLimit.bind(control.throttle);
    control.throttle.setLimit = (bps: number) => {
      origSetLimit(bps);
      attemptThrottle.setLimit(bps);
    };

    let flushResolve!: () => void;
    const flushedPromise = new Promise<void>((resolve) => {
      flushResolve = resolve;
    });
    control.waitPausedFlushed = () => flushedPromise;

    let abortReason: 'pause' | 'cancel' | 'detach' | 'stall' | null = null;
    let stallTimer: NodeJS.Timeout | null = null;

    const resetStallTimer = (): void => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        abortReason = 'stall';
        req.destroy(new DownloadStallError(stallTimeoutMs));
        res.destroy(new DownloadStallError(stallTimeoutMs));
        attemptThrottle.destroy(new DownloadStallError(stallTimeoutMs));
      }, stallTimeoutMs);
    };

    control.abortCurrentAttempt = (reason: 'pause' | 'cancel' | 'detach') => {
      abortReason = reason;
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      req.destroy();
      res.destroy();
      attemptThrottle.destroy();
    };

    resetStallTimer();
    res.on('error', (err) => {
      if (!attemptThrottle.destroyed) attemptThrottle.destroy(err);
    });
    res.on('aborted', () => {
      if (!attemptThrottle.destroyed) {
        attemptThrottle.destroy(new Error('Premature close: response aborted by server'));
      }
    });
    req.on('error', (err) => {
      if (!attemptThrottle.destroyed) attemptThrottle.destroy(err);
    });
    if (control.cancelled) {
      abortReason = 'cancel';
      req.destroy();
      res.destroy();
      attemptThrottle.destroy();
    } else if (control.paused) {
      abortReason = control.detached ? 'detach' : 'pause';
      req.destroy();
      res.destroy();
      attemptThrottle.destroy();
    } else {
      res.pipe(attemptThrottle);
    }

    let lastMetaBytes = state.offset;
    let lastMetaTime = Date.now();
    let speedWindowStart = Date.now();
    let speedWindowBytes = 0;
    let smoothedSpeed = 0;
    let streamError: unknown = null;

    try {
      for await (const rawChunk of attemptThrottle) {
        resetStallTimer();
        if (abortReason === 'cancel' || control.cancelled) {
          throw new DownloadCancelledError();
        }
        if (abortReason === 'pause' || abortReason === 'detach' || control.paused) {
          break;
        }
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (buf.length === 0) continue;

        const nextOffset = state.offset + buf.length;
        if (nextOffset > maxBytes) {
          throw new Error('Download body exceeded maximum allowed size');
        }
        if (request.expectedSize !== undefined && nextOffset > request.expectedSize) {
          throw new Error('Download body exceeded declared expectedSize');
        }
        if (expectedTotalBytes !== null && nextOffset > expectedTotalBytes) {
          throw new Error('Download body exceeded declared Content-Length');
        }

        let written = 0;
        while (written < buf.length) {
          const w = await fileHandle.write(buf, written, buf.length - written, state.offset + written);
          if (w.bytesWritten <= 0) throw new Error('Short write to partial download file');
          written += w.bytesWritten;
        }

        state.offset = nextOffset;
        state.digest.update(buf);
        state.prefixHash = state.digest.copy().digest('hex');
        onBytesDelta(buf.length);
        speedWindowBytes += buf.length;

        const now = Date.now();
        const dt = now - speedWindowStart;
        if (dt >= 100) {
          const instant = (speedWindowBytes * 1000) / dt;
          smoothedSpeed = smoothedSpeed === 0 ? instant : smoothedSpeed * 0.6 + instant * 0.4;
          speedWindowStart = now;
          speedWindowBytes = 0;
        }

        emitProgress(
          'downloading',
          state.offset,
          request.expectedSize ?? expectedTotalBytes,
          smoothedSpeed || (speedWindowBytes * 1000) / Math.max(1, now - speedWindowStart),
          false,
          'Downloading',
        );

        if (state.offset - lastMetaBytes >= META_CHECKPOINT_BYTES || now - lastMetaTime >= META_CHECKPOINT_MS) {
          await fileHandle.sync();
          await persistMeta();
          lastMetaBytes = state.offset;
          lastMetaTime = now;
        }
      }
    } catch (err) {
      streamError = err;
    } finally {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      control.abortCurrentAttempt = null;
      control.throttle.setLimit = origSetLimit;
      attemptThrottle.destroy();
      res.destroy();
      req.destroy();

      try {
        await fileHandle.sync();
      } catch {
        /* best effort sync on error */
      }
      await fileHandle.close().catch(() => {});

      if (!control.cancelled) {
        await persistMeta().catch(() => {});
      }

      control.waitPausedFlushed = null;
      flushResolve?.();
    }

    if (control.cancelled || abortReason === 'cancel') {
      throw new DownloadCancelledError();
    }
    if (abortReason === 'pause' || abortReason === 'detach' || control.paused) {
      return { kind: 'paused' };
    }
    if (abortReason === 'stall') {
      throw new DownloadStallError(stallTimeoutMs);
    }
    if (streamError) {
      throw streamError;
    }

    // Check if the stream terminated early without error
    if (expectedTotalBytes !== null && state.offset < expectedTotalBytes) {
      throw new Error(`Premature close: received ${state.offset} of ${expectedTotalBytes} bytes`);
    }

    return { kind: 'completed' };
  }

  private openRequest(
    url: URL,
    headers: Record<string, string>,
    stallTimeoutMs: number,
    control: InternalTaskControl,
  ): Promise<{ req: http.ClientRequest; res: http.IncomingMessage }> {
    return new Promise((resolve, reject) => {
      if (control.cancelled) {
        reject(new DownloadCancelledError());
        return;
      }
      if (control.paused) {
        reject(new DownloadPausedError());
        return;
      }

      const client = url.protocol === 'https:' ? https : http;
      let settled = false;
      let timer: NodeJS.Timeout | null = null;

      const finish = (err?: unknown, value?: { req: http.ClientRequest; res: http.IncomingMessage }): void => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        control.abortCurrentAttempt = null;
        if (err) reject(err);
        else resolve(value!);
      };

      const req = client.request(
        url,
        {
          method: 'GET',
          headers,
          agent: false,
        },
        (res) => {
          finish(undefined, { req, res });
        },
      );

      timer = setTimeout(() => {
        const err = new DownloadStallError(stallTimeoutMs);
        req.destroy(err);
        finish(err);
      }, stallTimeoutMs);

      control.abortCurrentAttempt = (reason) => {
        const err =
          reason === 'cancel' ? new DownloadCancelledError() : new DownloadPausedError();
        req.destroy();
        finish(err);
      };

      req.on('error', (err) => {
        finish(err);
      });

      req.end();
    });
  }
}

function isRetryableDownloadError(err: unknown): boolean {
  if (err instanceof DownloadStallError) return true;
  if (err instanceof DownloadHttpError) {
    return err.status === 429 || err.status === 500 || err.status === 502 || err.status === 503 || err.status === 504;
  }
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    if (
      code === 'ECONNRESET' ||
      code === 'ETIMEDOUT' ||
      code === 'EPIPE' ||
      code === 'ECONNREFUSED' ||
      code === 'EAI_AGAIN' ||
      code === 'ENOTFOUND' ||
      code === 'ERR_STREAM_PREMATURE_CLOSE'
    ) {
      return true;
    }
    if (/premature close|socket hang up|ECONNRESET|aborted/i.test(err.message)) {
      return true;
    }
  }
  return false;
}
