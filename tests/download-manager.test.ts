import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Readable } from 'node:stream';
import type { OperationProgress } from '../src/shared/lifecycle';
import {
  DownloadCancelledError,
  DownloadHttpError,
  DownloadPausedError,
  DownloadStallError,
  MIN_THROTTLE_BPS,
  ResumableDownloadManager,
  TokenBucketThrottle,
  validateDownloadUrl,
  type DownloadSidecarMeta,
} from '../src/main/download-manager';

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-dl-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function startServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    server,
    baseUrl,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe('W04 ResumableDownloadManager & TokenBucketThrottle', () => {
  it('downloads HTTP 200 payload, verifies SHA-256, and emits measurable OperationProgress', async () => {
    await withTempDir(async (dir) => {
      const payload = randomBytes(192 * 1024);
      const digest = sha256(payload);
      const etag = '"v1-etag"';

      const srv = await startServer((req, res) => {
        if (req.url === '/file.bin') {
          res.writeHead(200, {
            'Content-Length': String(payload.length),
            ETag: etag,
          });
          res.end(payload);
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        const manager = new ResumableDownloadManager({ allowLoopbackHttp: true });
        const dest = path.join(dir, 'file.bin');
        const events: OperationProgress[] = [];

        const result = await manager.download({
          url: `${srv.baseUrl}/file.bin`,
          destinationPath: dest,
          expectedSha256: digest,
          expectedSize: payload.length,
          onProgress: (p) => events.push(p),
        });

        assert.equal(result.sha256, digest);
        assert.equal(result.totalBytes, payload.length);
        assert.equal(result.bytesDownloadedThisSession, payload.length);
        assert.equal(result.resumedFromBytes, 0);
        assert.equal(result.httpRequests, 1);

        const actual = await fs.readFile(dest);
        assert.equal(sha256(actual), digest);

        // Verify sidecar and .part cleaned up
        await assert.rejects(fs.stat(`${dest}.part`));
        await assert.rejects(fs.stat(`${dest}.meta.json`));

        assert.ok(events.length >= 1);
        const finalEvent = events[events.length - 1]!;
        assert.equal(finalEvent.phase, 'completed');
        assert.equal(finalEvent.measurable, true);
        assert.equal(finalEvent.pausable, true);
        assert.equal(finalEvent.paused, false);
        assert.equal(finalEvent.bytesTransferred, payload.length);
      } finally {
        await srv.close();
      }
    });
  });

  it('supports pause -> simulated process restart -> resume via Range + If-Range/ETag', async () => {
    await withTempDir(async (dir) => {
      const payload = randomBytes(512 * 1024);
      const digest = sha256(payload);
      const etag = '"restart-resume-etag"';
      const receivedRanges: Array<{ range?: string; ifRange?: string }> = [];

      const srv = await startServer((req, res) => {
        const range = req.headers.range;
        const ifRange = req.headers['if-range'];
        receivedRanges.push({
          range: typeof range === 'string' ? range : undefined,
          ifRange: typeof ifRange === 'string' ? ifRange : undefined,
        });

        let start = 0;
        if (typeof range === 'string' && (!ifRange || ifRange === etag)) {
          const m = /^bytes=(\d+)-$/.exec(range);
          if (m) {
            start = Number(m[1]);
            res.writeHead(206, {
              'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
              'Content-Length': String(payload.length - start),
              ETag: etag,
            });
          }
        }
        if (!res.headersSent) {
          res.writeHead(200, {
            'Content-Length': String(payload.length),
            ETag: etag,
          });
        }

        // Drip chunks slowly so pause triggers cleanly mid-stream
        let cursor = start;
        const chunkSize = 16 * 1024;
        const timer = setInterval(() => {
          if (res.destroyed) {
            clearInterval(timer);
            return;
          }
          const end = Math.min(payload.length, cursor + chunkSize);
          res.write(payload.subarray(cursor, end));
          cursor = end;
          if (cursor >= payload.length) {
            clearInterval(timer);
            res.end();
          }
        }, 12);
        req.on('close', () => clearInterval(timer));
      });

      try {
        const dest = path.join(dir, 'large.bin');
        const manager1 = new ResumableDownloadManager({ allowLoopbackHttp: true });

        let pausedOnce = false;
        const task = manager1.start({
          url: `${srv.baseUrl}/large.bin`,
          destinationPath: dest,
          expectedSha256: digest,
          onProgress: (p) => {
            if (!pausedOnce && p.bytesTransferred >= 64 * 1024) {
              pausedOnce = true;
              void task.pause({ detach: true });
            }
          },
        });

        await assert.rejects(task.promise, (err: unknown) => err instanceof DownloadPausedError);

        // Verify .part and .meta.json persisted cleanly on disk
        const metaRaw = JSON.parse(await fs.readFile(`${dest}.meta.json`, 'utf8')) as DownloadSidecarMeta;
        const partStat = await fs.stat(`${dest}.part`);
        assert.equal(metaRaw.etag, etag);
        assert.equal(metaRaw.totalBytes, payload.length);
        assert.ok(metaRaw.prefixBytes >= 64 * 1024 && metaRaw.prefixBytes < payload.length);
        assert.equal(partStat.size, metaRaw.prefixBytes);

        // Simulate full Launcher restart with a brand-new ResumableDownloadManager instance
        const manager2 = new ResumableDownloadManager({ allowLoopbackHttp: true });
        const resumed = await manager2.download({
          url: `${srv.baseUrl}/large.bin`,
          destinationPath: dest,
          expectedSha256: digest,
        });

        assert.equal(resumed.sha256, digest);
        assert.equal(resumed.resumedFromBytes, metaRaw.prefixBytes);
        assert.equal(resumed.bytesDownloadedThisSession, payload.length - metaRaw.prefixBytes);
        assert.equal(receivedRanges.length, 2);
        assert.equal(receivedRanges[1]!.range, `bytes=${metaRaw.prefixBytes}-`);
        assert.equal(receivedRanges[1]!.ifRange, etag);
        assert.equal(sha256(await fs.readFile(dest)), digest);
      } finally {
        await srv.close();
      }
    });
  });

  it('handles HTTP 416 with 1 clean full restart, and fails if 416 repeats', async () => {
    await withTempDir(async (dir) => {
      const payload = randomBytes(64 * 1024);
      const digest = sha256(payload);
      let reqCount = 0;

      const srv = await startServer((req, res) => {
        reqCount += 1;
        if (req.url === '/recover-416') {
          if (req.headers.range) {
            res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` });
            res.end();
            return;
          }
          res.writeHead(200, { 'Content-Length': String(payload.length), ETag: '"ok"' });
          res.end(payload);
          return;
        }
        // Always 416 endpoint
        res.writeHead(416);
        res.end();
      });

      try {
        const dest = path.join(dir, 'r416.bin');
        // Pre-seed valid partial + sidecar so first request sends Range
        const prefix = payload.subarray(0, 16 * 1024);
        await fs.writeFile(`${dest}.part`, prefix);
        await fs.writeFile(
          `${dest}.meta.json`,
          JSON.stringify({
            schemaVersion: 1,
            url: `${srv.baseUrl}/recover-416`,
            etag: '"stale"',
            totalBytes: payload.length,
            prefixBytes: prefix.length,
            prefixHash: sha256(prefix),
            updatedAt: new Date().toISOString(),
          }),
        );

        const manager = new ResumableDownloadManager({ allowLoopbackHttp: true });
        const result = await manager.download({
          url: `${srv.baseUrl}/recover-416`,
          destinationPath: dest,
          expectedSha256: digest,
        });
        assert.equal(result.sha256, digest);
        assert.equal(reqCount, 2);

        // Persistent 416 must fail after 1 restart
        const dest2 = path.join(dir, 'always416.bin');
        await assert.rejects(
          manager.download({
            url: `${srv.baseUrl}/always-416`,
            destinationPath: dest2,
            maxRetries: 0,
          }),
          (err: unknown) => err instanceof DownloadHttpError && err.status === 416,
        );
      } finally {
        await srv.close();
      }
    });
  });

  it('retries HTTP 5xx with bounded exponential backoff and succeeds', async () => {
    await withTempDir(async (dir) => {
      const payload = randomBytes(32 * 1024);
      const digest = sha256(payload);
      let attempts = 0;

      const srv = await startServer((_req, res) => {
        attempts += 1;
        if (attempts <= 2) {
          res.writeHead(503);
          res.end('Service Unavailable');
          return;
        }
        res.writeHead(200, { 'Content-Length': String(payload.length), ETag: '"5xx-ok"' });
        res.end(payload);
      });

      try {
        const manager = new ResumableDownloadManager({
          allowLoopbackHttp: true,
          maxRetries: 3,
          baseBackoffMs: 25,
          maxBackoffMs: 100,
        });
        const dest = path.join(dir, 'retry.bin');
        const res = await manager.download({
          url: `${srv.baseUrl}/retry`,
          destinationPath: dest,
          expectedSha256: digest,
        });
        assert.equal(attempts, 3);
        assert.equal(res.sha256, digest);
      } finally {
        await srv.close();
      }
    });
  });

  it('handles ETag change via If-Range -> 200 full restart, and rejects wrong 206 Content-Range/ETag', async () => {
    await withTempDir(async (dir) => {
      const oldPayload = randomBytes(64 * 1024);
      const newPayload = randomBytes(64 * 1024);
      const newDigest = sha256(newPayload);

      const srv = await startServer((req, res) => {
        if (req.url === '/etag-changed') {
          // Server sees If-Range mismatch and returns 200 with full newPayload + new ETag
          res.writeHead(200, {
            'Content-Length': String(newPayload.length),
            ETag: '"etag-v2"',
          });
          res.end(newPayload);
          return;
        }
        if (req.url === '/bad-206-range') {
          // Misbehaving server sends wrong start offset in Content-Range
          res.writeHead(206, {
            'Content-Range': `bytes 0-${oldPayload.length - 1}/${oldPayload.length}`,
            'Content-Length': String(oldPayload.length),
            ETag: '"etag-v1"',
          });
          res.end(oldPayload);
          return;
        }
        if (req.url === '/bad-206-etag') {
          const offset = 16 * 1024;
          res.writeHead(206, {
            'Content-Range': `bytes ${offset}-${newPayload.length - 1}/${newPayload.length}`,
            'Content-Length': String(newPayload.length - offset),
            ETag: '"etag-DIFFERENT"',
          });
          res.end(newPayload.subarray(offset));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        const manager = new ResumableDownloadManager({ allowLoopbackHttp: true, maxRetries: 0 });
        const prefix = oldPayload.subarray(0, 16 * 1024);

        // Case 1: RFC If-Range ETag mismatch -> server responds 200 -> full clean restart succeeds
        const dest1 = path.join(dir, 'etag-changed.bin');
        await fs.writeFile(`${dest1}.part`, prefix);
        await fs.writeFile(
          `${dest1}.meta.json`,
          JSON.stringify({
            schemaVersion: 1,
            url: `${srv.baseUrl}/etag-changed`,
            etag: '"etag-v1"',
            totalBytes: oldPayload.length,
            prefixBytes: prefix.length,
            prefixHash: sha256(prefix),
            updatedAt: new Date().toISOString(),
          }),
        );
        const r1 = await manager.download({
          url: `${srv.baseUrl}/etag-changed`,
          destinationPath: dest1,
          expectedSha256: newDigest,
        });
        assert.equal(r1.sha256, newDigest);
        assert.equal(r1.etag, '"etag-v2"');

        // Case 2: Wrong Content-Range start on 206 -> rejected
        const dest2 = path.join(dir, 'bad-range.bin');
        await fs.writeFile(`${dest2}.part`, prefix);
        await fs.writeFile(
          `${dest2}.meta.json`,
          JSON.stringify({
            schemaVersion: 1,
            url: `${srv.baseUrl}/bad-206-range`,
            etag: '"etag-v1"',
            totalBytes: oldPayload.length,
            prefixBytes: prefix.length,
            prefixHash: sha256(prefix),
            updatedAt: new Date().toISOString(),
          }),
        );
        await assert.rejects(
          manager.download({
            url: `${srv.baseUrl}/bad-206-range`,
            destinationPath: dest2,
          }),
          /Invalid Content-Range/i,
        );

        // Case 3: Changed ETag on 206 -> rejected
        const dest3 = path.join(dir, 'bad-etag.bin');
        await fs.writeFile(`${dest3}.part`, prefix);
        await fs.writeFile(
          `${dest3}.meta.json`,
          JSON.stringify({
            schemaVersion: 1,
            url: `${srv.baseUrl}/bad-206-etag`,
            etag: '"etag-v1"',
            totalBytes: newPayload.length,
            prefixBytes: prefix.length,
            prefixHash: sha256(prefix),
            updatedAt: new Date().toISOString(),
          }),
        );
        await assert.rejects(
          manager.download({
            url: `${srv.baseUrl}/bad-206-etag`,
            destinationPath: dest3,
          }),
          /ETag changed on HTTP 206/i,
        );
      } finally {
        await srv.close();
      }
    });
  });

  it('enforces stall inactivity timeout without prematurely failing steady slow transfers', async () => {
    await withTempDir(async (dir) => {
      const steadyPayload = randomBytes(20 * 1024);
      const steadyDigest = sha256(steadyPayload);

      const srv = await startServer((req, res) => {
        if (req.url === '/stall') {
          res.writeHead(200, { 'Content-Length': '65536' });
          res.write(Buffer.alloc(4096, 1));
          // Intentionally never send remaining bytes
          return;
        }
        if (req.url === '/steady') {
          res.writeHead(200, { 'Content-Length': String(steadyPayload.length) });
          let offset = 0;
          const interval = setInterval(() => {
            if (res.destroyed) {
              clearInterval(interval);
              return;
            }
            const next = Math.min(steadyPayload.length, offset + 2048);
            res.write(steadyPayload.subarray(offset, next));
            offset = next;
            if (offset >= steadyPayload.length) {
              clearInterval(interval);
              res.end();
            }
          }, 40); // 10 chunks * 40ms = 400ms total (> 200ms stall timeout, but bytes arrive every 40ms!)
          req.on('close', () => clearInterval(interval));
        }
      });

      try {
        const manager = new ResumableDownloadManager({
          allowLoopbackHttp: true,
          stallTimeoutMs: 200,
          maxRetries: 0,
        });

        // Stalled download must time out promptly
        await assert.rejects(
          manager.download({
            url: `${srv.baseUrl}/stall`,
            destinationPath: path.join(dir, 'stall.bin'),
          }),
          (err: unknown) => err instanceof DownloadStallError,
        );

        // Steady slow download taking ~400ms (> 200ms stallTimeoutMs) MUST succeed because stall timer resets!
        const ok = await manager.download({
          url: `${srv.baseUrl}/steady`,
          destinationPath: path.join(dir, 'steady.bin'),
          expectedSha256: steadyDigest,
        });
        assert.equal(ok.sha256, steadyDigest);
      } finally {
        await srv.close();
      }
    });
  });

  it('caps throughput accurately via TokenBucketThrottle and supports dynamic setLimit()', async () => {
    await withTempDir(async (dir) => {
      // 384 KiB at 256 KiB/s (~1.5s nominal, accounting for small initial burst)
      const payload = randomBytes(384 * 1024);
      const digest = sha256(payload);

      const srv = await startServer((_req, res) => {
        res.writeHead(200, { 'Content-Length': String(payload.length) });
        res.end(payload);
      });

      try {
        const manager = new ResumableDownloadManager({
          allowLoopbackHttp: true,
          limitBytesPerSec: MIN_THROTTLE_BPS, // 256 KiB/s
        });
        const dest = path.join(dir, 'throttled.bin');
        const t0 = performance.now();
        const result = await manager.download({
          url: `${srv.baseUrl}/throttled.bin`,
          destinationPath: dest,
          expectedSha256: digest,
        });
        const elapsedSec = (performance.now() - t0) / 1000;
        const measuredBps = payload.length / elapsedSec;

        assert.equal(result.sha256, digest);
        // Should be visibly throttled near 256 KiB/s (not multi-hundred MB/s loopback speed!)
        assert.ok(
          elapsedSec >= 1.0,
          `Expected throttled download to take >= 1.0s at 256 KiB/s, took ${elapsedSec.toFixed(3)}s`,
        );
        assert.ok(
          measuredBps <= MIN_THROTTLE_BPS * 1.4,
          `Expected throughput <= ${(MIN_THROTTLE_BPS * 1.4).toFixed(0)} B/s, got ${measuredBps.toFixed(0)} B/s`,
        );

        // Verify dynamic setLimit() removes cap mid-stream on TokenBucketThrottle directly
        const throttle = new TokenBucketThrottle(MIN_THROTTLE_BPS);
        assert.equal(throttle.getLimit(), MIN_THROTTLE_BPS);
        const bigBuf = Buffer.alloc(512 * 1024, 0xab);
        const chunks: Buffer[] = [];
        const streamStart = performance.now();
        setTimeout(() => throttle.setLimit(0), 120);
        await new Promise<void>((resolve, reject) => {
          Readable.from([bigBuf])
            .pipe(throttle)
            .on('data', (c: Buffer) => chunks.push(c))
            .on('end', () => resolve())
            .on('error', reject);
        });
        const dynamicElapsedMs = performance.now() - streamStart;
        assert.equal(Buffer.concat(chunks).length, bigBuf.length);
        assert.ok(
          dynamicElapsedMs < 900,
          `Expected dynamic setLimit(0) to uncap immediately, took ${dynamicElapsedMs.toFixed(0)}ms`,
        );
      } finally {
        await srv.close();
      }
    });
  });

  it('enforces redirect cap (>5 hops), disallowed schemes, oversized body, hash mismatch, and cancel cleanup', async () => {
    await withTempDir(async (dir) => {
      const payload = randomBytes(32 * 1024);
      const digest = sha256(payload);

      const srv = await startServer((req, res) => {
        const m = /^\/redir\/(\d+)$/.exec(req.url ?? '');
        if (m) {
          const n = Number(m[1]);
          if (n > 0) {
            res.writeHead(302, { Location: `/redir/${n - 1}` });
            res.end();
            return;
          }
          res.writeHead(200, { 'Content-Length': String(payload.length) });
          res.end(payload);
          return;
        }
        if (req.url === '/cancel-slow') {
          res.writeHead(200, { 'Content-Length': String(512 * 1024) });
          const timer = setInterval(() => {
            if (res.destroyed) {
              clearInterval(timer);
              return;
            }
            res.write(Buffer.alloc(8192, 0xcd));
          }, 25);
          req.on('close', () => clearInterval(timer));
          return;
        }
        res.writeHead(200, { 'Content-Length': String(payload.length) });
        res.end(payload);
      });

      try {
        const manager = new ResumableDownloadManager({ allowLoopbackHttp: true, maxRetries: 0 });

        // Exactly 5 redirects -> succeeds
        const ok5 = await manager.download({
          url: `${srv.baseUrl}/redir/5`,
          destinationPath: path.join(dir, 'ok5.bin'),
          expectedSha256: digest,
        });
        assert.equal(ok5.sha256, digest);

        // 6 redirects (>5 cap) -> rejected
        await assert.rejects(
          manager.download({
            url: `${srv.baseUrl}/redir/6`,
            destinationPath: path.join(dir, 'fail6.bin'),
          }),
          /Redirect limit exceeded/i,
        );

        // Disallowed schemes
        assert.throws(() => validateDownloadUrl('file:///C:/Windows/win.ini'), /Disallowed/i);
        assert.throws(() => validateDownloadUrl('ftp://example.com/a.bin'), /Disallowed/i);
        assert.throws(
          () => validateDownloadUrl('http://example.com/a.bin', { allowLoopbackHttp: true }),
          /Disallowed/i,
        );

        // Oversized body
        await assert.rejects(
          manager.download({
            url: `${srv.baseUrl}/payload`,
            destinationPath: path.join(dir, 'oversized.bin'),
            maxBytes: 1024,
          }),
          /maximum allowed size/i,
        );

        // Hash mismatch
        await assert.rejects(
          manager.download({
            url: `${srv.baseUrl}/payload`,
            destinationPath: path.join(dir, 'badhash.bin'),
            expectedSha256: '0'.repeat(64),
          }),
          /SHA-256 mismatch/i,
        );

        // Cancel cleans up .part and .meta.json
        const cancelDest = path.join(dir, 'cancelled.bin');
        const task = manager.start({
          url: `${srv.baseUrl}/cancel-slow`,
          destinationPath: cancelDest,
          onProgress: (p) => {
            if (p.bytesTransferred >= 16 * 1024) task.cancel();
          },
        });
        await assert.rejects(task.promise, (err: unknown) => err instanceof DownloadCancelledError);
        await assert.rejects(fs.stat(`${cancelDest}.part`));
        await assert.rejects(fs.stat(`${cancelDest}.meta.json`));
      } finally {
        await srv.close();
      }
    });
  });
});
