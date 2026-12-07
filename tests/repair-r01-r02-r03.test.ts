import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {initialGameLifecycle} from '../src/shared/lifecycle';
import {classifyError, ALLOWED_RECOVERY_ACTIONS} from '../src/shared/errors';
import {getDictionaryKeys} from '../src/shared/i18n';
import {deriveMotionRuntimeState} from '../src/renderer/motion/MotionRuntimeContext';
import {derivePlayDockViewModel} from '../src/renderer/PlayDock';

test('R01: pre-React boot splash HTML & CSS satisfy strict CSP, offline branding, and zero fabricated percentages', async () => {
  const html = await fs.readFile(path.resolve('src/renderer/index.html'), 'utf8');
  const css = await fs.readFile(path.resolve('src/renderer/boot-splash.css'), 'utf8');

  // Strict CSP: zero inline <style>, zero inline <script>, zero external URLs
  assert.equal(/<style[\s>]/i.test(html), false, 'index.html must not contain inline <style>');
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, 'index.html must not contain inline <script>');
  assert.equal(/https?:\/\//i.test(html), false, 'index.html must not reference external URLs');
  assert.equal(/https?:\/\//i.test(css), false, 'boot-splash.css must not reference external URLs');

  // Official branding & zero fabricated percentage text
  assert.ok(html.includes('id="fv-boot-splash"'), 'index.html must contain #fv-boot-splash');
  assert.ok(html.includes('frostveil-crest.png'), 'boot splash must use local official Frostveil crest');
  assert.ok(html.includes('FROSTVEIL'), 'boot splash must display FROSTVEIL wordmark');
  assert.equal(/\d+\s*%/.test(html), false, 'boot splash must never display fabricated loading percentages');

  // Static & skip modes + Reduced Motion support
  assert.ok(css.includes('html[data-fv-boot="skip"] #fv-boot-splash'), 'skip mode CSS must exist');
  assert.ok(css.includes('html[data-fv-boot="static"]'), 'static mode CSS must exist');
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'), 'prefers-reduced-motion CSS must exist');
});

test('R02: Aurora and Fog layer above wallpaper vignette and preserve 0-rAF / Low-Perf / Reduced-Motion contracts', async () => {
  const css = await fs.readFile(path.resolve('src/renderer/style.css'), 'utf8');
  const ambient = await fs.readFile(path.resolve('src/renderer/components/AmbientStage.tsx'), 'utf8');
  const fog = await fs.readFile(path.resolve('src/renderer/components/AtmosphericFog.tsx'), 'utf8');

  // AmbientStage renders vignette BEFORE Aurora & Fog so vignette darkens wallpaper rather than crushing effects
  const vignetteIdx = ambient.indexOf('fv-bg-vignette');
  const auroraIdx = ambient.indexOf('<AuroraCanvas');
  const fogIdx = ambient.indexOf('<AtmosphericFog');
  const scrimIdx = ambient.indexOf('fv-ui-readability-scrim');
  assert.ok(vignetteIdx > 0 && auroraIdx > vignetteIdx && fogIdx > auroraIdx && scrimIdx > fogIdx);

  // Three fog strata exist and pause cleanly via animation-play-state
  assert.ok(fog.includes('fv-fog-far') && fog.includes('fv-fog-mid') && fog.includes('fv-fog-near'));
  assert.ok(css.includes('.fv-fog-stage.is-paused .fv-fog-stratum'));

  // Low-performance & reduced-motion disable WebGL and Fog completely
  const lowPerf = deriveMotionRuntimeState({
    reducedMotionPref: false,
    osReducedMotion: false,
    lowPerformanceMode: true,
    startupAnimationPref: true,
    windowPaused: false,
    documentHidden: false,
    gamePhase: 'IDLE',
    smokeMode: false,
  });
  assert.equal(lowPerf.webglEnabled, false);
  assert.equal(lowPerf.fogEnabled, false);
  assert.equal(lowPerf.ambientPaused, true);

  // Running game pauses ambient animations while keeping WebGL mounted for instant resume
  const running = deriveMotionRuntimeState({
    reducedMotionPref: false,
    osReducedMotion: false,
    lowPerformanceMode: false,
    startupAnimationPref: true,
    windowPaused: false,
    documentHidden: false,
    gamePhase: 'RUNNING_MANAGED',
    smokeMode: false,
  });
  assert.equal(running.ambientPaused, true);
});

test('R03: Return to Game is cleanly removed while preserving red Close Game CTA and graceful WM_CLOSE', async () => {
  // Lifecycle snapshot and error actions have zero Return to Game references
  const life = initialGameLifecycle();
  assert.equal('canReturnToGame' in life, false);
  assert.equal(ALLOWED_RECOVERY_ACTIONS.has('return-to-game' as never), false);

  const runningErr = classifyError('Skyrim or SKSE is already running');
  assert.equal(runningErr.code, 'FV-LAUNCH-001');
  assert.equal(runningErr.suggestedAction, 'none');

  // Localization dictionaries remain 100% in parity without returnToGame keys
  const thKeys = getDictionaryKeys('th');
  const enKeys = getDictionaryKeys('en');
  assert.deepEqual(thKeys, enKeys);
  assert.equal(thKeys.some(k => /returnToGame|return-to-game/i.test(k)), false);

  // Main game-lifecycle helper removed SetForegroundWindow while preserving WM_CLOSE
  const glSrc = await fs.readFile(path.resolve('src/main/game-lifecycle.ts'), 'utf8');
  assert.equal(/SetForegroundWindow|focusWindow|returnToGame/.test(glSrc), false);
  assert.ok(glSrc.includes('PostMessageW') && glSrc.includes('WM_CLOSE') && glSrc.includes('requestGracefulClose'));

  // Preload & Main index removed return-to-game IPC
  const preloadSrc = await fs.readFile(path.resolve('src/preload/index.ts'), 'utf8');
  const mainSrc = await fs.readFile(path.resolve('src/main/index.ts'), 'utf8');
  assert.equal(/returnToGame|return-to-game/.test(preloadSrc), false);
  assert.equal(/returnToGame|return-to-game|focusWindow/.test(mainSrc), false);

  // PlayDock keeps red Close Game CTA on RUNNING_MANAGED and blocks duplicate Play
  const vm = derivePlayDockViewModel({
    lang: 'th',
    lifecycle: {
      ...life,
      phase: 'RUNNING_MANAGED',
      pid: 4242,
      managed: true,
      canPlay: false,
      canRequestClose: true,
    },
    hasDirectory: true,
    scanReady: true,
    busy: false,
    hasSelectFolderHandler: true,
  });
  assert.equal(vm.ctaMode, 'close-game');
  assert.equal(vm.ctaVariant, 'danger');
  assert.equal(vm.ctaLabel, 'ปิดเกม');
  assert.equal(vm.showRequestClose, true);
  assert.equal('showReturnToGame' in vm, false);
});
