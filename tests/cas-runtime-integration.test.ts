import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createHash, generateKeyPairSync, randomBytes} from 'node:crypto';
import {
  CasRuntimeCoordinator,
  CasSecurityRejectionError,
  PRODUCTION_CAS_CONFIG,
  publishCasRelease,
  resolveCasDistributionConfig,
  type CasDistributionConfig,
  type CasTransactionJournal,
} from '../src/main/cas';
import {ResumableDownloadManager} from '../src/main/download-manager';
import {cleanStorageCache, inspectStorage} from '../src/main/storage';

async function writeTree(root: string, files: Record<string, string | Buffer>) {
  await fs.mkdir(root, {recursive: true});
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(root, ...rel.split('/'));
    await fs.mkdir(path.dirname(dest), {recursive: true});
    await fs.writeFile(dest, content);
  }
}

async function startStaticServer(
  rootDir: string,
  overrideHandler?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean
): Promise<{server: http.Server; baseUrl: string; getRequests: () => string[]}> {
  const requests: string[] = [];
  const server = http.createServer(async (req, res) => {
    const reqPath = (req.url ?? '/').split('?')[0] ?? '/';
    requests.push(reqPath);
    if (overrideHandler && overrideHandler(req, res)) return;
    const rel = reqPath.replace(/^\/+/, '');
    const abs = path.resolve(rootDir, rel);
    if (!abs.startsWith(path.resolve(rootDir))) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      const data = await fs.readFile(abs);
      const etag = `"${createHash('sha256').update(data).digest('hex').slice(0, 16)}"`;
      const range = req.headers.range;
      if (range && (!req.headers['if-range'] || req.headers['if-range'] === etag)) {
        const m = /^bytes=(\d+)-$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const slice = data.subarray(start);
          res.writeHead(206, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': slice.length,
            'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}`,
            ETag: etag,
          });
          res.end(slice);
          return;
        }
      }
      res.writeHead(200, {
        'Content-Type': reqPath.endsWith('.json') ? 'application/json' : 'application/octet-stream',
        'Content-Length': data.length,
        ETag: etag,
      });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return {server, baseUrl: `http://127.0.0.1:${addr.port}`, getRequests: () => [...requests]};
}

test('C03: Packaged production build refuses staging/test CAS config fail-closed', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-c03-prod-gate-'));
  try {
    const cfgFile = path.join(root, 'staging-cas.json');
    await fs.writeFile(cfgFile, JSON.stringify({baseUrl: 'http://127.0.0.1:9999', trustKeys: {}}));

    const prodDefault = await resolveCasDistributionConfig({isPackaged: true, devMode: false});
    assert.deepEqual(prodDefault, PRODUCTION_CAS_CONFIG);
    assert.equal(prodDefault.enabled, true);
    assert.equal(prodDefault.baseUrl, 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/cas/');
    assert.ok(
      prodDefault.trustKeys['frostveil-modpack-publisher-20261016']?.publicKeyPem.includes('BEGIN PUBLIC KEY')
    );
    assert.equal(prodDefault.allowTestKeys, false);
    assert.equal(prodDefault.allowLoopbackHttp, false);
    assert.equal(prodDefault.allowLegacyFallback, false);

    await assert.rejects(
      () => resolveCasDistributionConfig({isPackaged: true, devMode: false, stagingConfigPath: cfgFile}),
      err => err instanceof CasSecurityRejectionError
    );
  } finally {
    await fs.rm(root, {recursive: true, force: true});
  }
});

test('C03: End-to-end CAS runtime lifecycle — clean install, migration reuse, delta update, corrupt repair, recovery, security rejection, and safe GC', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-c03-runtime-'));
  const repoDir = path.join(root, 'cas-repo');
  const storageDir = path.join(root, 'storage');
  const cleanGameDir = path.join(root, 'game-clean');
  const legacyGameDir = path.join(root, 'game-legacy');
  const srcV1 = path.join(root, 'src-v1');
  const srcV2 = path.join(root, 'src-v2');

  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({type: 'spki', format: 'pem'}).toString();
  const privateKeyPem = privateKey.export({type: 'pkcs8', format: 'pem'}).toString();

  const sharedLargeA = randomBytes(64 * 1024);
  const sharedLargeB = randomBytes(64 * 1024);
  const v1Config = 'frostveil.version=1.0.0\n';
  const v2Config = 'frostveil.version=1.1.0\n';

  await writeTree(srcV1, {
    'Data/Frostveil/textures/rock_a.dds': sharedLargeA,
    'Data/Frostveil/textures/rock_b.dds': sharedLargeB,
    'Data/Platform/UI/frostveil-config.txt': v1Config,
  });
  await writeTree(srcV2, {
    'Data/Frostveil/textures/rock_a.dds': sharedLargeA,
    'Data/Frostveil/textures/rock_b.dds': sharedLargeB,
    'Data/Platform/UI/frostveil-config.txt': v2Config,
    'Data/Frostveil/scripts/new_feature.pex': randomBytes(8 * 1024),
  });

  // Publish v1 (seq 1)
  await publishCasRelease({
    sourceDir: srcV1,
    outputDir: repoDir,
    releaseId: 'rel-1.0.0',
    version: '1.0.0',
    channel: 'stable',
    sequence: 1,
    keyId: 'staging-key-1',
    privateKey: privateKeyPem,
    minimumLauncherVersion: '0.1.0',
  });

  let inject503 = false;
  let serveTampered = false;
  const {server, baseUrl} = await startStaticServer(repoDir, (req, res) => {
    if (inject503 && req.url?.includes('latest.json')) {
      res.writeHead(503);
      res.end('Service Unavailable');
      return true;
    }
    if (serveTampered && req.url?.includes('manifests/')) {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          keyId: 'staging-key-1',
          algorithm: 'ed25519',
          payload: {schemaVersion: 1, releaseId: 'tampered', version: '9.9.9', channel: 'stable', sequence: 99, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400_000).toISOString(), minimumLauncherVersion: '0.1.0', files: [], removedPaths: []},
          signatureBase64: 'A'.repeat(86) + '==',
        })
      );
      return true;
    }
    return false;
  });

  try {
    const cfgPath = path.join(root, 'cas-staging.json');
    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        enabled: true,
        baseUrl,
        stableManifestPath: 'latest.json',
        predownloadManifestPath: 'latest-predownload.json',
        expectedChannel: 'stable',
        allowLoopbackHttp: true,
        allowLegacyFallback: true,
        trustKeys: {
          'staging-key-1': {
            publicKeyPem,
            expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString(),
          },
        },
      })
    );
    const config: CasDistributionConfig = await resolveCasDistributionConfig({
      isPackaged: false,
      devMode: true,
      stagingConfigPath: cfgPath,
    });
    const dm = new ResumableDownloadManager({allowLoopbackHttp: true});
    let running = false;
    const coordinator = new CasRuntimeCoordinator({
      storageDir,
      config,
      currentLauncherVersion: '0.2.0',
      downloadManager: dm,
      isGameRunning: () => running,
    });

    // 1. Clean install via signed staging CAS manifest
    await fs.mkdir(cleanGameDir, {recursive: true});
    const cleanOutcome = await coordinator.syncForPlayOrRepair(cleanGameDir, {mode: 'play'});
    assert.equal(cleanOutcome.usedCas, true);
    assert.equal(cleanOutcome.result.filesApplied, 3);
    assert.equal(cleanOutcome.result.filesUnchanged, 0);
    assert.ok(cleanOutcome.result.bytesDownloaded > 0);
    assert.equal(await fs.readFile(path.join(cleanGameDir, 'Data/Platform/UI/frostveil-config.txt'), 'utf8'), v1Config);

    // 2. Existing legacy installation migration with verified file reuse (fresh storage cache!)
    await writeTree(legacyGameDir, {
      'Data/Frostveil/textures/rock_a.dds': sharedLargeA,
      'Data/Frostveil/textures/rock_b.dds': sharedLargeB,
      'Data/UserPersonalMod.esp': 'DO-NOT-DELETE-USER-MOD',
    });
    const legacyCoordinator = new CasRuntimeCoordinator({
      storageDir: path.join(root, 'storage-legacy'),
      config,
      currentLauncherVersion: '0.2.0',
      downloadManager: new ResumableDownloadManager({allowLoopbackHttp: true}),
      isGameRunning: () => false,
    });
    const migrationOutcome = await legacyCoordinator.syncForPlayOrRepair(legacyGameDir, {mode: 'play'});
    assert.equal(migrationOutcome.usedCas, true);
    assert.equal(migrationOutcome.result.filesUnchanged, 2, 'Expected 2 verified legacy files reused without downloading');
    assert.equal(migrationOutcome.result.filesApplied, 1, 'Expected only 1 missing file applied');
    assert.ok(
      migrationOutcome.result.bytesDownloaded < cleanOutcome.result.bytesDownloaded,
      `Migration reuse (${migrationOutcome.result.bytesDownloaded} B) must be smaller than clean install (${cleanOutcome.result.bytesDownloaded} B)`
    );
    assert.equal(await fs.readFile(path.join(legacyGameDir, 'Data/UserPersonalMod.esp'), 'utf8'), 'DO-NOT-DELETE-USER-MOD');

    // 3. Publish v2 (seq 2) -> small delta update downloads ONLY changed + new blobs
    await publishCasRelease({
      sourceDir: srcV2,
      outputDir: repoDir,
      releaseId: 'rel-1.1.0',
      version: '1.1.0',
      channel: 'stable',
      sequence: 2,
      keyId: 'staging-key-1',
      privateKey: privateKeyPem,
      minimumLauncherVersion: '0.1.0',
    });
    const deltaOutcome = await coordinator.syncForPlayOrRepair(cleanGameDir, {mode: 'play'});
    assert.equal(deltaOutcome.usedCas, true);
    assert.equal(deltaOutcome.result.filesUnchanged, 2);
    assert.equal(deltaOutcome.result.filesApplied, 2);
    assert.equal(await fs.readFile(path.join(cleanGameDir, 'Data/Platform/UI/frostveil-config.txt'), 'utf8'), v2Config);

    // 4. Corrupt one file -> repair mode fixes ONLY the corrupted file (reusing cache!)
    await fs.writeFile(path.join(cleanGameDir, 'Data/Platform/UI/frostveil-config.txt'), 'CORRUPTED-BYTES');
    const repairOutcome = await coordinator.syncForPlayOrRepair(cleanGameDir, {mode: 'repair'});
    assert.equal(repairOutcome.usedCas, true);
    assert.equal(repairOutcome.result.filesApplied, 1);
    assert.equal(repairOutcome.result.bytesDownloaded, 0, 'Expected repair to reuse verified local CAS cache');
    assert.equal(await fs.readFile(path.join(cleanGameDir, 'Data/Platform/UI/frostveil-config.txt'), 'utf8'), v2Config);

    // 5. Interrupted apply recovery: simulate half-committed transaction journal on disk (replace + add + remove)
    const txDir = path.join(coordinator.casCacheDir, 'transactions');
    const backupFile = path.join(coordinator.casCacheDir, 'backups', 'sim-tx', 'frostveil-config.txt');
    const removedBackup = path.join(coordinator.casCacheDir, 'backups', 'sim-tx', 'removed-file.txt');
    await fs.mkdir(txDir, {recursive: true});
    await fs.mkdir(path.dirname(backupFile), {recursive: true});
    await fs.writeFile(backupFile, v2Config);
    await fs.writeFile(removedBackup, 'RECOVERED-AFTER-REMOVAL');
    await fs.writeFile(path.join(cleanGameDir, 'Data/Platform/UI/frostveil-config.txt'), 'HALF-WRITTEN-V3');
    await fs.writeFile(path.join(cleanGameDir, 'Data/Frostveil/orphan-added.txt'), 'ORPHAN');
    const fakeJournal: CasTransactionJournal = {
      schemaVersion: 1,
      txId: 'sim-tx',
      releaseId: 'rel-1.2.0',
      version: '1.2.0',
      channel: 'stable',
      sequence: 3,
      targetRoot: cleanGameDir,
      state: 'committing',
      committedActions: [
        {
          kind: 'replace',
          relPath: 'Data/Platform/UI/frostveil-config.txt',
          destAbs: path.join(cleanGameDir, 'Data/Platform/UI/frostveil-config.txt'),
          backupAbs: backupFile,
        },
        {
          kind: 'add',
          relPath: 'Data/Frostveil/orphan-added.txt',
          destAbs: path.join(cleanGameDir, 'Data/Frostveil/orphan-added.txt'),
        },
        {
          kind: 'remove',
          relPath: 'Data/Frostveil/removed-file.txt',
          destAbs: path.join(cleanGameDir, 'Data/Frostveil/removed-file.txt'),
          backupAbs: removedBackup,
        },
      ],
      manifestPayload: {
        schemaVersion: 1,
        releaseId: 'rel-1.2.0',
        version: '1.2.0',
        channel: 'stable',
        sequence: 3,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
        minimumLauncherVersion: '0.1.0',
        files: [],
        removedPaths: [],
      },
      createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(txDir, 'sim-tx.json'), JSON.stringify(fakeJournal));
    const rec = await coordinator.recoverOnStartup();
    assert.equal(rec.transactions.recoveredCount, 1);
    assert.equal(await fs.readFile(path.join(cleanGameDir, 'Data/Platform/UI/frostveil-config.txt'), 'utf8'), v2Config);
    assert.equal(await fs.readFile(path.join(cleanGameDir, 'Data/Frostveil/removed-file.txt'), 'utf8'), 'RECOVERED-AFTER-REMOVAL');
    await fs.unlink(path.join(cleanGameDir, 'Data/Frostveil/removed-file.txt'));
    await assert.rejects(() => fs.stat(path.join(cleanGameDir, 'Data/Frostveil/orphan-added.txt')));
    // Verify dedicated preDownloadManager is isolated from foreground downloadManager
    assert.notEqual(coordinator.preDownloadManager, dm);

    // 6. Tampered manifest MUST throw with ZERO fallback to legacy!
    serveTampered = true;
    await assert.rejects(() => coordinator.syncForPlayOrRepair(cleanGameDir, {mode: 'play'}));
    serveTampered = false;

    // 7. HTTP 503 availability failure allows bounded legacy fallback when policy permits
    inject503 = true;
    const fallbackOutcome = await coordinator.syncForPlayOrRepair(cleanGameDir, {mode: 'play'});
    assert.equal(fallbackOutcome.usedCas, false);
    assert.equal(fallbackOutcome.fallbackAllowed, true);
    assert.equal(fallbackOutcome.reason, 'cas-endpoint-unavailable');
    inject503 = false;

    // 8. Blocking while Skyrim is running
    running = true;
    await assert.rejects(() => coordinator.syncForPlayOrRepair(cleanGameDir, {mode: 'play'}), /running/i);
    running = false;

    // 9. Storage accounting + safe GC preserves active & rollback blobs while reclaiming unreferenced orphan blob
    const orphanBlob = path.join(coordinator.casCacheDir, 'blobs', `${'f'.repeat(64)}.zst`);
    await fs.writeFile(orphanBlob, Buffer.alloc(4096, 0x7a));
    const storageBefore = await inspectStorage(storageDir);
    const casCat = storageBefore.categories.find(c => c.id === 'cas-cache');
    const casProt = storageBefore.categories.find(c => c.id === 'cas-protected');
    assert.ok(casCat && casCat.bytes === 4096 && casCat.cleanable === true);
    assert.ok(casProt && casProt.bytes > 0 && casProt.cleanable === false);

    const storageAfter = await cleanStorageCache(storageDir, async () => false, ['cas-cache']);
    assert.equal(storageAfter.lastCleanup?.freedBytes, 4096);
    await assert.rejects(() => fs.stat(orphanBlob));
    // Active release & rollback manifest blobs must still exist!
    const casProtAfter = storageAfter.categories.find(c => c.id === 'cas-protected');
    assert.ok(casProtAfter && casProtAfter.bytes === casProt.bytes);
  } finally {
    server.close();
    await fs.rm(root, {recursive: true, force: true});
  }
});

test('C04: Pre-Download discovers signed future release, stages isolated without touching active game, recovers after restart, blocks while running, and cuts over cleanly', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-c04-predownload-'));
  const repoDir = path.join(root, 'cas-repo');
  const storageDir = path.join(root, 'storage');
  const gameDir = path.join(root, 'game');
  const srcV1 = path.join(root, 'src-v1');
  const srcV2 = path.join(root, 'src-v2');

  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({type: 'spki', format: 'pem'}).toString();
  const privateKeyPem = privateKey.export({type: 'pkcs8', format: 'pem'}).toString();

  const sharedDds = randomBytes(32 * 1024);
  await writeTree(srcV1, {
    'Data/Platform/UI/realm.txt': 'ACTIVE-V1',
    'Data/Frostveil/shared.dds': sharedDds,
  });
  await writeTree(srcV2, {
    'Data/Platform/UI/realm.txt': 'FUTURE-V2-CUTOVER',
    'Data/Frostveil/shared.dds': sharedDds,
    'Data/Frostveil/future-only.txt': 'FUTURE-ONLY-ASSET',
  });

  await publishCasRelease({
    sourceDir: srcV1,
    outputDir: repoDir,
    releaseId: 'rel-1.0.0',
    version: '1.0.0',
    channel: 'stable',
    sequence: 1,
    keyId: 'pd-key-1',
    privateKey: privateKeyPem,
    minimumLauncherVersion: '0.1.0',
  });
  await publishCasRelease({
    sourceDir: srcV2,
    outputDir: repoDir,
    releaseId: 'rel-2.0.0-pd',
    version: '2.0.0',
    channel: 'predownload',
    sequence: 2,
    keyId: 'pd-key-1',
    privateKey: privateKeyPem,
    minimumLauncherVersion: '0.1.0',
    eligible: true,
    activateAfter: new Date(Date.now() - 5_000).toISOString(),
    pointerFileName: 'latest-predownload.json',
  });

  const {server, baseUrl} = await startStaticServer(repoDir);
  try {
    const config: CasDistributionConfig = {
      mode: 'staging-test',
      enabled: true,
      baseUrl,
      stableManifestPath: 'latest.json',
      predownloadManifestPath: 'latest-predownload.json',
      expectedChannel: 'stable',
      trustKeys: {
        'pd-key-1': {publicKeyPem, expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString()},
      },
      revokedReleaseIds: [],
      allowLoopbackHttp: true,
      allowTestKeys: true,
      allowLegacyFallback: true,
      migrationPolicy: PRODUCTION_CAS_CONFIG.migrationPolicy,
    };

    let running = false;
    const makeCoord = () =>
      new CasRuntimeCoordinator({
        storageDir,
        config,
        currentLauncherVersion: '0.2.0',
        downloadManager: new ResumableDownloadManager({allowLoopbackHttp: true}),
        isGameRunning: () => running,
      });

    const coord1 = makeCoord();
    await fs.mkdir(gameDir, {recursive: true});
    const activePlay = await coord1.syncForPlayOrRepair(gameDir, {mode: 'play'});
    assert.equal(activePlay.usedCas, true);
    assert.equal(await fs.readFile(path.join(gameDir, 'Data/Platform/UI/realm.txt'), 'utf8'), 'ACTIVE-V1');

    // Discover & stage future release via real fetchManifest wired in CasRuntimeCoordinator
    const checked = await coord1.preDownload.check();
    assert.equal(checked.phase, 'available');
    assert.equal(checked.targetVersion, '2.0.0');

    const staged = await coord1.preDownload.start();
    assert.equal(staged.phase, 'staged');
    assert.equal(staged.canApply, true);
    // Active playable files MUST remain byte-identical during staging!
    assert.equal(await fs.readFile(path.join(gameDir, 'Data/Platform/UI/realm.txt'), 'utf8'), 'ACTIVE-V1');
    await assert.rejects(() => fs.stat(path.join(gameDir, 'Data/Frostveil/future-only.txt')));

    // Play continues using currently authorized active v1 pack before cutover!
    const playWhileStaged = await coord1.syncForPlayOrRepair(gameDir, {mode: 'play'});
    assert.equal(playWhileStaged.usedCas, true);
    assert.equal(playWhileStaged.result.version, '1.0.0');
    assert.equal(await fs.readFile(path.join(gameDir, 'Data/Platform/UI/realm.txt'), 'utf8'), 'ACTIVE-V1');

    // Simulated Launcher restart: new coordinator recovers staged pre-download from disk
    const coord2 = makeCoord();
    await coord2.recoverOnStartup();
    assert.equal(coord2.preDownload.getState().phase, 'staged');

    // Cutover refused while Skyrim is running
    running = true;
    await assert.rejects(() => coord2.preDownload.apply(gameDir), /running/i);
    assert.equal(await fs.readFile(path.join(gameDir, 'Data/Platform/UI/realm.txt'), 'utf8'), 'ACTIVE-V1');

    // Cutover succeeds cleanly once game is IDLE
    running = false;
    const applied = await coord2.preDownload.apply(gameDir);
    assert.equal(applied.version, '2.0.0');
    assert.equal(await fs.readFile(path.join(gameDir, 'Data/Platform/UI/realm.txt'), 'utf8'), 'FUTURE-V2-CUTOVER');
    assert.equal(await fs.readFile(path.join(gameDir, 'Data/Frostveil/future-only.txt'), 'utf8'), 'FUTURE-ONLY-ASSET');
  } finally {
    server.close();
    await fs.rm(root, {recursive: true, force: true});
  }
});
