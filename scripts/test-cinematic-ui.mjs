import {_electron as electron, expect} from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

const outDir = path.resolve('.local/cinematic-qa');
await fs.mkdir(outDir, {recursive: true});

// Verify zero external CDN URLs in built dist/renderer
const distHtml = await fs.readFile(path.resolve('dist/renderer/index.html'), 'utf8');
assert.equal(/https?:\/\/fonts\.(googleapis|gstatic)\.com/i.test(distHtml), false, 'External Google Fonts CDN forbidden');
const distAssets = await fs.readdir(path.resolve('dist/renderer/assets'));
const woff2Count = distAssets.filter(f => f.endsWith('.woff2')).length;
assert.ok(woff2Count >= 4, `Expected bundled local .woff2 fonts, got ${woff2Count}`);

const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'frostveil-cinematic-qa-'));
const files = ['SkyrimSE.exe', 'skse64_loader.exe', 'skse64_1_6_1170.dll', 'Data/Platform/Plugins/skymp5-client.js'];
const entries = [];
for (const [i, file] of files.entries()) {
  const content = Buffer.from('INERT CINEMATIC QA FIXTURE ' + file);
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
    id: 'cinematic-qa',
    runtime: '1.6.1170.0',
    skseVersion: '0.2.2.6',
    skseDll: files[2],
    files: entries,
    backupFiles: [files[3]],
    evidence: 'inert cinematic QA fixture',
  })
);

let app;
try {
  const env = {...process.env, SKYRIM_LAUNCHER_FIXTURE: fixture};
  delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({args: ['.', '--smoke'], env, timeout: 30000});
  const page = await app.firstWindow();
  await page.setViewportSize({width: 1280, height: 760});

  const pageErrors = [];
  const cspErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('console', msg => {
    const text = msg.text();
    if (/Content Security Policy|Refused to apply inline style|Refused to load the font/i.test(text)) {
      cspErrors.push(text);
    }
  });

  // 1. Wait for Thai Dashboard ready + verify StartupIntro auto-skipped in smoke
  await page.getByText('พร้อมใช้งาน — ไฟล์พื้นฐานในเครื่องตรงตามเกณฑ์', {exact: true}).waitFor({timeout: 30000});
  assert.equal(await page.getByTestId('startup-intro').count(), 0, 'Startup intro must auto-skip in smoke mode');
  await expect(page.getByTestId('nav-active-indicator')).toBeVisible();
  await expect(page.getByTestId('explore-more-cue')).toBeVisible();
  await page.waitForTimeout(350);
  await page.screenshot({path: path.join(outDir, '01-dashboard.png')});

  // 2. Test Explore More smooth scroll & cue auto-hide
  await page.getByTestId('explore-more-cue').click();
  await page.waitForTimeout(450);
  const scrolledTop = await page.getByTestId('dashboard-scroll').evaluate(el => el.scrollTop);
  assert.ok(scrolledTop > 40, `Expected Explore More to scroll down, got scrollTop=${scrolledTop}`);
  await page.screenshot({path: path.join(outDir, '02-dashboard-chronicle.png')});

  // 3. Test Installation 5-step stepper & collapsed-by-default manifest accordion
  await page.locator('button[data-tab="Installation"]').click();
  await expect(page.getByTestId('installation-stepper')).toBeVisible();
  const manifestTrigger = page.getByTestId('install-manifest-accordion').locator('button').first();
  await expect(manifestTrigger).toHaveAttribute('aria-expanded', 'false');
  await page.waitForTimeout(300);
  await page.screenshot({path: path.join(outDir, '03-installation.png')});
  await manifestTrigger.click();
  await expect(manifestTrigger).toHaveAttribute('aria-expanded', 'true');

  // 4. Test Editorial Updates view
  await page.locator('button[data-tab="Updates"]').click();
  await expect(page.getByTestId('launcher-update-ribbon')).toBeVisible();
  await expect(page.getByTestId('editorial-featured')).toBeVisible();
  await page.waitForTimeout(300);
  await page.screenshot({path: path.join(outDir, '04-updates.png')});

  // 5. Test Expandable Diagnostics view (collapsed by default)
  await page.locator('button[data-tab="Diagnostics"]').click();
  await expect(page.getByTestId('support-tools')).toBeVisible();
  const runtimeAcc = page.getByTestId('diag-accordion-runtime').locator('button').first();
  await expect(runtimeAcc).toHaveAttribute('aria-expanded', 'false');
  await page.waitForTimeout(300);
  await page.screenshot({path: path.join(outDir, '05-diagnostics.png')});
  await runtimeAcc.click();
  await expect(runtimeAcc).toHaveAttribute('aria-expanded', 'true');

  // 6. Test Settings + Low-Performance Mode unmounting WebGL canvas
  await page.locator('button[data-tab="Settings"]').click();
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  await page.waitForTimeout(300);
  await page.screenshot({path: path.join(outDir, '06-settings.png')});

  // Return to Dashboard and verify hard auto-pause on RUNNING_MANAGED (0 Aurora WebGL ticks!)
  await page.locator('button[data-tab="Dashboard"]').click();
  await page.waitForTimeout(300);
  await app.evaluate(({BrowserWindow}) => {
    BrowserWindow.getAllWindows()[0].webContents.send('launcher:game-state', {
      revision: 99,
      phase: 'RUNNING_MANAGED',
      pid: 42424,
      creationTimeMs: Date.now(),
      exePath: 'C:\\Skyrim\\SkyrimSE.exe',
      startedAt: new Date().toISOString(),
      exitedAt: null,
      exitCode: null,
      managed: true,
      canPlay: false,
      canReturnToGame: true,
      canRequestClose: true,
      updatedAt: new Date().toISOString(),
    });
  });
  await expect(page.locator('.launcher-frame')).toHaveAttribute('data-motion-paused', 'true');
  await page.waitForTimeout(120);
  const ticksBefore = await page.evaluate(() => window.__FROSTVEIL_AURORA_TICKS ?? 0);
  await page.waitForTimeout(450);
  const ticksAfter = await page.evaluate(() => window.__FROSTVEIL_AURORA_TICKS ?? 0);
  assert.equal(ticksAfter - ticksBefore, 0, `Aurora WebGL must stop rAF ticks while Skyrim runs (got +${ticksAfter - ticksBefore})`);
  await page.screenshot({path: path.join(outDir, '07-running-crimson-cta.png')});

  // Toggle Low-Performance Mode -> WebGL <canvas> completely unmounted
  await page.locator('button[data-tab="Settings"]').click();
  await page.getByTestId('toggle-low-performance').check();
  await expect(page.locator('.launcher-frame')).toHaveAttribute('data-low-performance', 'true');
  assert.equal(await page.locator('[data-testid="aurora-webgl-canvas"]').count(), 0, 'Low-Performance Mode must unmount WebGL canvas');

  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);
  assert.equal(cspErrors.length, 0, `Strict CSP violations detected: ${cspErrors.join('; ')}`);

  await fs.writeFile(
    path.join(outDir, 'cinematic-qa-report.json'),
    JSON.stringify(
      {
        status: 'PASSED',
        bundledWoff2Fonts: woff2Count,
        pageErrors: pageErrors.length,
        cspViolations: cspErrors.length,
        exploreMoreScrollTop: scrolledTop,
        pausedAuroraTickDelta: ticksAfter - ticksBefore,
        lowPerfCanvasUnmounted: true,
        screenshots: [
          '01-dashboard.png',
          '02-dashboard-chronicle.png',
          '03-installation.png',
          '04-updates.png',
          '05-diagnostics.png',
          '06-settings.png',
          '07-running-crimson-cta.png',
        ],
      },
      null,
      2
    )
  );
  console.log('Cinematic UI & Motion QA PASSED: 0 CSP violations, 0 paused rAF ticks, 7 screenshots captured.');
} finally {
  if (app) await app.close();
  await fs.rm(fixture, {recursive: true, force: true});
}
