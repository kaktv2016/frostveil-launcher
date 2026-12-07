import {_electron as electron, expect} from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'skyrim-launcher-smoke-'));
const files = ['SkyrimSE.exe', 'skse64_loader.exe', 'skse64_1_6_1170.dll', 'Data/Platform/Plugins/skymp5-client.js'];
const entries = [];
for (const [i, file] of files.entries()) {
  const content = Buffer.from('INERT FIXTURE, NEVER EXECUTABLE ' + file);
  await fs.mkdir(path.dirname(path.join(fixture, 'game', file)), {recursive: true});
  await fs.writeFile(path.join(fixture, 'game', file), content);
  entries.push({
    path: file,
    size: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
    component: i === 0 ? 'game' : i === 3 ? 'client' : 'skse',
  });
}
await fs.writeFile(
  path.join(fixture, 'profile.json'),
  JSON.stringify({
    id: 'fixture',
    runtime: '1.6.1170.0',
    skseVersion: '0.2.2.6',
    skseDll: files[2],
    files: entries,
    backupFiles: [files[3]],
    evidence: 'inert synthetic smoke fixture',
  })
);
await fs.mkdir('.local', {recursive: true});
const levelBProfile = process.env.LAUNCHER_LEVEL_B_PROFILE;
const levelBArgs = levelBProfile ? ['--distribution-level-b', '--level-b-profile', levelBProfile] : [];
const env = {...process.env, SKYRIM_LAUNCHER_FIXTURE: fixture};
delete env.ELECTRON_RUN_AS_NODE;

const expectedPreloadKeys = [
  'inspectRuntime',
  'verifyRuntime',
  'prepareRuntime',
  'cancelRuntime',
  'inspectStorage',
  'cleanStorage',
  'checkServerStatus',
  'minimizeWindow',
  'maximizeWindow',
  'closeWindow',
  'updateSettings',
  'selectDiscoveredLibrary',
  'requestCloseGame',
  'dismissCrashNotice',
  'pauseDownload',
  'resumeDownload',
  'checkPreDownload',
  'startPreDownload',
  'cancelPreDownload',
  'applyPreDownload',
  'copyDiagnosticSummary',
  'previewSupportBundle',
  'exportSupportBundle',
  'openGameFolder',
  'openLogsFolder',
  'refreshCommunityFeed',
  'openCommunityLink',
  'onRuntimePreparation',
  'onServerStatus',
  'onGameState',
  'onWindowVisibility',
  'onOperationProgress',
  'onPreDownload',
  'downloadGraphicsPack',
  'cancelGraphicsPack',
  'onGraphicsPack',
  'downloadServerFiles',
  'cancelServerFiles',
  'openSkyUISource',
  'inspectSkyUI',
  'onProductionDownloads',
  'applyManagement',
  'cancelManagement',
  'inspectManagement',
  'onManagement',
  'onManagementFixture',
  'prepareManagement',
  'recoverManagement',
  'rollbackManagement',
  'runManagementFixture',
  'backup',
  'cancelDistribution',
  'cancelInstallerSandbox',
  'cancelModpackScan',
  'checkDistribution',
  'checkUpdate',
  'chooseDirectory',
  'deferUpdate',
  'downloadUpdate',
  'installUpdate',
  'onDistribution',
  'onInstaller',
  'onModpack',
  'onUpdate',
  'play',
  'recoverDistribution',
  'rollbackDistribution',
  'runDistributionSandbox',
  'runInstallerSandbox',
  'runLevelBSandbox',
  'scan',
  'scanModpack',
  'setChannel',
  'status',
].sort();

let app;
try {
  app = await electron.launch({
    executablePath: process.env.LAUNCHER_SMOKE_EXE || undefined,
    args: process.env.LAUNCHER_SMOKE_EXE ? ['--smoke', ...levelBArgs] : ['.', '--smoke', ...levelBArgs],
    env,
    timeout: 30000,
  });
  const window = await app.firstWindow();
  const errors = [];
  window.on('pageerror', e => errors.push(e.message));

  // Thai default verification (<html lang="th">)
  await window.getByText('พร้อมใช้งาน — ไฟล์พื้นฐานในเครื่องตรงตามเกณฑ์', {exact: true}).waitFor({timeout: 30000});
  assert.equal(await window.evaluate(() => document.documentElement.lang), 'th');
  assert.equal(await window.evaluate(() => typeof window.require), 'undefined');
  const keys = await window.evaluate(() => Object.keys(window.launcher).sort());
  assert.deepEqual(keys, expectedPreloadKeys);
  assert.equal(keys.includes('restoreRuntime'), false);
  assert.equal(keys.includes('previewDistribution'), false);
  await window.screenshot({path: '.local/dashboard.png'});

  // Settings tab + Thai -> English switch + persistence check
  await window.locator('button[data-tab="Settings"]').click();
  await window.getByTestId('settings-panel').waitFor();
  await window.getByRole('combobox', {name: 'ภาษาที่แสดงผล'}).selectOption('en');
  await expect.poll(async () => window.evaluate(() => document.documentElement.lang)).toBe('en');
  await window.locator('button[data-tab="Dashboard"]').click();
  await window.getByText('READY — local compatibility baseline matches', {exact: true}).waitFor();

  // Installation tab: storage, backup, steam verify guide (no retail Restore button)
  await window.locator('button[data-tab="Installation"]').click();
  await window.getByTestId('storage-dashboard').waitFor();
  await window.getByTestId('steam-verify-guide').waitFor();
  assert.equal(await window.getByRole('button', {name: 'คืนชุดก่อนติดตั้ง Frostveil'}).count(), 0);
  await window.getByTestId('create-baseline-backup-btn').click();
  await window.getByTestId('baseline-backup-receipt').waitFor();
  const snapshot = await window.evaluate(() => window.launcher.status());
  assert.equal(snapshot.backup.verified, true);
  await window.getByTestId('install-select-folder-btn').click();

  // Updates tab (devMode active in smoke fixture)
  await window.locator('button[data-tab="Updates"]').click();
  await window.getByTestId('production-download-panel').waitFor();
  await expect(window.getByTestId('download-server-files-btn')).toBeEnabled();
  await assert.rejects(() => window.evaluate(() => window.launcher.downloadServerFiles()));
  await assert.rejects(() => window.evaluate(() => window.launcher.openSkyUISource()));
  await assert.rejects(() => window.evaluate(() => window.launcher.inspectSkyUI()));
  await window.getByTestId('management-tests').locator('summary').click();
  await window.getByTestId('development-tools').locator('summary').click();
  await window.getByTestId('management-panel').waitFor();
  const initialManagement = (await window.evaluate(() => window.launcher.status())).management;
  const review = window.getByRole('button', {name: 'Review Install', exact: true});
  if (initialManagement.productionConfigured) await expect(review).toBeEnabled();
  else await expect(review).toBeDisabled();
  await expect(window.getByRole('button', {name: 'Apply Reviewed Plan', exact: true})).toBeDisabled();
  await assert.rejects(() => window.evaluate(() => window.launcher.applyManagement('f'.repeat(64))));
  await window.getByRole('button', {name: 'Run Realistic Modpack Fixture', exact: true}).click();
  await window.getByTestId('management-fixture-status').filter({hasText: 'REALISTIC SANDBOX VERIFIED'}).waitFor({timeout: 90000});
  const managed = (await window.evaluate(() => window.launcher.status())).managementFixture;
  assert.equal(managed.phase, 'complete');
  assert.ok(managed.checks.length >= 8);

  await window.getByRole('button', {name: 'Scan Modpack', exact: true}).click();
  await window.getByTestId('pack-status').filter({hasText: 'Not Configured'}).waitFor();
  assert.equal((await window.evaluate(() => window.launcher.status())).scan.ready, true);

  // Synthetic modpack verification
  const header = Buffer.alloc(24);
  header.write('TES4');
  header.writeUInt32LE(1, 8);
  await fs.writeFile(path.join(fixture, 'game/Data/Skyrim.esm'), header);
  const hash = createHash('sha256').update(header).digest('hex');
  const now = Date.now();
  const native = {filename: 'Skyrim.esm', required: true, order: 0, masters: [], role: 'server-required', sha256: hash};
  const pack = {
    schemaVersion: 1,
    packId: 'synthetic-pack',
    packVersion: '1.0.0',
    channel: 'stable',
    generatedAt: new Date(now).toISOString(),
    minimumLauncherVersion: '0.1.0',
    requiredSkyrimRuntime: '1.6.1170.0',
    requiredSKSEVersion: '0.2.2.6',
    requiredSkyMPClientVersion: 'synthetic-client',
    serverProfileId: 'synthetic-server',
    serverProfileVersion: '1.0.0',
    components: [
      {id: 'native', name: 'Native fixture', category: 'native', required: true, dependencies: []},
      {id: 'client', name: 'ไคลเอนต์ทดสอบ', category: 'skse-skymp', required: true, dependencies: ['native']},
    ],
    files: [
      {
        path: 'Data/Skyrim.esm',
        size: 24,
        sha256: hash,
        componentId: 'native',
        role: 'native',
        required: true,
        ownership: 'external-install',
        permission: 'External only',
        distribution: 'external-only',
      },
      {...entries[3], component: undefined, componentId: 'client', role: 'client', required: true, ownership: 'external-install', permission: 'External only', distribution: 'external-only'},
    ],
    requiredPlugins: [native],
    distribution: {source: 'local-development'},
    signing: {algorithm: 'Ed25519', keyId: 'synthetic-only'},
  };
  const natives = [
    'Data/SKSE/Plugins/MpClientPlugin.dll',
    'Data/SKSE/Plugins/SkyrimPlatform.dll',
    'Data/Platform/Distribution/RuntimeDependencies/SkyrimPlatformImpl.dll',
    'Data/SKSE/Plugins/versionlib-1-6-1170-0.bin',
  ];
  for (const relative of natives) {
    await fs.mkdir(path.dirname(path.join(fixture, 'game', relative)), {recursive: true});
    await fs.writeFile(path.join(fixture, 'game', relative), 'inert');
    pack.files.push({
      path: relative,
      size: 5,
      sha256: createHash('sha256').update('inert').digest('hex'),
      componentId: 'client',
      role: 'client',
      required: true,
      ownership: 'external-install',
      permission: 'Synthetic only',
      distribution: 'external-only',
    });
  }
  pack.skyMPClientRequirements = {identity: 'synthetic-client', nativeFiles: [...natives, entries[3].path]};
  const server = {
    schemaVersion: 1,
    id: 'synthetic-server',
    version: '1.0.0',
    packId: pack.packId,
    packVersion: '1.0.0',
    runtime: pack.requiredSkyrimRuntime,
    skseVersion: pack.requiredSKSEVersion,
    clientIdentity: pack.requiredSkyMPClientVersion,
    generatedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 86400000).toISOString(),
    source: 'offline-skymp-export',
    engineCommit: 'a'.repeat(40),
    plugins: [{...native, size: 24, crc32: 0, light: false, headerVerified: true}],
    archives: [],
    limitations: [],
  };
  await fs.mkdir(path.join(fixture, 'order'));
  await fs.writeFile(path.join(fixture, 'order/plugins.txt'), '# synthetic empty activation');
  await fs.writeFile(path.join(fixture, 'game/Skyrim.ccc'), '');
  await fs.writeFile(path.join(fixture, 'modpack-development.json'), JSON.stringify({manifest: pack, server}));

  await window.getByRole('button', {name: 'Scan Modpack', exact: true}).click();
  await window.getByTestId('pack-status').filter({hasText: 'Compatible — offline profile comparison'}).waitFor();
  const packState = (await window.evaluate(() => window.launcher.status())).modpack;
  assert.equal(packState.trust, 'LOCAL DEVELOPMENT ONLY');
  assert.equal(packState.files.length, 6);

  await window.getByRole('button', {name: 'Run Sandbox Test', exact: true}).click();
  await window.getByTestId('installer-status').filter({hasText: 'Sandbox demo passed'}).waitFor({timeout: 60000});
  await window.getByRole('button', {name: 'Run Local Network Sandbox', exact: true}).click();
  await window.getByTestId('distribution-status').filter({hasText: 'Local network sandbox passed'}).waitFor({timeout: 60000});

  await assert.rejects(() => window.evaluate(() => window.launcher.setChannel('beta')));
  await window.getByTestId('check-updates-btn').click();
  await expect(window.getByTestId('updater-state-chip')).toHaveText('available');
  await window.getByTestId('download-update-btn').click();
  await expect(window.getByTestId('updater-state-chip')).toHaveText('downloaded');
  await window.getByTestId('defer-update-btn').click();
  await expect(window.getByTestId('updater-state-chip')).toHaveText('deferred');
  await assert.rejects(() => window.evaluate(() => window.launcher.installUpdate()));

  // Diagnostics tab + redacted copy summary + Support Bundle preview modal (with V3 settings + FocusTrap)
  await window.locator('button[data-tab="Diagnostics"]').click();
  await window.getByTestId('support-tools').waitFor();
  const summaryRes = await window.evaluate(() => window.launcher.copyDiagnosticSummary());
  assert.equal(summaryRes.ok, true);
  assert.ok(summaryRes.summary.includes('Frostveil Launcher'));
  await window.getByTestId('export-bundle-btn').click();
  await window.getByTestId('support-preview-modal').waitFor({state: 'visible'});
  const previewJson = await window.getByTestId('support-preview-json').textContent();
  assert.ok(previewJson && previewJson.includes('"lowPerformanceMode"'));
  assert.ok(previewJson.includes('"reducedMotion"'));
  assert.ok(previewJson.includes('"startupAnimation"'));
  await window.keyboard.press('Tab');
  const focusInsidePreview = await window.evaluate(() =>
    Boolean(document.activeElement?.closest('[data-testid="support-preview-modal"]'))
  );
  assert.equal(focusInsidePreview, true);
  await window.keyboard.press('Escape');
  await expect(window.getByTestId('support-preview-modal')).toBeHidden();

  // Dashboard: contextual error (zero raw Electron IPC prefix!) + Smart Play running state push
  await window.locator('button[data-tab="Dashboard"]').click();
  await window.getByTestId('play-cta').click();
  const alertEl = window.getByTestId('actionable-error');
  await alertEl.waitFor({state: 'visible'});
  const alertText = await alertEl.textContent();
  assert.ok(!alertText.includes('Error invoking remote method'));
  assert.equal(await alertEl.getAttribute('data-error-code'), 'FV-SMOKE-001');

  // Verify GameLifecycle push turns Play CTA into red CLOSE GAME button (opening confirm modal) & Return to Game is absent (REMOVED_BY_OWNER)
  await app.evaluate(({BrowserWindow}) => {
    BrowserWindow.getAllWindows()[0].webContents.send('launcher:game-state', {
      revision: 42,
      phase: 'RUNNING_MANAGED',
      pid: 99999,
      creationTimeMs: Date.now(),
      exePath: 'C:\\Skyrim\\SkyrimSE.exe',
      startedAt: new Date().toISOString(),
      exitedAt: null,
      exitCode: null,
      managed: true,
      canPlay: false,
      canRequestClose: true,
      updatedAt: new Date().toISOString(),
    });
  });
  const closeCta = window.getByTestId('play-cta');
  await expect(closeCta).toBeEnabled();
  await expect(closeCta).toHaveClass(/danger/);
  assert.equal(await window.getByTestId('return-to-game-btn').count(), 0, 'Return to Game button must not be rendered (REMOVED_BY_OWNER)');
  await closeCta.click();
  await expect(window.getByTestId('close-confirm-modal')).toBeVisible();
  await window.keyboard.press('Tab');
  await window.keyboard.press('Tab');
  const focusInsideCloseModal = await window.evaluate(() =>
    Boolean(document.activeElement?.closest('[data-testid="close-confirm-modal"]'))
  );
  assert.equal(focusInsideCloseModal, true);
  await window.keyboard.press('Escape');
  await expect(window.getByTestId('close-confirm-modal')).toBeHidden();

  // Restore IDLE -> Play re-enables automatically
  await app.evaluate(({BrowserWindow}) => {
    BrowserWindow.getAllWindows()[0].webContents.send('launcher:game-state', {
      revision: 43,
      phase: 'IDLE',
      pid: null,
      creationTimeMs: null,
      exePath: null,
      startedAt: null,
      exitedAt: new Date().toISOString(),
      exitCode: 0,
      managed: false,
      canPlay: true,
      canRequestClose: false,
      updatedAt: new Date().toISOString(),
    });
  });
  await expect(window.getByTestId('play-cta')).toBeEnabled();

  assert.equal(errors.length, 0);
  for (const entry of entries) {
    assert.equal(createHash('sha256').update(await fs.readFile(path.join(fixture, 'game', entry.path))).digest('hex'), entry.sha256);
  }

  const security = await app.evaluate(({BrowserWindow}) => {
    const w = BrowserWindow.getAllWindows()[0];
    const p = w.webContents.getLastWebPreferences();
    return {
      contextIsolation: p.contextIsolation,
      nodeIntegration: p.nodeIntegration,
      sandbox: p.sandbox,
      webSecurity: p.webSecurity,
    };
  });
  assert.deepEqual(security, {contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true});

  await fs.writeFile(
    '.local/smoke-report.json',
    JSON.stringify(
      {
        status: 'PASSED',
        fixtureOnly: true,
        realGameLaunch: false,
        security,
        checks: [
          'Thai default + English switch persistence',
          'Preload allowlist updated (no restoreRuntime/previewDistribution)',
          'Contextual actionable error with zero raw IPC prefix',
          'Smart Play disabled on RUNNING_MANAGED + auto-restored on IDLE',
          'Steam Verify guidance present, retail Restore absent',
          'Redacted diagnostic summary + sandbox security intact',
        ],
      },
      null,
      2
    )
  );
  console.log('Electron fixture smoke PASSED; no real game/Steam/SKSE launched.');
} finally {
  if (app) await app.close();
  await fs.rm(fixture, {recursive: true, force: true});
}
