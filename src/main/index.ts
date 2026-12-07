import {RuntimePreparation} from './runtime/service';
import {assertMainPlayListening, readMainPlayScanProfile} from './runtime/main-play';
import {repairClientForPlay, clientRequirementForScan, nativeRequirementForScan} from './client-repair';
import {repairGraphicsSources} from './graphics-source-repair';
import {sourceVerifiesLegacyTarget} from './navigation-repair-targets';
import {loadGraphicsSourcePlan, graphicsSourceDirectories} from './graphics-source-plan';
import {ProductionDownloads} from './management/downloads';
import {inspectSkyUI, SKYUI_SOURCE} from './management/external-mods';
import {GraphicsPackService} from './management/graphics-pack';
import {ManagementService} from './management/service';
import {runManagementFixtureDemo} from './management/demo';
import {readTestProfile} from './distribution/level-b';
import {DistributionService} from './distribution/service';
import {app, BrowserWindow, clipboard, ipcMain, dialog, protocol, net, shell, screen, Menu} from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {scanInstallation} from './installation';
import {discoverSteam} from './discovery';
import {fileVersion, steamRoots, startSkse} from './windows';
import {createBackup} from './backup';
import {inspectStorage, cleanStorageCache, resolveStorageDirectory} from './storage';
import {defaultServerEndpoint, initialServerStatus, inspectBundledMetadataHealth, probeServerStatus} from './server-status';
import {GameLauncher} from './launch';
import {authorize, validatePreferencePatch, validateSettings} from './authorization';
import {contained, relativePath, safeDirectory, safeFile, noLinks, checkExistingAncestors} from './files';
import {selectInstallation} from './session-state';
import {createUpdater} from './update-bootstrap';
import {InstallerSandboxDemo} from './installer/demo';
import {ModpackVerifier, mandatoryPackPolicy} from './modpack/service';
import {durableWriteJson, loadSettingsWithMigration} from './settings';
import {DefaultCrashLogReader, GameLifecycleMonitor} from './game-lifecycle';
import {LauncherTrayController, applyStartWithWindows} from './tray';
import {clampWindowBounds} from './window-state';
import {buildDiagnosticSummaryText, serializeRedactedSupportBundle, writeRedactedSupportBundle} from './diagnostics-export';
import {DEFAULT_OFFLINE_COMMUNITY_FEED, fetchCommunityFeed, validateCommunityUrl} from './community-feed';
import {DiscordRpcClient} from './discord-rpc';
import {CasRuntimeCoordinator, resolveCasDistributionConfig} from './cas';
import {ResumableDownloadManager} from './download-manager';
import {classifyError, formatIpcErrorMessage, nextOperationId, redactSensitiveText} from '../shared/errors';
import {DEFAULT_USER_PREFERENCES, type DiscoveredLibrary, type Language} from '../shared/lifecycle';
import {t} from '../shared/i18n';
import type {Dashboard, Profile, Settings} from '../shared/contracts';

const smoke = process.argv.includes('--smoke');
const startMinimized = process.argv.includes('--minimized');
const fixture = smoke ? process.env.SKYRIM_LAUNCHER_FIXTURE : undefined;
if (smoke && !fixture) throw Error('Smoke mode requires a synthetic fixture directory');
const isDisposableUpdateTest =
  process.argv.includes('--launcher-update-test') && process.env.FROSTVEIL_DISPOSABLE_UPDATE_TEST === '1';
// Retail packaged builds NEVER expose developer sandbox panels or dev mutation IPCs via flags or renderer tricks.
const devMode = !app.isPackaged || smoke;

const storage = resolveStorageDirectory({
  isPackaged: app.isPackaged,
  exePath: app.getPath('exe'),
  fixture,
  localAppData: process.env.LOCALAPPDATA,
  fallbackUserData: app.getPath('userData'),
  isUpdateTest: isDisposableUpdateTest,
});
checkExistingAncestors(storage);
app.setPath('userData', path.join(storage, 'user-data'));
protocol.registerSchemesAsPrivileged([
  {scheme: 'app', privileges: {standard: true, secure: true, supportFetchAPI: true}},
]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void start().catch(error => {
    const clean = redactSensitiveText(error instanceof Error ? error.message : 'Unknown startup error');
    console.error('Launcher startup failed:', clean);
    if (!smoke && !isDisposableUpdateTest) {
      try {
        dialog.showErrorBox('Frostveil Launcher — Startup Error', clean);
      } catch {
        /* dialog may be unavailable before app ready */
      }
    }
    app.quit();
  });
}

async function start() {
  await app.whenReady();
  await safeDirectory(storage);
  const settingsPath = path.join(storage, 'settings.json');
  let profileFile = fixture ? path.join(fixture, 'profile.json') : path.join(storage, 'compatibility-profile.json');
  if (!fixture) {
    try {
      await noLinks(profileFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      profileFile = path.join(__dirname, '../assets/local-baseline.json');
    }
  }
  let profile: Profile = JSON.parse((await fs.readFile(profileFile, 'utf8')).replace(/^\uFEFF/, ''));
  const loadedSettings = await loadSettingsWithMigration(settingsPath, fixture ? path.join(fixture, 'game') : '');
  let settings: Settings = loadedSettings.settings;
  const getLanguage = (): Language => settings.language ?? DEFAULT_USER_PREFERENCES.language;

  const bundledRuntimePolicy = path.join(__dirname, '../assets/runtime-1170.json');
  const documentsDir = app.getPath('documents');
  const skyrimDocsDir = path.join(documentsDir, 'My Games', 'Skyrim Special Edition');

  // Lightweight Windows GameLifecycleMonitor (replaces cold PowerShell polling)
  const gameLifecycle = new GameLifecycleMonitor(
    fixture
      ? {
          inspector: {listProcesses: async () => []},
          windowController: {
            requestGracefulClose: async () => ({ok: false, message: 'No real game in fixture smoke'}),
          },
          crashLogReader: {findFreshCrashLog: async () => null},
        }
      : {
          crashLogReader: new DefaultCrashLogReader({
            extraDirs: [
              path.join(skyrimDocsDir, 'SKSE'),
              path.join(skyrimDocsDir, 'SKSE', 'Crashlogs'),
              path.join(skyrimDocsDir, 'Crashlogs'),
            ],
          }),
        }
  );
  const isGameRunningOrUnsafe = async (): Promise<boolean> => {
    if (fixture) return false;
    await gameLifecycle.pollNow();
    return gameLifecycle.isRunningOrUnsafe();
  };

  // Optional opt-in Discord RPC (default OFF; official App ID supplied via build/env when provisioned)
  const discordAppId = process.env.FROSTVEIL_DISCORD_APP_ID?.trim() || null;
  const discordRpc = new DiscordRpcClient(discordAppId);
  if (settings.discordRpc && !smoke && !fixture) {
    void discordRpc.setEnabled(true);
  }

  // Unified resumable download manager + trusted CAS & Pre-Download Runtime Coordinator
  const casConfig = await resolveCasDistributionConfig({
    isPackaged: app.isPackaged,
    devMode,
    stagingConfigPath:
      !app.isPackaged || devMode ? process.env.FROSTVEIL_CAS_STAGING_CONFIG?.trim() || undefined : undefined,
  });
  const downloadManager = new ResumableDownloadManager({
    limitBytesPerSec: (settings.downloadLimitKBps ?? 0) * 1024,
    allowLoopbackHttp: casConfig.allowLoopbackHttp,
  });
  let pushOperationProgress: (progress: Dashboard['operationProgress']) => void = () => {};
  const casCoordinator = new CasRuntimeCoordinator({
    storageDir: storage,
    config: casConfig,
    currentLauncherVersion: app.getVersion(),
    downloadManager,
    isGameRunning: isGameRunningOrUnsafe,
    onProgress: progress => pushOperationProgress(progress),
  });
  const preDownload = casCoordinator.preDownload;
  // Run crash-recovery & bundled metadata health concurrently with window bootstrap so first paint is never delayed;
  // mutating/scan operations strictly await startupRecoveryPromise before touching disk.
  const startupRecoveryPromise =
    !fixture && !smoke ? casCoordinator.recoverOnStartup().catch(() => {}) : Promise.resolve();
  const metadataHealthPromise = inspectBundledMetadataHealth(bundledRuntimePolicy)
    .then(health => {
      state.metadataHealth = health;
      return health;
    })
    .catch(() => state.metadataHealth);

  const state: Dashboard = {
    version: app.getVersion(),
    settings,
    scan: null,
    backup: null,
    serverStatus: initialServerStatus(defaultServerEndpoint),
    metadataHealth: {
      runtimeStatus: 'unknown',
    },
    gameLifecycle: gameLifecycle.getSnapshot(),
    operationProgress: null,
    discoveredLibraries: [],
    preDownload: preDownload.getState(),
    communityFeed: {...DEFAULT_OFFLINE_COMMUNITY_FEED},
    discordPresence: discordRpc.snapshot(),
    devMode,
    smokeMode: Boolean(smoke || fixture),
    windowMaximized: false,
    windowPaused: startMinimized,
    events: [],
  };

  const mainPlay =
    !smoke && process.argv.includes('--main-play-7777')
      ? {
          candidateRoot: path.join(path.dirname(storage), 'FrostveilWorkflow', 'private-candidates', 'launcher-v2-p0'),
          skyMpRoot: path.join(app.getPath('home'), 'OneDrive', 'Desktop', 'skyrim-rp', 'skymp'),
          launcherVersion: app.getVersion(),
        }
      : undefined;

  const runtimePreparation = new RuntimePreparation(storage, bundledRuntimePolicy, skyrimDocsDir, mainPlay);
  state.runtimePreparation = runtimePreparation.snapshot();
  const initialLimitBps = (settings.downloadLimitKBps ?? 0) * 1024;
  const downloads = new ProductionDownloads(storage, app.getVersion(), undefined, undefined, isGameRunningOrUnsafe, {
    limitBytesPerSec: initialLimitBps,
  });
  state.productionDownloads = downloads.snapshot();
  const graphicsPack = new GraphicsPackService(storage, {
    documentsDir,
    maxBytesPerSecond: initialLimitBps,
  });
  state.graphicsPack = graphicsPack.snapshot();

  const log = async (message: string) => {
    const clean = redactSensitiveText(message);
    state.events.unshift(`${new Date().toISOString()} ${clean}`);
    state.events = state.events.slice(0, 200);
    await durableWriteJson(path.join(storage, 'diagnostics.json'), state.events);
  };

  if (loadedSettings.recoveredFromCorrupt) {
    await log('Recovered settings.json from corrupt file; original backup retained');
  }

  const version = fixture
    ? async (file: string) => (path.basename(file) === 'SkyrimSE.exe' ? profile.runtime : profile.skseVersion)
    : fileVersion;

  const launch = new GameLauncher(
    isGameRunningOrUnsafe,
    fixture
      ? async () => {
          throw Error('Real game launch blocked in fixture smoke');
        }
      : async (executable: string, cwd: string) => {
          gameLifecycle.markLaunchStarted(path.join(cwd, 'SkyrimSE.exe'), {gameDirectory: cwd});
          try {
            await startSkse(executable, cwd);
          } catch (error) {
            gameLifecycle.reportLoaderExit(1);
            throw error;
          }
        }
  );

  let graphicsPreparation: AbortController | undefined;
  const prepareGraphics = async (orderDirectory: string, forceDownload = false) => {
    if (graphicsPreparation) throw Error('Graphics preparation is already running');
    const preparation = new AbortController();
    graphicsPreparation = preparation;
    try {
      if (await isGameRunningOrUnsafe()) throw Error('Skyrim/SKSE is running; close it before graphics preparation');
      if ((await fileVersion(await safeFile(settings.directory, 'SkyrimSE.exe'))) !== '1.6.1170.0') {
        throw Error('Original-source graphics repair requires the pinned Skyrim 1.6.1170.0 runtime');
      }
      const plan = await loadGraphicsSourcePlan(storage);
      preparation.signal.throwIfAborted();
      graphicsPack.setSourceRepairTargets(plan.files.map(f => f.path).filter(sourceVerifiesLegacyTarget));
      if (forceDownload) await graphicsPack.downloadAndInstall(settings.directory, orderDirectory);
      else await graphicsPack.verifyAndEnforceForPlay(settings.directory, orderDirectory, preparation.signal);
      preparation.signal.throwIfAborted();
      const result = await repairGraphicsSources(settings.directory, storage, isGameRunningOrUnsafe, plan, {
        sourceDirectories: await graphicsSourceDirectories(storage),
        signal: preparation.signal,
        progress: (phase, done, total) => {
          const count = total
            ? phase.startsWith('downloading ')
              ? ` ${((done ?? 0) / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`
              : ` ${done}/${total}`
            : '';
          graphicsPack.reportSourceRepair(`Preparing player files · ${phase}${count}`);
        },
      });
      graphicsPack.reportSourceRepair(`Original mod assets verified · repair ${plan.version} · ${result.changed} files restored`, true);
      await log(`Graphics source repair ${plan.version}: ${result.changed} files restored`);
      preparation.signal.throwIfAborted();
    } finally {
      graphicsPreparation = undefined;
    }
  };

  let busy = false;
  const isOperationActive = (): boolean => {
    const rt = state.runtimePreparation?.phase ?? '';
    const gp = state.graphicsPack?.phase ?? '';
    const dl = state.productionDownloads?.phase ?? '';
    const up = state.launcherUpdate?.state ?? '';
    const pd = state.preDownload?.phase ?? '';
    return (
      busy ||
      ['checking', 'authentication', 'downloading', 'staging', 'applying'].includes(rt) ||
      ['checking', 'downloading', 'extracting'].includes(gp) ||
      (dl !== '' && !['idle', 'complete', 'error', 'cancelled'].includes(dl)) ||
      up === 'downloading' ||
      up === 'installing' ||
      pd === 'downloading' ||
      pd === 'applying'
    );
  };

  const scan = async (skipPackChecks = false) => {
    await startupRecoveryPromise;
    await metadataHealthPromise;
    if (!fixture && !mainPlay) {
      try {
        const choices = await discoverSteam(await steamRoots());
        const libs: DiscoveredLibrary[] = choices.map((dir, i) => ({
          path: dir,
          valid: true,
          label: `Steam Library #${i + 1} (${path.basename(path.dirname(path.dirname(path.dirname(dir)))) || 'Steam'})`,
        }));
        state.discoveredLibraries = libs;
        // Auto-select ONLY when exactly 1 Steam installation exists; otherwise let Onboarding prompt explicitly
        if (!settings.directory && choices.length === 1) {
          settings.directory = choices[0]!;
        }
      } catch {
        /* manual selection remains available */
      }
    }
    if (mainPlay) {
      try {
        profile = await readMainPlayScanProfile(mainPlay);
      } catch (error) {
        profile = {...profile, files: []};
        await log('Signed main Play profile unavailable: ' + (error instanceof Error ? error.message : 'Unknown error'));
      }
      skipPackChecks = true;
    } else {
      if (settings.directory && !profile.files.length && !fixture && !isDisposableUpdateTest) {
        try {
          profile = await downloads.baselineProfile();
        } catch (error) {
          await log('Signed public baseline unavailable: ' + (error instanceof Error ? error.message : 'Unknown error'));
        }
      }
      if (!fixture) {
        profile = {
          ...profile,
          files: await Promise.all(
            profile.files.map(async f => nativeRequirementForScan(await clientRequirementForScan(f, settings.directory), settings.directory))
          ),
        };
      }
    }
    state.scan = settings.directory ? await scanInstallation(settings.directory, profile, version, runtimePreparation.scanHasher()) : null;
    if (!settings.directory) {
      await log('No Steam installation selected; awaiting onboarding or manual selection');
    } else {
      await log(
        state.scan?.ready
          ? 'Installation matches local baseline; server connection NOT TESTED'
          : 'Installation incompatible/unverified — Play blocked'
      );
    }
    if (!skipPackChecks && settings.directory && !fixture && !smoke && !isDisposableUpdateTest) {
      const orderDir = path.join(process.env.LOCALAPPDATA ?? '', 'Skyrim Special Edition');
      try {
        await downloads.inspectInstallation(settings.directory, orderDir);
      } catch (error) {
        downloads.setInstalled(false);
        await log('Server pack check unavailable: ' + (error instanceof Error ? error.message : 'Unknown error'));
      }
    }
    if (!skipPackChecks && settings.directory && !fixture && !smoke && !isDisposableUpdateTest) {
      if (casCoordinator.isEnabled()) {
        try {
          const casCheck = await casCoordinator.inspectUpdate(settings.directory);
          if (casCheck.plan) {
            const bytesToDownload = casCheck.plan.blobsToDownload.reduce((sum, b) => sum + b.transportSize, 0);
            graphicsPack.markCasStatus({
              installed: !casCheck.available,
              version: casCheck.plan.verified.payload.version,
              availableVersion: casCheck.plan.verified.payload.version,
              filesToStage: casCheck.plan.filesToStage.length,
              bytesToDownload,
            });
          }
        } catch (error) {
          await log('CAS modpack check unavailable: ' + (error instanceof Error ? error.message : 'Unknown error'));
        }
      } else {
        try {
          await graphicsPack.inspect(settings.directory);
        } catch (error) {
          await log('Graphics pack check unavailable: ' + (error instanceof Error ? error.message : 'Unknown error'));
        }
      }
    }
    state.productionDownloads = downloads.snapshot();
    state.graphicsPack = graphicsPack.snapshot();
    await durableWriteJson(settingsPath, settings);
    return state.scan;
  };

  const forcedBoot =
    !app.isPackaged || smoke ? process.env.FROSTVEIL_FORCE_BOOT_SPLASH?.trim() : undefined;
  const bootSplashMode: 'animated' | 'static' | 'skip' =
    forcedBoot === 'animated' || forcedBoot === 'static' || forcedBoot === 'skip'
      ? forcedBoot
      : smoke || fixture || startMinimized
        ? 'skip'
        : settings.startupAnimation === false || settings.reducedMotion || settings.lowPerformanceMode
          ? 'static'
          : 'animated';

  const root = path.join(__dirname, 'renderer');
  protocol.handle('app', async request => {
    try {
      const url = new URL(request.url);
      if (url.host !== 'launcher') return new Response('Forbidden', {status: 403});
      const relative = relativePath(decodeURIComponent(url.pathname.slice(1) || 'index.html'));
      const file = path.join(root, ...relative.split('/'));
      if (!contained(root, file)) return new Response('Forbidden', {status: 403});
      const csp =
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";
      if (relative === 'index.html') {
        const rawHtml = await fs.readFile(file, 'utf8');
        const html = rawHtml
          .replace(/lang="[a-z-]+"/i, `lang="${getLanguage()}"`)
          .replace(/data-fv-boot="[a-z-]+"/i, `data-fv-boot="${bootSplashMode}"`);
        const headers = new Headers({'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp});
        return new Response(html, {status: 200, headers});
      }
      const response = await net.fetch(pathToFileURL(file).href);
      const headers = new Headers(response.headers);
      headers.set('Content-Security-Policy', csp);
      return new Response(response.body, {status: response.status, headers});
    } catch {
      return new Response('Not found', {status: 404});
    }
  });

  const updater = await createUpdater(!!fixture || !!mainPlay);
  const modpack = new ModpackVerifier(
    fixture ?? storage,
    app.getVersion(),
    fixture ? path.join(fixture, 'order') : path.join(process.env.LOCALAPPDATA ?? '', 'Skyrim Special Edition'),
    version
  );

  // Dev-only sandbox services (instantiated ONLY when devMode === true)
  const levelBEnabled = devMode && process.argv.includes('--distribution-level-b');
  const profileIndex = process.argv.indexOf('--level-b-profile');
  const levelBProfileFile = levelBEnabled && profileIndex >= 0 ? process.argv[profileIndex + 1] : undefined;
  if (levelBEnabled && (!levelBProfileFile || !path.isAbsolute(levelBProfileFile))) {
    throw Error('Explicit absolute public test profile required');
  }
  const levelBProfile = levelBProfileFile ? await readTestProfile(levelBProfileFile) : undefined;
  const distribution = devMode ? new DistributionService(storage, levelBProfile) : undefined;
  if (distribution && !mainPlay) {
    await distribution.initialize();
    state.distribution = distribution.snapshot();
  }
  const management = devMode
    ? new ManagementService(
        storage,
        app.getVersion(),
        () => ({
          directory: settings.directory,
          orderDirectory: fixture ? path.join(fixture, 'order') : path.join(process.env.LOCALAPPDATA ?? '', 'Skyrim Special Edition'),
          runtime: state.scan,
          channel: settings.channel,
          iniDirectory: fixture ? path.join(fixture, 'ini') : skyrimDocsDir,
        }),
        async (plan, hash) => {
          if (smoke) return false;
          const answer = await dialog.showMessageBox(window, {
            type: 'warning',
            title: 'Review exact Skyrim modpack plan',
            message: 'Authorize this exact installation transaction?',
            detail: hash + '\n' + JSON.stringify(plan, null, 2),
            buttons: ['Cancel', 'Authorize this plan'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          return answer.response === 1;
        },
        version,
        undefined,
        undefined,
        (grant, ref, signal) => downloads.stage(grant, ref, signal)
      )
    : undefined;
  if (management && !mainPlay) {
    await management.initialize();
    state.management = management.snapshot();
  }
  const installer = devMode ? new InstallerSandboxDemo(storage) : undefined;
  if (installer && !mainPlay) {
    await installer.initialize();
    state.installer = installer.snapshot();
  }

  if (mainPlay && settings.directory) {
    try {
      await runtimePreparation.refreshMainPlayRecovery(
        settings.directory,
        path.join(process.env.LOCALAPPDATA ?? '', 'Skyrim Special Edition')
      );
    } catch (error) {
      await log('Main Play recovery check: ' + (error instanceof Error ? error.message : 'Unknown error'));
    }
  }
  state.modpack = modpack.snapshot();
  state.launcherUpdate = updater.snapshot();

  const initialBounds = clampWindowBounds(
    settings.windowBounds,
    screen.getAllDisplays().map(d => d.workArea)
  );
  Menu.setApplicationMenu(null);
  const window = new BrowserWindow({
    x: initialBounds.x,
    y: initialBounds.y,
    width: initialBounds.width,
    height: initialBounds.height,
    minWidth: 980,
    minHeight: 640,
    show: false,
    frame: false,
    autoHideMenuBar: true,
    backgroundColor: '#06090f',
    title: 'Frostveil Launcher',
    icon: path.join(__dirname, '../assets/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: true,
    },
  });
  window.setMenuBarVisibility(false);

  const sendSafe = (channel: string, payload: unknown) => {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send(channel, payload);
    }
  };
  pushOperationProgress = progress => {
    state.operationProgress = progress ?? null;
    sendSafe('launcher:operation-progress', state.operationProgress);
  };

  let boundsSaveTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleBoundsSave = () => {
    if (smoke || fixture || window.isDestroyed()) return;
    if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
    boundsSaveTimer = setTimeout(() => {
      if (window.isDestroyed()) return;
      const maximized = window.isMaximized();
      state.windowMaximized = maximized;
      const rect = maximized ? window.getNormalBounds() : window.getBounds();
      settings.windowBounds = {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        maximized,
      };
      void durableWriteJson(settingsPath, settings).catch(() => {});
    }, 350);
  };
  window.on('resize', scheduleBoundsSave);
  window.on('move', scheduleBoundsSave);
  window.on('maximize', () => {
    state.windowMaximized = true;
    scheduleBoundsSave();
  });
  window.on('unmaximize', () => {
    state.windowMaximized = false;
    scheduleBoundsSave();
  });

  // Native System Tray & Close-to-Tray / Quit Guard
  const tray = new LauncherTrayController(path.join(__dirname, '../assets/icon.png'), window, {
    getLanguage,
    isGameRunning: () => gameLifecycle.isRunningOrUnsafe(),
    isOperationActive,
    canPlay: () => Boolean(settings.directory) && !busy && gameLifecycle.getSnapshot().canPlay,
    onShow: () => tray.restoreFromTray(),
    onPlay: () => {
      tray.restoreFromTray();
    },
    onQuit: () => {
      app.quit();
    },
  });
  if (!smoke && !fixture && !isDisposableUpdateTest) {
    tray.init();
  }

  // Realm status polling (respects Resource Saver when hidden or Skyrim running)
  let statusPaused = false;
  const refreshServerStatus = async () => {
    if (smoke || fixture) return;
    const next = await probeServerStatus(defaultServerEndpoint);
    state.serverStatus = next;
    sendSafe('launcher:server-status-state', next);
  };
  const statusTimer =
    !smoke && !fixture
      ? setInterval(() => {
          if (statusPaused) return;
          void refreshServerStatus();
        }, 30000)
      : undefined;

  const updateResourceSaver = () => {
    const running = gameLifecycle.isRunningOrUnsafe();
    const hidden = window.isDestroyed() || !window.isVisible() || window.isMinimized();
    const minimized = !window.isDestroyed() && window.isMinimized();
    const saverEnabled = settings.resourceSaver !== false;
    statusPaused = saverEnabled && (running || hidden);
    gameLifecycle.setPollingMode(saverEnabled && (running || hidden) ? 'resource-saver' : 'normal');
    const paused = hidden || running;
    state.windowPaused = paused;
    sendSafe('launcher:window-visibility', {hidden, minimized, paused});
  };
  window.on('hide', updateResourceSaver);
  window.on('show', () => {
    updateResourceSaver();
    if (!smoke && !fixture) void refreshServerStatus();
  });
  window.on('minimize', updateResourceSaver);
  window.on('restore', updateResourceSaver);

  // Game lifecycle transitions -> Tray minimize/restore, Pre-Download auto-pause, Discord RPC, Notifications
  let lastGamePhase = gameLifecycle.getSnapshot().phase;
  const unsubscribeGame = gameLifecycle.subscribe(snapshot => {
    const prev = lastGamePhase;
    lastGamePhase = snapshot.phase;
    state.gameLifecycle = snapshot;
    sendSafe('launcher:game-state', snapshot);
    tray.refreshMenu();
    updateResourceSaver();

    const runningNow = snapshot.phase === 'RUNNING_MANAGED' || snapshot.phase === 'RUNNING_EXTERNAL';
    preDownload.setGameRunning(runningNow);

    if (snapshot.phase === 'RUNNING_MANAGED' && prev !== 'RUNNING_MANAGED') {
      if (settings.minimizeOnLaunch !== false && !smoke && !fixture) {
        tray.minimizeToTray();
      }
      if (settings.discordRpc) {
        void discordRpc.updateForGameState(true, snapshot.startedAt ? Date.parse(snapshot.startedAt) : Date.now()).then(() => {
          state.discordPresence = discordRpc.snapshot();
        });
      }
    }

    const exitedManaged =
      (prev === 'RUNNING_MANAGED' || prev === 'EXITING') &&
      (snapshot.phase === 'IDLE' || snapshot.phase === 'EXITED' || snapshot.phase === 'CRASH_SUSPECTED');
    if (exitedManaged) {
      if (settings.discordRpc) {
        void discordRpc.updateForGameState(false).then(() => {
          state.discordPresence = discordRpc.snapshot();
        });
      }
      if (settings.restoreOnExit !== false && !smoke && !fixture) {
        tray.restoreFromTray();
      }
      if (snapshot.phase === 'CRASH_SUSPECTED') {
        tray.notify(t(getLanguage(), 'crash.title'), t(getLanguage(), 'crash.body'), settings.notificationsEnabled !== false);
      }
    }
  });
  if (!fixture && !smoke) {
    gameLifecycle.start();
  }

  const notifyIfAllowed = (title: string, body: string) => {
    if (smoke || fixture || isDisposableUpdateTest) return;
    if (settings.notificationsEnabled === false) return;
    if (gameLifecycle.isRunningOrUnsafe()) return;
    tray.notify(title, body, true);
  };

  let lastPreDownloadPhase = preDownload.getState().phase;
  const unsubscribePreDownload = preDownload.onStateChange(snapshot => {
    const prev = lastPreDownloadPhase;
    lastPreDownloadPhase = snapshot.phase;
    state.preDownload = snapshot;
    sendSafe('launcher:predownload-state', snapshot);
    if (snapshot.phase === 'staged' && prev !== 'staged') {
      notifyIfAllowed(
        t(getLanguage(), 'notify.preDownloadCompleteTitle'),
        t(getLanguage(), 'notify.preDownloadCompleteBody', {version: snapshot.targetVersion ?? 'next'})
      );
    }
  });
  let lastRuntimePhase = runtimePreparation.snapshot().phase;
  const unsubscribeRuntime = runtimePreparation.subscribe(snapshot => {
    const prev = lastRuntimePhase;
    lastRuntimePhase = snapshot.phase;
    state.runtimePreparation = snapshot;
    sendSafe('launcher:runtime-preparation-state', snapshot);
    if (snapshot.phase === 'ready' && ['downloading', 'staging', 'applying'].includes(prev)) {
      notifyIfAllowed(t(getLanguage(), 'notify.runtimeCompleteTitle'), t(getLanguage(), 'notify.runtimeCompleteBody'));
    }
  });
  let lastDownloadsPhase = downloads.snapshot().phase;
  const unsubscribeDownloads = downloads.subscribe(snapshot => {
    const prev = lastDownloadsPhase;
    lastDownloadsPhase = snapshot.phase;
    state.productionDownloads = snapshot;
    sendSafe('launcher:production-downloads-state', snapshot);
    if (snapshot.phase === 'complete' && ['checking', 'downloading', 'paused'].includes(prev)) {
      notifyIfAllowed(t(getLanguage(), 'notify.serverPackCompleteTitle'), t(getLanguage(), 'notify.serverPackCompleteBody'));
    }
  });
  let lastGraphicsPhase = graphicsPack.snapshot().phase;
  const unsubscribeGraphicsPack = graphicsPack.subscribe(snapshot => {
    const prev = lastGraphicsPhase;
    lastGraphicsPhase = snapshot.phase;
    state.graphicsPack = snapshot;
    sendSafe('launcher:graphics-pack-state', snapshot);
    if (snapshot.phase === 'complete' && ['downloading', 'extracting', 'paused'].includes(prev)) {
      notifyIfAllowed(t(getLanguage(), 'notify.graphicsCompleteTitle'), t(getLanguage(), 'notify.graphicsCompleteBody'));
    }
  });
  const unsubscribeUpdate = updater.subscribe(snapshot => {
    state.launcherUpdate = snapshot;
    sendSafe('launcher:update-state', snapshot);
    if (snapshot.state === 'downloaded' && snapshot.availableVersion) {
      notifyIfAllowed(
        t(getLanguage(), 'update.availableTitle', {version: snapshot.availableVersion}),
        t(getLanguage(), 'update.downloadedDesc')
      );
    }
  });
  const unsubscribePack = modpack.subscribe(snapshot => {
    state.modpack = snapshot;
    sendSafe('launcher:modpack-state', snapshot);
  });
  const unsubscribeDistribution = distribution?.subscribe(snapshot => {
    state.distribution = snapshot;
    sendSafe('launcher:distribution-state', snapshot);
  });
  const unsubscribeManagement = management?.subscribe(snapshot => {
    state.management = snapshot;
    sendSafe('launcher:management-state', snapshot);
  });
  const unsubscribeInstaller = installer?.subscribe(snapshot => {
    state.installer = snapshot;
    sendSafe('launcher:installer-state', snapshot);
  });

  // Intercept window close for Close-to-Tray & active-operation quit guard (retail/desktop only)
  window.on('close', event => {
    if (smoke || fixture || isDisposableUpdateTest || tray.isQuitting()) return;
    if (settings.closeBehavior !== 'quit') {
      event.preventDefault();
      tray.minimizeToTray();
      return;
    }
    if (isOperationActive()) {
      event.preventDefault();
      void tray.requestQuit();
    }
  });

  // Move ALL service disposal to app.on('before-quit') so hiding to tray NEVER disposes services!
  let disposed = false;
  const disposeAll = () => {
    if (disposed) return;
    disposed = true;
    if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
    if (statusTimer) clearInterval(statusTimer);
    unsubscribeGame();
    void gameLifecycle.dispose();
    unsubscribePreDownload();
    void preDownload.pause();
    unsubscribeRuntime();
    runtimePreparation.cancel();
    graphicsPreparation?.abort(Error('Launcher quitting'));
    unsubscribeGraphicsPack();
    graphicsPack.cancel();
    unsubscribeDownloads();
    downloads.dispose();
    unsubscribeManagement?.();
    management?.dispose();
    unsubscribeDistribution?.();
    distribution?.dispose();
    unsubscribeInstaller?.();
    installer?.dispose();
    unsubscribeUpdate();
    unsubscribePack();
    modpack.dispose();
    updater.dispose();
    tray.dispose();
    void discordRpc.dispose();
  };
  app.on('before-quit', disposeAll);

  window.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== 'app://launcher/index.html') event.preventDefault();
  });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.on('will-attach-webview', event => event.preventDefault());

  const mainPlayActions = new Set([
    'status',
    'scan',
    'inspect-runtime',
    'verify-runtime',
    'prepare-runtime',
    'cancel-runtime',
    'inspect-storage',
    'clean-storage',
    'server-status',
    'minimize-window',
    'maximize-window',
    'close-window',
    'update-settings',
    'select-discovered-library',
    'request-close-game',
    'dismiss-crash-notice',
    'copy-diagnostic-summary',
    'preview-support-bundle',
    'export-support-bundle',
    'open-game-folder',
    'open-logs-folder',
    'play',
  ]);
  const nonBlockingActions = new Set([
    'status',
    'server-status',
    'minimize-window',
    'maximize-window',
    'close-window',
    'update-settings',
    'request-close-game',
    'dismiss-crash-notice',
    'pause-download',
    'resume-download',
    'check-predownload',
    'cancel-predownload',
    'copy-diagnostic-summary',
    'preview-support-bundle',
    'export-support-bundle',
    'open-game-folder',
    'open-logs-folder',
    'refresh-community-feed',
    'open-community-link',
    'check-update',
    'download-update',
    'defer-update',
    'cancel-runtime',
    'cancel-server-files',
    'cancel-graphics-pack',
    'cancel-management',
    'cancel-distribution',
    'cancel-modpack',
    'cancel-installer-sandbox',
  ]);

  const recoverySensitiveNonBlocking = new Set([
    'pause-download',
    'resume-download',
    'check-predownload',
    'cancel-predownload',
  ]);

  const rawHandler = <T>(name: string, fn: (arg: unknown) => Promise<T>) =>
    ipcMain.handle('launcher:' + name, async (event, arg) => {
      if (event.sender !== window.webContents || !authorize(event.senderFrame?.url ?? '', event.senderFrame === window.webContents.mainFrame)) {
        throw Error('Unauthorized IPC sender');
      }
      if (mainPlay && !mainPlayActions.has(name)) {
        throw Error('ใช้ปุ่มตรวจ เตรียมเกม หรือ Play ในโหมดเซิร์ฟเวอร์หลัก');
      }
      const opId = nextOperationId(name);
      if (nonBlockingActions.has(name)) {
        try {
          if (recoverySensitiveNonBlocking.has(name)) {
            await startupRecoveryPromise;
          }
          return await fn(arg);
        } catch (error) {
          const classified = classifyError(error, opId);
          await log(`[${classified.code}] ${classified.technicalDetails ?? classified.messageKey}`);
          throw Error(formatIpcErrorMessage(classified));
        }
      }
      if (busy) {
        const classified = classifyError('Another operation is in progress', opId);
        throw Error(formatIpcErrorMessage(classified));
      }
      busy = true;
      try {
        await startupRecoveryPromise;
        return await fn(arg);
      } catch (error) {
        const classified = classifyError(error, opId);
        await log(`[${classified.code}] ${classified.technicalDetails ?? classified.messageKey}`);
        throw Error(formatIpcErrorMessage(classified));
      } finally {
        busy = false;
      }
    });

  const handler = (name: string, fn: (arg: unknown) => Promise<void>) =>
    rawHandler(name, async arg => {
      await fn(arg);
      return structuredClone(state);
    });

  const noArgument = (arg: unknown) => {
    if (arg !== undefined) throw Error('Unexpected IPC input');
  };
  const runtimeDirectories = () => {
    if (smoke) throw Error('Real runtime preparation disabled in fixture smoke');
    if (!settings.directory) throw Error('Select your Steam Skyrim installation first');
    return {game: settings.directory, config: path.join(process.env.LOCALAPPDATA ?? '', 'Skyrim Special Edition')};
  };

  // Core player IPC handlers (note: retail restore-runtime is intentionally removed per owner decision)
  handler('inspect-runtime', async arg => {
    noArgument(arg);
    const d = runtimeDirectories();
    await runtimePreparation.inspect(d.game, d.config);
  });
  let casOperation: AbortController | undefined;
  const runCasSync = async (mode: 'play' | 'prepare' | 'repair') => {
    await startupRecoveryPromise;
    if (!settings.directory) throw Error('Select your Skyrim installation first');
    const controller = new AbortController();
    casOperation = controller;
    try {
      const outcome = await casCoordinator.syncForPlayOrRepair(settings.directory, {
        mode,
        signal: controller.signal,
      });
      if (outcome.usedCas) {
        await log(
          `CAS ${mode} v${outcome.result.version}: ${outcome.result.filesApplied} applied, ${outcome.result.filesUnchanged} reused, ${outcome.result.bytesDownloaded} B (${outcome.result.httpRequests} req)`
        );
        notifyIfAllowed(t(getLanguage(), 'notify.casCompleteTitle'), t(getLanguage(), 'notify.casCompleteBody'));
      }
      return outcome;
    } finally {
      if (casOperation === controller) casOperation = undefined;
      pushOperationProgress(null);
    }
  };

  handler('verify-runtime', async arg => {
    noArgument(arg);
    const d = runtimeDirectories();
    if (casCoordinator.isEnabled()) {
      await runCasSync('repair');
    }
    await runtimePreparation.verifyFull(d.game, d.config);
    await scan();
  });
  handler('prepare-runtime', async arg => {
    noArgument(arg);
    const d = runtimeDirectories();
    if (casCoordinator.isEnabled()) {
      const casOutcome = await runCasSync('prepare');
      if (casOutcome.usedCas && !fixture) {
        await graphicsPack.applyCasPostInstallConfig(d.game, d.config);
      }
    }
    await runtimePreparation.prepare(d.game, d.config);
    await scan();
  });
  handler('cancel-runtime', async arg => {
    noArgument(arg);
    runtimePreparation.cancel();
    casOperation?.abort(Error('CAS operation cancelled'));
    graphicsPreparation?.abort(Error('Runtime preparation cancelled'));
    graphicsPack.cancel();
    downloads.cancel();
    downloadManager.cancel();
  });
  handler('inspect-storage', async arg => {
    noArgument(arg);
    await startupRecoveryPromise;
    state.storage = await inspectStorage(storage, state.storage?.lastCleanup);
  });
  handler('server-status', async arg => {
    noArgument(arg);
    await refreshServerStatus();
  });
  handler('clean-storage', async arg => {
    if (smoke) throw Error('Storage cleanup is disabled in fixture smoke');
    await startupRecoveryPromise;
    state.storage = await cleanStorageCache(storage, isGameRunningOrUnsafe, arg);
    const cleanup = state.storage.lastCleanup;
    await log(
      `Cleaned launcher cache: freed ${((cleanup?.freedBytes ?? 0) / 1024 / 1024).toFixed(1)} MiB (${cleanup?.removedFiles ?? 0} files); internal recovery backups preserved`
    );
  });
  handler('minimize-window', async arg => {
    noArgument(arg);
    if (!window.isDestroyed()) window.minimize();
  });
  handler('maximize-window', async arg => {
    noArgument(arg);
    if (!window.isDestroyed()) {
      if (window.isMaximized()) {
        window.unmaximize();
        state.windowMaximized = false;
      } else {
        window.maximize();
        state.windowMaximized = true;
      }
    }
  });
  handler('close-window', async arg => {
    noArgument(arg);
    if (!window.isDestroyed()) window.close();
  });
  handler('update-settings', async arg => {
    const patch = validatePreferencePatch(arg);
    const merged = validateSettings({
      ...settings,
      ...patch,
      directory: settings.directory,
      channel: settings.channel,
      schemaVersion: 2,
    });
    const prevStartWithWindows = settings.startWithWindows;
    const prevDiscordRpc = settings.discordRpc;
    const prevLimit = settings.downloadLimitKBps;
    settings = {...DEFAULT_USER_PREFERENCES, ...merged, schemaVersion: 2};
    state.settings = settings;
    await durableWriteJson(settingsPath, settings);
    if (settings.downloadLimitKBps !== prevLimit) {
      const bps = (settings.downloadLimitKBps ?? 0) * 1024;
      graphicsPack.setMaxBytesPerSecond(bps);
      downloads.setMaxBytesPerSecond(bps);
      downloadManager.setBandwidthLimit(bps);
      casCoordinator.setBandwidthLimit(bps);
    }
    if (settings.startWithWindows !== prevStartWithWindows) {
      applyStartWithWindows(Boolean(settings.startWithWindows), app.isPackaged, smoke || !!fixture || isDisposableUpdateTest);
    }
    if (settings.discordRpc !== prevDiscordRpc) {
      await discordRpc.setEnabled(Boolean(settings.discordRpc));
      state.discordPresence = discordRpc.snapshot();
    }
    tray.refreshMenu();
    updateResourceSaver();
  });
  handler('select-discovered-library', async arg => {
    if (typeof arg !== 'string' || !path.isAbsolute(arg)) throw Error('Invalid installation path');
    const allowed = state.discoveredLibraries?.some(l => l.path === arg);
    if (!allowed && !fixture) throw Error('Selected library is not in discovered Steam libraries');
    selectInstallation(state, arg);
    settings = state.settings;
    modpack.invalidate();
    await scan();
  });
  rawHandler('request-close-game', async arg => {
    noArgument(arg);
    return await gameLifecycle.requestGracefulClose();
  });
  handler('dismiss-crash-notice', async arg => {
    noArgument(arg);
    gameLifecycle.dismissCrashNotice();
    state.gameLifecycle = gameLifecycle.getSnapshot();
  });
  handler('pause-download', async arg => {
    noArgument(arg);
    await downloadManager.pause();
    graphicsPack.pause();
    downloads.pause();
    if (preDownload.getState().phase === 'downloading') {
      await preDownload.pause();
    }
    state.graphicsPack = graphicsPack.snapshot();
    state.productionDownloads = downloads.snapshot();
    state.preDownload = preDownload.getState();
  });
  handler('resume-download', async arg => {
    noArgument(arg);
    downloadManager.resume();
    graphicsPack.resume();
    downloads.resume();
    if (preDownload.getState().phase === 'paused') {
      await preDownload.resume();
    }
    state.graphicsPack = graphicsPack.snapshot();
    state.productionDownloads = downloads.snapshot();
    state.preDownload = preDownload.getState();
  });
  handler('check-predownload', async arg => {
    noArgument(arg);
    await preDownload.check();
    state.preDownload = preDownload.getState();
  });
  handler('start-predownload', async arg => {
    noArgument(arg);
    await preDownload.start();
    state.preDownload = preDownload.getState();
  });
  handler('cancel-predownload', async arg => {
    noArgument(arg);
    await preDownload.cancel();
    state.preDownload = preDownload.getState();
  });
  handler('apply-predownload', async arg => {
    noArgument(arg);
    await startupRecoveryPromise;
    if (!settings.directory) throw Error('Select your Steam Skyrim installation first');
    if (await isGameRunningOrUnsafe()) {
      throw Error('Skyrim or SKSE is currently running; close the game before applying pre-download');
    }
    await preDownload.apply(settings.directory);
    state.preDownload = preDownload.getState();
    await scan();
  });
  rawHandler('copy-diagnostic-summary', async arg => {
    noArgument(arg);
    const summary = buildDiagnosticSummaryText(state);
    clipboard.writeText(summary);
    return {ok: true, summary};
  });
  rawHandler('preview-support-bundle', async arg => {
    noArgument(arg);
    const preview = serializeRedactedSupportBundle(state);
    return {ok: true, ...preview};
  });
  rawHandler('export-support-bundle', async arg => {
    noArgument(arg);
    if (smoke) return {ok: false, cancelled: true};
    const save = await dialog.showSaveDialog(window, {
      title: t(getLanguage(), 'diag.exportBundle'),
      defaultPath: `frostveil-support-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{name: t(getLanguage(), 'dialog.supportBundleFilter'), extensions: ['json']}],
    });
    if (save.canceled || !save.filePath) return {ok: false, cancelled: true};
    const result = await writeRedactedSupportBundle(save.filePath, state);
    return {ok: true, path: result.path, bytes: result.bytes};
  });
  rawHandler('open-game-folder', async arg => {
    noArgument(arg);
    if (smoke || !settings.directory) return {ok: false};
    await safeDirectory(settings.directory);
    const err = await shell.openPath(settings.directory);
    return {ok: err === ''};
  });
  rawHandler('open-logs-folder', async arg => {
    noArgument(arg);
    if (smoke) return {ok: false};
    const logDir = path.join(skyrimDocsDir, 'SKSE');
    try {
      await fs.access(logDir);
      const err = await shell.openPath(logDir);
      return {ok: err === ''};
    } catch {
      const err = await shell.openPath(storage);
      return {ok: err === ''};
    }
  });
  handler('refresh-community-feed', async arg => {
    noArgument(arg);
    if (smoke || fixture) {
      state.communityFeed = {...DEFAULT_OFFLINE_COMMUNITY_FEED};
      return;
    }
    const feedUrl = process.env.FROSTVEIL_NEWS_FEED_URL?.trim();
    state.communityFeed = await fetchCommunityFeed(feedUrl);
  });
  rawHandler('open-community-link', async arg => {
    if (typeof arg !== 'string') throw Error('Invalid community URL');
    if (smoke) throw Error('External navigation is disabled in fixture smoke');
    const safeUrl = validateCommunityUrl(arg);
    await shell.openExternal(safeUrl);
    return {ok: true};
  });

  handler('download-server-files', async arg => {
    noArgument(arg);
    if (smoke) throw Error('Production download is disabled in fixture smoke');
    if (!settings.directory) throw Error('Select a game folder first');
    const orderDirectory = fixture ? path.join(fixture, 'order') : path.join(process.env.LOCALAPPDATA ?? '', 'Skyrim Special Edition');
    await downloads.installAndActivate(settings.directory, orderDirectory);
    await scan();
    await log('Server files and SkyUI installed and activated in plugins.txt');
  });
  handler('cancel-server-files', async arg => {
    noArgument(arg);
    downloads.cancel();
  });
  handler('download-graphics-pack', async arg => {
    noArgument(arg);
    if (smoke) throw Error('Graphics download is disabled in fixture smoke');
    if (!settings.directory) throw Error('Select a game folder first');
    const orderDirectory = fixture ? path.join(fixture, 'order') : path.join(process.env.LOCALAPPDATA ?? '', 'Skyrim Special Edition');
    if (casCoordinator.isEnabled()) {
      const casOutcome = await runCasSync('prepare');
      if (casOutcome.usedCas) {
        if (!fixture) {
          await graphicsPack.applyCasPostInstallConfig(settings.directory, orderDirectory);
        }
        await scan();
        await log(`Per-File CAS modpack v${casOutcome.result.version} synced and verified`);
        return;
      }
    }
    await prepareGraphics(orderDirectory, true);
    await scan();
    await log('Graphics pack and original-source assets verified');
  });
  handler('cancel-graphics-pack', async arg => {
    noArgument(arg);
    casOperation?.abort(Error('CAS operation cancelled'));
    graphicsPreparation?.abort(Error('Graphics preparation cancelled'));
    graphicsPack.cancel();
  });
  handler('open-skyui-source', async arg => {
    noArgument(arg);
    if (smoke) throw Error('External navigation is disabled in fixture smoke');
    await shell.openExternal(SKYUI_SOURCE);
  });
  handler('inspect-skyui', async arg => {
    noArgument(arg);
    if (smoke) throw Error('External folders are disabled in fixture smoke');
    const selected = (
      await dialog.showOpenDialog(window, {properties: ['openDirectory'], title: t(getLanguage(), 'dialog.chooseSkyuiDir')})
    ).filePaths[0];
    if (selected) state.externalMod = await inspectSkyUI(selected);
  });
  handler('status', async arg => {
    noArgument(arg);
  });
  handler('scan', async arg => {
    noArgument(arg);
    await scan();
  });
  handler('choose', async arg => {
    noArgument(arg);
    const selected = fixture
      ? path.join(fixture, 'game')
      : (await dialog.showOpenDialog(window, {properties: ['openDirectory'], title: t(getLanguage(), 'dialog.chooseGameDir')})).filePaths[0];
    if (selected) {
      selectInstallation(state, selected);
      settings = state.settings;
      modpack.invalidate();
      await scan();
    }
  });
  handler('channel', async arg => {
    if (arg !== 'stable') throw Error('Beta is disabled until channel isolation is verified');
    settings.channel = validateSettings({directory: settings.directory, channel: arg}).channel;
    await durableWriteJson(settingsPath, settings);
  });
  handler('check-update', async arg => {
    noArgument(arg);
    await updater.check();
    state.launcherUpdate = updater.snapshot();
  });
  handler('download-update', async arg => {
    noArgument(arg);
    await updater.download();
    state.launcherUpdate = updater.snapshot();
  });
  handler('install-update', async arg => {
    noArgument(arg);
    await updater.install();
    state.launcherUpdate = updater.snapshot();
    if (!fixture) setTimeout(() => app.quit(), 50);
  });
  handler('defer-update', async arg => {
    noArgument(arg);
    updater.defer();
    state.launcherUpdate = updater.snapshot();
  });
  handler('backup', async arg => {
    noArgument(arg);
    if (!settings.directory) throw Error('Select a game installation first');
    state.backup = null;
    state.backup = await createBackup(settings.directory, path.join(storage, 'backups'), profile);
    await log(`Verified integration backup: ${state.backup.files} files (${state.backup.skipped.length} skipped); not a full game backup`);
  });

  // Developer-only sandbox mutation IPCs: registered STRICTLY in Development/Smoke builds, NEVER in retail packaged builds!
  if (devMode && management && distribution && installer) {
    handler('inspect-management', async arg => {
      noArgument(arg);
      await scan();
      await management.inspect();
    });
    handler('prepare-management', async arg => {
      await scan();
      await management.prepare(arg);
    });
    handler('apply-management', async arg => {
      await scan();
      await management.apply(arg);
    });
    handler('cancel-management', async arg => {
      noArgument(arg);
      management.cancel();
    });
    handler('rollback-management', async arg => {
      await scan();
      await management.rollback();
    });
    handler('recover-management', async arg => {
      await scan();
      await management.recover();
    });
    handler('management-fixture', async arg => {
      noArgument(arg);
      state.managementFixture = {phase: 'running', message: 'Disposable installation fixture running', stage: 'starting', checks: []};
      const emit = () => sendSafe('launcher:management-fixture-state', state.managementFixture);
      emit();
      try {
        const result = await runManagementFixtureDemo(stage => {
          state.managementFixture!.stage = stage;
          emit();
        });
        state.managementFixture = {
          phase: 'complete',
          message: 'REALISTIC SANDBOX VERIFIED — real Skyrim not modified',
          stage: 'complete',
          checks: result.checks,
        };
      } catch (error) {
        state.managementFixture = {
          phase: 'error',
          message: error instanceof Error ? error.message : 'Fixture failed',
          stage: 'error',
          checks: [],
        };
        throw error;
      } finally {
        emit();
      }
    });
    handler('scan-modpack', async arg => {
      noArgument(arg);
      if (!settings.directory) throw Error('Select a game installation first');
      await scan();
      await modpack.scan(settings.directory, settings.channel, state.scan);
    });
    handler('cancel-modpack', async arg => {
      noArgument(arg);
      modpack.cancel();
    });
    handler('level-b-sandbox', async arg => {
      noArgument(arg);
      if (!levelBProfileFile) throw Error('TEST DISTRIBUTION disabled in ordinary mode');
      await distribution.runGitHubTest(await readTestProfile(levelBProfileFile));
    });
    handler('check-distribution', async arg => {
      noArgument(arg);
      await distribution.check();
    });
    handler('distribution-sandbox', async arg => {
      noArgument(arg);
      await distribution.runLocal();
    });
    handler('cancel-distribution', async arg => {
      noArgument(arg);
      distribution.cancel();
    });
    handler('rollback-distribution', async arg => {
      noArgument(arg);
      await distribution.rollback();
    });
    handler('recover-distribution', async arg => {
      noArgument(arg);
      await distribution.recover();
    });
    handler('installer-sandbox', async arg => {
      noArgument(arg);
      await installer.run();
    });
    handler('cancel-installer-sandbox', async arg => {
      noArgument(arg);
      installer.cancel();
    });
  }

  handler('play', async arg => {
    noArgument(arg);
    await startupRecoveryPromise;
    if (['downloading', 'installing'].includes(updater.snapshot().state)) {
      throw Error('Finish launcher update operation first');
    }
    if (!settings.directory) throw Error('Select your Skyrim installation first');
    if (!fixture) {
      await gameLifecycle.pollNow();
      const life = gameLifecycle.getSnapshot();
      if (life.phase === 'UNKNOWN') throw Error('Game process state is unknown; refusing launch');
      if (gameLifecycle.isRunningOrUnsafe()) throw Error('Skyrim or SKSE is already running');
    }
    await launch.play(async () => {
      if (mainPlay) {
        await assertMainPlayListening(mainPlay);
        const {game, config} = runtimeDirectories();
        await runtimePreparation.prepare(game, config);
        await assertMainPlayListening(mainPlay);
      } else if (!smoke) {
        const orderDirectory = fixture
          ? path.join(fixture, 'order')
          : path.join(process.env.LOCALAPPDATA ?? '', 'Skyrim Special Edition');
        const casOutcome = await runCasSync('play');
        if (!casOutcome.usedCas) {
          if (!fixture) {
            await runtimePreparation.prepare(settings.directory, orderDirectory);
            await runtimePreparation.beginModpack(settings.directory, orderDirectory);
            await prepareGraphics(orderDirectory);
            await repairClientForPlay(settings.directory, storage, isGameRunningOrUnsafe);
          }
          await downloads.prepareForPlay(settings.directory, orderDirectory);
          if (!fixture) await runtimePreparation.completeModpack(settings.directory, orderDirectory);
        } else if (!fixture) {
          await graphicsPack.applyCasPostInstallConfig(settings.directory, orderDirectory);
          await runtimePreparation.prepare(settings.directory, orderDirectory);
        }
      }
      const current = await scan(!smoke && !fixture);
      if (!current) throw Error('No installation selected');
      if (!mainPlay && mandatoryPackPolicy) {
        await modpack.scan(settings.directory, settings.channel, current);
        modpack.enforce();
      }
      return current;
    });
    await log('SKSE process started; in-game/server connection still requires manual verification');
  });

  app.on('second-instance', () => {
    tray.restoreFromTray();
  });
  let windowRevealed = false;
  let revealFailsafe: ReturnType<typeof setTimeout> | undefined;
  const revealWindow = () => {
    if (revealFailsafe) {
      clearTimeout(revealFailsafe);
      revealFailsafe = undefined;
    }
    if (windowRevealed || startMinimized || window.isDestroyed()) return;
    windowRevealed = true;
    if (initialBounds.maximized) {
      window.maximize();
      state.windowMaximized = true;
    }
    window.show();
    window.focus();
  };
  window.once('ready-to-show', revealWindow);
  revealFailsafe = setTimeout(revealWindow, 2500);
  window.once('closed', () => {
    if (revealFailsafe) {
      clearTimeout(revealFailsafe);
      revealFailsafe = undefined;
    }
  });
  await window.loadURL('app://launcher/index.html');
  if (!fixture && !smoke) {
    void refreshServerStatus();
    void fetchCommunityFeed(process.env.FROSTVEIL_NEWS_FEED_URL?.trim()).then(feed => {
      state.communityFeed = feed;
    });
  }
  if (!fixture && !mainPlay) void updater.check();
  app.on('window-all-closed', () => {
    if (smoke || fixture || isDisposableUpdateTest || tray.isQuitting()) {
      app.quit();
    }
  });
}
