import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {hashFile, noLinks} from '../files';
import {checkRoots, fileIdentity, PAYLOAD_LIMIT, type SandboxGrant} from '../installer/sandbox';
import {MetadataStore} from '../installer/metadata';
import {cancelled} from '../modpack/scanner';
import {object, releaseBinding, assetName, size, hash} from '../modpack/schema';
import type {PackageReference} from '../../shared/modpack-contracts';
import {DistributionTransport, HttpFailure} from './transport';
import {ByteRateLimiter, DownloadCancelledError, PauseResumeGate} from '../download-manager';

export interface DownloadProgress {
  asset: string;
  bytes: number;
  total: number;
  bytesPerSecond: number;
  attempt: number;
  state: 'downloading' | 'paused' | 'retrying' | 'verified';
}

interface Options {
  onProgress?: (p: DownloadProgress) => void | Promise<void>;
  attempts?: number;
  backoffMs?: number;
  writeChunk?: (h: fs.FileHandle, bytes: Uint8Array) => Promise<void>;
  pauseGate?: PauseResumeGate;
  rateLimiter?: ByteRateLimiter;
}

interface Partial {
  binding: string;
  etag: string | null;
  bytes: number;
  prefixHash: string;
  identity: string;
}

export class PackageDownloader {
  private busy = false;
  constructor(
    private grant: SandboxGrant,
    private transport: DistributionTransport,
    private options: Options = {}
  ) {
    if (!transport.testOnly && options.writeChunk) {
      throw Error('Production acquisition cannot override filesystem writes');
    }
  }

  async acquire(ref: PackageReference, signal?: AbortSignal): Promise<string> {
    if (this.busy) throw Error('Concurrent package acquisition refused');
    this.busy = true;
    try {
      return await this.download(ref, signal);
    } finally {
      this.busy = false;
    }
  }

  private async checked(file: string) {
    await checkRoots(this.grant);
    await noLinks(file);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > PAYLOAD_LIMIT) {
      throw Error('Unsafe download cache');
    }
    return stat;
  }

  private async resetPartial(partial: string, store: MetadataStore, meta: string, binding: string): Promise<Partial> {
    await this.checked(partial);
    const handle = await fs.open(partial, 'r+');
    try {
      await handle.truncate(0);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const fresh: Partial = {
      binding,
      etag: null,
      bytes: 0,
      prefixHash: createHash('sha256').update('').digest('hex'),
      identity: await fileIdentity(partial),
    };
    await store.write(meta, fresh);
    return fresh;
  }

  private async download(ref: PackageReference, signal?: AbortSignal) {
    releaseBinding({owner: ref.owner, repo: ref.repo, tag: ref.tag}, ref.packVersion);
    assetName(ref.assetName);
    size(ref.assetId, Number.MAX_SAFE_INTEGER);
    size(ref.size, PAYLOAD_LIMIT);
    hash(ref.sha256);
    if (ref.assetId < 1) throw Error('Invalid asset identity');
    await checkRoots(this.grant);
    cancelled(signal);

    const binding = createHash('sha256').update(JSON.stringify(ref)).digest('hex');
    const store = await MetadataStore.create(this.grant);
    const partial = path.join(this.grant.payloads, binding + '.partial');
    const meta = 'downloads/' + binding + '.json';
    const target = path.join(this.grant.payloads, ref.sha256 + '.bin');

    try {
      await this.checked(target);
      const h = await hashFile(target, PAYLOAD_LIMIT);
      if (h.size !== ref.size || h.sha256 !== ref.sha256) throw Error('Cached payload hash mismatch');
      return target;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }

    let saved: Partial | undefined;
    try {
      const raw = object(await store.read(meta), ['binding', 'etag', 'bytes', 'prefixHash', 'identity']);
      if (
        raw.binding !== binding ||
        (raw.etag !== null && (typeof raw.etag !== 'string' || !/^"[^"\r\n]{1,200}"$/.test(raw.etag))) ||
        typeof raw.identity !== 'string' ||
        !/^\d+:\d+$/.test(raw.identity)
      ) {
        throw Error('Invalid partial metadata');
      }
      size(raw.bytes, ref.size);
      hash(raw.prefixHash);
      saved = raw as Partial;
      await this.checked(partial);
      const h = await hashFile(partial, PAYLOAD_LIMIT);
      if ((await fileIdentity(partial)) !== saved.identity || h.size < saved.bytes) {
        throw Error('Partial identity/content changed');
      }
      if (h.size > saved.bytes) {
        const bytes = await fs.readFile(partial);
        if (createHash('sha256').update(bytes.subarray(0, saved.bytes)).digest('hex') !== saved.prefixHash) {
          throw Error('Partial authenticated prefix changed');
        }
        await this.checked(partial);
        if ((await fileIdentity(partial)) !== saved.identity) throw Error('Partial substituted during restart');
        const handle = await fs.open(partial, 'r+');
        try {
          await handle.truncate(saved.bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
      } else if (h.sha256 !== saved.prefixHash) {
        throw Error('Partial identity/content changed');
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      if (saved) throw Error('Partial evidence missing');
    }

    if (!saved) {
      let emptyExists = false;
      try {
        const stat = await this.checked(partial);
        if (stat.size !== 0) throw Error('Unknown partial conflict');
        emptyExists = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      if (!emptyExists) {
        const h = await fs.open(partial, 'wx', 0o600);
        try {
          await h.sync();
        } finally {
          await h.close();
        }
      }
      saved = {
        binding,
        etag: null,
        bytes: 0,
        prefixHash: createHash('sha256').update('').digest('hex'),
        identity: await fileIdentity(partial),
      };
      await store.write(meta, saved);
    }

    if (saved.bytes === ref.size) {
      cancelled(signal);
      await this.finalize(partial, target, ref, saved);
      return target;
    }

    const max = Math.min(Math.max(this.options.attempts ?? 3, 1), 4);
    const pauseGate = this.options.pauseGate;
    const rateLimiter = this.options.rateLimiter;
    let started = Date.now();
    let sessionBytes = 0;
    let reset416Used = false;

    for (let attempt = 1; attempt <= max; attempt++) {
      cancelled(signal);
      if (pauseGate?.isPaused()) {
        await this.options.onProgress?.({
          asset: ref.assetName,
          bytes: saved.bytes,
          total: ref.size,
          bytesPerSecond: 0,
          attempt,
          state: 'paused',
        });
        await pauseGate.waitIfPaused(signal);
        started = Date.now();
        sessionBytes = 0;
      }

      let handle: fs.FileHandle | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let pausedDuringAttempt = false;
      const attemptController = new AbortController();
      const onOuterAbort = () => attemptController.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) attemptController.abort(signal.reason);
        else signal.addEventListener('abort', onOuterAbort, {once: true});
      }
      const unsubPause = pauseGate?.onChange(paused => {
        if (paused) {
          pausedDuringAttempt = true;
          attemptController.abort('paused');
        }
      });

      try {
        await this.checked(partial);
        if ((await fileIdentity(partial)) !== saved.identity) throw Error('Partial identity changed');
        let offset: number = saved.etag ? saved.bytes : 0;
        const response = await this.transport.request(
          '/releases/assets/' + ref.assetId,
          attemptController.signal,
          offset ? {Range: 'bytes=' + offset + '-', 'If-Range': saved.etag!} : {}
        );

        if (response.status === 416 && offset > 0 && !reset416Used) {
          const contentRange = response.headers.get('content-range');
          await response.body?.cancel();
          if (contentRange && contentRange !== `bytes */${ref.size}`) {
            throw Error('Invalid 416 Content-Range');
          }
          reset416Used = true;
          saved = await this.resetPartial(partial, store, meta, binding);
          continue;
        }

        if (response.status !== 200 && response.status !== 206) {
          await response.body?.cancel();
          throw new HttpFailure(response.status);
        }
        if (!response.body) throw Error('Empty package response');
        reader = response.body.getReader();
        if (response.headers.get('content-encoding') && response.headers.get('content-encoding') !== 'identity') {
          throw Error('Encoded package transfer refused');
        }
        const etag = response.headers.get('etag');
        const strong = etag && /^"[^"\r\n]{1,200}"$/.test(etag) ? etag : null;
        if (response.status === 206) {
          if (
            !offset ||
            strong !== saved.etag ||
            response.headers.get('content-range') !== `bytes ${offset}-${ref.size - 1}/${ref.size}`
          ) {
            throw Error('Invalid Content-Range or changed ETag');
          }
        } else {
          offset = 0;
          if (response.headers.has('content-range')) throw Error('Unexpected Content-Range');
        }
        const length = response.headers.get('content-length');
        if (length !== null && (!/^\d+$/.test(length) || Number(length) !== ref.size - offset)) {
          throw Error('Content-Length mismatch');
        }

        handle = await fs.open(partial, 'r+');
        let bytes = offset;
        const digest = createHash('sha256');
        if (offset) {
          const existing = await fs.readFile(partial);
          digest.update(existing);
        }
        saved = {...saved, etag: strong, bytes: offset, prefixHash: digest.copy().digest('hex')};
        await store.write(meta, saved);
        if (!offset) await handle.truncate(0);
        await handle.sync();

        for (;;) {
          cancelled(signal);
          if (pauseGate?.isPaused()) {
            pausedDuringAttempt = true;
            break;
          }
          const chunk = await reader.read();
          if (chunk.done) break;
          if (bytes + chunk.value.length > ref.size) throw Error('Payload exceeds declared size');

          // Enforce configured bandwidth cap through shared ByteRateLimiter
          if (rateLimiter && rateLimiter.getLimit() > 0) {
            await rateLimiter.consume(chunk.value.length, attemptController.signal);
          }

          if (this.options.writeChunk) {
            await this.options.writeChunk(handle, chunk.value);
          } else {
            let written = 0;
            while (written < chunk.value.length) {
              const result = await handle.write(chunk.value, written, chunk.value.length - written, bytes + written);
              if (!result.bytesWritten) throw Error('Short download write');
              written += result.bytesWritten;
            }
          }
          bytes += chunk.value.length;
          sessionBytes += chunk.value.length;
          digest.update(chunk.value);
          await handle.sync();
          saved = {...saved, bytes, prefixHash: digest.copy().digest('hex')};
          await store.write(meta, saved);
          await this.options.onProgress?.({
            asset: ref.assetName,
            bytes,
            total: ref.size,
            bytesPerSecond: Math.round((sessionBytes * 1000) / Math.max(Date.now() - started, 1)),
            attempt,
            state: 'downloading',
          });
        }

        await handle.sync();
        await handle.close();
        handle = undefined;

        if (pausedDuringAttempt && !signal?.aborted) {
          await this.options.onProgress?.({
            asset: ref.assetName,
            bytes: saved.bytes,
            total: ref.size,
            bytesPerSecond: 0,
            attempt,
            state: 'paused',
          });
          await pauseGate?.waitIfPaused(signal);
          started = Date.now();
          sessionBytes = 0;
          attempt--; // Pause/resume does not consume retry budget
          continue;
        }

        cancelled(signal);
        if (bytes !== ref.size) throw Error('Interrupted incomplete payload');
        await this.finalize(partial, target, ref, saved);
        await this.options.onProgress?.({
          asset: ref.assetName,
          bytes,
          total: ref.size,
          bytesPerSecond: Math.round((sessionBytes * 1000) / Math.max(Date.now() - started, 1)),
          attempt,
          state: 'verified',
        });
        return target;
      } catch (e) {
        await handle?.close();
        if (signal?.aborted) throw Error('Download cancelled; authenticated partial evidence retained');
        if (pausedDuringAttempt || (pauseGate?.isPaused() && e instanceof DownloadCancelledError)) {
          await this.options.onProgress?.({
            asset: ref.assetName,
            bytes: saved.bytes,
            total: ref.size,
            bytesPerSecond: 0,
            attempt,
            state: 'paused',
          });
          await pauseGate?.waitIfPaused(signal);
          started = Date.now();
          sessionBytes = 0;
          attempt--;
          continue;
        }
        const retry =
          e instanceof HttpFailure
            ? [429, 500, 502, 503, 504].includes(e.status)
            : e instanceof TypeError ||
              (e as Error)?.name === 'TimeoutError' ||
              /terminated|fetch failed|incomplete|ECONNRESET/.test(e instanceof Error ? e.message : '');
        if (!retry || attempt === max) throw e;
        await this.options.onProgress?.({
          asset: ref.assetName,
          bytes: saved.bytes,
          total: ref.size,
          bytesPerSecond: 0,
          attempt,
          state: 'retrying',
        });
        await delay(Math.min(2000, (this.options.backoffMs ?? 100) * 2 ** (attempt - 1)), undefined, {signal});
      } finally {
        unsubPause?.();
        if (signal) signal.removeEventListener('abort', onOuterAbort);
        await reader?.cancel().catch(() => {});
        reader?.releaseLock();
      }
    }
    throw Error('Acquisition attempts exhausted');
  }

  private async finalize(partial: string, target: string, ref: PackageReference, saved: Partial) {
    await this.checked(partial);
    const h = await hashFile(partial, PAYLOAD_LIMIT);
    if (h.size !== ref.size || h.sha256 !== ref.sha256) throw Error('Final SHA256 mismatch');
    await checkRoots(this.grant);
    if ((await fileIdentity(partial)) !== saved.identity) throw Error('Partial substituted before final verification');
    let cached = false;
    try {
      await this.checked(target);
      const existing = await hashFile(target, PAYLOAD_LIMIT);
      if (existing.size !== ref.size || existing.sha256 !== ref.sha256) throw Error('Cache promotion conflict');
      cached = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    if (!cached) {
      const temporary = target + '.verified-' + randomUUID();
      await fs.copyFile(partial, temporary, fs.constants.COPYFILE_EXCL);
      await this.checked(temporary);
      const verified = await hashFile(temporary, PAYLOAD_LIMIT);
      if (verified.size !== ref.size || verified.sha256 !== ref.sha256) {
        throw Error('Cache preparation verification failed');
      }
      const handle = await fs.open(temporary, 'r+');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await checkRoots(this.grant);
      await fs.rename(temporary, target);
    }
    await this.checked(target);
    const actual = await hashFile(target, PAYLOAD_LIMIT);
    if (actual.size !== ref.size || actual.sha256 !== ref.sha256) throw Error('Final cache hash mismatch');
    const final = await fs.open(target, 'r+');
    try {
      await final.sync();
    } finally {
      await final.close();
    }
  }
}
