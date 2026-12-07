import {_electron as electron, expect} from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';

const usePackaged = process.argv.includes('--packaged');
const outDir = path.resolve('.local/repair-qa');
await fs.mkdir(outDir, {recursive: true});

const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'frostveil-repair-qa-'));
const files = ['SkyrimSE.exe', 'skse64_loader.exe', 'skse64_1_6_1170.dll', 'Data/Platform/Plugins/skymp5-client.js'];
const entries = [];
for (const [i, file] of files.entries()) {
  const content = Buffer.from('INERT REPAIR QA FIXTURE ' + file);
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
    id: 'repair-qa',
    runtime: '1.6.1170.0',
    skseVersion: '0.2.2.6',
    skseDll: files[2],
    files: entries,
    backupFiles: [files[3]],
    evidence: 'inert repair qa fixture',
  })
);

const wallpapers = ['aurora-peaks', 'sovngarde', 'twin-moons', 'frost-road', 'high-dusk', 'emerald-sky'];
const packagedExe = path.resolve('release/win-unpacked/Skyrim RP Launcher.exe');

async function launchLauncher(extraEnv = {}) {
  const env = {...process.env, SKYRIM_LAUNCHER_FIXTURE: fixture, ...extraEnv};
  delete env.ELECTRON_RUN_AS_NODE;
  if (usePackaged) {
    return await electron.launch({executablePath: packagedExe, args: ['--smoke'], env, timeout: 30000});
  }
  return await electron.launch({args: ['.', '--smoke'], env, timeout: 30000});
}

let app;
try {
  // 1. Animated cold-start splash + timing + seamless transition + all 6 wallpapers
  const t0 = performance.now();
  app = await launchLauncher({FROSTVEIL_FORCE_BOOT_SPLASH: 'animated'});
  const tAppReadyMs = Math.round(performance.now() - t0);
  const page = await app.firstWindow();
  const tFirstWindowMs = Math.round(performance.now() - t0);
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

  // Capture animated splash frame while visible before waiting for dismissal
  const earlySplash = await page.evaluate(() => {
    const el = document.getElementById('fv-boot-splash');
    const img = el?.querySelector('img');
    return {
      bootAttr: document.documentElement.getAttribute('data-fv-boot'),
      exists: Boolean(el),
      visible: el ? getComputedStyle(el).display !== 'none' && Number(getComputedStyle(el).opacity) > 0.5 : false,
      hasWordmark: Boolean(el?.textContent?.includes('FROSTVEIL')),
      crestLoaded: Boolean(img && img.complete && img.naturalWidth > 0),
    };
  });
  assert.equal(earlySplash.bootAttr, 'animated', 'Expected data-fv-boot="animated"');
  assert.equal(earlySplash.exists, true, 'Expected #fv-boot-splash on initial load');
  assert.equal(earlySplash.crestLoaded, true, 'Expected Frostveil crest image loaded on boot splash');
  await page.screenshot({path: path.join(outDir, usePackaged ? 'packaged-splash-animated.png' : 'after-splash-animated.png')});

  // Wait for Dashboard hydration and splash removal
  await page.getByText('พร้อมใช้งาน — ไฟล์พื้นฐานในเครื่องตรงตามเกณฑ์', {exact: true}).waitFor({timeout: 30000});
  const tDashboardReadyMs = Math.round(performance.now() - t0);
  await page.waitForFunction(() => !document.getElementById('fv-boot-splash'), undefined, {timeout: 6000});
  const tSplashClearedMs = Math.round(performance.now() - t0);

  const perfEntries = await page.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    const paints = performance.getEntriesByType('paint').map(p => ({name: p.name, startTime: Math.round(p.startTime)}));
    return {
      domInteractive: Math.round(nav?.domInteractive ?? 0),
      domContentLoaded: Math.round(nav?.domContentLoadedEventEnd ?? 0),
      loadEventEnd: Math.round(nav?.loadEventEnd ?? 0),
      paints,
    };
  });

  // Verify Aurora + Fog layer z-order and active rendering
  await page.waitForTimeout(500);
  const atmosCheck = await page.evaluate(() => {
    const z = sel => Number(getComputedStyle(document.querySelector(sel)).zIndex || 0);
    const fogFar = document.querySelector('.fv-fog-far');
    const fogMid = document.querySelector('.fv-fog-mid');
    const fogNear = document.querySelector('.fv-fog-near');
    const canvas = document.querySelector('[data-testid="aurora-webgl-canvas"]');
    return {
      vignetteZ: z('.fv-bg-vignette'),
      auroraZ: z('.fv-aurora-layer'),
      fogZ: z('.fv-fog-stage'),
      scrimZ: z('.fv-ui-readability-scrim'),
      auroraTicks: window.__FROSTVEIL_AURORA_TICKS ?? 0,
      hasCanvas: Boolean(canvas),
      canvasSize: canvas ? [canvas.width, canvas.height] : null,
      fogStrataCount: [fogFar, fogMid, fogNear].filter(Boolean).length,
      fogPlayState: fogFar ? getComputedStyle(fogFar).animationPlayState : 'none',
    };
  });
  assert.ok(atmosCheck.vignetteZ < atmosCheck.auroraZ, `Aurora z (${atmosCheck.auroraZ}) must exceed vignette z (${atmosCheck.vignetteZ})`);
  assert.ok(atmosCheck.vignetteZ < atmosCheck.fogZ, `Fog z (${atmosCheck.fogZ}) must exceed vignette z (${atmosCheck.vignetteZ})`);
  assert.equal(atmosCheck.fogStrataCount, 3, 'Expected 3 drifting fog strata');
  assert.ok(atmosCheck.auroraTicks > 0, `Expected live Aurora WebGL ticks, got ${atmosCheck.auroraTicks}`);
  assert.equal(atmosCheck.fogPlayState, 'running', 'Fog animation must be running in normal mode');

  // Capture ALL 6 wallpapers via actual TopBar cycle button so React renders each distinct wallpaper
  const cycleBtn = page.locator('button[aria-label="Switch background wallpaper"]');
  const seenWallpapers = [];
  for (let i = 0; i < wallpapers.length; i++) {
    await page.waitForTimeout(450);
    const title = await cycleBtn.getAttribute('title');
    seenWallpapers.push(title);
    await page.screenshot({path: path.join(outDir, `wp-${i + 1}.png`)});
    if (i < wallpapers.length - 1) {
      await cycleBtn.click();
    }
  }
  assert.equal(new Set(seenWallpapers).size, wallpapers.length, `Expected ${wallpapers.length} distinct wallpapers, got ${JSON.stringify(seenWallpapers)}`);

  // Verify R03: returnToGame completely removed from preload & UI while RUNNING_MANAGED
  const hasReturnToGameApi = await page.evaluate(() => 'returnToGame' in window.launcher);
  assert.equal(hasReturnToGameApi, false, 'returnToGame must be absent from window.launcher');

  await app.evaluate(({BrowserWindow}) => {
    BrowserWindow.getAllWindows()[0].webContents.send('launcher:game-state', {
      revision: 88,
      phase: 'RUNNING_MANAGED',
      pid: 51515,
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
  await expect(page.getByTestId('play-cta')).toHaveClass(/danger/);
  assert.equal(await page.getByTestId('return-to-game-btn').count(), 0, 'return-to-game-btn must not exist');
  await page.waitForTimeout(150);
  const pausedTicksBefore = await page.evaluate(() => window.__FROSTVEIL_AURORA_TICKS ?? 0);
  const pausedFogState = await page.evaluate(() => {
    const el = document.querySelector('.fv-fog-far');
    return el ? getComputedStyle(el).animationPlayState : 'none';
  });
  await page.waitForTimeout(450);
  const pausedTicksAfter = await page.evaluate(() => window.__FROSTVEIL_AURORA_TICKS ?? 0);
  assert.equal(pausedTicksAfter - pausedTicksBefore, 0, 'Aurora must emit 0 rAF ticks while game is running');
  assert.equal(pausedFogState, 'paused', 'Fog animation must pause while game is running');

  assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`);
  assert.equal(cspErrors.length, 0, `CSP errors: ${cspErrors.join('; ')}`);

  await app.close();
  app = undefined;

  // 2. Verify static splash mode (when startupAnimation is disabled / reducedMotion / lowPerformance)
  app = await launchLauncher({FROSTVEIL_FORCE_BOOT_SPLASH: 'static'});
  const staticPage = await app.firstWindow();
  const staticAttr = await staticPage.evaluate(() => document.documentElement.getAttribute('data-fv-boot'));
  assert.equal(staticAttr, 'static', 'Expected data-fv-boot="static"');
  await staticPage.getByText('พร้อมใช้งาน — ไฟล์พื้นฐานในเครื่องตรงตามเกณฑ์', {exact: true}).waitFor({timeout: 30000});
  await staticPage.waitForFunction(() => !document.getElementById('fv-boot-splash'), undefined, {timeout: 3000});

  const receipt = {
    mode: usePackaged ? 'PACKAGED_EXE' : 'DEV_BUILD',
    verifiedAt: new Date().toISOString(),
    tAppReadyMs,
    tFirstWindowMs,
    tDashboardReadyMs,
    tSplashClearedMs,
    earlySplash,
    rendererPerf: perfEntries,
    atmosCheck,
    pausedAuroraTickDelta: pausedTicksAfter - pausedTicksBefore,
    pausedFogState,
    staticBootModeVerified: true,
    returnToGameRemoved: !hasReturnToGameApi,
    wallpapersCaptured: seenWallpapers,
  };
  await fs.writeFile(
    path.join(outDir, usePackaged ? 'after-cold-start-packaged.json' : 'after-repair-qa.json'),
    JSON.stringify(receipt, null, 2)
  );
  console.log('R01/R02/R03 Visual & Cold-Start QA PASSED');
  console.log(JSON.stringify(receipt, null, 2));
} finally {
  if (app) await app.close();
  await fs.rm(fixture, {recursive: true, force: true});
}
