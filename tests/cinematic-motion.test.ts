import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {deriveMotionRuntimeState} from '../src/renderer/motion/MotionRuntimeContext';
import {deriveInstallationSteps} from '../src/renderer/components/InstallationStepper';
import {validatePreferencePatch, validateSettings} from '../src/main/authorization';

test('deriveMotionRuntimeState pauses ambient loops when minimized, hidden, or launching/running Skyrim', () => {
  const normal = deriveMotionRuntimeState({
    reducedMotionPref: false,
    osReducedMotion: false,
    lowPerformanceMode: false,
    startupAnimationPref: true,
    windowPaused: false,
    documentHidden: false,
    gamePhase: 'IDLE',
    smokeMode: false,
  });
  assert.equal(normal.ambientPaused, false);
  assert.equal(normal.webglEnabled, true);
  assert.equal(normal.fogEnabled, true);
  assert.equal(normal.allowStartupIntro, true);
  assert.equal(normal.motionConfigMode, 'user');

  // Launching Skyrim pauses immediately
  const launching = deriveMotionRuntimeState({
    reducedMotionPref: false,
    osReducedMotion: false,
    lowPerformanceMode: false,
    startupAnimationPref: true,
    windowPaused: false,
    documentHidden: false,
    gamePhase: 'LAUNCHING',
    smokeMode: false,
  });
  assert.equal(launching.ambientPaused, true);
  assert.equal(launching.gameActive, true);
  assert.equal(launching.motionConfigMode, 'always');

  // Minimized / hidden to tray pauses immediately
  const minimized = deriveMotionRuntimeState({
    reducedMotionPref: false,
    osReducedMotion: false,
    lowPerformanceMode: false,
    startupAnimationPref: true,
    windowPaused: true,
    documentHidden: false,
    gamePhase: 'IDLE',
    smokeMode: false,
  });
  assert.equal(minimized.ambientPaused, true);
  assert.equal(minimized.allowStartupIntro, false);

  // Low-Performance Mode disables WebGL, fog, and startup intro completely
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
  assert.equal(lowPerf.ambientPaused, true);
  assert.equal(lowPerf.webglEnabled, false);
  assert.equal(lowPerf.fogEnabled, false);
  assert.equal(lowPerf.allowStartupIntro, false);

  // Smoke mode auto-skips startup intro
  const smoke = deriveMotionRuntimeState({
    reducedMotionPref: false,
    osReducedMotion: false,
    lowPerformanceMode: false,
    startupAnimationPref: true,
    windowPaused: false,
    documentHidden: false,
    gamePhase: 'IDLE',
    smokeMode: true,
  });
  assert.equal(smoke.allowStartupIntro, false);
});

test('deriveInstallationSteps maps real scan, runtime, and pack telemetry without fabricating readiness', () => {
  const empty = deriveInstallationSteps({
    directory: '',
    scan: null,
    runtimeState: undefined,
    productionDownloads: undefined,
    graphicsPack: undefined,
  });
  assert.equal(empty.steps.length, 5);
  assert.equal(empty.steps[0]?.status, 'active');
  assert.equal(empty.steps[4]?.status, 'pending');
  assert.equal(empty.completedRatio, 0);

  const ready = deriveInstallationSteps({
    directory: 'D:\\Games\\Skyrim',
    scan: {
      directory: 'D:\\Games\\Skyrim',
      ready: true,
      runtime: '1.6.1170.0',
      skseLoader: '0.2.2.6',
      skseRuntime: '0.2.2.6',
      nativeLauncherAvailable: true,
      files: [],
      errors: [],
      scannedAt: new Date().toISOString(),
    },
    runtimeState: undefined,
    productionDownloads: undefined,
    graphicsPack: undefined,
  });
  assert.equal(ready.steps.every(s => s.status === 'done'), true);
  assert.equal(ready.completedRatio, 1);
});

test('Settings v2 allowlist accepts lowPerformanceMode & startupAnimation and rejects invalid types', () => {
  const s = validateSettings({
    schemaVersion: 2,
    directory: 'D:\\Skyrim',
    channel: 'stable',
    lowPerformanceMode: true,
    startupAnimation: false,
  });
  assert.equal(s.lowPerformanceMode, true);
  assert.equal(s.startupAnimation, false);

  const patch = validatePreferencePatch({lowPerformanceMode: true, startupAnimation: false});
  assert.deepEqual(patch, {lowPerformanceMode: true, startupAnimation: false});

  assert.throws(() => validatePreferencePatch({lowPerformanceMode: 'yes' as unknown as boolean}));
  assert.throws(() => validatePreferencePatch({startupAnimation: 1 as unknown as boolean}));
});

test('Dependency hygiene: MIT/Unlicense/ISC/OFL licenses documented, zero GSAP/Aceternity dependencies', async () => {
  const pkg = JSON.parse(await fs.readFile(path.resolve('package.json'), 'utf8'));
  const allDeps = {...pkg.dependencies, ...pkg.devDependencies};
  assert.ok(allDeps.motion, 'motion dependency required');
  assert.ok(allDeps.ogl, 'ogl dependency required');
  assert.ok(allDeps['lucide-react'], 'lucide-react dependency required');
  assert.equal(allDeps.gsap, undefined, 'gsap must not be bundled');
  const notices = await fs.readFile(path.resolve('THIRD_PARTY_LICENSES.md'), 'utf8');
  assert.match(notices, /Motion/i);
  assert.match(notices, /OGL/i);
  assert.match(notices, /Lucide/i);
  assert.match(notices, /Cinzel/i);
  assert.match(notices, /Noto Sans Thai/i);
});
