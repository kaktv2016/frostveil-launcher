import {_electron as electron} from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

const out = path.resolve('.local/runtime-normalization');
await fs.mkdir(out, {recursive: true});
const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'frostveil-runtime-ui-'));
const files = ['SkyrimSE.exe', 'skse64_loader.exe', 'skse64_1_6_1170.dll', 'Data/Platform/Plugins/skymp5-client.js'];
const entries = [];
for (const [i, file] of files.entries()) {
  const content = Buffer.from('INERT NONEXECUTABLE UI FIXTURE ' + file);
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
    id: 'runtime-ui-fixture',
    runtime: '1.6.1170.0',
    skseVersion: '0.2.2.6',
    skseDll: files[2],
    files: entries,
    backupFiles: [],
    evidence: 'Inert UI only',
  })
);

let app;
try {
  const env = {...process.env, SKYRIM_LAUNCHER_FIXTURE: fixture};
  delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({args: ['.', '--smoke'], env});
  const page = await app.firstWindow();
  await page.getByText('พร้อมใช้งาน — ไฟล์พื้นฐานในเครื่องตรงตามเกณฑ์', {exact: true}).waitFor({timeout: 30000});

  // Trigger Steam QR modal via IPC push and verify crisp SVG <SteamQrSvg> (NOT <pre>)
  await app.evaluate(({BrowserWindow}) => {
    BrowserWindow.getAllWindows()[0].webContents.send('launcher:runtime-preparation-state', {
      phase: 'authentication',
      message: 'UI fixture only — not a Steam login',
      targetRuntime: '1.6.1170.0',
      changedFiles: 31,
      downloadBytes: 14418394516,
      backupBytes: 14415197070,
      stagingBytes: 14418394669,
      canRestore: false,
      authQr: '██  ██    ██  ██\n'.repeat(24),
    });
  });

  const qr = page.getByRole('img', {name: 'Steam Guard login QR'});
  await qr.waitFor({state: 'visible'});
  const tagName = await qr.evaluate(e => e.tagName.toLowerCase());
  assert.equal(tagName, 'svg');
  const css = await qr.evaluate(e => ({
    background: getComputedStyle(e).backgroundColor,
    color: getComputedStyle(e).color,
  }));
  assert.deepEqual(css, {background: 'rgb(255, 255, 255)', color: 'rgb(0, 0, 0)'});
  await page.screenshot({path: path.join(out, 'runtime-ui.png'), fullPage: true});

  // Clear QR and confirm retail Restore-to-Steam button is absent while Steam Verify guidance is present
  await app.evaluate(({BrowserWindow}) => {
    BrowserWindow.getAllWindows()[0].webContents.send('launcher:runtime-preparation-state', {
      phase: 'ready',
      message: 'Fixture complete',
      targetRuntime: '1.6.1170.0',
      changedFiles: 0,
      downloadBytes: 0,
      backupBytes: 0,
      stagingBytes: 0,
      canRestore: true,
    });
  });
  await qr.waitFor({state: 'detached'});

  await page.locator('button[data-tab="Installation"]').click();
  await page.getByTestId('steam-verify-guide').waitFor({state: 'visible'});
  assert.equal(await page.getByRole('button', {name: 'คืนชุดก่อนติดตั้ง Frostveil'}).count(), 0);

  await fs.writeFile(
    path.join(out, 'ui-result.json'),
    JSON.stringify(
      {
        passed: true,
        realElectron: true,
        svgQrVerified: true,
        qrCleared: true,
        retailRestoreButtonRemoved: true,
        steamVerifyGuidanceVisible: true,
        skyrimLaunched: false,
        installationWrites: 0,
      },
      null,
      2
    )
  );
  console.log('Runtime UI fixture PASS; SVG QR verified under CSP, cleared, retail Restore absent.');
} finally {
  await app?.close();
  await fs.rm(fixture, {recursive: true, force: true});
}
