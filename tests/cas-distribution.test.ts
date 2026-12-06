import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import {
  assertCasRightsClearance,
  assertExclusiveCasOwnership,
  canFallbackToLegacy,
  CasClient,
  decompressCasBlobToFile,
  DEFAULT_CAS_MIGRATION_POLICY,
  gcCasCache,
  publishCasRelease,
  signCasManifest,
  verifyCasManifest,
  type CasManifestPayload,
  type CasTrustKeySet,
  type SignedCasManifestEnvelope,
} from '../src/main/cas';

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-cas-test-'));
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

async function startStaticRepoServer(
  repoRoot: string,
): Promise<{
  baseUrl: string;
  requestLog: Array<{ url: string; bytesSent: number }>;
  close: () => Promise<void>;
}> {
  const requestLog: Array<{ url: string; bytesSent: number }> = [];
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0]!;
    const rel = urlPath.replace(/^\/+/, '');
    const fileAbs = path.resolve(repoRoot, ...rel.split('/'));
    if (!fileAbs.startsWith(path.resolve(repoRoot))) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      const data = await fs.readFile(fileAbs);
      const etag = `"${sha256(data).slice(0, 16)}"`;
      requestLog.push({ url: urlPath, bytesSent: data.length });
      res.writeHead(200, {
        'Content-Length': String(data.length),
        ETag: etag,
      });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requestLog,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function createTestKeyPair(): { keyId: string; privateKeyPem: string; trustKeys: CasTrustKeySet } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = 'frostveil-cas-test-key-1';
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    keyId,
    privateKeyPem,
    trustKeys: { [keyId]: { publicKeyPem } },
  };
}

describe('W05 Per-File CAS Distribution', () => {
  it('installs v1 -> updates delta v2 (changed + added + removed + deduplicated) and measures exact bytes/HTTP requests', async () => {
    await withTempDir(async (dir) => {
      const { keyId, privateKeyPem, trustKeys } = createTestKeyPair();
      const repoDir = path.join(dir, 'repo');
      const v1Src = path.join(dir, 'src-v1');
      const v2Src = path.join(dir, 'src-v2');
      const cacheDir = path.join(dir, 'cas-cache');
      const targetDir = path.join(dir, 'game-target');

      const sharedLargeA = Buffer.concat([Buffer.from('STATIC-ASSET-A-'), randomBytes(128 * 1024)]);
      const sharedLargeB = Buffer.concat([Buffer.from('STATIC-ASSET-B-'), randomBytes(128 * 1024)]);
      const duplicatedContent = Buffer.concat([Buffer.from('DUPLICATED-CONTENT-'), randomBytes(48 * 1024)]);
      const mutableV1 = Buffer.from('frostveil-config-version=1\n'.repeat(200));
      const mutableV2 = Buffer.from('frostveil-config-version=2\n'.repeat(220));
      const removedInV2 = Buffer.from('obsolete-script-v1\n'.repeat(50));
      const addedInV2 = Buffer.concat([Buffer.from('NEW-MOD-V2-'), randomBytes(24 * 1024)]);

      await writeTree(v1Src, {
        'Data/Textures/world_a.dds': sharedLargeA,
        'Data/Meshes/hero_b.nif': sharedLargeB,
        'Data/Frostveil/dup1.ini': duplicatedContent,
        'Data/Frostveil/dup2.ini': duplicatedContent, // identical blob -> deduplicated!
        'Data/Frostveil/config.ini': mutableV1,
        'Data/Scripts/obsolete.pex': removedInV2,
      });

      await writeTree(v2Src, {
        'Data/Textures/world_a.dds': sharedLargeA, // unchanged
        'Data/Meshes/hero_b.nif': sharedLargeB, // unchanged
        'Data/Frostveil/dup1.ini': duplicatedContent, // unchanged
        'Data/Frostveil/dup2.ini': duplicatedContent, // unchanged
        'Data/Frostveil/dup3.ini': duplicatedContent, // added path reusing existing cached blob!
        'Data/Frostveil/config.ini': mutableV2, // changed
        'Data/Scripts/new_feature.pex': addedInV2, // added
      });

      // Dry-run inventory first (must not create repoDir/latest.json)
      const dry = await publishCasRelease({
        sourceDir: v1Src,
        outputDir: repoDir,
        releaseId: 'rel-1.0.0',
        version: '1.0.0',
        channel: 'stable',
        sequence: 1,
        keyId,
        minimumLauncherVersion: '0.1.0',
        dryRun: true,
      });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.inventory.totalFiles, 6);
      assert.equal(dry.inventory.uniqueBlobs, 5);
      assert.equal(dry.inventory.deduplicatedFiles, 1);
      await assert.rejects(fs.stat(path.join(repoDir, 'latest.json')));

      // Publish v1 & v2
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
      assert.equal(pubV1.blobsWritten, 5);
      assert.equal(pubV1.verifiedBlobs, 5);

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
        removedPaths: ['Data/Scripts/obsolete.pex'],
      });
      // Reused 3 unchanged unique blobs from v1, wrote only 2 new blobs (mutableV2 + addedInV2)
      assert.equal(pubV2.blobsReused, 3);
      assert.equal(pubV2.blobsWritten, 2);

      const srv = await startStaticRepoServer(repoDir);
      try {
        const client = new CasClient({
          cacheDir,
          baseUrl: srv.baseUrl,
          trustKeys,
          currentLauncherVersion: '0.1.35',
          downloadOptions: { allowLoopbackHttp: true },
        });

        // Install v1
        const r1 = await client.sync(pubV1.envelope!, targetDir);
        assert.equal(r1.filesApplied, 6);
        assert.equal(r1.blobsDownloaded, 5); // dup1 & dup2 downloaded ONCE!
        assert.equal(r1.httpRequests, 5);

        // Verify no hardlinks between target file and immutable cache blob
        const targetStat = await fs.lstat(path.join(targetDir, 'Data/Textures/world_a.dds'));
        assert.equal(targetStat.nlink, 1);

        // Update v1 -> v2
        const r2 = await client.sync(pubV2.envelope!, targetDir);
        assert.equal(r2.filesUnchanged, 4); // world_a, hero_b, dup1, dup2
        assert.equal(r2.filesApplied, 3); // config.ini, new_feature.pex, dup3.ini
        assert.equal(r2.filesRemoved, 1); // obsolete.pex
        assert.equal(r2.blobsDownloaded, 2); // ONLY mutableV2 + addedInV2! dup3 reused cache!
        assert.equal(r2.blobsReusedFromCache, 1); // dup3 reused cached blob!
        assert.equal(r2.httpRequests, 2);
        assert.ok(
          r2.bytesDownloaded < r1.bytesDownloaded * 0.2,
          `Expected v2 delta bytes (${r2.bytesDownloaded}) << v1 bytes (${r1.bytesDownloaded})`,
        );

        // Verify v2 disk contents
        assert.deepEqual(
          await fs.readFile(path.join(targetDir, 'Data/Frostveil/config.ini')),
          mutableV2,
        );
        assert.deepEqual(
          await fs.readFile(path.join(targetDir, 'Data/Frostveil/dup3.ini')),
          duplicatedContent,
        );
        assert.deepEqual(
          await fs.readFile(path.join(targetDir, 'Data/Scripts/new_feature.pex')),
          addedInV2,
        );
        await assert.rejects(fs.stat(path.join(targetDir, 'Data/Scripts/obsolete.pex')));

        console.log(
          `[CAS METRICS] v1 full: ${r1.bytesDownloaded} B (${r1.httpRequests} HTTP reqs) -> v2 delta: ${r2.bytesDownloaded} B (${r2.httpRequests} HTTP reqs)`,
        );
      } finally {
        await srv.close();
      }
    });
  });

  it('repairs corrupt cached blob + corrupt target file cleanly', async () => {
    await withTempDir(async (dir) => {
      const { keyId, privateKeyPem, trustKeys } = createTestKeyPair();
      const repoDir = path.join(dir, 'repo');
      const srcDir = path.join(dir, 'src');
      const cacheDir = path.join(dir, 'cache');
      const targetDir = path.join(dir, 'target');

      const original = Buffer.from('important-frostveil-script-payload-v1\n'.repeat(100));
      await writeTree(srcDir, { 'Data/Scripts/core.pex': original });

      const pub = await publishCasRelease({
        sourceDir: srcDir,
        outputDir: repoDir,
        releaseId: 'rel-repair-1',
        version: '1.0.0',
        channel: 'stable',
        sequence: 1,
        keyId,
        privateKey: privateKeyPem,
        minimumLauncherVersion: '0.1.0',
      });

      const srv = await startStaticRepoServer(repoDir);
      try {
        const client = new CasClient({
          cacheDir,
          baseUrl: srv.baseUrl,
          trustKeys,
          downloadOptions: { allowLoopbackHttp: true },
        });
        await client.sync(pub.envelope!, targetDir);

        // Corrupt BOTH cached blob and installed target file
        const blobFile = pub.manifestPayload.files[0]!;
        const cachedBlobPath = path.join(cacheDir, ...blobFile.blobPath!.split('/'));
        await fs.writeFile(cachedBlobPath, Buffer.from('CORRUPTED-BLOB-DATA'));
        await fs.writeFile(path.join(targetDir, 'Data/Scripts/core.pex'), Buffer.from('CORRUPT'));

        const repaired = await client.sync(pub.envelope!, targetDir, { forceFullVerify: true });
        assert.equal(repaired.blobsDownloaded, 1);
        assert.equal(repaired.filesApplied, 1);
        assert.deepEqual(
          await fs.readFile(path.join(targetDir, 'Data/Scripts/core.pex')),
          original,
        );
      } finally {
        await srv.close();
      }
    });
  });

  it('rejects tampered, expired, stale-sequence manifests and allows compensating rollback via higher sequence', async () => {
    await withTempDir(async (dir) => {
      const { keyId, privateKeyPem, trustKeys } = createTestKeyPair();
      const repoDir = path.join(dir, 'repo');
      const v1Src = path.join(dir, 'v1');
      const v2Src = path.join(dir, 'v2');
      const cacheDir = path.join(dir, 'cache');
      const targetDir = path.join(dir, 'target');

      const v1Data = Buffer.from('known-good-v1-data');
      const v2Data = Buffer.from('buggy-v2-data');
      await writeTree(v1Src, { 'Data/Frostveil/app.ini': v1Data });
      await writeTree(v2Src, { 'Data/Frostveil/app.ini': v2Data });

      const pubV1 = await publishCasRelease({
        sourceDir: v1Src,
        outputDir: repoDir,
        releaseId: 'rel-1',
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
        releaseId: 'rel-2',
        version: '2.0.0',
        channel: 'stable',
        sequence: 2,
        keyId,
        privateKey: privateKeyPem,
        minimumLauncherVersion: '0.1.0',
      });

      // Tampered payload rejected
      const tampered: SignedCasManifestEnvelope = structuredClone(pubV2.envelope!);
      tampered.payload.version = '2.0.1';
      assert.throws(
        () => verifyCasManifest(tampered, { trustKeys }),
        /signature verification failed/i,
      );

      // Expired manifest rejected
      const expiredPayload: CasManifestPayload = {
        ...pubV2.manifestPayload,
        createdAt: '2020-01-01T00:00:00.000Z',
        expiresAt: '2020-01-02T00:00:00.000Z',
      };
      const expiredEnv = signCasManifest(expiredPayload, keyId, privateKeyPem);
      assert.throws(() => verifyCasManifest(expiredEnv, { trustKeys }), /expired/i);

      const srv = await startStaticRepoServer(repoDir);
      try {
        const client = new CasClient({
          cacheDir,
          baseUrl: srv.baseUrl,
          trustKeys,
          downloadOptions: { allowLoopbackHttp: true },
        });
        await client.sync(pubV1.envelope!, targetDir);
        await client.sync(pubV2.envelope!, targetDir);

        // Stale sequence (1 < 2) rejected by anti-rollback ledger!
        await assert.rejects(client.sync(pubV1.envelope!, targetDir), /anti-rollback/i);

        // Compensating rollback release: higher monotonic sequence (3 > 2) pointing to v1 blob hash!
        const rollbackPayload: CasManifestPayload = {
          ...pubV1.manifestPayload,
          releaseId: 'rel-3-rollback-to-1',
          version: '1.0.0',
          sequence: 3,
        };
        const rollbackEnv = signCasManifest(rollbackPayload, keyId, privateKeyPem);
        const rbRes = await client.sync(rollbackEnv, targetDir);
        assert.equal(rbRes.sequence, 3);
        assert.equal(rbRes.bytesDownloaded, 0); // Reused v1 blob from immutable cache!
        assert.deepEqual(
          await fs.readFile(path.join(targetDir, 'Data/Frostveil/app.ini')),
          v1Data,
        );
      } finally {
        await srv.close();
      }
    });
  });

  it('rejects rights-clearance violations, path traversal, symlinks, case collisions, and decompression bombs', async () => {
    await withTempDir(async (dir) => {
      const { keyId, privateKeyPem, trustKeys } = createTestKeyPair();

      // 1. Rights-clearance refusal of restricted Bethesda/Steam core files
      for (const forbidden of [
        'SkyrimSE.exe',
        'Data/Skyrim.esm',
        'Data/Update.esm',
        'Data/Dawnguard.esm',
        'Data/HearthFires.esm',
        'Data/Dragonborn.esm',
        'Data/Skyrim - Textures0.bsa',
        'bink2w64.dll',
        'steam_api64.dll',
      ]) {
        assert.throws(() => assertCasRightsClearance(forbidden), /Rights-clearance refusal/i);
      }

      const forbiddenSrc = path.join(dir, 'bad-rights');
      await writeTree(forbiddenSrc, { 'Data/Skyrim.esm': Buffer.from('not-allowed') });
      await assert.rejects(
        publishCasRelease({
          sourceDir: forbiddenSrc,
          outputDir: path.join(dir, 'out-bad'),
          releaseId: 'bad-1',
          version: '1.0.0',
          channel: 'stable',
          sequence: 1,
          keyId,
          privateKey: privateKeyPem,
          minimumLauncherVersion: '0.1.0',
        }),
        /Rights-clearance refusal/i,
      );

      // 2. Path traversal in manifest rejected
      const now = new Date();
      const later = new Date(now.getTime() + 86_400_000);
      const traversalPayload: CasManifestPayload = {
        schemaVersion: 1,
        releaseId: 'bad-trav',
        version: '1.0.0',
        channel: 'stable',
        sequence: 1,
        createdAt: now.toISOString(),
        expiresAt: later.toISOString(),
        minimumLauncherVersion: '0.1.0',
        files: [
          {
            path: '../escape.txt',
            sha256: sha256(Buffer.from('x')),
            size: 1,
            encoding: 'identity',
            transportSha256: sha256(Buffer.from('x')),
            transportSize: 1,
            ownership: 'frostveil-managed',
            deletePolicy: 'owned-only',
          },
        ],
        removedPaths: [],
      };
      assert.throws(() => signCasManifest(traversalPayload, keyId, privateKeyPem), /Unsafe path/i);

      // 3. Case-insensitive collision in manifest rejected
      const content = Buffer.from('abc');
      const h = sha256(content);
      const collisionPayload: CasManifestPayload = {
        ...traversalPayload,
        releaseId: 'bad-case',
        files: [
          {
            path: 'Data/Frostveil/Config.ini',
            sha256: h,
            size: 3,
            encoding: 'identity',
            transportSha256: h,
            transportSize: 3,
            ownership: 'frostveil-managed',
            deletePolicy: 'owned-only',
          },
          {
            path: 'data/frostveil/config.ini',
            sha256: h,
            size: 3,
            encoding: 'identity',
            transportSha256: h,
            transportSize: 3,
            ownership: 'frostveil-managed',
            deletePolicy: 'owned-only',
          },
        ],
      };
      assert.throws(
        () => signCasManifest(collisionPayload, keyId, privateKeyPem),
        /Case-insensitive path collision/i,
      );

      // 4. Symlink/junction rejection in publisher inventory
      const symSrc = path.join(dir, 'sym-src');
      const externalDir = path.join(dir, 'external-dir');
      await writeTree(externalDir, { 'leak.ini': 'secret' });
      await fs.mkdir(path.join(symSrc, 'Data'), { recursive: true });
      await fs.symlink(externalDir, path.join(symSrc, 'Data', 'Linked'), 'junction');
      await assert.rejects(
        publishCasRelease({
          sourceDir: symSrc,
          outputDir: path.join(dir, 'out-sym'),
          releaseId: 'bad-sym',
          version: '1.0.0',
          channel: 'stable',
          sequence: 1,
          keyId,
          privateKey: privateKeyPem,
          minimumLauncherVersion: '0.1.0',
        }),
        /Symlink rejected/i,
      );

      // 5. Decompression bomb rejected at BOTH manifest validation AND streaming decompression
      const bombRaw = Buffer.alloc(2 * 1024 * 1024, 0); // 2 MiB of zeros compresses to < 200 bytes!
      const bombZst = zstdCompressSync(bombRaw);
      assert.ok(bombZst.length < 1024);

      const bombManifestPayload: CasManifestPayload = {
        ...traversalPayload,
        releaseId: 'bad-bomb',
        files: [
          {
            path: 'Data/Frostveil/bomb.bin',
            sha256: sha256(bombRaw),
            size: bombRaw.length,
            encoding: 'zstd',
            transportSha256: sha256(bombZst),
            transportSize: bombZst.length,
            ownership: 'frostveil-managed',
            deletePolicy: 'owned-only',
          },
        ],
      };
      // Manifest validation rejects expansion ratio > 100x
      assert.throws(
        () => signCasManifest(bombManifestPayload, keyId, privateKeyPem),
        /expansion ratio exceeded/i,
      );

      // Streaming decompression rejects blob that expands beyond declared size / hard limit
      const bombBlobPath = path.join(dir, 'bomb.zst');
      await fs.writeFile(bombBlobPath, bombZst);
      await assert.rejects(
        decompressCasBlobToFile(
          bombBlobPath,
          path.join(dir, 'bomb.out'),
          {
            encoding: 'zstd',
            size: 1024, // maliciously claims only 1 KiB
            sha256: sha256(Buffer.alloc(1024)),
          },
          4096,
        ),
        /Decompression bomb \/ output size limit exceeded/i,
      );

      // Verify trustKeys unused lint clean
      assert.ok(trustKeys[keyId]);
    });
  });

  it('rolls back cleanly on mid-commit failure preserving v1, preserves unowned user files, enforces gameRunning() gate & legacy policy', async () => {
    await withTempDir(async (dir) => {
      const { keyId, privateKeyPem, trustKeys } = createTestKeyPair();
      const repoDir = path.join(dir, 'repo');
      const v1Src = path.join(dir, 'v1');
      const v2Src = path.join(dir, 'v2');
      const cacheDir = path.join(dir, 'cache');
      const targetDir = path.join(dir, 'target');

      await writeTree(v1Src, {
        'Data/Frostveil/a.ini': 'v1-a',
        'Data/Frostveil/b.ini': 'v1-b',
        'Data/Frostveil/old-owned.ini': 'v1-owned-removable',
      });
      await writeTree(v2Src, {
        'Data/Frostveil/a.ini': 'v2-a',
        'Data/Frostveil/b.ini': 'v2-b',
        'Data/Frostveil/c.ini': 'v2-c-new',
      });

      const pubV1 = await publishCasRelease({
        sourceDir: v1Src,
        outputDir: repoDir,
        releaseId: 'rb-v1',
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
        releaseId: 'rb-v2',
        version: '2.0.0',
        channel: 'stable',
        sequence: 2,
        keyId,
        privateKey: privateKeyPem,
        minimumLauncherVersion: '0.1.0',
        removedPaths: ['Data/Frostveil/old-owned.ini', 'Data/Frostveil/user-custom.ini'],
      });

      const srv = await startStaticRepoServer(repoDir);
      try {
        let isRunning = false;
        let failAtSecondFile = false;

        const client = new CasClient({
          cacheDir,
          baseUrl: srv.baseUrl,
          trustKeys,
          downloadOptions: { allowLoopbackHttp: true },
          gameRunning: () => isRunning,
          onBeforeCommitFile: (_rel, idx) => {
            if (failAtSecondFile && idx === 1) {
              throw new Error('Simulated mid-commit disk failure');
            }
          },
        });

        await client.sync(pubV1.envelope!, targetDir);

        // Drop an unowned user file at a path listed in v2's removedPaths
        await writeTree(targetDir, { 'Data/Frostveil/user-custom.ini': 'player-personal-notes' });

        // gameRunning() gate refuses sync
        isRunning = true;
        await assert.rejects(client.sync(pubV2.envelope!, targetDir), /Game is currently running/i);
        isRunning = false;

        // Simulated mid-commit failure after file 0 -> automatic rollback preserves v1 byte-for-byte!
        failAtSecondFile = true;
        await assert.rejects(
          client.sync(pubV2.envelope!, targetDir),
          /Simulated mid-commit disk failure/i,
        );
        failAtSecondFile = false;

        assert.equal(await fs.readFile(path.join(targetDir, 'Data/Frostveil/a.ini'), 'utf8'), 'v1-a');
        assert.equal(await fs.readFile(path.join(targetDir, 'Data/Frostveil/b.ini'), 'utf8'), 'v1-b');
        assert.equal(
          await fs.readFile(path.join(targetDir, 'Data/Frostveil/old-owned.ini'), 'utf8'),
          'v1-owned-removable',
        );
        await assert.rejects(fs.stat(path.join(targetDir, 'Data/Frostveil/c.ini')));

        // Now perform clean v2 commit: owned removed file deleted, unowned user file PRESERVED!
        const okV2 = await client.sync(pubV2.envelope!, targetDir);
        assert.equal(okV2.filesRemoved, 1);
        assert.deepEqual(okV2.skippedUnownedRemovals, ['Data/Frostveil/user-custom.ini']);
        assert.equal(
          await fs.readFile(path.join(targetDir, 'Data/Frostveil/user-custom.ini'), 'utf8'),
          'player-personal-notes',
        );
        await assert.rejects(fs.stat(path.join(targetDir, 'Data/Frostveil/old-owned.ini')));

        // Legacy Compatibility Contract assertions
        assert.equal(DEFAULT_CAS_MIGRATION_POLICY.allowFallbackOnIntegrityFailure, false);
        assert.equal(canFallbackToLegacy('cas-endpoint-unavailable'), true);
        assert.equal(canFallbackToLegacy('signature-invalid'), false);
        assert.equal(canFallbackToLegacy('hash-mismatch'), false);
        assert.throws(
          () => assertExclusiveCasOwnership(['Data/Frostveil/a.ini'], ['data/frostveil/a.ini']),
          /Exclusive CAS path ownership conflict/i,
        );
      } finally {
        await srv.close();
      }
    });
  });

  it('GC dry-run & live protects active, in-flight, predownload, rollback blobs and NEVER touches backups', async () => {
    await withTempDir(async (dir) => {
      const { keyId, privateKeyPem, trustKeys } = createTestKeyPair();
      const repoDir = path.join(dir, 'repo');
      const v1Src = path.join(dir, 'v1');
      const v2Src = path.join(dir, 'v2');
      const cacheDir = path.join(dir, 'cache');
      const targetDir = path.join(dir, 'target');

      await writeTree(v1Src, { 'Data/Frostveil/a.ini': Buffer.from('v1-active-content-A') });
      await writeTree(v2Src, { 'Data/Frostveil/a.ini': Buffer.from('v2-active-content-B') });

      const pubV1 = await publishCasRelease({
        sourceDir: v1Src,
        outputDir: repoDir,
        releaseId: 'gc-v1',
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
        releaseId: 'gc-v2',
        version: '2.0.0',
        channel: 'stable',
        sequence: 2,
        keyId,
        privateKey: privateKeyPem,
        minimumLauncherVersion: '0.1.0',
      });

      const srv = await startStaticRepoServer(repoDir);
      try {
        const client = new CasClient({
          cacheDir,
          baseUrl: srv.baseUrl,
          trustKeys,
          downloadOptions: { allowLoopbackHttp: true },
        });
        await client.sync(pubV1.envelope!, targetDir);
        await client.sync(pubV2.envelope!, targetDir);

        // Seed an orphan blob, a predownload-protected blob, and verify original backup exists
        const orphanHash = sha256(Buffer.from('orphan-blob'));
        const preDlHash = sha256(Buffer.from('predownload-protected-blob'));
        await fs.writeFile(path.join(cacheDir, 'blobs', `${orphanHash}.zst`), Buffer.alloc(4096, 1));
        await fs.writeFile(path.join(cacheDir, 'blobs', `${preDlHash}.zst`), Buffer.alloc(2048, 2));

        const pdDir = path.join(cacheDir, 'cas-predownload');
        await fs.mkdir(pdDir, { recursive: true });
        await fs.writeFile(
          path.join(pdDir, 'staged-manifest.json'),
          JSON.stringify({ payload: { files: [{ sha256: preDlHash }] } }),
        );

        // Dry run must NOT delete anything
        const dryGc = await gcCasCache({ cacheDir, dryRun: true });
        assert.equal(dryGc.dryRun, true);
        assert.deepEqual(dryGc.reclaimableBlobs, [`${orphanHash}.zst`]);
        assert.equal(dryGc.deletedBlobs.length, 0);
        assert.equal(dryGc.backupsTouched, 0);
        await fs.stat(path.join(cacheDir, 'blobs', `${orphanHash}.zst`));

        // Live GC deletes ONLY orphan, preserves active (v2), rollback (v1), predownload, AND backups!
        const liveGc = await gcCasCache({ cacheDir, dryRun: false });
        assert.deepEqual(liveGc.deletedBlobs, [`${orphanHash}.zst`]);
        assert.equal(liveGc.backupsTouched, 0);
        await assert.rejects(fs.stat(path.join(cacheDir, 'blobs', `${orphanHash}.zst`)));
        await fs.stat(path.join(cacheDir, 'blobs', `${preDlHash}.zst`));
        await fs.stat(path.join(cacheDir, 'blobs', `${pubV1.manifestPayload.files[0]!.sha256}.zst`));
        await fs.stat(path.join(cacheDir, 'blobs', `${pubV2.manifestPayload.files[0]!.sha256}.zst`));

        // Confirm backups directory still intact
        const backupEntries = await fs.readdir(path.join(cacheDir, 'backups'));
        assert.ok(backupEntries.length >= 1);
      } finally {
        await srv.close();
      }
    });
  });

  it('measures cold vs warm preparation time with HMAC Tier-2 stat cache and verifies CLI cas-publish.mjs', async () => {
    await withTempDir(async (dir) => {
      const { keyId, privateKeyPem, trustKeys } = createTestKeyPair();
      const keyFile = path.join(dir, 'ed25519.pem');
      await fs.writeFile(keyFile, privateKeyPem);

      const srcDir = path.join(dir, 'src-bench');
      const repoDir = path.join(dir, 'repo-bench');
      const cacheDir = path.join(dir, 'cache-bench');
      const targetDir = path.join(dir, 'target-bench');

      // Create 32 files x 512 KiB (~16 MiB total) to measure real cold SHA-256 vs warm HMAC stat cache!
      const files: Record<string, Buffer> = {};
      for (let i = 0; i < 32; i++) {
        files[`Data/Textures/tex_${String(i).padStart(2, '0')}.dds`] = randomBytes(512 * 1024);
      }
      await writeTree(srcDir, files);

      // Publish via standalone CLI script scripts/cas-publish.mjs
      const scriptPath = path.resolve('scripts/cas-publish.mjs');
      const dryOut = execFileSync(
        process.execPath,
        [
          scriptPath,
          '--source',
          srcDir,
          '--out',
          repoDir,
          '--release-id',
          'cli-bench-1',
          '--version',
          '1.0.0',
          '--sequence',
          '1',
          '--dry-run',
        ],
        { encoding: 'utf8' },
      );
      assert.equal(JSON.parse(dryOut).totalFiles, 32);

      const pubOut = execFileSync(
        process.execPath,
        [
          scriptPath,
          '--source',
          srcDir,
          '--out',
          repoDir,
          '--release-id',
          'cli-bench-1',
          '--version',
          '1.0.0',
          '--sequence',
          '1',
          '--key-id',
          keyId,
          '--private-key',
          keyFile,
        ],
        { encoding: 'utf8' },
      );
      const summary = JSON.parse(pubOut);
      assert.equal(summary.verifiedBlobs, 32);

      const manifestEnv = JSON.parse(
        await fs.readFile(path.join(repoDir, summary.manifestPath), 'utf8'),
      );
      const verified = verifyCasManifest(manifestEnv, { trustKeys });
      assert.equal(verified.payload.files.length, 32);

      // Copy files into targetDir to simulate existing installation
      await writeTree(targetDir, files);

      const client = new CasClient({
        cacheDir,
        trustKeys,
        useStatCache: true,
      });

      // Cold plan: hashes all 32 files (16 MiB) live and populates HMAC stat cache via sync()
      const coldSync = await client.sync(manifestEnv, targetDir);
      assert.equal(coldSync.filesUnchanged, 32);
      assert.equal(coldSync.liveHashes, 32);
      assert.equal(coldSync.statCacheHits, 0);

      // Warm plan: HMAC Tier-2 stat cache hits all 32 files (0 live hashes!)
      const warmSync = await client.sync(manifestEnv, targetDir);
      assert.equal(warmSync.filesUnchanged, 32);
      assert.equal(warmSync.statCacheHits, 32);
      assert.equal(warmSync.liveHashes, 0);

      // Tampering with HMAC stat cache triggers clean fallback to live SHA-256 hashing
      const statCachePath = path.join(cacheDir, 'cas-stat-cache.json');
      const rawCache = JSON.parse(await fs.readFile(statCachePath, 'utf8'));
      rawCache.mac = 'f'.repeat(64);
      await fs.writeFile(statCachePath, JSON.stringify(rawCache));

      const afterTamper = await client.sync(manifestEnv, targetDir);
      assert.equal(afterTamper.statCacheHits, 0);
      assert.equal(afterTamper.liveHashes, 32);

      console.log(
        `[CAS PREP LATENCY] 32 files (16 MiB): cold=${coldSync.planDurationMs.toFixed(2)}ms (32 live SHA-256) vs warm=${warmSync.planDurationMs.toFixed(2)}ms (32 HMAC stat-cache hits)`,
      );
    });
  });
});
