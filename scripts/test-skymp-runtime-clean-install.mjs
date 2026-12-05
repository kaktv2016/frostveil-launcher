// Disposable Clean Install verification for recipe 1.0.21 (including all 146
// player-bootstrap targets: SKSE 2.2.6, Skyrim Platform 2.9.0, CEF, SkyUI,
// Papyrus scripts, SkyMP client + the 4 newly folded SkyMP runtime files).
// Zero writes to D:\Steam\steamapps\common\Skyrim Special Edition or live Launcher storage.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {build} from 'esbuild';

process.chdir(path.resolve(import.meta.dirname, '..'));
const out = path.resolve('.local/skymp-runtime-assets');
const delivery = path.join(out, 'delivery');
await fs.mkdir(out, {recursive: true});

await build({
  entryPoints: [
    'src/main/graphics-source-repair.ts',
    'src/main/graphics-source-plan.ts',
    'src/main/player-bootstrap-targets.ts',
    'src/main/files.ts',
    'src/main/installation.ts',
    'src/main/windows.ts',
    'src/main/runtime/creations.ts',
  ],
  outdir: path.join(out, 'harness'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outExtension: {'.js': '.cjs'},
  packages: 'external',
});

const require = createRequire(import.meta.url);
const load = name => require(path.join(out, 'harness', name + '.cjs'));
const {repairGraphicsSources} = load('graphics-source-repair');
const {decodeGraphicsSourcePlan} = load('graphics-source-plan');
const {playerBootstrapTargets} = load('player-bootstrap-targets');
const {hashFile} = load('files');
const {scanInstallation} = load('installation');
const {fileVersion} = load('windows');
const {planCreationIsolation} = load('runtime/creations');

const candidate = JSON.parse(await fs.readFile(path.join(delivery, 'candidate.json'), 'utf8'));
const recipeBytes = await fs.readFile(path.join(delivery, 'source-repair-plan.json'));
const recipe = decodeGraphicsSourcePlan(recipeBytes, candidate.recipe);
assert.equal(recipe.version, '1.0.21');
assert.equal(recipe.files.length, 653);

// Extract every player-bootstrap target from recipe 1.0.21 (146 files total)
const bootstrapFiles = recipe.files.filter(f => playerBootstrapTargets.has(f.path));
const addedPaths = candidate.addedAssets.map(a => a.path);
for (const rel of addedPaths) {
  assert.ok(playerBootstrapTargets.has(rel), 'Missing from playerBootstrapTargets: ' + rel);
  assert.ok(bootstrapFiles.some(f => f.path === rel), 'Missing from 1.0.21 bootstrapFiles: ' + rel);
}

// Verify real Skyrim installation is read-only and never modified
const localAppData = process.env.LOCALAPPDATA;
const realStorage = path.join(localAppData, 'SkyrimRPLauncher');
const settings = JSON.parse(await fs.readFile(path.join(realStorage, 'settings.json'), 'utf8'));
const realGame = settings.directory;
const beforeReal = {};
for (const rel of ['SkyrimSE.exe', 'Data/Platform/Plugins/skymp5-client.js', ...addedPaths]) {
  beforeReal[rel] = await hashFile(path.join(realGame, ...rel.split('/')));
}

// Map local R2 cache + candidate delivery archive into disposable storage cache
// so Clean Install tests the exact extraction, SHA-256 verification, journal,
// backup, and idempotency paths without re-downloading 160 MB over the network.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-clean-install-1021-'));
const game = path.join(root, 'Fresh Steam Library', 'steamapps', 'common', 'Skyrim Special Edition');
const storage = path.join(root, 'storage');
const config = path.join(root, 'config');
const cacheDir = path.join(storage, 'graphics-source-downloads');
const realDownloads = path.join(realStorage, 'graphics-source-downloads');
const started = Date.now();

try {
  await fs.mkdir(path.join(game, 'Data'), {recursive: true});
  await fs.mkdir(cacheDir, {recursive: true});
  await fs.mkdir(config, {recursive: true});

  // Seed fresh Steam Skyrim SE 1.6.1170.0 executable + launcher + Skyrim.ccc ONLY
  // (No SKSE, No Skyrim Platform, No SkyMP, No Fonts, No Papyrus .pex scripts!)
  for (const name of ['SkyrimSE.exe', 'SkyrimSELauncher.exe']) {
    await fs.copyFile(path.join(realGame, name), path.join(game, name));
  }
  await fs.writeFile(path.join(game, 'Skyrim.ccc'), 'ccBGSSSE001-Fish.esm\r\nccQDRSSE001-SurvivalMode.esl\r\nccBGSSSE037-Curios.esl\r\nccBGSSSE025-AdvDSGS.esm\r\n_ResourcePack.esl\r\n');
  await fs.writeFile(path.join(config, 'Plugins.txt'), '*SkyUI_SE.esp\r\n');
  await fs.writeFile(path.join(config, 'loadorder.txt'), 'Skyrim.esm\r\nUpdate.esm\r\nDawnguard.esm\r\nHearthFires.esm\r\nDragonborn.esm\r\nSkyUI_SE.esp\r\n');

  // Pre-seed disposable download cache with any already-verified local archive matching exact sha256
  const uniqueArchives = new Map();
  for (const f of bootstrapFiles) {
    if (f.source.archiveSha256 && f.source.downloadUrl) {
      uniqueArchives.set(f.source.archiveSha256, {
        ext: path.posix.extname(new URL(f.source.downloadUrl).pathname),
        name: f.source.archiveName,
        size: f.source.archiveSize,
      });
    }
  }
  for (const [sha, info] of uniqueArchives.entries()) {
    const cachedName = sha + info.ext;
    const candidates = [
      path.join(realDownloads, cachedName),
      path.join(delivery, info.name),
      path.join('.local/gui-motion/delivery', info.name),
    ];
    for (const src of candidates) {
      try {
        const st = await fs.stat(src);
        if (st.size === info.size) {
          await fs.copyFile(src, path.join(cacheDir, cachedName));
          break;
        }
      } catch {}
    }
  }

  // Confirm none of the 146 bootstrap targets exist before Clean Install
  for (const f of bootstrapFiles) {
    await assert.rejects(fs.access(path.join(game, ...f.path.split('/'))), 'Expected clean Steam dir to lack: ' + f.path);
  }

  const bootstrapPlan = {version: recipe.version, files: bootstrapFiles};
  const opts = {sourceDirectories: []};

  // 1. Refuse install if game is running
  await assert.rejects(repairGraphicsSources(game, storage, async () => true, bootstrapPlan, opts), /running/i);

  // 2. Clean Install all bootstrap targets from scratch
  const firstRun = await repairGraphicsSources(game, storage, async () => false, bootstrapPlan, opts);
  assert.equal(firstRun.changed, bootstrapFiles.length, 'Expected every bootstrap file to install on clean Steam Skyrim');

  // 3. Verify every installed file's exact size & SHA-256
  for (const f of bootstrapFiles) {
    assert.deepEqual(await hashFile(path.join(game, ...f.path.split('/'))), {size: f.size, sha256: f.sha256}, 'Hash mismatch after Clean Install: ' + f.path);
  }

  // 4. Verify Data/Platform/Fonts/ directory & required Papyrus .pex files specifically
  const fontEntries = (await fs.readdir(path.join(game, 'Data', 'Platform', 'Fonts'))).sort();
  assert.deepEqual(fontEntries, ['DIN-Pro-bold.spritefont', 'Tavern.spritefont']);

  // 5. Verify idempotency (second run = 0 changes)
  const secondRun = await repairGraphicsSources(game, storage, async () => false, bootstrapPlan, opts);
  assert.equal(secondRun.changed, 0);

  // 6. Verify missing font + corrupted Papyrus .pex self-heal with backup
  const fontPath = path.join(game, 'Data', 'Platform', 'Fonts', 'DIN-Pro-bold.spritefont');
  const pexPath = path.join(game, 'Data', 'Scripts', 'TESModPlatform.pex');
  await fs.unlink(fontPath);
  await fs.writeFile(pexPath, Buffer.from('CORRUPT_PEX_BYTES'));
  const healed = await repairGraphicsSources(game, storage, async () => false, bootstrapPlan, opts);
  assert.equal(healed.changed, 2);
  assert.equal((await fs.readFile(path.join(healed.backupDirectory, 'before', '1'))).toString(), 'CORRUPT_PEX_BYTES');
  for (const rel of addedPaths) {
    const spec = bootstrapFiles.find(f => f.path === rel);
    assert.deepEqual(await hashFile(path.join(game, ...rel.split('/'))), {size: spec.size, sha256: spec.sha256});
  }

  // 7. Verify scanInstallation() passes READY with real PE version checks (SkyrimSE 1.6.1170.0 + SKSE 0.2.2.6)
  const skyrimExeIdent = await hashFile(path.join(game, 'SkyrimSE.exe'));
  const pick = rel => bootstrapFiles.find(f => f.path === rel);
  const scanProfile = {
    runtime: '1.6.1170.0',
    skseVersion: '0.2.2.6',
    skseDll: 'skse64_1_6_1170.dll',
    files: [
      {path: 'SkyrimSE.exe', component: 'runtime', size: skyrimExeIdent.size, sha256: skyrimExeIdent.sha256},
      {path: 'skse64_loader.exe', component: 'skse', size: pick('skse64_loader.exe').size, sha256: pick('skse64_loader.exe').sha256},
      {path: 'skse64_1_6_1170.dll', component: 'skse', size: pick('skse64_1_6_1170.dll').size, sha256: pick('skse64_1_6_1170.dll').sha256},
      {path: 'Data/Platform/Plugins/skymp5-client.js', component: 'client', size: pick('Data/Platform/Plugins/skymp5-client.js').size, sha256: pick('Data/Platform/Plugins/skymp5-client.js').sha256},
      ...addedPaths.map(rel => ({path: rel, component: 'client', size: pick(rel).size, sha256: pick(rel).sha256})),
    ],
  };
  const scan = await scanInstallation(game, scanProfile, fileVersion);
  assert.equal(scan.ready, true, 'Clean Install scan failed: ' + scan.errors.join('; '));
  assert.equal(scan.runtime, '1.6.1170.0');
  assert.equal(scan.skseLoader, '0.2.2.6');
  assert.equal(scan.skseRuntime, '0.2.2.6');

  // 8. Verify planCreationIsolation() approves all installed files (including the 4 new SkyMP files) with 0 quarantine
  const approved = ['SkyrimSE.exe', 'SkyrimSELauncher.exe', ...bootstrapFiles.map(f => f.path)];
  const isolation = await planCreationIsolation({installation: game, configDirectory: config}, [], approved, [config], false);
  assert.equal(isolation.quarantine.length, 0);

  // 9. Verify real Skyrim installation had 0 writes
  for (const [rel, prev] of Object.entries(beforeReal)) {
    assert.deepEqual(await hashFile(path.join(realGame, ...rel.split('/'))), prev, 'Real Skyrim file unexpectedly modified: ' + rel);
  }

  const result = {
    passed: true,
    recordedAt: new Date().toISOString(),
    recipeVersion: recipe.version,
    totalRecipeTargets: recipe.files.length,
    bootstrapInstalledFiles: bootstrapFiles.length,
    addedSkyMpRuntimeAssets: addedPaths,
    fontsVerified: fontEntries,
    idempotentSecondRunChanged: secondRun.changed,
    selfHealChanged: healed.changed,
    scanReady: scan.ready,
    scanRuntime: scan.runtime,
    scanSkseLoader: scan.skseLoader,
    scanSkseRuntime: scan.skseRuntime,
    creationIsolationQuarantine: isolation.quarantine.length,
    realSkyrimWrites: 0,
    elapsedSeconds: Number(((Date.now() - started) / 1000).toFixed(2)),
  };
  await fs.writeFile(path.join(out, 'clean-install-result.json'), JSON.stringify(result, null, 2) + '\n');
  const evidenceDir = path.join(localAppData, 'FrostveilWorkflow', 'evidence', 'launcher-v2-roadmap-execution-20261114');
  await fs.mkdir(evidenceDir, {recursive: true});
  await fs.writeFile(path.join(evidenceDir, 'step4-skymp-runtime-clean-install-20261206.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
} finally {
  await fs.rm(root, {recursive: true, force: true});
}
