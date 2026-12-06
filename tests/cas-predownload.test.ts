import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  CasClient,
  CasPreDownloadService,
  publishCasRelease,
  type CasTrustKeySet,
} from '../src/main/cas';

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-predl-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function writeTree(root: string, files: Record<string, Buffer | string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
}

function createTestKeyPair(): { keyId: string; privateKeyPem: string; trustKeys: CasTrustKeySet } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = 'frostveil-predl-key-1';
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    keyId,
    privateKeyPem,
    trustKeys: { [keyId]: { publicKeyPem } },
  };
}

async function startRepoServer(
  repoRoot: string,
  options: { dripChunkBytes?: number; dripIntervalMs?: number } = {},
): Promise<{
  baseUrl: string;
  requests: string[];
  close: () => Promise<void>;
}> {
  const requests: string[] = [];
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0]!;
    requests.push(urlPath);
    const rel = urlPath.replace(/^\/+/, '');
    const fileAbs = path.resolve(repoRoot, ...rel.split('/'));
    if (!fileAbs.startsWith(path.resolve(repoRoot))) {
      res.writeHead(403);
      res.end();
      return;
    }
    let data: Buffer;
    try {
      data = await fs.readFile(fileAbs);
    } catch {
      res.writeHead(404);
      res.end();
      return;
    }
    const etag = `"${sha256(data).slice(0, 16)}"`;
    const range = req.headers.range;
    const ifRange = req.headers['if-range'];
    let start = 0;
    if (typeof range === 'string' && (!ifRange || ifRange === etag)) {
      const m = /^bytes=(\d+)-$/.exec(range);
      if (m) {
        start = Number(m[1]);
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}`,
          'Content-Length': String(data.length - start),
          ETag: etag,
        });
      }
    }
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Length': String(data.length),
        ETag: etag,
      });
    }

    if (!options.dripChunkBytes) {
      res.end(data.subarray(start));
      return;
    }

    let cursor = start;
    const timer = setInterval(() => {
      if (res.destroyed) {
        clearInterval(timer);
        return;
      }
      const next = Math.min(data.length, cursor + options.dripChunkBytes!);
      res.write(data.subarray(cursor, next));
      cursor = next;
      if (cursor >= data.length) {
        clearInterval(timer);
        res.end();
      }
    }, options.dripIntervalMs ?? 15);
    req.on('close', () => clearInterval(timer));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe('W06 CasPreDownloadService', () => {
  it('stages future v2 without touching active v1 files, then cuts over cleanly with 0 network bytes', async () => {
    await withTempDir(async (dir) => {
      const { keyId, privateKeyPem, trustKeys } = createTestKeyPair();
      const repoDir = path.join(dir, 'repo');
      const v1Src = path.join(dir, 'v1');
      const v2Src = path.join(dir, 'v2');
      const casCacheDir = path.join(dir, 'cas-cache');
      const preDownloadDir = path.join(casCacheDir, 'cas-predownload');
      const targetDir = path.join(dir, 'target');

      const v1Config = Buffer.from('version=1.0.0\nmode=live\n');
      const v1Shared = randomBytes(64 * 1024);
      const v2Config = Buffer.from('version=2.0.0\nmode=upgraded\n');
      const v2NewAsset = randomBytes(96 * 1024);

      await writeTree(v1Src, {
        'Data/Frostveil/config.ini': v1Config,
        'Data/Textures/shared.dds': v1Shared,
      });
      await writeTree(v2Src, {
        'Data/Frostveil/config.ini': v2Config,
        'Data/Textures/shared.dds': v1Shared,
        'Data/Textures/season2.dds': v2NewAsset,
      });

      const pubV1 = await publishCasRelease({
        sourceDir: v1Src,
        outputDir: repoDir,
        releaseId: 'rel-1.0.0',
        version: '1.0.0',
        channel: 'stable',
        sequence: 1,
        keyId,
        privateKey: privateKeyPem,
        minimumLauncherVersion: '0.1.0',
      });
      const pubV2 = await publishCasRelease({
        sourceDir: v2Src,
        outputDir: repoDir,
        releaseId: 'rel-2.0.0',
        version: '2.0.0',
        channel: 'stable',
        sequence: 2,
        keyId,
        privateKey: privateKeyPem,
        minimumLauncherVersion: '0.1.0',
        eligible: true,
      });

      const srv = await startRepoServer(repoDir);
      try {
        // Install active v1
        const casClient = new CasClient({
          cacheDir: casCacheDir,
          baseUrl: srv.baseUrl,
          trustKeys,
          downloadOptions: { allowLoopbackHttp: true },
        });
        await casClient.sync(pubV1.envelope!, targetDir);

        // Snapshot active v1 files before pre-download
        const v1ConfigHash = sha256(await fs.readFile(path.join(targetDir, 'Data/Frostveil/config.ini')));
        const v1SharedHash = sha256(await fs.readFile(path.join(targetDir, 'Data/Textures/shared.dds')));

        const pd = new CasPreDownloadService({
          preDownloadDir,
          casCacheDir,
          baseUrl: srv.baseUrl,
          trustKeys,
          downloadOptions: { allowLoopbackHttp: true },
        });

        const checked = await pd.check(pubV2.envelope!);
        assert.equal(checked.phase, 'available');
        assert.equal(checked.targetVersion, '2.0.0');
        assert.equal(checked.canDownload, true);

        const staged = await pd.start();
        assert.equal(staged.phase, 'staged');
        assert.equal(staged.canApply, true);
        assert.equal(staged.bytesTransferred, staged.totalBytes);

        // Verify active v1 files are STILL byte-identical (pre-download never touches active game dir!)
        assert.equal(
          sha256(await fs.readFile(path.join(targetDir, 'Data/Frostveil/config.ini'))),
          v1ConfigHash,
        );
        assert.equal(
          sha256(await fs.readFile(path.join(targetDir, 'Data/Textures/shared.dds'))),
          v1SharedHash,
        );
        await assert.rejects(fs.stat(path.join(targetDir, 'Data/Textures/season2.dds')));

        // Cutover when idle & eligible: ZERO additional HTTP requests!
        const reqsBeforeApply = srv.requests.length;
        const applied = await pd.apply(targetDir);
        assert.equal(applied.version, '2.0.0');
        assert.equal(applied.bytesDownloaded, 0);
        assert.equal(applied.httpRequests, 0);
        assert.equal(srv.requests.length, reqsBeforeApply);

        // Verify v2 now active on disk
        assert.deepEqual(
          await fs.readFile(path.join(targetDir, 'Data/Frostveil/config.ini')),
          v2Config,
        );
        assert.deepEqual(
          await fs.readFile(path.join(targetDir, 'Data/Textures/season2.dds')),
          v2NewAsset,
        );
        assert.equal(pd.getState().phase, 'idle');
      } finally {
        await srv.close();
      }
    });
  });

  it('auto-pauses when game starts, survives Launcher restart, resumes cleanly, and supports cancel', async () => {
    await withTempDir(async (dir) => {
      const { keyId, privateKeyPem, trustKeys } = createTestKeyPair();
      const repoDir = path.join(dir, 'repo');
      const v2Src = path.join(dir, 'v2');
      const casCacheDir = path.join(dir, 'cas-cache');
      const preDownloadDir = path.join(casCacheDir, 'cas-predownload');

      await writeTree(v2Src, {
        'Data/Textures/big_pack.dds': randomBytes(384 * 1024),
      });

      const pubV2 = await publishCasRelease({
        sourceDir: v2Src,
        outputDir: repoDir,
        releaseId: 'rel-auto-pause',
        version: '2.1.0',
        channel: 'stable',
        sequence: 1,
        keyId,
        privateKey: privateKeyPem,
        minimumLauncherVersion: '0.1.0',
      });

      const srv = await startRepoServer(repoDir, { dripChunkBytes: 16 * 1024, dripIntervalMs: 15 });
      try {
        const pd1 = new CasPreDownloadService({
          preDownloadDir,
          casCacheDir,
          baseUrl: srv.baseUrl,
          trustKeys,
          downloadOptions: { allowLoopbackHttp: true },
        });
        await pd1.check(pubV2.envelope!);

        let triggeredGameStart = false;
        pd1.onStateChange((st) => {
          if (!triggeredGameStart && st.phase === 'downloading' && st.bytesTransferred >= 64 * 1024) {
            triggeredGameStart = true;
            void pd1.setGameRunning(true);
          }
        });

        const pausedState = await pd1.start();
        assert.equal(triggeredGameStart, true);
        assert.equal(pausedState.phase, 'paused');
        assert.equal(pausedState.paused, true);
        assert.ok(pausedState.bytesTransferred >= 64 * 1024);
        assert.ok(pausedState.bytesTransferred < pausedState.totalBytes);

        // Simulate Launcher restart with a brand-new CasPreDownloadService instance!
        const pd2 = new CasPreDownloadService({
          preDownloadDir,
          casCacheDir,
          baseUrl: srv.baseUrl,
          trustKeys,
          downloadOptions: { allowLoopbackHttp: true },
        });
        const recovered = await pd2.recoverFromDisk();
        assert.equal(recovered.phase, 'paused');
        assert.equal(recovered.targetVersion, '2.1.0');
        assert.ok(recovered.bytesTransferred >= 64 * 1024);

        // Resume completes staging cleanly
        const staged = await pd2.resume();
        assert.equal(staged.phase, 'staged');
        assert.equal(staged.canApply, true);

        // Cancel cleans up staging directory cleanly
        const cancelled = await pd2.cancel();
        assert.equal(cancelled.phase, 'cancelled');
        await assert.rejects(fs.stat(preDownloadDir));
      } finally {
        await srv.close();
      }
    });
  });

  it('rejects expired, revoked, ineligible, or game-running pre-download on apply()', async () => {
    await withTempDir(async (dir) => {
      const { keyId, privateKeyPem, trustKeys } = createTestKeyPair();
      const repoDir = path.join(dir, 'repo');
      const v2Src = path.join(dir, 'v2');
      const casCacheDir = path.join(dir, 'cas-cache');
      const preDownloadDir = path.join(casCacheDir, 'cas-predownload');
      const targetDir = path.join(dir, 'target');

      await writeTree(v2Src, { 'Data/Frostveil/update.ini': 'future-release' });

      const nowMs = Date.parse('2026-12-06T12:00:00.000Z');
      const activateAfter = '2026-12-07T12:00:00.000Z';
      const expiresAt = '2026-12-10T12:00:00.000Z';

      const pubFuture = await publishCasRelease({
        sourceDir: v2Src,
        outputDir: repoDir,
        releaseId: 'rel-future-gate',
        version: '3.0.0',
        channel: 'stable',
        sequence: 1,
        keyId,
        privateKey: privateKeyPem,
        minimumLauncherVersion: '0.1.0',
        createdAt: new Date(nowMs).toISOString(),
        expiresAt,
        activateAfter,
        eligible: true,
      });

      const srv = await startRepoServer(repoDir);
      try {
        const pd = new CasPreDownloadService({
          preDownloadDir,
          casCacheDir,
          baseUrl: srv.baseUrl,
          trustKeys,
          nowMs: () => nowMs,
          downloadOptions: { allowLoopbackHttp: true },
        });
        await pd.check(pubFuture.envelope!);
        const staged = await pd.start();
        assert.equal(staged.phase, 'staged');

        // 1. Blocked while game is running
        await assert.rejects(
          pd.apply(targetDir, {
            nowMs: Date.parse('2026-12-08T00:00:00.000Z'),
            isGameRunning: () => true,
          }),
          /Game is currently running/i,
        );

        // 2. Blocked before activateAfter timestamp
        await assert.rejects(
          pd.apply(targetDir, {
            nowMs: Date.parse('2026-12-06T18:00:00.000Z'),
          }),
          /cannot be activated before/i,
        );

        // 3. Blocked when checkEligible() returns false
        await assert.rejects(
          pd.apply(targetDir, {
            nowMs: Date.parse('2026-12-08T00:00:00.000Z'),
            checkEligible: () => false,
          }),
          /eligibility check/i,
        );

        // 4. Blocked when release is revoked at apply time
        await assert.rejects(
          pd.apply(targetDir, {
            nowMs: Date.parse('2026-12-08T00:00:00.000Z'),
            revokedReleaseIds: ['rel-future-gate'],
          }),
          /revoked/i,
        );

        // 5. Blocked when manifest is expired at apply time
        await assert.rejects(
          pd.apply(targetDir, {
            nowMs: Date.parse('2026-12-11T00:00:00.000Z'),
          }),
          /expired/i,
        );

        // 6. Blocked when trust key is revoked at apply time
        await assert.rejects(
          pd.apply(targetDir, {
            nowMs: Date.parse('2026-12-08T00:00:00.000Z'),
            trustKeys: { [keyId]: { publicKeyPem: trustKeys[keyId]!.publicKeyPem, revoked: true } },
          }),
          /Revoked CAS manifest signing key/i,
        );

        // 7. Succeeds cleanly once eligible, valid, not revoked, and game idle!
        const applied = await pd.apply(targetDir, {
          nowMs: Date.parse('2026-12-08T00:00:00.000Z'),
          isGameRunning: () => false,
        });
        assert.equal(applied.releaseId, 'rel-future-gate');
        assert.equal(
          await fs.readFile(path.join(targetDir, 'Data/Frostveil/update.ini'), 'utf8'),
          'future-release',
        );
      } finally {
        await srv.close();
      }
    });
  });
});
