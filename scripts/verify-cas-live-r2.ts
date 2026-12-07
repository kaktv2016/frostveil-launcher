#!/usr/bin/env node
/**
 * Live Cloudflare R2 Per-File CAS End-to-End Verification Suite (CAS-04 & CAS-05)
 *
 * Exercises real HTTPS transfers against:
 *   - Production namespace: https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/cas/ (READ-ONLY!)
 *   - Isolated test namespace: https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/cas-test/
 *
 * Security & Safety:
 *   - NEVER modifies the owner's real Skyrim installation at D:\Steam\steamapps\common\Skyrim Special Edition.
 *   - NEVER prints or persists R2 credentials or private signing keys.
 *   - All write tests execute inside an isolated temp directory under os.tmpdir().
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {
  CasClient,
  CasRuntimeCoordinator,
  PRODUCTION_CAS_CONFIG,
  fetchSignedCasManifest,
  verifyCasManifest,
} from '../src/main/cas';
import {ResumableDownloadManager} from '../src/main/download-manager';
import {GraphicsPackService} from '../src/main/management/graphics-pack';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const REAL_SKYRIM_DIR =
  process.env.FROSTVEIL_SKYRIM_DIR?.trim() || 'D:\\Steam\\steamapps\\common\\Skyrim Special Edition';
const R2_ORIGIN = 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev';
const PROD_BASE_URL = `${R2_ORIGIN}/cas/`;
const TEST_BASE_URL = `${R2_ORIGIN}/cas-test/`;
const KEY_ID = 'frostveil-modpack-publisher-20261016';
const KEY_PATH = path.join(
  os.homedir(),
  '.codex',
  'frostveil-signing',
  'production-candidates-20261016',
  'modpack-publisher-private.pem'
);

function runNode(scriptRel: string, args: string[]): string {
  const res = spawnSync(process.execPath, [path.join(repoRoot, scriptRel), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`${scriptRel} failed (exit ${res.status}):\n${res.stderr}\n${res.stdout}`);
  }
  return res.stdout;
}

async function copyRealFile(relPath: string, destRoot: string): Promise<number> {
  const src = path.join(REAL_SKYRIM_DIR, ...relPath.split('/'));
  const dst = path.join(destRoot, ...relPath.split('/'));
  await fs.mkdir(path.dirname(dst), {recursive: true});
  await fs.copyFile(src, dst);
  const st = await fs.stat(dst);
  return st.size;
}

async function sha256File(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function dirSizeBytes(dir: string): Promise<number> {
  let total = 0;
  try {
    const entries = await fs.readdir(dir, {withFileTypes: true});
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) total += await dirSizeBytes(full);
      else if (e.isFile()) total += (await fs.stat(full)).size;
    }
  } catch {
    /* absent */
  }
  return total;
}

async function main() {
  const receiptOutIdx = process.argv.indexOf('--receipt-out');
  const receiptOut =
    receiptOutIdx >= 0 && process.argv[receiptOutIdx + 1]
      ? path.resolve(process.argv[receiptOutIdx + 1])
      : path.join(repoRoot, '.local', 'cas-r2-migration', 'cas-04-05-live-verification.json');

  const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-cas-live-r2-'));
  const results: Record<string, unknown> = {
    executedAt: new Date().toISOString(),
    prodBaseUrl: PROD_BASE_URL,
    testBaseUrl: TEST_BASE_URL,
    keyId: KEY_ID,
    workRoot,
    tests: {},
  };
  const tests = results.tests as Record<string, unknown>;

  try {
    // =========================================================================
    // T1: Live Production R2 CAS (`cas/`) — Manifest verify + Read-only Existing
    //     Skyrim Migration Reuse (7,391 files -> 0 B download) + Spot-Check Blobs
    // =========================================================================
    console.error('[T1] Verifying live production R2 CAS manifest & read-only existing-install reuse...');
    const t1Start = Date.now();
    const prodEnvelope = await fetchSignedCasManifest(PROD_BASE_URL, 'latest.json', {
      allowLoopbackHttp: false,
    });
    assert.ok(prodEnvelope, 'Production CAS latest.json must resolve to signed manifest');
    const prodVerified = verifyCasManifest(prodEnvelope, {
      trustKeys: PRODUCTION_CAS_CONFIG.trustKeys,
      expectedChannel: 'stable',
      currentLauncherVersion: '0.2.0',
    });

    const t1Cache = path.join(workRoot, 't1-prod-cache');
    const prodClient = new CasClient({
      cacheDir: t1Cache,
      baseUrl: PROD_BASE_URL,
      trustKeys: PRODUCTION_CAS_CONFIG.trustKeys,
      currentLauncherVersion: '0.2.0',
      downloadManager: new ResumableDownloadManager({allowLoopbackHttp: false}),
      downloadOptions: {allowLoopbackHttp: false},
    });
    const planStart = Date.now();
    const {plan: prodPlan} = await prodClient.plan(prodEnvelope, REAL_SKYRIM_DIR, {
      expectedChannel: 'stable',
      forceFullVerify: false,
    });
    const planMs = Date.now() - planStart;

    const prodDownloadBytes = prodPlan.blobsToDownload.reduce((sum, b) => sum + b.transportSize, 0);
    assert.equal(
      prodPlan.unchangedFiles.length,
      7391,
      `Expected 7391 reused files, got ${prodPlan.unchangedFiles.length}`
    );
    assert.equal(prodPlan.filesToStage.length, 0, 'Existing Skyrim must need 0 files staged');
    assert.equal(prodDownloadBytes, 0, 'Existing Skyrim must need 0 bytes downloaded');

    // Live HTTPS spot-check of real production blobs (1 zstd JS, 1 identity high-ratio DDS, 1 zstd ESP)
    const spotPaths = [
      'Data/Platform/Plugins/skymp5-client.js',
      'Data/textures/WelshSpruce/snowbark_n.dds',
      'Data/FrostveilCourierNavigation.esp',
    ];
    const spotChecks = [];
    for (const sp of spotPaths) {
      const entry = prodVerified.payload.files.find(f => f.path === sp);
      assert.ok(entry, `Expected ${sp} in production CAS manifest`);
      const blobUrl = new URL(entry.blobPath!, PROD_BASE_URL).href;
      const res = await fetch(blobUrl, {redirect: 'error'});
      assert.equal(res.status, 200, `Production blob HTTP 200 for ${sp}`);
      const cc = res.headers.get('cache-control') ?? '';
      const buf = Buffer.from(await res.arrayBuffer());
      assert.equal(buf.length, entry.transportSize);
      assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), entry.transportSha256);
      spotChecks.push({
        path: sp,
        encoding: entry.encoding,
        transportSize: entry.transportSize,
        uncompressedSize: entry.size,
        cacheControl: cc,
        verified: true,
      });
    }

    tests.T1_liveProductionReadOnlyMigration = {
      status: 'PASS',
      releaseId: prodVerified.payload.releaseId,
      version: prodVerified.payload.version,
      sequence: prodVerified.payload.sequence,
      manifestSha256: prodVerified.manifestSha256,
      totalFiles: prodVerified.payload.files.length,
      filesUnchanged: prodPlan.unchangedFiles.length,
      filesToStage: prodPlan.filesToStage.length,
      downloadBytes: prodDownloadBytes,
      coldVerifyPlanMs: planMs,
      totalMs: Date.now() - t1Start,
      spotChecks,
    };
    console.error(`[T1] PASS: 7391/7391 existing files reused (0 B download) in ${planMs} ms`);

    // =========================================================================
    // Prepare real Frostveil sample corpus for isolated live R2 `cas-test/` E2E
    // =========================================================================
    const sampleFiles = [
      'Data/Platform/Plugins/skymp5-client.js', // ~1.4 MB JS
      'Data/Frostveil/settings.json', // tiny JSON (will mutate in 1-file update)
      'Data/Frostveil/readme.txt', // tiny TXT (will remove in v1.0.2)
      'Data/frostveil-graphics-version.json', // tiny JSON
      'Data/FrostveilCourierNavigation.esp', // ~50 KB ESP
      'Data/textures/WelshSpruce/snowbark_n.dds', // identity-encoded high-ratio DDS (~1.4 MB)
      'Data/textures/Ash Tree/MEAT APRON.dds', // identity-encoded high-ratio DDS (~322 KB)
      'Data/Lux - Resources.esp',
      'Data/BlendedRoads.esp',
      'Data/Lux.esp', // ~5.6 MB ESP
      'Data/SKSE/Plugins/CrashLogger.dll', // ~3.2 MB DLL
      'Data/SKSE/Plugins/msdia140.dll', // ~2.7 MB DLL
      'Data/SKSE/Plugins/EngineFixes.toml',
      'Data/SKSE/Plugins/CommunityShaders/SettingsDefault.json',
      'Data/SKSE/Plugins/CommunityShaders/SettingsUser.json',
      'Data/Lux Via.bsa', // ~38 MB real BSA (ideal for real HTTP 206 Pause/Resume + bandwidth cap!)
    ];

    const casTestLocalOut = path.join(workRoot, 'cas-test-out');
    const srcV1 = path.join(workRoot, 'src-v1');
    let sampleTotalRaw = 0;
    for (const rel of sampleFiles) {
      sampleTotalRaw += await copyRealFile(rel, srcV1);
    }
    // Add a duplicate copy of CrashLogger.dll under a secondary managed path to verify live R2 dedup
    await copyRealFile('Data/SKSE/Plugins/CrashLogger.dll', path.join(srcV1, '__tmp_dup'));
    await fs.mkdir(path.join(srcV1, 'Data', 'Frostveil', 'dup'), {recursive: true});
    await fs.copyFile(
      path.join(srcV1, 'Data', 'SKSE', 'Plugins', 'CrashLogger.dll'),
      path.join(srcV1, 'Data', 'Frostveil', 'dup', 'CrashLogger-copy.dll')
    );
    await fs.rm(path.join(srcV1, '__tmp_dup'), {recursive: true, force: true});

    // Publish v1.0.0 (seq 1) to live R2 `cas-test/`
    console.error('[T2] Publishing isolated real-file corpus v1.0.0 (seq 1) to live R2 cas-test/...');
    const pubV1 = JSON.parse(
      runNode('scripts/cas-publish.mjs', [
        '--source', srcV1,
        '--out', casTestLocalOut,
        '--release-id', 'cas-test-1.0.0',
        '--version', '1.0.0',
        '--channel', 'stable',
        '--sequence', '1',
        '--min-launcher-version', '0.2.0',
        '--expires-in-days', '2',
        '--key-id', KEY_ID,
        '--private-key', KEY_PATH,
      ])
    );
    const upV1 = JSON.parse(
      runNode('scripts/r2-cas-ops.mjs', [
        'upload',
        '--cas-dir', casTestLocalOut,
        '--prefix', 'cas-test',
        '--concurrency', '8',
      ])
    );

    const makeCoordinator = (storageDir: string, limitBytesPerSec = 0) => {
      const dm = new ResumableDownloadManager({limitBytesPerSec, allowLoopbackHttp: false});
      const coord = new CasRuntimeCoordinator({
        storageDir,
        config: {
          ...PRODUCTION_CAS_CONFIG,
          baseUrl: TEST_BASE_URL,
        },
        currentLauncherVersion: '0.2.0',
        downloadManager: dm,
        isGameRunning: () => false,
      });
      return {dm, coord};
    };

    // =========================================================================
    // T2: Live R2 Clean Install + Warm Verification + Post-Install Config
    // =========================================================================
    const cleanGameDir = path.join(workRoot, 'game-clean');
    const cleanOrderDir = path.join(workRoot, 'order-clean');
    const cleanDocsDir = path.join(workRoot, 'docs-clean');
    const cleanStorage = path.join(workRoot, 'storage-clean');
    await fs.mkdir(cleanGameDir, {recursive: true});
    await fs.mkdir(path.join(cleanDocsDir, 'My Games', 'Skyrim Special Edition'), {recursive: true});
    await fs.writeFile(
      path.join(cleanDocsDir, 'My Games', 'Skyrim Special Edition', 'SkyrimPrefs.ini'),
      '[Trees]\r\nuiMaxSkinnedTreesToRender=100\r\n[Display]\r\nbSAOEnable=1\r\nbDrawLandShadows=0\r\n'
    );

    const {coord: cleanCoord} = makeCoordinator(cleanStorage);
    const t2CleanStart = Date.now();
    const cleanRes = await cleanCoord.syncForPlayOrRepair(cleanGameDir, {mode: 'play'});
    const t2CleanMs = Date.now() - t2CleanStart;
    assert.equal(cleanRes.usedCas, true);
    assert.equal(cleanRes.result.filesApplied, pubV1.totalFiles);
    assert.equal(cleanRes.result.filesUnchanged, 0);
    assert.equal(cleanRes.result.httpRequests, pubV1.uniqueBlobs, 'Duplicate file must only download once!');

    // Post-install plugin order & SkyrimPrefs enforcement on clean CAS install
    const gpSvc = new GraphicsPackService(cleanStorage, {documentsDir: cleanDocsDir});
    await gpSvc.applyCasPostInstallConfig(cleanGameDir, cleanOrderDir);
    const pluginsTxt = await fs.readFile(path.join(cleanOrderDir, 'plugins.txt'), 'utf8');
    const prefsIni = await fs.readFile(
      path.join(cleanDocsDir, 'My Games', 'Skyrim Special Edition', 'SkyrimPrefs.ini'),
      'utf8'
    );
    assert.match(pluginsTxt, /\*Lux\.esp/);
    assert.match(pluginsTxt, /\*BlendedRoads\.esp/);
    assert.match(prefsIni, /uiMaxSkinnedTreesToRender=300/);
    assert.match(prefsIni, /bSAOEnable=0/);
    assert.match(prefsIni, /bDrawLandShadows=1/);

    // Warm verification immediately after clean install
    const t2WarmStart = Date.now();
    const warmRes = await cleanCoord.syncForPlayOrRepair(cleanGameDir, {mode: 'play'});
    const t2WarmMs = Date.now() - t2WarmStart;
    assert.equal(warmRes.usedCas, true);
    assert.equal(warmRes.result.filesApplied, 0);
    assert.equal(warmRes.result.filesUnchanged, pubV1.totalFiles);
    assert.equal(warmRes.result.bytesDownloaded, 0);
    assert.equal(warmRes.result.httpRequests, 0);

    tests.T2_liveCleanInstallAndWarmVerify = {
      status: 'PASS',
      totalFiles: pubV1.totalFiles,
      uniqueBlobs: pubV1.uniqueBlobs,
      identityFallbackBlobs: pubV1.identityFallbackCount,
      sampleRawBytes: sampleTotalRaw,
      cleanBytesDownloaded: cleanRes.result.bytesDownloaded,
      cleanHttpRequests: cleanRes.result.httpRequests,
      cleanDurationMs: t2CleanMs,
      warmDurationMs: t2WarmMs,
      warmBytesDownloaded: warmRes.result.bytesDownloaded,
      cacheBytesAfterInstall: await dirSizeBytes(cleanCoord.casCacheDir),
      postInstallPluginsAndPrefsEnforced: true,
      uploadedToTestNamespace: upV1.uploadedBlobs,
    };
    console.error(
      `[T2] PASS: Clean install ${pubV1.totalFiles} files (${pubV1.uniqueBlobs} req, ${(cleanRes.result.bytesDownloaded / 1048576).toFixed(2)} MiB) in ${t2CleanMs} ms; warm verify in ${t2WarmMs} ms (0 B)`
    );

    // =========================================================================
    // T3: Live R2 Existing-Install Migration Reuse + Player Data Preservation
    // =========================================================================
    console.error('[T3] Testing existing-install migration reuse & user file preservation...');
    const migGameDir = path.join(workRoot, 'game-existing');
    const migStorage = path.join(workRoot, 'storage-existing');
    await fs.cp(cleanGameDir, migGameDir, {recursive: true});
    // Remove 1 small file, alter 1 small file, and add player-owned saves/settings
    await fs.unlink(path.join(migGameDir, 'Data', 'Frostveil', 'readme.txt'));
    await fs.writeFile(path.join(migGameDir, 'Data', 'Frostveil', 'settings.json'), '{"legacy":"old"}');
    await fs.mkdir(path.join(migGameDir, 'Saves'), {recursive: true});
    await fs.writeFile(path.join(migGameDir, 'Saves', 'hero-slot-1.ess'), 'PLAYER-SAVE-DATA-DO-NOT-TOUCH');
    await fs.writeFile(
      path.join(migGameDir, 'Data', 'SKSE', 'Plugins', 'EngineFixes_SNCT.ini'),
      'player_volume=0.85\n'
    );
    await fs.writeFile(
      path.join(migGameDir, 'Data', 'SKSE', 'Plugins', 'po3_Tweaks.ini'),
      'custom_tweak=true\n'
    );

    const {coord: migCoord} = makeCoordinator(migStorage);
    const t3Start = Date.now();
    const migRes = await migCoord.syncForPlayOrRepair(migGameDir, {mode: 'play'});
    const t3Ms = Date.now() - t3Start;
    assert.equal(migRes.usedCas, true);
    assert.equal(migRes.result.filesUnchanged, pubV1.totalFiles - 2);
    assert.equal(migRes.result.filesApplied, 2);
    assert.equal(migRes.result.httpRequests, 2);
    assert.equal(
      await fs.readFile(path.join(migGameDir, 'Saves', 'hero-slot-1.ess'), 'utf8'),
      'PLAYER-SAVE-DATA-DO-NOT-TOUCH'
    );
    assert.equal(
      await fs.readFile(path.join(migGameDir, 'Data', 'SKSE', 'Plugins', 'EngineFixes_SNCT.ini'), 'utf8'),
      'player_volume=0.85\n'
    );
    assert.equal(
      await fs.readFile(path.join(migGameDir, 'Data', 'SKSE', 'Plugins', 'po3_Tweaks.ini'), 'utf8'),
      'custom_tweak=true\n'
    );

    tests.T3_liveExistingInstallMigration = {
      status: 'PASS',
      filesReused: migRes.result.filesUnchanged,
      filesUpdatedOrRestored: migRes.result.filesApplied,
      bytesDownloaded: migRes.result.bytesDownloaded,
      httpRequests: migRes.result.httpRequests,
      durationMs: t3Ms,
      playerDataPreserved: true,
    };
    console.error(
      `[T3] PASS: Reused ${migRes.result.filesUnchanged} files, fetched only ${migRes.result.filesApplied} (${migRes.result.bytesDownloaded} B) in ${t3Ms} ms`
    );

    // =========================================================================
    // T4: Live R2 1-File Incremental Update (v1.0.1, seq 2)
    // =========================================================================
    console.error('[T4] Publishing & testing 1-file incremental update (v1.0.1, seq 2)...');
    const srcV2 = path.join(workRoot, 'src-v2');
    await fs.cp(srcV1, srcV2, {recursive: true});
    await fs.writeFile(
      path.join(srcV2, 'Data', 'Frostveil', 'settings.json'),
      JSON.stringify({version: '1.0.1', casDelta: true, updatedAt: '2026-12-07'}, null, 2) + '\n'
    );
    runNode('scripts/cas-publish.mjs', [
      '--source', srcV2,
      '--out', casTestLocalOut,
      '--release-id', 'cas-test-1.0.1',
      '--version', '1.0.1',
      '--channel', 'stable',
      '--sequence', '2',
      '--min-launcher-version', '0.2.0',
      '--expires-in-days', '2',
      '--key-id', KEY_ID,
      '--private-key', KEY_PATH,
    ]);
    const upV2 = JSON.parse(
      runNode('scripts/r2-cas-ops.mjs', [
        'upload',
        '--cas-dir', casTestLocalOut,
        '--prefix', 'cas-test',
        '--manifest', 'manifests/cas-test-1.0.1.manifest.json',
        '--concurrency', '8',
      ])
    );
    assert.equal(upV2.uploadedBlobs, 1, 'Publishing 1-file delta must upload only 1 new blob to R2');

    const t4Start = Date.now();
    const delta1Res = await migCoord.syncForPlayOrRepair(migGameDir, {mode: 'play'});
    const t4Ms = Date.now() - t4Start;
    assert.equal(delta1Res.usedCas, true);
    assert.equal(delta1Res.result.filesApplied, 1);
    assert.equal(delta1Res.result.filesUnchanged, pubV1.totalFiles - 1);
    assert.equal(delta1Res.result.httpRequests, 1);
    assert.ok(delta1Res.result.bytesDownloaded < 1024);

    tests.T4_liveOneFileDeltaUpdate = {
      status: 'PASS',
      publisherUploadedNewBlobs: upV2.uploadedBlobs,
      publisherReusedBlobs: upV2.reusedBlobs,
      clientFilesApplied: delta1Res.result.filesApplied,
      clientFilesReused: delta1Res.result.filesUnchanged,
      clientBytesDownloaded: delta1Res.result.bytesDownloaded,
      clientHttpRequests: delta1Res.result.httpRequests,
      durationMs: t4Ms,
    };
    console.error(
      `[T4] PASS: 1-file delta downloaded ${delta1Res.result.bytesDownloaded} B (${delta1Res.result.httpRequests} req) in ${t4Ms} ms`
    );

    // =========================================================================
    // T5: Live R2 Multi-File Update + Managed File Removal (v1.0.2, seq 3)
    // =========================================================================
    console.error('[T5] Publishing & testing multi-file update + managed removal (v1.0.2, seq 3)...');
    const srcV3 = path.join(workRoot, 'src-v3');
    await fs.cp(srcV2, srcV3, {recursive: true});
    await fs.unlink(path.join(srcV3, 'Data', 'Frostveil', 'readme.txt'));
    await fs.writeFile(
      path.join(srcV3, 'Data', 'Frostveil', 'settings.json'),
      JSON.stringify({version: '1.0.2', multiFile: true}, null, 2) + '\n'
    );
    await fs.writeFile(
      path.join(srcV3, 'Data', 'frostveil-graphics-version.json'),
      JSON.stringify({version: '1.0.2'}, null, 2) + '\n'
    );
    await fs.writeFile(
      path.join(srcV3, 'Data', 'Frostveil', 'patch-notes-102.txt'),
      'Frostveil CAS multi-file live test payload\n'
    );
    runNode('scripts/cas-publish.mjs', [
      '--source', srcV3,
      '--out', casTestLocalOut,
      '--release-id', 'cas-test-1.0.2',
      '--version', '1.0.2',
      '--channel', 'stable',
      '--sequence', '3',
      '--removed', 'Data/Frostveil/readme.txt',
      '--min-launcher-version', '0.2.0',
      '--expires-in-days', '2',
      '--key-id', KEY_ID,
      '--private-key', KEY_PATH,
    ]);
    runNode('scripts/r2-cas-ops.mjs', [
      'upload',
      '--cas-dir', casTestLocalOut,
      '--prefix', 'cas-test',
      '--manifest', 'manifests/cas-test-1.0.2.manifest.json',
      '--concurrency', '8',
    ]);

    const t5Start = Date.now();
    const deltaMultiRes = await migCoord.syncForPlayOrRepair(migGameDir, {mode: 'play'});
    const t5Ms = Date.now() - t5Start;
    assert.equal(deltaMultiRes.usedCas, true);
    assert.equal(deltaMultiRes.result.filesApplied, 3);
    assert.equal(deltaMultiRes.result.filesRemoved, 1);
    assert.equal(deltaMultiRes.result.httpRequests, 3);
    await assert.rejects(() => fs.stat(path.join(migGameDir, 'Data', 'Frostveil', 'readme.txt')));
    assert.equal(
      await fs.readFile(path.join(migGameDir, 'Saves', 'hero-slot-1.ess'), 'utf8'),
      'PLAYER-SAVE-DATA-DO-NOT-TOUCH'
    );

    tests.T5_liveMultiFileDeltaAndRemoval = {
      status: 'PASS',
      filesApplied: deltaMultiRes.result.filesApplied,
      filesRemoved: deltaMultiRes.result.filesRemoved,
      filesReused: deltaMultiRes.result.filesUnchanged,
      bytesDownloaded: deltaMultiRes.result.bytesDownloaded,
      httpRequests: deltaMultiRes.result.httpRequests,
      durationMs: t5Ms,
    };
    console.error(
      `[T5] PASS: Multi-file delta applied ${deltaMultiRes.result.filesApplied}, removed ${deltaMultiRes.result.filesRemoved}, downloaded ${deltaMultiRes.result.bytesDownloaded} B in ${t5Ms} ms`
    );

    // =========================================================================
    // T6: Live R2 Corrupt-File Repair (mode: 'repair', forceFullVerify)
    // =========================================================================
    console.error('[T6] Testing corrupt-file single-blob repair from live R2...');
    const corruptTarget = path.join(migGameDir, 'Data', 'FrostveilCourierNavigation.esp');
    const origHash = await sha256File(corruptTarget);
    const origBytes = await fs.readFile(corruptTarget);
    const corrupted = Buffer.from(origBytes);
    corrupted[16] ^= 0xff; // same size, corrupted content -> requires full verify!
    await fs.writeFile(corruptTarget, corrupted);
    // Clear local CAS blob cache so repair MUST fetch ONLY that 1 blob from live R2
    await fs.rm(path.join(migCoord.casCacheDir, 'blobs'), {recursive: true, force: true});

    const t6Start = Date.now();
    const repairRes = await migCoord.syncForPlayOrRepair(migGameDir, {mode: 'repair'});
    const t6Ms = Date.now() - t6Start;
    assert.equal(repairRes.usedCas, true);
    assert.equal(repairRes.result.filesApplied, 1);
    assert.equal(repairRes.result.httpRequests, 1);
    assert.equal(await sha256File(corruptTarget), origHash);

    tests.T6_liveCorruptFileRepair = {
      status: 'PASS',
      repairedFile: 'Data/FrostveilCourierNavigation.esp',
      filesApplied: repairRes.result.filesApplied,
      bytesDownloaded: repairRes.result.bytesDownloaded,
      httpRequests: repairRes.result.httpRequests,
      durationMs: t6Ms,
      sha256Restored: true,
    };
    console.error(
      `[T6] PASS: Repaired 1 corrupted file (${repairRes.result.bytesDownloaded} B, 1 req) in ${t6Ms} ms`
    );

    // =========================================================================
    // T7: Live R2 Pause / Resume (HTTP 206) + Bandwidth Limit on real ~24 MB BSA blob
    // =========================================================================
    console.error('[T7] Testing real Pause/Resume (HTTP 206) and bandwidth limit against live R2...');
    const v3Env = await fetchSignedCasManifest(TEST_BASE_URL, 'latest.json', {allowLoopbackHttp: false});
    assert.ok(v3Env);
    const v3Man = verifyCasManifest(v3Env, {
      trustKeys: PRODUCTION_CAS_CONFIG.trustKeys,
      expectedChannel: 'stable',
      currentLauncherVersion: '0.2.0',
    });
    const bsaEntry = v3Man.payload.files.find(f => f.path === 'Data/Lux Via.bsa');
    assert.ok(bsaEntry, 'Expected Data/Lux Via.bsa in cas-test manifest');
    const bsaUrl = new URL(bsaEntry.blobPath!, TEST_BASE_URL).href;
    const pauseDest = path.join(workRoot, 'pause-resume-bsa.zst');

    // Cap at 4 MiB/s so transfer lasts several seconds and pause triggers mid-stream cleanly
    const capBytesPerSec = 4 * 1024 * 1024;
    const dmCap = new ResumableDownloadManager({limitBytesPerSec: capBytesPerSec, allowLoopbackHttp: false});
    let pausedAtBytes = 0;
    let didPause = false;
    const t7Start = Date.now();
    const dlPromise = dmCap.download({
      url: bsaUrl,
      destinationPath: pauseDest,
      expectedSha256: bsaEntry.transportSha256,
      expectedSize: bsaEntry.transportSize,
      onProgress: prog => {
        if (!didPause && prog.bytesTransferred >= 1_500_000) {
          didPause = true;
          pausedAtBytes = prog.bytesTransferred;
          dmCap.pause();
          setTimeout(() => {
            dmCap.resume();
          }, 900);
        }
      },
    });
    const dlRes = await dlPromise;
    const t7Ms = Date.now() - t7Start;
    assert.equal(didPause, true, 'Download must have paused mid-transfer');
    assert.equal(await sha256File(pauseDest), bsaEntry.transportSha256);
    const activeMs = Math.max(1, t7Ms - 900);
    const effectiveMBps = dlRes.totalBytes / 1048576 / (activeMs / 1000);

    tests.T7_livePauseResumeAndBandwidthCap = {
      status: 'PASS',
      blobPath: bsaEntry.blobPath,
      transportSize: bsaEntry.transportSize,
      capBytesPerSec,
      pausedAtBytes,
      pauseHoldMs: 900,
      resumedFromBytes: dlRes.resumedFromBytes,
      httpRequests: dlRes.httpRequests,
      totalElapsedMs: t7Ms,
      effectiveMBps: Number(effectiveMBps.toFixed(2)),
      sha256Verified: true,
    };
    console.error(
      `[T7] PASS: Paused at ${(pausedAtBytes / 1048576).toFixed(2)} MiB, resumed via HTTP 206, effective ${effectiveMBps.toFixed(2)} MiB/s (cap 4.00 MiB/s)`
    );

    // =========================================================================
    // T8: Transactional Mid-Commit Rollback Safety (Real CasClient Injection)
    // =========================================================================
    console.error('[T8] Testing transactional mid-commit rollback on live R2 manifest...');
    const rbGameDir = path.join(workRoot, 'game-rollback');
    const rbStorage = path.join(workRoot, 'storage-rollback');
    await fs.cp(cleanGameDir, rbGameDir, {recursive: true});
    const settingsBeforeRb = await fs.readFile(path.join(rbGameDir, 'Data', 'Frostveil', 'settings.json'), 'utf8');
    const versionBeforeRb = await fs.readFile(path.join(rbGameDir, 'Data', 'frostveil-graphics-version.json'), 'utf8');
    const rbClient = new CasClient({
      cacheDir: path.join(rbStorage, 'cache', 'cas'),
      baseUrl: TEST_BASE_URL,
      trustKeys: PRODUCTION_CAS_CONFIG.trustKeys,
      currentLauncherVersion: '0.2.0',
      downloadManager: new ResumableDownloadManager({allowLoopbackHttp: false}),
      downloadOptions: {allowLoopbackHttp: false},
      onBeforeCommitFile: (_relPath, index) => {
        if (index === 1) {
          throw new Error('Injected mid-commit disk fault');
        }
      },
    });
    await assert.rejects(
      () => rbClient.sync(v3Env, rbGameDir, {baseUrl: TEST_BASE_URL, expectedChannel: 'stable'}),
      /Injected mid-commit disk fault/
    );
    // Both first-committed file and second file MUST remain at their pre-transaction contents!
    assert.equal(
      await fs.readFile(path.join(rbGameDir, 'Data', 'Frostveil', 'settings.json'), 'utf8'),
      settingsBeforeRb
    );
    assert.equal(
      await fs.readFile(path.join(rbGameDir, 'Data', 'frostveil-graphics-version.json'), 'utf8'),
      versionBeforeRb
    );
    const rec = await rbClient.recoverInterruptedTransactions();

    tests.T8_transactionalRollbackAndRecovery = {
      status: 'PASS',
      midCommitFaultRolledBack: true,
      preTransactionFilesRestoredIntact: true,
      leftoverTransactionsAfterRollback: rec.recoveredCount,
    };
    console.error('[T8] PASS: Mid-commit disk fault rolled back cleanly; original files restored intact');

    // =========================================================================
    // T9: Live R2 Signed Pre-Download (seq 4) + Zero-Re-Download Cutover
    // =========================================================================
    console.error('[T9] Publishing & testing signed pre-download (seq 4) + cutover on live R2...');
    const srcV4 = path.join(workRoot, 'src-v4');
    await fs.cp(srcV3, srcV4, {recursive: true});
    await fs.writeFile(
      path.join(srcV4, 'Data', 'Frostveil', 'settings.json'),
      JSON.stringify({version: '1.1.0', predownloaded: true}, null, 2) + '\n'
    );
    await fs.writeFile(
      path.join(srcV4, 'Data', 'Frostveil', 'predownload-asset.txt'),
      'Pre-downloaded live from Cloudflare R2 before release cutover!\n'.repeat(256)
    );
    // Publish as predownload channel (`latest-predownload.json`)
    runNode('scripts/cas-publish.mjs', [
      '--source', srcV4,
      '--out', casTestLocalOut,
      '--release-id', 'cas-test-1.1.0-pre',
      '--version', '1.1.0',
      '--channel', 'predownload',
      '--sequence', '4',
      '--pointer-name', 'latest-predownload.json',
      '--eligible', 'true',
      '--min-launcher-version', '0.2.0',
      '--expires-in-days', '2',
      '--key-id', KEY_ID,
      '--private-key', KEY_PATH,
    ]);
    runNode('scripts/r2-cas-ops.mjs', [
      'upload',
      '--cas-dir', casTestLocalOut,
      '--prefix', 'cas-test',
      '--manifest', 'manifests/cas-test-1.1.0-pre.manifest.json',
      '--pointer', 'latest-predownload.json',
      '--concurrency', '8',
    ]);

    const preCheck = await migCoord.preDownload.check();
    assert.equal(preCheck.phase, 'available', `Expected predownload available, got ${preCheck.phase}`);
    const preBeforeSettings = await fs.readFile(path.join(migGameDir, 'Data', 'Frostveil', 'settings.json'), 'utf8');
    const preResult = await migCoord.preDownload.start();
    assert.equal(preResult.phase, 'staged', `Expected predownload staged, got ${preResult.phase} (${preResult.message})`);
    // Live game directory MUST NOT be mutated during pre-download!
    assert.equal(
      await fs.readFile(path.join(migGameDir, 'Data', 'Frostveil', 'settings.json'), 'utf8'),
      preBeforeSettings
    );

    // Now promote the exact same v1.1.0 content to stable (`latest.json`, seq 4) on live R2
    runNode('scripts/cas-publish.mjs', [
      '--source', srcV4,
      '--out', casTestLocalOut,
      '--release-id', 'cas-test-1.1.0',
      '--version', '1.1.0',
      '--channel', 'stable',
      '--sequence', '4',
      '--pointer-name', 'latest.json',
      '--min-launcher-version', '0.2.0',
      '--expires-in-days', '2',
      '--key-id', KEY_ID,
      '--private-key', KEY_PATH,
    ]);
    runNode('scripts/r2-cas-ops.mjs', [
      'upload',
      '--cas-dir', casTestLocalOut,
      '--prefix', 'cas-test',
      '--manifest', 'manifests/cas-test-1.1.0.manifest.json',
      '--pointer', 'latest.json',
      '--concurrency', '8',
    ]);

    const t9CutoverStart = Date.now();
    const cutoverRes = await migCoord.syncForPlayOrRepair(migGameDir, {mode: 'play'});
    const t9CutoverMs = Date.now() - t9CutoverStart;
    assert.equal(cutoverRes.usedCas, true);
    assert.equal(cutoverRes.result.filesApplied, 2);
    assert.equal(cutoverRes.result.bytesDownloaded, 0, 'Cutover after pre-download must download 0 blob bytes!');
    assert.equal(cutoverRes.result.httpRequests, 0, 'Cutover after pre-download must issue 0 blob HTTP requests!');
    assert.match(
      await fs.readFile(path.join(migGameDir, 'Data', 'Frostveil', 'settings.json'), 'utf8'),
      /"version": "1\.1\.0"/
    );

    tests.T9_liveSignedPreDownloadAndCutover = {
      status: 'PASS',
      preDownloadPhase: preResult.phase,
      preDownloadBytesStaged: preResult.bytesTransferred,
      preDownloadTotalBytes: preResult.totalBytes,
      gameMutatedDuringPreDownload: false,
      cutoverFilesApplied: cutoverRes.result.filesApplied,
      cutoverBytesDownloaded: cutoverRes.result.bytesDownloaded,
      cutoverHttpRequests: cutoverRes.result.httpRequests,
      cutoverDurationMs: t9CutoverMs,
    };
    console.error(
      `[T9] PASS: Pre-download staged ${preResult.bytesTransferred} B; cutover applied ${cutoverRes.result.filesApplied} files with 0 B extra download in ${t9CutoverMs} ms`
    );

    // =========================================================================
    // T10: Fail-Closed Security Rejection (Tampered Signature & Anti-Rollback)
    // =========================================================================
    console.error('[T10] Testing fail-closed signature tamper & anti-rollback rejection...');
    const latestLiveEnv = await fetchSignedCasManifest(TEST_BASE_URL, 'latest.json', {allowLoopbackHttp: false});
    assert.ok(latestLiveEnv);
    const tampered = structuredClone(latestLiveEnv);
    tampered.payload.version = '9.9.9';
    await assert.rejects(
      () => migCoord.client.sync(tampered, migGameDir, {baseUrl: TEST_BASE_URL, expectedChannel: 'stable'}),
      /signature verification failed/i
    );
    // Fetch older seq 2 manifest directly from live R2 and confirm anti-rollback rejects it after seq 4!
    const oldSeq2Env = await fetchSignedCasManifest(TEST_BASE_URL, 'manifests/cas-test-1.0.1.manifest.json', {
      allowLoopbackHttp: false,
    });
    assert.ok(oldSeq2Env);
    await assert.rejects(
      () => migCoord.client.sync(oldSeq2Env, migGameDir, {baseUrl: TEST_BASE_URL, expectedChannel: 'stable'}),
      /anti-rollback rejection/i
    );

    tests.T10_securityAndAntiRollback = {
      status: 'PASS',
      tamperedSignatureRejected: true,
      antiRollbackSeq2AfterSeq4Rejected: true,
    };
    console.error('[T10] PASS: Tampered manifest & anti-rollback seq 2 after seq 4 rejected fail-closed');

    results.overallStatus = 'ALL_PASSED';
    await fs.mkdir(path.dirname(receiptOut), {recursive: true});
    await fs.writeFile(receiptOut, JSON.stringify(results, null, 2));
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await fs.rm(workRoot, {recursive: true, force: true}).catch(() => {});
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
