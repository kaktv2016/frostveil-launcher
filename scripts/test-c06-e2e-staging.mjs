import {_electron as electron, expect} from '@playwright/test';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, randomBytes} from 'node:crypto';
import {build} from 'esbuild';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);

// Build CAS publisher helper from TypeScript source so E2E uses the exact production CAS publisher
await build({
  entryPoints: ['src/main/cas/index.ts'],
  outfile: '.test-build/cas-e2e-helper.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
});
const {publishCasRelease, CasRuntimeCoordinator, resolveCasDistributionConfig} = require(
  path.resolve('.test-build/cas-e2e-helper.cjs')
);
await build({
  entryPoints: ['src/main/download-manager.ts'],
  outfile: '.test-build/dm-e2e-helper.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
});
const {ResumableDownloadManager} = require(path.resolve('.test-build/dm-e2e-helper.cjs'));

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'frostveil-c06-e2e-'));
const repoDir = path.join(root, 'cas-repo');
const srcV1 = path.join(root, 'src-v1');
const srcV2 = path.join(root, 'src-v2');
const fixture = path.join(root, 'fixture');
const gameDir = path.join(fixture, 'game');

async function writeTree(dir, files) {
  await fs.mkdir(dir, {recursive: true});
  for (const [rel, buf] of Object.entries(files)) {
    const dest = path.join(dir, ...rel.split('/'));
    await fs.mkdir(path.dirname(dest), {recursive: true});
    await fs.writeFile(dest, buf);
  }
}

const {publicKey, privateKey} = generateKeyPairSync('ed25519');
const publicKeyPem = publicKey.export({type: 'spki', format: 'pem'}).toString();
const privateKeyPem = privateKey.export({type: 'pkcs8', format: 'pem'}).toString();

const sharedTexA = randomBytes(128 * 1024);
const sharedTexB = randomBytes(128 * 1024);
const sharedTexC = randomBytes(64 * 1024);
const cfgV1 = Buffer.from('frostveil.realm=staging-v1\n', 'utf8');
const cfgV2 = Buffer.from('frostveil.realm=staging-v2-cutover\n', 'utf8');
const newV2Script = randomBytes(16 * 1024);

await writeTree(srcV1, {
  'Data/Frostveil/textures/nordic_a.dds': sharedTexA,
  'Data/Frostveil/textures/nordic_b.dds': sharedTexB,
  'Data/Frostveil/textures/nordic_c.dds': sharedTexC,
  'Data/Platform/UI/frostveil-realm.txt': cfgV1,
});
await writeTree(srcV2, {
  'Data/Frostveil/textures/nordic_a.dds': sharedTexA,
  'Data/Frostveil/textures/nordic_b.dds': sharedTexB,
  'Data/Frostveil/textures/nordic_c.dds': sharedTexC,
  'Data/Platform/UI/frostveil-realm.txt': cfgV2,
  'Data/Frostveil/scripts/cutover_v2.pex': newV2Script,
});

await publishCasRelease({
  sourceDir: srcV1,
  outputDir: repoDir,
  releaseId: 'e2e-v1.0.0',
  version: '1.0.0',
  channel: 'stable',
  sequence: 1,
  keyId: 'e2e-staging-key',
  privateKey: privateKeyPem,
  minimumLauncherVersion: '0.1.0',
});
await publishCasRelease({
  sourceDir: srcV2,
  outputDir: repoDir,
  releaseId: 'e2e-v2.0.0-pd',
  version: '2.0.0',
  channel: 'predownload',
  sequence: 2,
  keyId: 'e2e-staging-key',
  privateKey: privateKeyPem,
  minimumLauncherVersion: '0.1.0',
  eligible: true,
  activateAfter: new Date(Date.now() - 5_000).toISOString(),
  pointerFileName: 'latest-predownload.json',
});

// Start isolated loopback HTTP staging server tracking real HTTP requests & bytes served
let totalServedBytes = 0;
let totalHttpRequests = 0;
const server = http.createServer(async (req, res) => {
  totalHttpRequests++;
  const rel = (req.url ?? '/').split('?')[0].replace(/^\/+/, '');
  const abs = path.resolve(repoDir, rel);
  if (!abs.startsWith(path.resolve(repoDir))) {
    res.writeHead(403);
    res.end();
    return;
  }
  try {
    const data = await fs.readFile(abs);
    totalServedBytes += data.length;
    res.writeHead(200, {
      'Content-Type': rel.endsWith('.json') ? 'application/json' : 'application/octet-stream',
      'Content-Length': data.length,
    });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const addr = server.address();
const baseUrl = `http://127.0.0.1:${addr.port}`;

// Write isolated staging CAS config file
const stagingCfgPath = path.join(root, 'cas-staging.json');
await fs.writeFile(
  stagingCfgPath,
  JSON.stringify({
    enabled: true,
    baseUrl,
    stableManifestPath: 'latest.json',
    predownloadManifestPath: 'latest-predownload.json',
    expectedChannel: 'stable',
    allowLoopbackHttp: true,
    allowLegacyFallback: true,
    trustKeys: {
      'e2e-staging-key': {
        publicKeyPem,
        expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString(),
      },
    },
  })
);

// Measure clean install vs legacy migration reuse vs warm verify benchmarks via real CasRuntimeCoordinator
const resolvedCfg = await resolveCasDistributionConfig({
  isPackaged: false,
  devMode: true,
  stagingConfigPath: stagingCfgPath,
});
const benchCleanGame = path.join(root, 'bench-clean');
const benchMigrateGame = path.join(root, 'bench-migrate');
await fs.mkdir(benchCleanGame, {recursive: true});
await writeTree(benchMigrateGame, {
  'Data/Frostveil/textures/nordic_a.dds': sharedTexA,
  'Data/Frostveil/textures/nordic_b.dds': sharedTexB,
  'Data/Frostveil/textures/nordic_c.dds': sharedTexC,
});
const cleanCoord = new CasRuntimeCoordinator({
  storageDir: path.join(root, 'bench-storage-clean'),
  config: resolvedCfg,
  currentLauncherVersion: '0.2.0',
  downloadManager: new ResumableDownloadManager({allowLoopbackHttp: true}),
  isGameRunning: () => false,
});
const cleanRes = await cleanCoord.syncForPlayOrRepair(benchCleanGame, {mode: 'play'});
const warmRes = await cleanCoord.syncForPlayOrRepair(benchCleanGame, {mode: 'play'});

const migrateCoord = new CasRuntimeCoordinator({
  storageDir: path.join(root, 'bench-storage-migrate'),
  config: resolvedCfg,
  currentLauncherVersion: '0.2.0',
  downloadManager: new ResumableDownloadManager({allowLoopbackHttp: true}),
  isGameRunning: () => false,
});
const migrateRes = await migrateCoord.syncForPlayOrRepair(benchMigrateGame, {mode: 'play'});

// Prepare synthetic inert fixture directory for real Electron Launcher E2E launch
const coreFiles = [
  'SkyrimSE.exe',
  'skse64_loader.exe',
  'skse64_1_6_1170.dll',
  'Data/Platform/Plugins/skymp5-client.js',
];
const entries = [];
for (const [i, file] of coreFiles.entries()) {
  const content = Buffer.from('INERT C06 E2E FIXTURE ' + file);
  await fs.mkdir(path.dirname(path.join(gameDir, file)), {recursive: true});
  await fs.writeFile(path.join(gameDir, file), content);
  entries.push({
    path: file,
    size: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
    component: i === 0 ? 'game' : i === 3 ? 'client' : 'skse',
  });
}
// Seed v1 active files in the Electron fixture game directory to verify real IPC pre-download isolation & cutover
await writeTree(gameDir, {
  'Data/Frostveil/textures/nordic_a.dds': sharedTexA,
  'Data/Frostveil/textures/nordic_b.dds': sharedTexB,
  'Data/Frostveil/textures/nordic_c.dds': sharedTexC,
  'Data/Platform/UI/frostveil-realm.txt': cfgV1,
});
await fs.writeFile(
  path.join(fixture, 'profile.json'),
  JSON.stringify({
    id: 'c06-e2e-fixture',
    runtime: '1.6.1170.0',
    skseVersion: '0.2.2.6',
    skseDll: coreFiles[2],
    files: entries,
    backupFiles: [coreFiles[3]],
    evidence: 'inert C06 Electron E2E staging fixture',
  })
);

let app;
try {
  const env = {
    ...process.env,
    SKYRIM_LAUNCHER_FIXTURE: fixture,
    FROSTVEIL_CAS_STAGING_CONFIG: stagingCfgPath,
  };
  delete env.ELECTRON_RUN_AS_NODE;

  app = await electron.launch({
    args: ['.', '--smoke'],
    env,
    timeout: 30000,
  });
  const win = await app.firstWindow();
  const pageErrors = [];
  win.on('pageerror', e => pageErrors.push(e.message));

  await win.getByText('พร้อมใช้งาน — ไฟล์พื้นฐานในเครื่องตรงตามเกณฑ์', {exact: true}).waitFor({timeout: 30000});

  // 1. Exercise real Main/Preload IPC Pre-Download Check -> Start -> Isolation -> Cutover
  const checkedDash = await win.evaluate(() => window.launcher.checkPreDownload());
  assert.equal(checkedDash.preDownload.phase, 'available');
  assert.equal(checkedDash.preDownload.targetVersion, '2.0.0');

  const stagedDash = await win.evaluate(() => window.launcher.startPreDownload());
  assert.equal(stagedDash.preDownload.phase, 'staged');
  assert.equal(stagedDash.preDownload.canApply, true);
  // Active game file MUST remain v1 while staged!
  assert.equal(await fs.readFile(path.join(gameDir, 'Data/Platform/UI/frostveil-realm.txt'), 'utf8'), cfgV1.toString('utf8'));

  // Apply staged pre-download through real Main IPC!
  const appliedDash = await win.evaluate(() => window.launcher.applyPreDownload());
  assert.equal(appliedDash.preDownload.phase, 'idle');
  assert.equal(await fs.readFile(path.join(gameDir, 'Data/Platform/UI/frostveil-realm.txt'), 'utf8'), cfgV2.toString('utf8'));
  assert.equal(
    createHash('sha256').update(await fs.readFile(path.join(gameDir, 'Data/Frostveil/scripts/cutover_v2.pex'))).digest('hex'),
    createHash('sha256').update(newV2Script).digest('hex')
  );

  // 2. Verify Storage Dashboard reports real CAS protected bytes in Thai AND English!
  const storageDash = await win.evaluate(() => window.launcher.inspectStorage());
  assert.ok(storageDash.storage.categories.some(c => c.id === 'cas-protected' && c.bytes > 0));
  await win.locator('button[data-tab="Installation"]').click();
  await win.getByTestId('storage-cat-cas-protected').waitFor({state: 'visible'});
  const thStorageHeading = await win.getByTestId('storage-dashboard').textContent();
  assert.ok(thStorageHeading.includes('พื้นที่จัดเก็บของ Launcher'));

  // Switch to English and confirm StoragePanel + DownloadPanel + DiagnosticsView + SettingsPanel translate completely
  await win.locator('button[data-tab="Settings"]').click();
  await win.getByRole('combobox', {name: 'ภาษาที่แสดงผล'}).selectOption('en');
  await expect.poll(async () => win.evaluate(() => document.documentElement.lang)).toBe('en');
  const discordTextEn = await win.getByTestId('discord-rpc-status').textContent();
  assert.ok(discordTextEn.includes('Disabled (opt-in)'));

  await win.locator('button[data-tab="Installation"]').click();
  const enStorageHeading = await win.getByTestId('storage-dashboard').textContent();
  assert.ok(enStorageHeading.includes('Launcher Storage'));

  await win.locator('button[data-tab="Updates"]').click();
  const enPacksText = await win.getByTestId('production-download-panel').textContent();
  assert.ok(enPacksText.includes('Server Files & Core Mods'));

  // Verify zero page errors
  assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`);

  // Save measured C06 benchmark receipt
  const receipt = {
    verifiedAt: new Date().toISOString(),
    scope: 'STAGING_INTEGRATION_VERIFIED (isolated loopback HTTP fixture; NOT live production R2)',
    realElectronPreDownloadCutover: {
      discoveredVersion: '2.0.0',
      activeFileUnchangedDuringStaging: true,
      cutoverAppliedViaMainIpc: true,
      storageCasProtectedBytes: storageDash.storage.categories.find(c => c.id === 'cas-protected')?.bytes ?? 0,
    },
    casBenchmarks: {
      cleanInstall: {
        filesApplied: cleanRes.result.filesApplied,
        filesUnchanged: cleanRes.result.filesUnchanged,
        bytesDownloaded: cleanRes.result.bytesDownloaded,
        httpRequests: cleanRes.result.httpRequests,
        totalDurationMs: Number(cleanRes.result.totalDurationMs.toFixed(2)),
      },
      existingMigrationReuse: {
        filesApplied: migrateRes.result.filesApplied,
        filesUnchanged: migrateRes.result.filesUnchanged,
        bytesDownloaded: migrateRes.result.bytesDownloaded,
        httpRequests: migrateRes.result.httpRequests,
        bytesSavedPct: Number(
          (((cleanRes.result.bytesDownloaded - migrateRes.result.bytesDownloaded) / Math.max(1, cleanRes.result.bytesDownloaded)) * 100).toFixed(1)
        ),
        totalDurationMs: Number(migrateRes.result.totalDurationMs.toFixed(2)),
      },
      warmPlayVerify: {
        filesApplied: warmRes.result.filesApplied,
        filesUnchanged: warmRes.result.filesUnchanged,
        bytesDownloaded: warmRes.result.bytesDownloaded,
        httpRequests: warmRes.result.httpRequests,
        statCacheHits: warmRes.result.statCacheHits,
        totalDurationMs: Number(warmRes.result.totalDurationMs.toFixed(2)),
      },
      stagingServerTotals: {totalHttpRequests, totalServedBytes},
    },
  };
  await fs.mkdir('.local/c06-e2e', {recursive: true});
  await fs.writeFile('.local/c06-e2e/c06-benchmarks-receipt.json', JSON.stringify(receipt, null, 2));
  console.log('C06 Real Electron Staging CAS + Pre-Download E2E PASSED');
  console.log(JSON.stringify(receipt, null, 2));
} finally {
  if (app) await app.close();
  server.close();
  await fs.rm(root, {recursive: true, force: true});
}
