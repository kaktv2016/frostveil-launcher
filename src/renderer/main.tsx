import React, {useState, useEffect, useCallback} from 'react';
import {createRoot} from 'react-dom/client';
import type {Dashboard, LauncherApi, Settings} from '../shared/contracts';
import {
  DEFAULT_USER_PREFERENCES,
  type Language,
  type OperationProgress,
} from '../shared/lifecycle';
import {parseIpcError, type LauncherError, type RecoveryActionId} from '../shared/errors';
import {localizeUpdateMessage, t} from '../shared/i18n';
import './style.css';
import {LAUNCHER_BACKGROUNDS, pickRandomBackgroundIndex} from './backgrounds';
import frostveilCrest from './assets/frostveil-crest.png';
import frostveilLogo from './assets/frostveil-logo.png';
import {RuntimePanel} from './RuntimePanel';
import {StoragePanel} from './StoragePanel';
import {DownloadPanel} from './DownloadPanel';
import {ManagementPanel} from './ManagementPanel';
import {DistributionPanel} from './DistributionPanel';
import {InstallerPanel} from './InstallerPanel';
import {ModpackPanel} from './ModpackPanel';
import {PlayDock} from './PlayDock';
import {SteamQrModal} from './SteamQr';
import {OnboardingCard} from './Onboarding';
import {SettingsPanel} from './SettingsPanel';
import {ActionableErrorCard, ToastStack, type ToastItem} from './Notifications';

declare global {
  interface Window {
    launcher: LauncherApi;
  }
}

type TabId = 'Dashboard' | 'Installation' | 'Updates' | 'Diagnostics' | 'Settings';
const TABS: readonly TabId[] = ['Dashboard', 'Installation', 'Updates', 'Diagnostics', 'Settings'];

const ACTIVE_RUNTIME_PHASES = new Set([
  'checking',
  'authentication',
  'downloading',
  'staging',
  'applying',
  'restoring',
]);

function playSubtleChime() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as {webkitAudioContext: typeof AudioContext}).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(587.33, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.14);
    gain.gain.setValueAtTime(0.05, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.26);
  } catch {
    /* audio optional */
  }
}

function App() {
  const [data, setData] = useState<Dashboard | null>(null);
  const [tab, setTab] = useState<TabId>('Dashboard');
  const [busy, setBusy] = useState(false);
  const [activeError, setActiveError] = useState<{tab: TabId; error: LauncherError} | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [offlineConfirmOpen, setOfflineConfirmOpen] = useState(false);
  const [explicitUpdateAction, setExplicitUpdateAction] = useState(false);
  const [updateErrorDismissed, setUpdateErrorDismissed] = useState(false);
  const [bgIndex, setBgIndex] = useState<number>(() => pickRandomBackgroundIndex());

  const lang: Language = data?.settings.language ?? DEFAULT_USER_PREFERENCES.language;
  const reducedMotion = Boolean(data?.settings.reducedMotion);
  const resourceSaverPaused =
    data?.settings.resourceSaver !== false &&
    (data?.gameLifecycle?.phase === 'RUNNING_MANAGED' || data?.gameLifecycle?.phase === 'RUNNING_EXTERNAL');

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  // Apply persisted wallpaper preference once settings load
  useEffect(() => {
    const pref = data?.settings.wallpaperId;
    if (pref && pref !== 'random') {
      const idx = LAUNCHER_BACKGROUNDS.findIndex(b => b.id === pref);
      if (idx >= 0) setBgIndex(idx);
    }
  }, [data?.settings.wallpaperId]);

  const pushToast = useCallback((severity: ToastItem['severity'], message: string, operationId?: string) => {
    const id = operationId || `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts(prev => {
      if (operationId && prev.some(item => item.operationId === operationId)) return prev;
      return [...prev.slice(-3), {id, operationId, severity, message}];
    });
    setTimeout(() => {
      setToasts(prev => prev.filter(item => item.id !== id));
    }, 4500);
  }, []);

  const mergeDashboard = useCallback((next: Dashboard) => {
    setData(prev => {
      if (
        prev?.gameLifecycle &&
        next.gameLifecycle &&
        next.gameLifecycle.revision < prev.gameLifecycle.revision
      ) {
        return {...next, gameLifecycle: prev.gameLifecycle};
      }
      return next;
    });
  }, []);

  const act = useCallback(
    async (fn: () => Promise<Dashboard>, targetTab: TabId = tab) => {
      setBusy(true);
      setActiveError(prev => (prev?.error.severity === 'security' ? prev : null));
      try {
        const next = await fn();
        mergeDashboard(next);
        // Auto-clear resolved non-security errors on successful completion
        setActiveError(prev => (prev?.error.severity === 'security' ? prev : null));
        if (next.settings.notificationSound && next.graphicsPack?.phase === 'complete') {
          playSubtleChime();
        }
      } catch (e) {
        const parsed = parseIpcError(e);
        setActiveError({tab: targetTab, error: parsed});
        try {
          mergeDashboard(await window.launcher.status());
        } catch {
          /* preserve displayed error if bridge unavailable */
        }
      } finally {
        setBusy(false);
      }
    },
    [mergeDashboard, tab]
  );

  // Initial scan
  useEffect(() => {
    void act(() => window.launcher.scan(), 'Dashboard');
  }, []);

  // IPC subscriptions
  useEffect(() => window.launcher.onProductionDownloads(productionDownloads => setData(prev => (prev ? {...prev, productionDownloads} : prev))), []);
  useEffect(() => window.launcher.onUpdate(launcherUpdate => setData(prev => (prev ? {...prev, launcherUpdate} : prev))), []);
  useEffect(() => window.launcher.onModpack(modpack => setData(prev => (prev ? {...prev, modpack} : prev))), []);
  useEffect(() => window.launcher.onInstaller(installer => setData(prev => (prev ? {...prev, installer} : prev))), []);
  useEffect(() => window.launcher.onDistribution(distribution => setData(prev => (prev ? {...prev, distribution} : prev))), []);
  useEffect(() => window.launcher.onManagement(management => setData(prev => (prev ? {...prev, management} : prev))), []);
  useEffect(() => window.launcher.onManagementFixture(managementFixture => setData(prev => (prev ? {...prev, managementFixture} : prev))), []);
  useEffect(() => window.launcher.onGraphicsPack(graphicsPack => setData(prev => (prev ? {...prev, graphicsPack} : prev))), []);
  useEffect(() => window.launcher.onRuntimePreparation(runtimePreparation => setData(prev => (prev ? {...prev, runtimePreparation} : prev))), []);
  useEffect(() => window.launcher.onServerStatus(serverStatus => setData(prev => (prev ? {...prev, serverStatus} : prev))), []);
  useEffect(
    () =>
      window.launcher.onGameState(gameLifecycle =>
        setData(prev => {
          if (!prev) return prev;
          if (prev.gameLifecycle && gameLifecycle.revision < prev.gameLifecycle.revision) return prev;
          return {...prev, gameLifecycle};
        })
      ),
    []
  );
  useEffect(() => window.launcher.onOperationProgress(operationProgress => setData(prev => (prev ? {...prev, operationProgress} : prev))), []);
  useEffect(() => window.launcher.onPreDownload(preDownload => setData(prev => (prev ? {...prev, preDownload} : prev))), []);

  // Auto-clear directory/running errors when domain recovers
  useEffect(() => {
    if (!activeError) return;
    if (activeError.error.code === 'FV-DIR-001' && data?.settings.directory) {
      setActiveError(null);
    } else if (activeError.error.code === 'FV-LAUNCH-001' && data?.gameLifecycle?.phase === 'IDLE') {
      setActiveError(null);
    }
  }, [activeError, data?.settings.directory, data?.gameLifecycle?.phase]);

  // Clear non-security contextual error on tab navigation
  const switchTab = useCallback((nextTab: TabId) => {
    setTab(nextTab);
    setActiveError(prev => (prev?.error.severity === 'security' ? prev : null));
  }, []);

  // Non-conflicting keyboard shortcuts: Ctrl+1..5 for tabs, Escape for confirm dialog
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && offlineConfirmOpen) {
        event.preventDefault();
        setOfflineConfirmOpen(false);
        return;
      }
      if (event.ctrlKey && !event.altKey && !event.shiftKey) {
        const idx = Number(event.key) - 1;
        if (idx >= 0 && idx < TABS.length) {
          const target = event.target as HTMLElement | null;
          if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
          event.preventDefault();
          switchTab(TABS[idx]!);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [offlineConfirmOpen, switchTab]);

  const bg = LAUNCHER_BACKGROUNDS[bgIndex] ?? LAUNCHER_BACKGROUNDS[0]!;
  const scan = data?.scan;
  const runtimeState = data?.runtimePreparation;
  const graphicsState = data?.graphicsPack;
  const downloadsState = data?.productionDownloads;
  const updateState = data?.launcherUpdate;
  const serverStatus = data?.serverStatus;
  const metadataHealth = data?.metadataHealth;
  const gameLifecycle = data?.gameLifecycle;
  const preDownload = data?.preDownload;
  const communityFeed = data?.communityFeed;
  const clientFiles = scan?.files.filter(file => file.component === 'client' || file.component === 'configuration') ?? [];
  const clientMatch = clientFiles.length > 0 && clientFiles.every(file => file.status === 'LOCAL BASELINE MATCH');

  const refresh = () => act(() => window.launcher.scan());
  const refreshServer = () => {
    void window.launcher.checkServerStatus().then(mergeDashboard).catch(() => {});
  };
  const cancelActive = useCallback(() => {
    void window.launcher
      .cancelRuntime()
      .then(next => {
        mergeDashboard(next);
        pushToast('info', t(lang, 'err.cancelled'), 'cancel-op');
      })
      .catch(e => setActiveError({tab, error: parseIpcError(e)}));
  }, [lang, mergeDashboard, pushToast, tab]);

  const patchSettings = (patch: Partial<Omit<Settings, 'schemaVersion'>>) => {
    void act(async () => {
      const next = await window.launcher.updateSettings(patch);
      pushToast('success', t(patch.language ?? lang, 'settings.saved'), 'settings-saved');
      return next;
    });
  };

  const handleCycleWallpaper = () => {
    const nextIdx = (bgIndex + 1) % LAUNCHER_BACKGROUNDS.length;
    setBgIndex(nextIdx);
    const chosen = LAUNCHER_BACKGROUNDS[nextIdx];
    if (chosen && data) {
      void window.launcher.updateSettings({wallpaperId: chosen.id}).then(setData).catch(() => {});
    }
  };

  const handlePlayRequest = () => {
    if (serverStatus && (serverStatus.state === 'offline' || serverStatus.state === 'maintenance')) {
      setOfflineConfirmOpen(true);
      return;
    }
    void act(() => window.launcher.play(), 'Dashboard');
  };

  const handleReturnToGame = async () => {
    const res = await window.launcher.returnToGame();
    if (!res.ok) {
      pushToast('warning', res.message || t(lang, 'err.unknown'));
    }
    return res;
  };

  const handleRequestCloseGame = async () => {
    const res = await window.launcher.requestCloseGame();
    pushToast(res.ok ? 'info' : 'warning', res.message);
    return res;
  };

  const handleCopySummary = async () => {
    const res = await window.launcher.copyDiagnosticSummary();
    if (res.ok) pushToast('success', t(lang, 'diag.copied'), 'copy-summary');
  };

  const handleExportBundle = async () => {
    const res = await window.launcher.exportSupportBundle();
    if (res.ok) pushToast('success', t(lang, 'diag.exported'), 'export-bundle');
  };

  const handleRecoveryAction = (action: RecoveryActionId) => {
    switch (action) {
      case 'select-folder':
        void act(() => window.launcher.chooseDirectory());
        break;
      case 'rescan':
        void refresh();
        break;
      case 'verify-full':
        void act(() => window.launcher.verifyRuntime());
        break;
      case 'open-installation':
        switchTab('Installation');
        break;
      case 'open-updates':
        switchTab('Updates');
        break;
      case 'open-diagnostics':
        switchTab('Diagnostics');
        break;
      case 'open-settings':
        switchTab('Settings');
        break;
      case 'retry':
        void act(() => window.launcher.play(), 'Dashboard');
        break;
      case 'return-to-game':
        void handleReturnToGame();
        break;
      case 'open-crash-logs':
        void window.launcher.openLogsFolder();
        break;
      case 'export-support':
        void handleExportBundle();
        break;
      case 'cancel':
        cancelActive();
        break;
      default:
        break;
    }
  };

  // Synthesize unified OperationProgress for PlayDock from active subsystems
  const runtimeActive = ACTIVE_RUNTIME_PHASES.has(runtimeState?.phase ?? '');
  const graphicsActive = ['checking', 'downloading', 'extracting'].includes(graphicsState?.phase ?? '');
  const downloadsActive = Boolean(downloadsState && !['idle', 'complete', 'error', 'cancelled'].includes(downloadsState.phase));
  const updateNavBadge =
    updateState?.state === 'available' ||
    updateState?.state === 'downloading' ||
    updateState?.state === 'downloaded';
  const updateBannerVisible =
    updateNavBadge ||
    (updateState?.state === 'error' && explicitUpdateAction && !updateErrorDismissed);

  let synthesizedProgress: OperationProgress | null = data?.operationProgress ?? null;
  if (!synthesizedProgress) {
    if (graphicsActive && graphicsState) {
      const measurable = graphicsState.totalBytes > 0 && graphicsState.bytes > 0;
      synthesizedProgress = {
        operationId: 'graphics-pack',
        kind: 'graphics',
        phase: graphicsState.phase,
        bytesTransferred: graphicsState.bytes,
        totalBytes: graphicsState.totalBytes,
        speedBps: 0,
        etaSeconds: null,
        measurable,
        pausable: false,
        paused: false,
        message: graphicsState.message,
      };
    } else if (downloadsActive && downloadsState) {
      synthesizedProgress = {
        operationId: 'server-pack',
        kind: 'pack',
        phase: downloadsState.phase,
        bytesTransferred: 0,
        totalBytes: 0,
        speedBps: 0,
        etaSeconds: null,
        measurable: false,
        pausable: false,
        paused: false,
        message: downloadsState.message,
      };
    } else if (runtimeActive && runtimeState) {
      const measurable = Boolean(runtimeState.progress && runtimeState.progress.total > 0);
      synthesizedProgress = {
        operationId: 'runtime-prep',
        kind: 'runtime',
        phase: runtimeState.phase,
        bytesTransferred: runtimeState.progress?.current ?? 0,
        totalBytes: runtimeState.progress?.total ?? 0,
        speedBps: 0,
        etaSeconds: null,
        measurable,
        pausable: false,
        paused: false,
        message: runtimeState.message,
      };
    }
  }

  const serverPillText =
    serverStatus?.state === 'online'
      ? t(lang, 'topbar.serverOnline', {players: serverStatus.players ?? 0, maxPlayers: serverStatus.maxPlayers ?? 0})
      : serverStatus?.state === 'maintenance'
        ? t(lang, 'topbar.serverMaintenance')
        : serverStatus?.state === 'offline'
          ? t(lang, 'topbar.serverOffline')
          : serverStatus?.state === 'unreachable'
            ? t(lang, 'topbar.serverUnreachable')
            : t(lang, 'topbar.serverUnknown');

  const navLabel = (name: TabId) => {
    switch (name) {
      case 'Dashboard':
        return t(lang, 'nav.dashboard');
      case 'Installation':
        return t(lang, 'nav.installation');
      case 'Updates':
        return t(lang, 'nav.updates');
      case 'Diagnostics':
        return t(lang, 'nav.diagnostics');
      case 'Settings':
        return t(lang, 'nav.settings');
    }
  };

  const renderContextualError = (expectedTab: TabId) => {
    if (!activeError) return null;
    if (activeError.error.severity !== 'security' && activeError.tab !== expectedTab) return null;
    return (
      <ActionableErrorCard
        error={activeError.error}
        lang={lang}
        onDismiss={() => setActiveError(null)}
        onAction={handleRecoveryAction}
        onCopyCode={code => {
          void navigator.clipboard?.writeText(code).catch(() => {});
          pushToast('info', `${code}`, `copy-${code}`);
        }}
      />
    );
  };

  return (
    <div className={`launcher-frame ${reducedMotion ? 'reduced-motion' : ''} ${resourceSaverPaused ? 'resource-saver-paused' : ''}`}>
      {/* Full-Bleed Atmospheric Skyrim Wallpaper */}
      <div className="bg-stage" aria-hidden="true">
        <img
          key={bg.id}
          src={bg.src}
          alt=""
          className={`bg-image ${tab !== 'Dashboard' ? 'dimmed' : ''}`}
          style={{objectPosition: bg.position}}
        />
        <div className="bg-vignette" />
      </div>

      {/* Custom Frameless Top Bar */}
      <header className="topbar">
        <div className="topbar-left">
          <span className="brand-crest">
            <img src={frostveilCrest} alt="Frostveil emblem" />
          </span>
          <div className="brand-wordmark">
            <strong>FROSTVEIL</strong>
            <span>{t(lang, 'topbar.subtitle')}</span>
          </div>
        </div>

        <nav className="topbar-nav" role="tablist" aria-label="Launcher navigation">
          {TABS.map(name => (
            <button
              key={name}
              type="button"
              role="tab"
              aria-selected={tab === name}
              data-tab={name}
              className={tab === name ? 'selected' : ''}
              onClick={() => switchTab(name)}
            >
              {navLabel(name)}
              {name === 'Updates' && updateNavBadge && <span className="nav-badge" aria-label="Update available" />}
            </button>
          ))}
        </nav>

        <div className="topbar-right">
          <button
            type="button"
            className={`pill server-pill ${serverStatus?.state ?? ''}`}
            title={t(lang, 'topbar.refreshServer')}
            onClick={refreshServer}
          >
            <span className="status-dot" aria-hidden="true" />
            {serverPillText}
          </button>
          <span className="pill">STEAM · SE 1.6.1170</span>
          <button
            type="button"
            className="icon-btn"
            title={t(lang, 'topbar.switchWallpaper', {title: bg.title})}
            aria-label="Switch background wallpaper"
            onClick={handleCycleWallpaper}
          >
            ❖
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t(lang, 'topbar.minimize')}
            aria-label="Minimize window"
            onClick={() => {
              void window.launcher.minimizeWindow().catch(() => {});
            }}
          >
            ─
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t(lang, 'topbar.maximize')}
            aria-label="Maximize or restore window"
            onClick={() => {
              void window.launcher.maximizeWindow().then(setData).catch(() => {});
            }}
          >
            {data?.windowMaximized ? '❐' : '□'}
          </button>
          <button
            type="button"
            className="icon-btn close"
            title={t(lang, 'topbar.close')}
            aria-label="Close window"
            onClick={() => {
              void window.launcher.closeWindow().catch(() => {});
            }}
          >
            ✕
          </button>
        </div>
      </header>

      {/* Steam QR Modal Overlay using crisp SVG <SteamQrSvg> */}
      {runtimeState?.authQr && <SteamQrModal authQr={runtimeState.authQr} lang={lang} onCancel={cancelActive} />}

      {/* Realm Offline/Maintenance Play Confirmation Modal */}
      {offlineConfirmOpen && (
        <div className="confirm-overlay" role="dialog" aria-modal="true" aria-label={t(lang, 'play.offlineConfirmTitle')}>
          <div className="confirm-modal">
            <h3>{t(lang, 'play.offlineConfirmTitle')}</h3>
            <p className="muted" style={{marginTop: '8px'}}>
              {t(lang, 'play.offlineConfirmBody', {state: serverStatus?.state?.toUpperCase() ?? 'OFFLINE'})}
            </p>
            <div className="actions" style={{marginTop: '14px', justifyContent: 'flex-end'}}>
              <button type="button" className="secondary" onClick={() => setOfflineConfirmOpen(false)}>
                {t(lang, 'play.closeConfirmNo')}
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  setOfflineConfirmOpen(false);
                  void act(() => window.launcher.play(), 'Dashboard');
                }}
              >
                {t(lang, 'play.offlineConfirmProceed')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== HOME / DASHBOARD ==================== */}
      {tab === 'Dashboard' && (
        <>
          <main className="home-stage">
            <div className="home-top">
              <span className="eyebrow">A WORLD TO CALL YOUR OWN</span>
              <h1 className="sr-only">FROSTVEIL</h1>
              <img src={frostveilLogo} alt="Frostveil" className="home-logo" draggable={false} />
              <p className="home-subtitle">
                {lang === 'th' ? 'กลับสู่โลก Skyrim กับตัวละครและเรื่องราวของคุณ' : 'Return to Skyrim with your character and story'}
              </p>

              {/* Signed Metadata Expiry Warning (<48h) */}
              {(metadataHealth?.runtimeStatus === 'expiring-soon' || metadataHealth?.runtimeStatus === 'expired') && (
                <div className="expiry-banner" role="status" data-testid="metadata-expiry-banner">
                  ⚠ {t(lang, 'card.metadataExpiryWarn', {hours: Math.max(0, metadataHealth.runtimeHoursRemaining ?? 0)})}
                </div>
              )}

              {/* Persistent Update Banner (visible across available, downloading, downloaded, and error!) */}
              {updateBannerVisible && updateState && (
                <div className="update-banner" role="status" data-testid="dashboard-update-banner">
                  <div>
                    <strong>
                      {updateState.state === 'downloading'
                        ? t(lang, 'update.downloadingTitle', {
                            version: updateState.availableVersion ?? '',
                            percent: Math.round(updateState.progress?.percent ?? 0),
                          })
                        : updateState.state === 'error'
                          ? t(lang, 'update.errorTitle')
                          : t(lang, 'update.availableTitle', {version: updateState.availableVersion ?? ''})}
                    </strong>
                    <span>
                      {updateState.state === 'downloaded'
                        ? t(lang, 'update.downloadedDesc')
                        : updateState.state === 'error'
                          ? localizeUpdateMessage(lang, updateState.message)
                          : t(lang, 'update.availableDesc')}
                    </span>
                    {updateState.state === 'downloading' && updateState.progress && (
                      <progress
                        aria-label="Launcher update progress"
                        max={100}
                        value={updateState.progress.percent}
                        style={{width: '100%', marginTop: '6px'}}
                      />
                    )}
                  </div>
                  <div className="update-banner-actions">
                    {updateState.canDownload && (
                      <button
                        type="button"
                        className="primary"
                        disabled={busy}
                        onClick={() => {
                          setExplicitUpdateAction(true);
                          setUpdateErrorDismissed(false);
                          void act(() => window.launcher.downloadUpdate(), 'Dashboard');
                        }}
                      >
                        {t(lang, 'update.downloadBtn', {version: updateState.availableVersion ?? ''})}
                      </button>
                    )}
                    {updateState.canInstall && (
                      <button
                        type="button"
                        className="primary"
                        disabled={busy}
                        onClick={() => {
                          setExplicitUpdateAction(true);
                          setUpdateErrorDismissed(false);
                          void act(() => window.launcher.installUpdate(), 'Dashboard');
                        }}
                      >
                        {t(lang, 'update.installBtn')}
                      </button>
                    )}
                    {updateState.state === 'error' && (
                      <>
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          onClick={() => {
                            setExplicitUpdateAction(true);
                            setUpdateErrorDismissed(false);
                            void act(() => window.launcher.checkUpdate(), 'Dashboard');
                          }}
                        >
                          {t(lang, 'update.retryBtn')}
                        </button>
                        <button
                          type="button"
                          className="ghost-link"
                          onClick={() => setUpdateErrorDismissed(true)}
                        >
                          {t(lang, 'err.dismiss')}
                        </button>
                      </>
                    )}
                    <button type="button" className="ghost-link" onClick={() => switchTab('Updates')}>
                      {t(lang, 'update.detailsBtn')}
                    </button>
                  </div>
                </div>
              )}

              {/* Pre-Download Banner (when an upcoming signed patch is available/active) */}
              {preDownload && preDownload.phase !== 'idle' && (
                <div className="update-banner" role="status" data-testid="predownload-banner">
                  <div>
                    <strong>{t(lang, 'predownload.title', {version: preDownload.targetVersion ?? ''})}</strong>
                    <span>{preDownload.phase === 'staged' ? t(lang, 'predownload.staged') : preDownload.message}</span>
                  </div>
                  <div className="update-banner-actions">
                    {preDownload.canDownload && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => act(() => window.launcher.startPreDownload(), 'Dashboard')}
                      >
                        {t(lang, 'predownload.start')}
                      </button>
                    )}
                    {preDownload.canApply && (
                      <button
                        type="button"
                        className="primary"
                        disabled={busy}
                        onClick={() => act(() => window.launcher.applyPreDownload(), 'Dashboard')}
                      >
                        {t(lang, 'predownload.apply')}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* First-time Onboarding / Multi-Library Selection */}
              <OnboardingCard
                libraries={data?.discoveredLibraries ?? []}
                hasDirectory={Boolean(data?.settings.directory)}
                busy={busy}
                lang={lang}
                onSelectLibrary={dir => void act(() => window.launcher.selectDiscoveredLibrary(dir), 'Dashboard')}
                onBrowseManual={() => void act(() => window.launcher.chooseDirectory(), 'Dashboard')}
              />
            </div>

            <div className="home-cards">
              <section className="glass-card">
                <div className="glass-card-head">
                  <h3>{t(lang, 'card.realmTitle')}</h3>
                  <button type="button" className="ghost-link" onClick={refreshServer}>
                    {t(lang, 'card.refresh')}
                  </button>
                </div>
                <p
                  className={
                    serverStatus?.state === 'online'
                      ? 'ok'
                      : serverStatus?.state === 'offline' || serverStatus?.state === 'unreachable'
                        ? 'failure'
                        : 'muted'
                  }
                >
                  {serverStatus?.state === 'online'
                    ? `● ONLINE — ${serverStatus.name}`
                    : serverStatus?.state === 'maintenance'
                      ? `● MAINTENANCE — ${serverStatus.maintenanceMessage ?? 'Scheduled maintenance'}`
                      : serverStatus?.state === 'offline'
                        ? `● OFFLINE — ${serverStatus.error ?? 'Server offline'}`
                        : serverStatus?.state === 'unreachable'
                          ? `● UNREACHABLE — ${serverStatus.error ?? 'Status endpoint unreachable'}`
                          : '● NOT TESTED'}
                </p>
                <div className="chip-row">
                  <span className={`chip ${serverStatus?.state === 'online' ? 'ready' : ''}`}>
                    {serverStatus?.state === 'online'
                      ? t(lang, 'card.players', {players: serverStatus.players ?? 0, maxPlayers: serverStatus.maxPlayers ?? 0})
                      : t(lang, 'card.playersUnknown')}
                  </span>
                  <span className="chip">
                    {serverStatus?.apiRttMs ?? serverStatus?.pingMs
                      ? t(lang, 'card.apiRtt', {ms: serverStatus.apiRttMs ?? serverStatus.pingMs ?? 0})
                      : t(lang, 'card.apiRttUnknown')}
                  </span>
                  <span className="chip">
                    {serverStatus ? `${serverStatus.host}:${serverStatus.gamePort}` : '127.0.0.1:7777'}
                  </span>
                </div>
              </section>

              <section className="glass-card">
                <div className="glass-card-head">
                  <h3>{t(lang, 'card.installTitle')}</h3>
                  <button type="button" className="ghost-link" disabled={busy} onClick={refresh}>
                    {t(lang, 'card.rescan')}
                  </button>
                </div>
                <p className={scan?.ready ? 'ok' : 'muted'}>
                  {scan?.ready ? t(lang, 'card.readyText') : t(lang, 'card.notReadyText')}
                </p>
                <div className="chip-row">
                  <span className={`chip ${scan?.runtime === '1.6.1170.0' ? 'ready' : ''}`}>
                    Runtime {scan?.runtime || 'Not scanned'}
                  </span>
                  <span className={`chip ${scan?.skseRuntime === '0.2.2.6' ? 'ready' : ''}`}>
                    SKSE {scan?.skseRuntime === '0.2.2.6' ? '2.2.6' : scan?.skseRuntime || '—'}
                  </span>
                  <span className={`chip ${clientMatch ? 'ready' : ''}`}>
                    {clientMatch ? 'Client Match' : 'Client Check'}
                  </span>
                </div>
                {scan?.errors.slice(0, 2).map(e => (
                  <p className="failure" key={e} style={{fontSize: '11px', marginTop: '6px'}}>
                    {e}
                  </p>
                ))}
              </section>

              <section className="glass-card">
                <div className="glass-card-head">
                  <h3>{t(lang, 'card.communityTitle')}</h3>
                  <button type="button" className="ghost-link" onClick={() => switchTab('Updates')}>
                    {t(lang, 'card.patchNotes')}
                  </button>
                </div>
                <p className={graphicsState?.installed ? 'ok' : 'muted'}>
                  {graphicsState?.installed
                    ? `✓ World & Anti-Cheat Pack v${graphicsState.version ?? '1.0.6'} verified`
                    : lang === 'th'
                      ? 'ตรวจและติดตั้งชุดโลก + ไฟล์ SkyMP อัตโนมัติเมื่อกดเล่น'
                      : 'Verifies and installs World & SkyMP packs automatically on Play'}
                </p>
                {communityFeed?.items.slice(0, 1).map(item => (
                  <p key={item.id} className="muted" style={{fontSize: '11.5px', marginTop: '6px'}}>
                    <strong>{item.title}:</strong> {item.summary}
                  </p>
                ))}
                {communityFeed?.links && (
                  <div className="chip-row">
                    {communityFeed.links.discord && (
                      <button
                        type="button"
                        className="chip"
                        onClick={() => void window.launcher.openCommunityLink(communityFeed.links.discord!).catch(() => {})}
                      >
                        Discord ↗
                      </button>
                    )}
                    {communityFeed.links.rules && (
                      <button
                        type="button"
                        className="chip"
                        onClick={() => void window.launcher.openCommunityLink(communityFeed.links.rules!).catch(() => {})}
                      >
                        Rules / GitHub ↗
                      </button>
                    )}
                  </div>
                )}
              </section>
            </div>

            {/* Contextual Error Card directly above Launch Dock */}
            {renderContextualError('Dashboard')}
          </main>

          {/* Bottom AAA Smart Play Dock */}
          <PlayDock
            lang={lang}
            lifecycle={gameLifecycle}
            operationProgress={synthesizedProgress}
            launcherUpdate={updateState}
            version={data?.version}
            hasDirectory={Boolean(data?.settings.directory)}
            scanReady={Boolean(scan?.ready)}
            busy={busy}
            wallpaperTitle={bg.title}
            canCancel={busy || runtimeActive || graphicsActive || downloadsActive}
            onPlay={handlePlayRequest}
            onSelectFolder={() => act(() => window.launcher.chooseDirectory(), 'Dashboard')}
            onReturnToGame={handleReturnToGame}
            onRequestClose={handleRequestCloseGame}
            onPause={() => act(() => window.launcher.pauseDownload(), 'Dashboard')}
            onResume={() => act(() => window.launcher.resumeDownload(), 'Dashboard')}
            onCancel={cancelActive}
            onVerifyFull={() => act(() => window.launcher.verifyRuntime(), 'Dashboard')}
            onOpenCrashLogs={async () => {
              await window.launcher.openLogsFolder();
            }}
            onExportSupportBundle={async () => {
              await handleExportBundle();
            }}
            onDismissCrash={() => act(() => window.launcher.dismissCrashNotice(), 'Dashboard')}
          />
        </>
      )}

      {/* ==================== INSTALLATION TAB ==================== */}
      {tab === 'Installation' && (
        <main className="subview-scroll">
          <div className="subview-inner">
            <div className="subview-header">
              <div>
                <span className="eyebrow">INSTALLATION · MAINTENANCE · STORAGE</span>
                <h1>{t(lang, 'nav.installation')}</h1>
              </div>
            </div>
            {renderContextualError('Installation')}

            <section className="panel">
              <span className="eyebrow">EXISTING GAME INSTALLATION</span>
              <h3>Skyrim Special Edition</h3>
              <p className="path">{data?.settings.directory || 'No installation selected'}</p>
              <div className="actions">
                <button type="button" className="primary" disabled={busy} onClick={() => act(() => window.launcher.chooseDirectory())}>
                  {t(lang, 'card.selectFolder')}
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={refresh}>
                  {t(lang, 'card.rescan')}
                </button>
                <button type="button" className="secondary" onClick={() => void window.launcher.openGameFolder()}>
                  {t(lang, 'diag.openGameFolder')}
                </button>
              </div>
            </section>

            <RuntimePanel
              state={runtimeState}
              busy={busy}
              lang={lang}
              onInspect={() => act(() => window.launcher.inspectRuntime())}
              onVerify={() => act(() => window.launcher.verifyRuntime())}
              onPrepare={() => act(() => window.launcher.prepareRuntime())}
              onCancel={cancelActive}
            />

            <StoragePanel
              state={data?.storage}
              busy={busy}
              onInspect={() => act(() => window.launcher.inspectStorage())}
              onClean={categories => act(() => window.launcher.cleanStorage(categories))}
            />

            <section className="panel">
              <h3>Baseline backup</h3>
              <p>
                {lang === 'th'
                  ? 'สำรองเฉพาะไฟล์ client/config ที่กำหนด ไม่รวมตัวเกมหรือ saves'
                  : 'Backs up only declared client/config integration files; excludes saves and full game.'}
              </p>
              <button
                type="button"
                className="secondary"
                disabled={busy || !data?.settings.directory}
                onClick={() => act(() => window.launcher.backup())}
              >
                Create Baseline Backup
              </button>
              {data?.backup && (
                <>
                  <p className="ok">
                    VERIFIED · {data.backup.files} files · {data.backup.bytes.toLocaleString()} bytes
                  </p>
                  <p className="path">{data.backup.directory}</p>
                  {data.backup.skipped.map(p => (
                    <p key={p}>Not backed up: {p}</p>
                  ))}
                </>
              )}
            </section>

            <section className="panel">
              <h3>Component evidence</h3>
              <div className="file-list">
                {scan?.files.map(file => (
                  <div key={file.path}>
                    <span>{file.path}</span>
                    <small className={file.status === 'LOCAL BASELINE MATCH' ? 'ok' : 'failure'}>{file.status}</small>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </main>
      )}

      {/* ==================== UPDATES TAB ==================== */}
      {tab === 'Updates' && (
        <main className="subview-scroll">
          <div className="subview-inner">
            <div className="subview-header">
              <div>
                <span className="eyebrow">SIGNED UPDATES · PACK DISTRIBUTION</span>
                <h1>{t(lang, 'nav.updates')}</h1>
              </div>
            </div>
            {renderContextualError('Updates')}

            <section className="panel">
              <h3>Launcher updates</h3>
              <p>
                Installed: {data?.version} · Available: {updateState?.availableVersion ?? 'Not detected'}
                {updateState?.minimumLauncherVersion ? ` · Min launcher: ${updateState.minimumLauncherVersion}` : ''}
              </p>
              <p>
                Publisher trust: {updateState?.publisherTrust ?? 'unconfigured'} · Verification:{' '}
                {updateState?.verification ?? 'unconfigured'}
                {updateState?.keyId ? ` · Key: ${updateState.keyId}` : ''}
              </p>
              <p className="path">https://github.com/kaktv2016/frostveil-launcher/releases</p>
              <p className="ok">{updateState?.state ?? 'idle'}</p>
              <p>{localizeUpdateMessage(lang, updateState?.message)}</p>
              {data?.devMode && (
                <label>
                  Active update channel: Stable
                  <select
                    disabled={busy}
                    value={data?.settings.channel ?? 'stable'}
                    onChange={e => act(() => window.launcher.setChannel(e.target.value as 'stable' | 'beta'))}
                  >
                    <option value="stable">Stable</option>
                    <option value="beta" disabled>
                      Beta — disabled
                    </option>
                  </select>
                </label>
              )}
              {updateState?.releaseNotes && <p className="release-notes">{updateState.releaseNotes}</p>}
              {updateState?.progress && (
                <div>
                  <progress aria-label="Download progress" max="100" value={updateState.progress.percent} />
                  <p>
                    {updateState.progress.percent.toFixed(1)}% · {updateState.progress.transferred.toLocaleString()} /{' '}
                    {updateState.progress.total.toLocaleString()} bytes · {updateState.progress.bytesPerSecond.toLocaleString()} bytes/s
                  </p>
                </div>
              )}
              <div className="actions">
                {!['downloading', 'installing', 'downloaded', 'deferred'].includes(updateState?.state ?? '') && (
                  <button type="button" className="secondary" disabled={busy} onClick={() => act(() => window.launcher.checkUpdate())}>
                    {updateState?.state === 'error' ? 'Retry / Check for Updates' : 'Check for Updates'}
                  </button>
                )}
                {updateState?.canDownload && (
                  <button type="button" className="primary" disabled={busy} onClick={() => act(() => window.launcher.downloadUpdate())}>
                    Download Update
                  </button>
                )}
                {updateState?.canInstall && (
                  <button type="button" className="primary" disabled={busy} onClick={() => act(() => window.launcher.installUpdate())}>
                    Restart &amp; Update
                  </button>
                )}
                {updateState?.state === 'downloaded' && (
                  <button type="button" className="secondary" disabled={busy} onClick={() => act(() => window.launcher.deferUpdate())}>
                    Later
                  </button>
                )}
              </div>
              <p className="muted">
                Self-install requires an Ed25519-verified release manifest, verified installer hashes, and an installed NSIS build.
              </p>
              {updateState?.recoveryFallback && <p className="muted">{updateState.recoveryFallback}</p>}
            </section>

            <DownloadPanel
              state={downloadsState}
              external={data?.externalMod}
              graphicsPack={graphicsState}
              busy={busy}
              onDownload={() => act(() => window.launcher.downloadServerFiles())}
              onCancel={() => act(() => window.launcher.cancelServerFiles())}
              onSource={() => act(() => window.launcher.openSkyUISource())}
              onInspect={() => act(() => window.launcher.inspectSkyUI())}
              onDownloadGraphics={() => act(() => window.launcher.downloadGraphicsPack())}
              onCancelGraphics={() => act(() => window.launcher.cancelGraphicsPack())}
            />

            {/* Developer-only sandbox panels: NEVER rendered in packaged retail builds! */}
            {data?.devMode && (
              <>
                <ManagementPanel
                  state={data?.management}
                  fixture={data?.managementFixture}
                  busy={busy}
                  onInspect={() => act(() => window.launcher.inspectManagement())}
                  onPrepare={intent => act(() => window.launcher.prepareManagement(intent))}
                  onApply={hash => act(() => window.launcher.applyManagement(hash))}
                  onCancel={() => act(() => window.launcher.cancelManagement())}
                  onRollback={() => act(() => window.launcher.rollbackManagement())}
                  onRecover={() => act(() => window.launcher.recoverManagement())}
                  onFixture={() => act(() => window.launcher.runManagementFixture())}
                />

                <details className="panel" data-testid="development-tools">
                  <summary>Developer tests</summary>
                  <ModpackPanel
                    state={data?.modpack}
                    busy={busy}
                    onScan={() => void act(() => window.launcher.scanModpack())}
                    onCancel={() => {
                      void window.launcher.cancelModpackScan().catch(e => setActiveError({tab: 'Updates', error: parseIpcError(e)}));
                    }}
                  />
                  <DistributionPanel
                    onRunLevelB={() => void act(() => window.launcher.runLevelBSandbox())}
                    state={data?.distribution}
                    busy={busy}
                    onCheck={() => void act(() => window.launcher.checkDistribution())}
                    onRun={() => void act(() => window.launcher.runDistributionSandbox())}
                    onCancel={() => {
                      void window.launcher.cancelDistribution().catch(e => setActiveError({tab: 'Updates', error: parseIpcError(e)}));
                    }}
                    onRollback={() => void act(() => window.launcher.rollbackDistribution())}
                    onRecover={() => void act(() => window.launcher.recoverDistribution())}
                  />
                  <InstallerPanel
                    state={data?.installer}
                    busy={busy}
                    onRun={() => void act(() => window.launcher.runInstallerSandbox())}
                    onCancel={() => {
                      void window.launcher.cancelInstallerSandbox().catch(e => setActiveError({tab: 'Updates', error: parseIpcError(e)}));
                    }}
                  />
                </details>
              </>
            )}
          </div>
        </main>
      )}

      {/* ==================== DIAGNOSTICS TAB ==================== */}
      {tab === 'Diagnostics' && (
        <main className="subview-scroll">
          <div className="subview-inner">
            <div className="subview-header">
              <div>
                <span className="eyebrow">LOCAL VERIFICATION EVIDENCE</span>
                <h1>{t(lang, 'nav.diagnostics')}</h1>
              </div>
            </div>
            {renderContextualError('Diagnostics')}

            <section className="panel" data-testid="support-tools">
              <h3>{t(lang, 'diag.supportTitle')}</h3>
              <p className="muted">{t(lang, 'diag.supportDesc')}</p>
              <div className="actions">
                <button type="button" className="primary" onClick={() => void handleCopySummary()}>
                  {t(lang, 'diag.copySummary')}
                </button>
                <button type="button" className="secondary" onClick={() => void handleExportBundle()}>
                  {t(lang, 'diag.exportBundle')}
                </button>
                <button type="button" className="secondary" onClick={() => void window.launcher.openGameFolder()}>
                  {t(lang, 'diag.openGameFolder')}
                </button>
                <button type="button" className="secondary" onClick={() => void window.launcher.openLogsFolder()}>
                  {t(lang, 'diag.openLogsFolder')}
                </button>
              </div>
            </section>

            <section className="panel">
              <h3>Local diagnostics</h3>
              <p>Last scan: {scan?.scannedAt ?? 'Not scanned'}</p>
              <p className="path">{scan?.directory}</p>
              <p>
                SKSE loader: {scan?.skseLoader || 'UNVERIFIED'} · runtime DLL: {scan?.skseRuntime || 'UNVERIFIED'}
              </p>
              <p>
                Game lifecycle: {gameLifecycle?.phase ?? 'IDLE'} (rev {gameLifecycle?.revision ?? 0})
              </p>
              <p>
                Server status:{' '}
                {serverStatus?.state === 'online'
                  ? `ONLINE (${serverStatus.players ?? 0}/${serverStatus.maxPlayers ?? 0} · API RTT ${serverStatus.apiRttMs ?? serverStatus.pingMs ?? '—'} ms · ${serverStatus.host}:${serverStatus.gamePort})`
                  : `${(serverStatus?.state ?? 'not-tested').toUpperCase()} (${serverStatus?.host ?? '127.0.0.1'}:${serverStatus?.gamePort ?? 7777})`}
              </p>
              <p className={metadataHealth?.runtimeStatus === 'ok' ? 'ok' : metadataHealth?.runtimeStatus === 'unknown' ? 'muted' : 'failure'}>
                Signed runtime policy expiry:{' '}
                {metadataHealth?.runtimeExpiresAt
                  ? `${metadataHealth.runtimeExpiresAt} (${metadataHealth.runtimeHoursRemaining ?? 0}h remaining · ${metadataHealth.runtimeStatus.toUpperCase()})`
                  : 'Unknown'}
              </p>
              {scan?.errors.map(e => (
                <p className="failure" key={e}>
                  {e}
                </p>
              ))}
              <div className="events">
                {data?.events.map((event, i) => (
                  <p key={i}>{event}</p>
                ))}
              </div>
            </section>
          </div>
        </main>
      )}

      {/* ==================== SETTINGS TAB ==================== */}
      {tab === 'Settings' && (
        <main className="subview-scroll">
          <div className="subview-inner">
            <div className="subview-header">
              <div>
                <span className="eyebrow">PREFERENCES · LOCALIZATION · ACCESSIBILITY</span>
                <h1>{t(lang, 'settings.title')}</h1>
              </div>
            </div>
            {renderContextualError('Settings')}
            {data && (
              <SettingsPanel
                settings={data.settings}
                discordPresence={data.discordPresence}
                busy={busy}
                lang={lang}
                onPatch={patchSettings}
              />
            )}
          </div>
        </main>
      )}

      {/* Auto-expiring Toast Stack */}
      <ToastStack toasts={toasts} lang={lang} onDismiss={id => setToasts(prev => prev.filter(item => item.id !== id))} />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
