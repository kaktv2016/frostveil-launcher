import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalizeExePath,
  DefaultCrashLogReader,
  exePathsMatch,
  GameLifecycleMonitor,
  WindowsProcessHelper,
  type CrashLogEntry,
  type CrashLogReader,
  type ProcessInfo,
  type ProcessInspector,
  type VerifiedProcessTarget,
  type WindowActionResult,
  type WindowController,
} from '../src/main/game-lifecycle';
import {derivePlayDockViewModel, formatBytes, formatEta} from '../src/renderer/PlayDock';
import type {GameLifecycleSnapshot} from '../src/shared/lifecycle';

class MockClock {
  currentMs: number;
  constructor(startMs = 1_700_000_000_000) {
    this.currentMs = startMs;
  }
  now = (): number => this.currentMs;
  advance(deltaMs: number): void {
    this.currentMs += deltaMs;
  }
}

class MockInspector implements ProcessInspector {
  processes: ProcessInfo[] = [];
  failNextError: Error | null = null;
  calls = 0;

  async listProcesses(_names: readonly string[]): Promise<ProcessInfo[]> {
    this.calls += 1;
    if (this.failNextError) {
      throw this.failNextError;
    }
    return this.processes.map(p => ({...p}));
  }
}

class MockWindowController implements WindowController {
  focusCalls: VerifiedProcessTarget[] = [];
  closeCalls: VerifiedProcessTarget[] = [];
  focusResult: WindowActionResult = {ok: true, message: 'Game window focused'};
  closeResult: WindowActionResult = {ok: true, message: 'Graceful close request (WM_CLOSE) posted'};

  async focusWindow(target: VerifiedProcessTarget): Promise<WindowActionResult> {
    this.focusCalls.push({...target});
    return {...this.focusResult};
  }

  async requestGracefulClose(target: VerifiedProcessTarget): Promise<WindowActionResult> {
    this.closeCalls.push({...target});
    return {...this.closeResult};
  }
}

class MockCrashLogReader implements CrashLogReader {
  entry: CrashLogEntry | null = null;

  async findFreshCrashLog(sinceMs: number): Promise<CrashLogEntry | null> {
    if (this.entry && this.entry.mtimeMs >= sinceMs) {
      return {...this.entry};
    }
    return null;
  }
}

test('canonicalizeExePath normalizes slashes, extended prefix, and case', () => {
  assert.equal(
    exePathsMatch('C:/SteamLibrary/Skyrim Special Edition/SkyrimSE.exe', 'c:\\steamlibrary\\skyrim special edition\\skyrimse.exe'),
    true,
  );
  assert.equal(
    exePathsMatch('\\\\?\\D:\\Games\\Skyrim\\SkyrimSE.exe', 'd:/games/skyrim/skyrimse.exe'),
    true,
  );
  assert.equal(canonicalizeExePath(''), '');
  assert.equal(exePathsMatch('C:\\A\\SkyrimSE.exe', 'D:\\B\\SkyrimSE.exe'), false);
});

test('managed launch lifecycle: IDLE -> LAUNCHING (loader exits 0 before SkyrimSE) -> RUNNING_MANAGED -> normal exit -> IDLE', async () => {
  const clock = new MockClock();
  const inspector = new MockInspector();
  const windowController = new MockWindowController();
  const crashReader = new MockCrashLogReader();

  const monitor = new GameLifecycleMonitor({
    inspector,
    windowController,
    crashLogReader: crashReader,
    now: clock.now,
  });

  const observed: GameLifecycleSnapshot[] = [];
  const unsubscribe = monitor.subscribe(snap => observed.push(snap));

  assert.equal(monitor.getSnapshot().phase, 'IDLE');
  assert.equal(monitor.getSnapshot().canPlay, true);
  assert.equal(monitor.isRunningOrUnsafe(), false);

  // Start managed launch
  const launching = monitor.markLaunchStarted('C:\\Steam\\steamapps\\common\\Skyrim Special Edition\\SkyrimSE.exe');
  assert.equal(launching.phase, 'LAUNCHING');
  assert.equal(launching.managed, true);
  assert.equal(launching.canPlay, false);
  assert.equal(monitor.isRunningOrUnsafe(), true);

  // skse64_loader.exe starts
  inspector.processes = [
    {
      pid: 2001,
      name: 'skse64_loader',
      exePath: 'C:\\Steam\\steamapps\\common\\Skyrim Special Edition\\skse64_loader.exe',
      creationTimeMs: clock.currentMs,
    },
  ];
  await monitor.pollNow();
  assert.equal(monitor.getSnapshot().phase, 'LAUNCHING');

  // skse64_loader.exe exits 0 BEFORE SkyrimSE.exe appears -> MUST stay in LAUNCHING
  clock.advance(1_500);
  inspector.processes = [];
  monitor.reportLoaderExit(0);
  await monitor.pollNow();
  assert.equal(monitor.getSnapshot().phase, 'LAUNCHING');
  assert.equal(monitor.getSnapshot().canPlay, false);
  assert.equal(monitor.isRunningOrUnsafe(), true);

  // SkyrimSE.exe appears with case-varied path within launch window
  clock.advance(2_000);
  inspector.processes = [
    {
      pid: 4242,
      name: 'SkyrimSE',
      exePath: 'c:/steam/steamapps/common/skyrim special edition/skyrimse.exe',
      creationTimeMs: clock.currentMs - 100,
    },
  ];
  await monitor.pollNow();
  const running = monitor.getSnapshot();
  assert.equal(running.phase, 'RUNNING_MANAGED');
  assert.equal(running.managed, true);
  assert.equal(running.pid, 4242);
  assert.equal(running.canPlay, false);
  assert.equal(running.canReturnToGame, true);
  assert.equal(running.canRequestClose, true);
  assert.equal(monitor.isRunningOrUnsafe(), true);

  // Normal play session (> 20s) then clean exit
  clock.advance(45_000);
  inspector.processes = [];
  await monitor.pollNow();

  const afterExit = monitor.getSnapshot();
  assert.equal(afterExit.phase, 'IDLE');
  assert.equal(afterExit.managed, false);
  assert.equal(afterExit.canPlay, true);
  assert.equal(afterExit.canReturnToGame, false);
  assert.equal(afterExit.canRequestClose, false);
  assert.equal(afterExit.crashEvidence, undefined);
  assert.ok(afterExit.exitedAt);
  assert.equal(monitor.isRunningOrUnsafe(), false);

  // Verify revisions are strictly monotonic
  for (let i = 1; i < observed.length; i += 1) {
    assert.ok(observed[i]!.revision > observed[i - 1]!.revision);
  }
  assert.deepEqual(
    observed.map(s => s.phase),
    ['LAUNCHING', 'RUNNING_MANAGED', 'IDLE'],
  );

  unsubscribe();
  await monitor.dispose();
});

test('external SkyrimSE detection blocks Play & writes, rejects requestGracefulClose, and never false-positives crash on exit', async () => {
  const clock = new MockClock();
  const inspector = new MockInspector();
  const windowController = new MockWindowController();
  const crashReader = new MockCrashLogReader();

  const monitor = new GameLifecycleMonitor({
    inspector,
    windowController,
    crashLogReader: crashReader,
    now: clock.now,
  });

  // External process running even with matching game path, WITHOUT markLaunchStarted
  inspector.processes = [
    {
      pid: 7777,
      name: 'SkyrimSE',
      exePath: 'C:\\Games\\Skyrim Special Edition\\SkyrimSE.exe',
      creationTimeMs: clock.currentMs - 10_000,
    },
  ];
  await monitor.pollNow();

  const snap = monitor.getSnapshot();
  assert.equal(snap.phase, 'RUNNING_EXTERNAL');
  assert.equal(snap.managed, false);
  assert.equal(snap.canPlay, false);
  assert.equal(snap.canReturnToGame, true);
  assert.equal(snap.canRequestClose, false);
  assert.equal(monitor.isRunningOrUnsafe(), true);
  assert.equal(monitor.isUnsafeForWrites(), true);

  // requestGracefulClose MUST be rejected for external sessions
  const closeRes = await monitor.requestGracefulClose();
  assert.equal(closeRes.ok, false);
  assert.equal(windowController.closeCalls.length, 0);

  // returnToGame IS allowed for external sessions
  const focusRes = await monitor.returnToGame();
  assert.equal(focusRes.ok, true);
  assert.equal(windowController.focusCalls.length, 1);

  // Even if external process exits after 2 seconds (and even if a crash log exists),
  // external exit MUST transition cleanly to IDLE, NEVER CRASH_SUSPECTED
  clock.advance(2_000);
  crashReader.entry = {path: 'C:\\Logs\\crash-external.log', mtimeMs: clock.currentMs};
  inspector.processes = [];
  await monitor.pollNow();

  const exited = monitor.getSnapshot();
  assert.equal(exited.phase, 'IDLE');
  assert.equal(exited.crashEvidence, undefined);
  assert.ok(exited.exitedAt);
  assert.equal(monitor.isRunningOrUnsafe(), false);

  await monitor.dispose();
});

test('launcher restart while game is already running immediately detects RUNNING_EXTERNAL', async () => {
  const clock = new MockClock();
  const inspector = new MockInspector();
  inspector.processes = [
    {
      pid: 8888,
      name: 'SkyrimSE',
      exePath: 'D:\\SteamLibrary\\steamapps\\common\\Skyrim Special Edition\\SkyrimSE.exe',
      creationTimeMs: clock.currentMs - 60_000,
    },
  ];

  // Simulate freshly created monitor on launcher startup
  const monitor = new GameLifecycleMonitor({
    inspector,
    windowController: new MockWindowController(),
    crashLogReader: new MockCrashLogReader(),
    now: clock.now,
  });

  const snap = await monitor.pollNow();
  assert.equal(snap.phase, 'RUNNING_EXTERNAL');
  assert.equal(snap.canPlay, false);
  assert.equal(snap.managed, false);
  assert.equal(snap.canRequestClose, false);
  assert.equal(monitor.isRunningOrUnsafe(), true);

  await monitor.dispose();
});

test('PID reuse with different creationTimeMs or different exePath re-classifies and blocks stale actions', async () => {
  const clock = new MockClock();
  const inspector = new MockInspector();
  const windowController = new MockWindowController();

  const monitor = new GameLifecycleMonitor({
    inspector,
    windowController,
    crashLogReader: new MockCrashLogReader(),
    now: clock.now,
  });

  // Launch managed session with PID 5555
  const startCreationMs = clock.currentMs;
  monitor.markLaunchStarted('C:\\Skyrim\\SkyrimSE.exe');
  inspector.processes = [
    {
      pid: 5555,
      name: 'SkyrimSE',
      exePath: 'C:\\Skyrim\\SkyrimSE.exe',
      creationTimeMs: startCreationMs,
    },
  ];
  await monitor.pollNow();
  assert.equal(monitor.getSnapshot().phase, 'RUNNING_MANAGED');

  // Case 1: Before poll runs, PID 5555 is reused with a DIFFERENT creationTimeMs.
  // Calling requestGracefulClose MUST detect identity mismatch and refuse to close!
  clock.advance(25_000);
  inspector.processes = [
    {
      pid: 5555,
      name: 'SkyrimSE',
      exePath: 'C:\\Skyrim\\SkyrimSE.exe',
      creationTimeMs: startCreationMs + 24_000,
    },
  ];
  const staleClose = await monitor.requestGracefulClose();
  assert.equal(staleClose.ok, false);
  assert.equal(windowController.closeCalls.length, 0);
  // Monitor refreshed and re-classified the reused PID as RUNNING_EXTERNAL
  assert.equal(monitor.getSnapshot().phase, 'RUNNING_EXTERNAL');
  assert.equal(monitor.getSnapshot().managed, false);
  assert.equal(monitor.getSnapshot().canRequestClose, false);

  // Case 2: Re-launch managed, then PID reused with DIFFERENT exePath
  inspector.processes = [];
  await monitor.pollNow();
  assert.equal(monitor.getSnapshot().phase, 'IDLE');

  const secondStart = clock.currentMs;
  monitor.markLaunchStarted('C:\\Skyrim\\SkyrimSE.exe');
  inspector.processes = [
    {
      pid: 6666,
      name: 'SkyrimSE',
      exePath: 'C:\\Skyrim\\SkyrimSE.exe',
      creationTimeMs: secondStart,
    },
  ];
  await monitor.pollNow();
  assert.equal(monitor.getSnapshot().phase, 'RUNNING_MANAGED');

  inspector.processes = [
    {
      pid: 6666,
      name: 'SkyrimSE',
      exePath: 'D:\\OtherInstall\\SkyrimSE.exe',
      creationTimeMs: secondStart,
    },
  ];
  await monitor.pollNow();
  assert.equal(monitor.getSnapshot().phase, 'RUNNING_EXTERNAL');
  assert.equal(monitor.getSnapshot().managed, false);
  assert.equal(monitor.getSnapshot().exePath, 'D:\\OtherInstall\\SkyrimSE.exe');

  await monitor.dispose();
});

test('process inspection failure transitions fail-closed to UNKNOWN and blocks writes & Play', async () => {
  const clock = new MockClock();
  const inspector = new MockInspector();

  const monitor = new GameLifecycleMonitor({
    inspector,
    windowController: new MockWindowController(),
    crashLogReader: new MockCrashLogReader(),
    now: clock.now,
  });

  inspector.failNextError = new Error('WMI / Process query failed');
  const unknown = await monitor.pollNow();
  assert.equal(unknown.phase, 'UNKNOWN');
  assert.equal(unknown.canPlay, false);
  assert.equal(unknown.canReturnToGame, false);
  assert.equal(unknown.canRequestClose, false);
  assert.equal(monitor.isRunningOrUnsafe(), true);
  assert.equal(monitor.isUnsafeForWrites(), true);

  // Recovery when inspector succeeds again
  inspector.failNextError = null;
  inspector.processes = [];
  const recovered = await monitor.pollNow();
  assert.equal(recovered.phase, 'IDLE');
  assert.equal(recovered.canPlay, true);
  assert.equal(monitor.isRunningOrUnsafe(), false);

  await monitor.dispose();
});

test('evidence-based CRASH_SUSPECTED triggers on early exit, fresh crash log, or nonzero exit, and dismissCrashNotice returns IDLE', async () => {
  const clock = new MockClock();
  const inspector = new MockInspector();
  const windowController = new MockWindowController();
  const crashReader = new MockCrashLogReader();

  const monitor = new GameLifecycleMonitor({
    inspector,
    windowController,
    crashLogReader: crashReader,
    now: clock.now,
  });

  // Scenario A: Early exit (< 10s) after managed start -> CRASH_SUSPECTED (early-exit)
  monitor.markLaunchStarted('C:\\Skyrim\\SkyrimSE.exe');
  inspector.processes = [
    {pid: 3101, name: 'SkyrimSE', exePath: 'C:\\Skyrim\\SkyrimSE.exe', creationTimeMs: clock.currentMs},
  ];
  await monitor.pollNow();
  assert.equal(monitor.getSnapshot().phase, 'RUNNING_MANAGED');

  clock.advance(4_000);
  inspector.processes = [];
  await monitor.pollNow();
  let snap = monitor.getSnapshot();
  assert.equal(snap.phase, 'CRASH_SUSPECTED');
  assert.equal(snap.crashEvidence?.reason, 'early-exit');
  assert.equal(snap.canPlay, true);

  // dismissCrashNotice() -> IDLE
  snap = monitor.dismissCrashNotice();
  assert.equal(snap.phase, 'IDLE');
  assert.equal(snap.crashEvidence, undefined);

  // Scenario B: 15s session (< 20s) WITHOUT fresh crash log -> clean IDLE (no false positive!)
  monitor.markLaunchStarted('C:\\Skyrim\\SkyrimSE.exe');
  inspector.processes = [
    {pid: 3102, name: 'SkyrimSE', exePath: 'C:\\Skyrim\\SkyrimSE.exe', creationTimeMs: clock.currentMs},
  ];
  await monitor.pollNow();
  clock.advance(15_000);
  inspector.processes = [];
  await monitor.pollNow();
  assert.equal(monitor.getSnapshot().phase, 'IDLE');

  // Scenario C: 15s session WITH fresh CrashLogger log -> CRASH_SUSPECTED (fresh-crash-log)
  const launch3 = clock.currentMs;
  monitor.markLaunchStarted('C:\\Skyrim\\SkyrimSE.exe');
  inspector.processes = [
    {pid: 3103, name: 'SkyrimSE', exePath: 'C:\\Skyrim\\SkyrimSE.exe', creationTimeMs: launch3},
  ];
  await monitor.pollNow();
  clock.advance(15_000);
  crashReader.entry = {
    path: 'C:\\Users\\player\\Documents\\My Games\\Skyrim Special Edition\\SKSE\\crash-2026-12-06.log',
    mtimeMs: launch3 + 14_500,
  };
  inspector.processes = [];
  await monitor.pollNow();
  snap = monitor.getSnapshot();
  assert.equal(snap.phase, 'CRASH_SUSPECTED');
  assert.equal(snap.crashEvidence?.reason, 'fresh-crash-log');
  assert.ok(snap.crashEvidence?.logPath?.endsWith('crash-2026-12-06.log'));
  monitor.dismissCrashNotice();
  crashReader.entry = null;

  // Scenario D: Nonzero exit code even after 60s -> CRASH_SUSPECTED (nonzero-exit)
  const launch4 = clock.currentMs;
  monitor.markLaunchStarted('C:\\Skyrim\\SkyrimSE.exe');
  inspector.processes = [
    {pid: 3104, name: 'SkyrimSE', exePath: 'C:\\Skyrim\\SkyrimSE.exe', creationTimeMs: launch4},
  ];
  await monitor.pollNow();
  clock.advance(60_000);
  monitor.reportObservedExitCode(3104, launch4, -1073741819);
  inspector.processes = [];
  await monitor.pollNow();
  snap = monitor.getSnapshot();
  assert.equal(snap.phase, 'CRASH_SUSPECTED');
  assert.equal(snap.crashEvidence?.reason, 'nonzero-exit');
  assert.equal(snap.exitCode, -1073741819);
  monitor.dismissCrashNotice();

  // Scenario E: Managed graceful close after 3s -> IDLE (user requested close, not a crash!)
  const launch5 = clock.currentMs;
  monitor.markLaunchStarted('C:\\Skyrim\\SkyrimSE.exe');
  inspector.processes = [
    {pid: 3105, name: 'SkyrimSE', exePath: 'C:\\Skyrim\\SkyrimSE.exe', creationTimeMs: launch5},
  ];
  await monitor.pollNow();
  clock.advance(3_000);
  const closeRes = await monitor.requestGracefulClose();
  assert.equal(closeRes.ok, true);
  assert.equal(monitor.getSnapshot().phase, 'EXITING');
  inspector.processes = [];
  await monitor.pollNow();
  assert.equal(monitor.getSnapshot().phase, 'IDLE');

  await monitor.dispose();
});

test('returnToGame and requestGracefulClose report window controller failures honestly and never force-kill', async () => {
  const clock = new MockClock();
  const inspector = new MockInspector();
  const windowController = new MockWindowController();

  const monitor = new GameLifecycleMonitor({
    inspector,
    windowController,
    crashLogReader: new MockCrashLogReader(),
    now: clock.now,
  });

  monitor.markLaunchStarted('C:\\Skyrim\\SkyrimSE.exe');
  inspector.processes = [
    {pid: 9001, name: 'SkyrimSE', exePath: 'C:\\Skyrim\\SkyrimSE.exe', creationTimeMs: clock.currentMs},
  ];
  await monitor.pollNow();

  // Focus fails -> reported honestly
  windowController.focusResult = {ok: false, message: 'No visible game window found'};
  const focusFail = await monitor.returnToGame();
  assert.equal(focusFail.ok, false);
  assert.match(focusFail.message, /no visible game window/i);

  // Graceful close fails -> reported honestly, does NOT transition to EXITING
  windowController.closeResult = {ok: false, message: 'Failed to post WM_CLOSE'};
  const closeFail = await monitor.requestGracefulClose();
  assert.equal(closeFail.ok, false);
  assert.equal(monitor.getSnapshot().phase, 'RUNNING_MANAGED');

  // Graceful close succeeds -> transitions to EXITING
  windowController.closeResult = {ok: true, message: 'Graceful close request (WM_CLOSE) posted'};
  const closeOk = await monitor.requestGracefulClose();
  assert.equal(closeOk.ok, true);
  assert.equal(monitor.getSnapshot().phase, 'EXITING');
  assert.equal(monitor.getSnapshot().canRequestClose, false);
  assert.equal(windowController.closeCalls.length, 2);

  await monitor.dispose();
});

test('DefaultCrashLogReader distinguishes fresh crash logs from stale logs and normal SkyrimPlatform logs', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-crash-logs-'));
  try {
    const reader = new DefaultCrashLogReader({extraDirs: [tmp]});
    const now = Date.now();

    // Normal SkyrimPlatform log without crash markers -> ignored
    const normalLog = path.join(tmp, 'SkyrimPlatform.log');
    await fs.writeFile(normalLog, 'Initialized SkyrimPlatform successfully\nPlayer loaded\n', 'utf8');
    assert.equal(await reader.findFreshCrashLog(now - 5_000), null);

    // Stale CrashLogger file (mtime older than launch) -> ignored
    const staleCrash = path.join(tmp, 'crash-2025-01-01.log');
    await fs.writeFile(staleCrash, 'Unhandled native exception', 'utf8');
    const oldTime = new Date(now - 60_000);
    await fs.utimes(staleCrash, oldTime, oldTime);
    assert.equal(await reader.findFreshCrashLog(now - 5_000), null);

    // Fresh CrashLogger file -> detected
    const freshCrash = path.join(tmp, 'crash-2026-12-06-19-40-00.log');
    await fs.writeFile(freshCrash, 'Skyrim SSE v1.6.1170\nEXCEPTION_ACCESS_VIOLATION', 'utf8');
    const found = await reader.findFreshCrashLog(now - 5_000);
    assert.ok(found);
    assert.equal(found!.path, freshCrash);
  } finally {
    await fs.rm(tmp, {recursive: true, force: true});
  }
});

test('setPollingMode adjusts idle polling while keeping active game exit detection alive', async () => {
  const clock = new MockClock();
  const inspector = new MockInspector();
  const monitor = new GameLifecycleMonitor({
    inspector,
    windowController: new MockWindowController(),
    crashLogReader: new MockCrashLogReader(),
    now: clock.now,
    intervals: {
      idleNormalMs: 40,
      idleResourceSaverMs: 120,
      launchingNormalMs: 30,
      launchingResourceSaverMs: 40,
      runningNormalMs: 40,
      runningResourceSaverMs: 40,
    },
  });

  monitor.setPollingMode('paused');
  assert.equal(monitor.getPollingMode(), 'paused');
  monitor.start();
  await new Promise(r => setTimeout(r, 120));
  // Initial poll ran once, idle polling did not keep firing while paused
  assert.equal(inspector.calls, 1);

  // Now game enters RUNNING_MANAGED -> exit detection MUST remain active even in paused mode
  monitor.markLaunchStarted('C:\\Skyrim\\SkyrimSE.exe');
  inspector.processes = [
    {pid: 4444, name: 'SkyrimSE', exePath: 'C:\\Skyrim\\SkyrimSE.exe', creationTimeMs: clock.currentMs},
  ];
  await monitor.pollNow();
  assert.equal(monitor.getSnapshot().phase, 'RUNNING_MANAGED');

  const callsBeforeExit = inspector.calls;
  clock.advance(30_000);
  inspector.processes = [];
  await new Promise(r => setTimeout(r, 140));

  assert.ok(inspector.calls > callsBeforeExit, 'exit detection poll should still run while game is active');
  assert.equal(monitor.getSnapshot().phase, 'IDLE');

  await monitor.dispose();
});

test('PlayDock view model enforces CTA disable rules, Select Folder mode, and honest measurable progress', () => {
  const baseLifecycle: GameLifecycleSnapshot = {
    revision: 1,
    phase: 'IDLE',
    pid: null,
    creationTimeMs: null,
    exePath: null,
    startedAt: null,
    exitedAt: null,
    exitCode: null,
    managed: false,
    canPlay: true,
    canReturnToGame: false,
    canRequestClose: false,
    updatedAt: new Date().toISOString(),
  };

  // Missing directory -> switches to Select Game Folder CTA
  const missingDir = derivePlayDockViewModel({
    lang: 'en',
    lifecycle: baseLifecycle,
    hasDirectory: false,
    scanReady: false,
    busy: false,
    hasSelectFolderHandler: true,
  });
  assert.equal(missingDir.ctaMode, 'select-folder');
  assert.equal(missingDir.ctaLabel, 'SELECT GAME FOLDER');
  assert.equal(missingDir.ctaDisabled, false);

  // Running managed -> Primary CTA turns into red CLOSE GAME button (opens confirm modal), Return to Game shown
  const runningManaged = derivePlayDockViewModel({
    lang: 'en',
    lifecycle: {
      ...baseLifecycle,
      phase: 'RUNNING_MANAGED',
      pid: 1234,
      managed: true,
      canPlay: false,
      canReturnToGame: true,
      canRequestClose: true,
    },
    hasDirectory: true,
    scanReady: true,
    busy: false,
    hasSelectFolderHandler: true,
  });
  assert.equal(runningManaged.ctaMode, 'close-game');
  assert.equal(runningManaged.ctaVariant, 'danger');
  assert.equal(runningManaged.ctaDisabled, false);
  assert.equal(runningManaged.ctaLabel, 'CLOSE GAME');
  assert.equal(runningManaged.showReturnToGame, true);
  assert.equal(runningManaged.showRequestClose, true);

  const runningManagedTh = derivePlayDockViewModel({
    lang: 'th',
    lifecycle: {
      ...baseLifecycle,
      phase: 'RUNNING_MANAGED',
      pid: 1234,
      managed: true,
      canPlay: false,
      canReturnToGame: true,
      canRequestClose: true,
    },
    hasDirectory: true,
    scanReady: true,
    busy: false,
    hasSelectFolderHandler: true,
  });
  assert.equal(runningManagedTh.ctaLabel, 'ปิดเกม');
  assert.equal(runningManagedTh.ctaVariant, 'danger');

  // Running external -> Return to Game shown, Request Close hidden
  const runningExternal = derivePlayDockViewModel({
    lang: 'en',
    lifecycle: {
      ...baseLifecycle,
      phase: 'RUNNING_EXTERNAL',
      pid: 1234,
      managed: false,
      canPlay: false,
      canReturnToGame: true,
      canRequestClose: false,
    },
    hasDirectory: true,
    scanReady: true,
    busy: false,
    hasSelectFolderHandler: true,
  });
  assert.equal(runningExternal.ctaDisabled, true);
  assert.equal(runningExternal.ctaLabel, 'SKYRIM DETECTED');
  assert.equal(runningExternal.showReturnToGame, true);
  assert.equal(runningExternal.showRequestClose, false);

  // Updater downloading -> Play disabled with play.updating label
  const updating = derivePlayDockViewModel({
    lang: 'en',
    lifecycle: baseLifecycle,
    launcherUpdate: {
      state: 'downloading',
      installedVersion: '0.1.35',
      message: 'Downloading',
      canDownload: false,
      canInstall: false,
      source: 'github',
    },
    hasDirectory: true,
    scanReady: true,
    busy: false,
    hasSelectFolderHandler: true,
  });
  assert.equal(updating.ctaDisabled, true);
  assert.equal(updating.ctaLabel, 'UPDATING LAUNCHER…');

  // Unmeasurable operation -> hides fake percentage and fake ETA
  const unmeasurable = derivePlayDockViewModel({
    lang: 'en',
    lifecycle: baseLifecycle,
    operationProgress: {
      operationId: 'op-1',
      kind: 'scan',
      phase: 'scanning',
      bytesTransferred: 0,
      totalBytes: 0,
      speedBps: 0,
      etaSeconds: 999,
      measurable: false,
      pausable: false,
      paused: false,
      message: 'Scanning installation…',
    },
    hasDirectory: true,
    scanReady: false,
    busy: true,
    hasSelectFolderHandler: true,
  });
  assert.equal(unmeasurable.progressIndeterminate, true);
  assert.equal(unmeasurable.progressPercent, null);
  assert.equal(unmeasurable.metricsText, null);

  // Measurable pausable download -> shows real bytes, speed, ETA, Pause, and Cancel
  const measurable = derivePlayDockViewModel({
    lang: 'en',
    lifecycle: baseLifecycle,
    operationProgress: {
      operationId: 'op-2',
      kind: 'cas',
      phase: 'downloading',
      bytesTransferred: 50 * 1024 * 1024,
      totalBytes: 100 * 1024 * 1024,
      speedBps: 10 * 1024 * 1024,
      etaSeconds: 5,
      measurable: true,
      pausable: true,
      paused: false,
      message: 'Downloading world pack…',
    },
    hasDirectory: true,
    scanReady: false,
    busy: true,
    hasSelectFolderHandler: true,
  });
  assert.equal(measurable.progressPercent, 50);
  assert.equal(measurable.showPause, true);
  assert.equal(measurable.showResume, false);
  assert.equal(measurable.showCancel, true);
  assert.ok(measurable.metricsText?.includes('50.0 MB / 100 MB'));
  assert.ok(measurable.metricsText?.includes('ETA 5s'));

  // Crash suspected card visible
  const crashVm = derivePlayDockViewModel({
    lang: 'th',
    lifecycle: {
      ...baseLifecycle,
      phase: 'CRASH_SUSPECTED',
      crashEvidence: {reason: 'early-exit', elapsedMs: 3200},
    },
    hasDirectory: true,
    scanReady: true,
    busy: false,
    hasSelectFolderHandler: true,
  });
  assert.equal(crashVm.showCrashCard, true);
  assert.equal(formatBytes(1024 * 1024), '1.0 MB');
  assert.equal(formatEta(125), '2m 5s');
});

test(
  'real Windows process inspector detects benign inert child by exact PID + canonical path + creationTimeMs with low warm latency',
  {skip: process.platform !== 'win32'},
  async () => {
    const helper = new WindowsProcessHelper();
    // Benign inert child that exits cleanly when stdin closes (failsafe 15s timeout)
    const child = spawn(
      process.execPath,
      ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0)); setTimeout(() => process.exit(0), 15000);'],
      {stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true},
    );

    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', () => resolve());
        child.once('error', reject);
      });
      assert.ok(typeof child.pid === 'number' && child.pid > 0);

      // Warm up persistent worker
      await helper.warmup();

      // Measure 5 consecutive warm idle Skyrim queries (production hot path)
      const skyrimLatenciesMs: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        const t0 = performance.now();
        await helper.listProcesses(['SkyrimSE', 'skse64_loader']);
        skyrimLatenciesMs.push(performance.now() - t0);
      }
      const skyrimAvgMs = skyrimLatenciesMs.reduce((a, b) => a + b, 0) / skyrimLatenciesMs.length;
      const skyrimMinMs = Math.min(...skyrimLatenciesMs);
      const skyrimMaxMs = Math.max(...skyrimLatenciesMs);

      // Measure 5 consecutive warm queries detecting the inert node child
      const latenciesMs: number[] = [];
      let matched: ProcessInfo | undefined;
      for (let i = 0; i < 5; i += 1) {
        const t0 = performance.now();
        const procs = await helper.listProcesses(['node']);
        const elapsed = performance.now() - t0;
        latenciesMs.push(elapsed);
        matched = procs.find(p => p.pid === child.pid);
        assert.ok(matched, `Expected real Windows inspector to detect inert child PID ${child.pid}`);
      }

      const avgMs = latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length;
      const minMs = Math.min(...latenciesMs);
      const maxMs = Math.max(...latenciesMs);
      console.log(
        `[WindowsProcessHelper warm latency] SkyrimSE poll: min=${skyrimMinMs.toFixed(2)}ms avg=${skyrimAvgMs.toFixed(2)}ms max=${skyrimMaxMs.toFixed(2)}ms | node poll: min=${minMs.toFixed(2)}ms avg=${avgMs.toFixed(2)}ms max=${maxMs.toFixed(2)}ms (vs 433ms cold PowerShell baseline)`,
      );

      assert.ok(matched);
      assert.equal(matched!.pid, child.pid);
      assert.equal(
        exePathsMatch(matched!.exePath, process.execPath),
        true,
        `Expected canonical exePath to match ${process.execPath}, got ${matched!.exePath}`,
      );
      assert.ok(
        typeof matched!.creationTimeMs === 'number' &&
          Math.abs(Date.now() - matched!.creationTimeMs) < 30_000,
        `Expected valid recent creationTimeMs, got ${matched!.creationTimeMs}`,
      );
      // Warm persistent worker must be dramatically faster than 433ms cold PowerShell
      assert.ok(skyrimAvgMs < 50, `Expected warm SkyrimSE poll average < 50ms, got ${skyrimAvgMs.toFixed(2)}ms`);
      assert.ok(avgMs < 100, `Expected warm node poll average < 100ms, got ${avgMs.toFixed(2)}ms`);

      // Also verify GameLifecycleMonitor end-to-end with the real WindowsProcessHelper
      const monitor = new GameLifecycleMonitor({
        inspector: helper,
        windowController: helper,
        crashLogReader: new MockCrashLogReader(),
        gameProcessNames: ['node'],
        loaderProcessNames: [],
      });
      const beforeExitSnap = await monitor.pollNow();
      assert.equal(beforeExitSnap.phase, 'RUNNING_EXTERNAL');
      assert.equal(beforeExitSnap.canPlay, false);
      assert.equal(monitor.isRunningOrUnsafe(), true);

      // Cleanly close inert child via stdin EOF (no force-kill!)
      const childExited = new Promise<void>(resolve => {
        if (child.exitCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
      child.stdin?.end();
      await childExited;

      // Verify exact child PID is gone from real Windows process listing
      const afterProcs = await helper.listProcesses(['node']);
      assert.equal(afterProcs.some(p => p.pid === child.pid), false);

      await monitor.dispose();
    } finally {
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      await helper.dispose();
    }
  },
);


test('normal CrashLogger.log startup output and user-requested graceful close do NOT false-positive CRASH_SUSPECTED', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-crashlogger-normal-'));
  try {
    const startMs = Date.now() - 1000;
    const normalInitLog = path.join(tmp, 'CrashLogger.log');
    await fs.writeFile(normalInitLog, 'CrashLogger SSE v1.15.0 initialized successfully\nListening for exceptions...\n');
    const reader = new DefaultCrashLogReader({extraDirs: [tmp]});
    assert.equal(await reader.findFreshCrashLog(startMs), null, 'Normal CrashLogger.log must not be flagged as a crash');

    // A real crash dump file (crash-YYYY-MM-DD...) IS detected
    const realCrashDump = path.join(tmp, 'crash-2026-12-06-20-30-00.log');
    await fs.writeFile(realCrashDump, 'Skyrim SSE v1.6.1170\nUnhandled exception "EXCEPTION_ACCESS_VIOLATION"\n');
    const found = await reader.findFreshCrashLog(startMs);
    assert.ok(found && path.basename(found.path) === 'crash-2026-12-06-20-30-00.log');

    // Graceful close requested by user exits cleanly to IDLE even if a log exists
    const clock = new MockClock();
    const inspector = new MockInspector();
    const windowController = new MockWindowController();
    const monitor = new GameLifecycleMonitor({
      inspector,
      windowController,
      crashLogReader: {findFreshCrashLog: async () => ({path: realCrashDump, mtimeMs: clock.currentMs})},
      now: clock.now,
    });
    monitor.markLaunchStarted('C:\\Skyrim\\SkyrimSE.exe');
    inspector.processes = [{pid: 7771, name: 'SkyrimSE', exePath: 'C:\\Skyrim\\SkyrimSE.exe', creationTimeMs: clock.currentMs}];
    await monitor.pollNow();
    assert.equal(monitor.getSnapshot().phase, 'RUNNING_MANAGED');

    const closeRes = await monitor.requestGracefulClose();
    assert.equal(closeRes.ok, true);
    assert.equal(monitor.getSnapshot().phase, 'EXITING');

    clock.advance(2000);
    inspector.processes = [];
    await monitor.pollNow();
    assert.equal(monitor.getSnapshot().phase, 'IDLE');
    assert.equal(monitor.getSnapshot().crashEvidence, undefined);
    await monitor.dispose();
  } finally {
    await fs.rm(tmp, {recursive: true, force: true});
  }
});
