import React, {useState, useEffect, useCallback} from 'react';
import {createRoot} from 'react-dom/client';
import {AnimatePresence, m} from 'motion/react';
import '@fontsource/cinzel/500.css';
import '@fontsource/cinzel/600.css';
import '@fontsource/cinzel/700.css';
import '@fontsource/noto-sans-thai/400.css';
import '@fontsource/noto-sans-thai/500.css';
import '@fontsource/noto-sans-thai/600.css';
import '@fontsource/noto-sans-thai/700.css';
import type {Dashboard, LauncherApi, Settings} from '../shared/contracts';
import {
  DEFAULT_USER_PREFERENCES,
  type Language,
  type OperationProgress,
} from '../shared/lifecycle';
import {parseIpcError, type LauncherError, type RecoveryActionId} from '../shared/errors';
import {t} from '../shared/i18n';
import './style.css';
import {LAUNCHER_BACKGROUNDS, pickRandomBackgroundIndex} from './backgrounds';
import {MotionRuntimeProvider, useMotionRuntime} from './motion/MotionRuntimeContext';
import {PAGE_TRANSITION, PAGE_VARIANTS, PAGE_VARIANTS_REDUCED} from './motion/tokens';
import {AmbientStage} from './components/AmbientStage';
import {StartupIntro} from './components/StartupIntro';
import {TopBar, TABS, type TabId} from './components/TopBar';
import {DashboardView} from './views/DashboardView';
import {InstallationView} from './views/InstallationView';
import {UpdatesView} from './views/UpdatesView';
import {DiagnosticsView} from './views/DiagnosticsView';
import {SettingsView} from './views/SettingsView';
import {PlayDock} from './PlayDock';
import {SteamQrModal} from './SteamQr';
import {FocusTrap} from './components/FocusTrap';
import {SupportPreviewModal, type SupportPreviewData} from './components/SupportPreviewModal';
import {ActionableErrorCard, ToastStack, type ToastItem} from './Notifications';

declare global {
  interface Window {
    launcher: LauncherApi;
  }
}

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

function LauncherShell({
  data,
  setData,
  mergeDashboard,
}: {
  data: Dashboard | null;
  setData: React.Dispatch<React.SetStateAction<Dashboard | null>>;
  mergeDashboard: (next: Dashboard) => void;
}) {
  const [tab, setTab] = useState<TabId>('Dashboard');
  const [busy, setBusy] = useState(false);
  const [bootSettled, setBootSettled] = useState(false);
  const [activeError, setActiveError] = useState<{tab: TabId; error: LauncherError} | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [offlineConfirmOpen, setOfflineConfirmOpen] = useState(false);
  const [supportPreview, setSupportPreview] = useState<SupportPreviewData | null>(null);
  const [explicitUpdateAction, setExplicitUpdateAction] = useState(false);
  const [updateErrorDismissed, setUpdateErrorDismissed] = useState(false);
  const [bgIndex, setBgIndex] = useState<number>(() => pickRandomBackgroundIndex());

  const {reducedMotion, lowPerformance, ambientPaused} = useMotionRuntime();
  const lang: Language = data?.settings.language ?? DEFAULT_USER_PREFERENCES.language;

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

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

  const act = useCallback(
    async (fn: () => Promise<Dashboard>, targetTab: TabId = tab) => {
      setBusy(true);
      setActiveError(prev => (prev?.error.severity === 'security' ? prev : null));
      try {
        const next = await fn();
        mergeDashboard(next);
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
          /* preserve displayed error */
        }
      } finally {
        setBusy(false);
      }
    },
    [mergeDashboard, tab]
  );

  // Fast initial Dashboard hydration via status() before background scan() so splash never waits on disk I/O
  useEffect(() => {
    let active = true;
    void window.launcher
      .status()
      .then(initial => {
        if (!active) return;
        mergeDashboard(initial);
        setBootSettled(true);
      })
      .catch(() => {
        if (active) setBootSettled(true);
      })
      .finally(() => {
        if (active) void act(() => window.launcher.scan(), 'Dashboard');
      });
    return () => {
      active = false;
    };
  }, []);

  // Auto-clear resolved domain errors
  useEffect(() => {
    if (!activeError) return;
    if (activeError.error.code === 'FV-DIR-001' && data?.settings.directory) {
      setActiveError(null);
    } else if (activeError.error.code === 'FV-LAUNCH-001' && data?.gameLifecycle?.phase === 'IDLE') {
      setActiveError(null);
    }
  }, [activeError, data?.settings.directory, data?.gameLifecycle?.phase]);

  const switchTab = useCallback((nextTab: TabId) => {
    setTab(nextTab);
    setActiveError(prev => (prev?.error.severity === 'security' ? prev : null));
  }, []);

  // Non-conflicting keyboard shortcuts: Ctrl+1..5 for tabs (modal Escape is owned by FocusTrap)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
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
  }, [switchTab]);

  const bg = LAUNCHER_BACKGROUNDS[bgIndex] ?? LAUNCHER_BACKGROUNDS[0]!;
  const scan = data?.scan;
  const runtimeState = data?.runtimePreparation;
  const graphicsState = data?.graphicsPack;
  const downloadsState = data?.productionDownloads;
  const updateState = data?.launcherUpdate;
  const serverStatus = data?.serverStatus;
  const gameLifecycle = data?.gameLifecycle;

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
    setData(prev => (prev ? {...prev, settings: {...prev.settings, ...patch}} : prev));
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
      void window.launcher.updateSettings({wallpaperId: chosen.id}).then(mergeDashboard).catch(() => {});
    }
  };

  const handlePlayRequest = () => {
    if (serverStatus && (serverStatus.state === 'offline' || serverStatus.state === 'maintenance')) {
      setOfflineConfirmOpen(true);
      return;
    }
    void act(() => window.launcher.play(), 'Dashboard');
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
    const res = await window.launcher.previewSupportBundle();
    if (res.ok) {
      setSupportPreview({json: res.json, bytes: res.bytes, redactionPolicy: res.redactionPolicy});
    }
  };

  const handleConfirmSaveSupportBundle = async () => {
    const res = await window.launcher.exportSupportBundle();
    if (res.ok) {
      setSupportPreview(null);
      pushToast('success', t(lang, 'diag.exported'), 'export-bundle');
    }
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

  const runtimeActive = ACTIVE_RUNTIME_PHASES.has(runtimeState?.phase ?? '');
  const graphicsActive = ['checking', 'downloading', 'paused', 'extracting'].includes(graphicsState?.phase ?? '');
  const downloadsActive = Boolean(downloadsState && !['idle', 'complete', 'error', 'cancelled'].includes(downloadsState.phase));
  const updateNavBadge =
    updateState?.state === 'available' ||
    updateState?.state === 'downloading' ||
    updateState?.state === 'downloaded';
  const updateBannerVisible =
    updateNavBadge || (updateState?.state === 'error' && explicitUpdateAction && !updateErrorDismissed);

  let synthesizedProgress: OperationProgress | null = data?.operationProgress ?? null;
  if (!synthesizedProgress) {
    if (graphicsActive && graphicsState) {
      const measurable = graphicsState.totalBytes > 0 && graphicsState.bytes > 0;
      const speedBps = Math.max(0, Math.round((graphicsState.speedMBps ?? 0) * 1024 * 1024));
      const etaSeconds =
        measurable && speedBps > 0 && graphicsState.totalBytes > graphicsState.bytes
          ? Math.ceil((graphicsState.totalBytes - graphicsState.bytes) / speedBps)
          : null;
      synthesizedProgress = {
        operationId: 'graphics-pack',
        kind: 'graphics',
        phase: graphicsState.phase,
        bytesTransferred: graphicsState.bytes,
        totalBytes: graphicsState.totalBytes,
        speedBps,
        etaSeconds,
        measurable,
        pausable: graphicsState.pausable ?? (graphicsState.phase === 'downloading' || graphicsState.phase === 'paused'),
        cancellable: graphicsState.cancellable ?? true,
        paused: graphicsState.phase === 'paused',
        message: graphicsState.message,
      };
    } else if (downloadsActive && downloadsState) {
      const measurable = downloadsState.totalBytes > 0;
      const speedBps = downloadsState.bytesPerSecond ?? 0;
      const etaSeconds =
        measurable && speedBps > 0 && downloadsState.totalBytes > downloadsState.bytes
          ? Math.ceil((downloadsState.totalBytes - downloadsState.bytes) / speedBps)
          : null;
      synthesizedProgress = {
        operationId: 'server-pack',
        kind: 'pack',
        phase: downloadsState.phase,
        bytesTransferred: downloadsState.bytes,
        totalBytes: downloadsState.totalBytes,
        speedBps,
        etaSeconds,
        measurable,
        pausable: downloadsState.pausable ?? (downloadsState.phase === 'downloading' || downloadsState.phase === 'paused'),
        cancellable: downloadsState.cancellable ?? downloadsState.phase !== 'installing',
        paused: downloadsState.phase === 'paused',
        message: downloadsState.message,
      };
    } else if (runtimeActive && runtimeState) {
      const measurable = Boolean(runtimeState.progress && runtimeState.progress.total > 0);
      const isAtomicCommit = runtimeState.phase === 'applying' || runtimeState.phase === 'restoring';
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
        cancellable: !isAtomicCommit,
        paused: false,
        message: runtimeState.message,
      };
    }
  }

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

  const pageVariants = reducedMotion || lowPerformance ? PAGE_VARIANTS_REDUCED : PAGE_VARIANTS;

  return (
    <div
      className={`launcher-frame ${reducedMotion ? 'reduced-motion' : ''} ${lowPerformance ? 'low-performance' : ''} ${ambientPaused ? 'resource-saver-paused' : ''}`}
      data-low-performance={lowPerformance ? 'true' : 'false'}
      data-reduced-motion={reducedMotion ? 'true' : 'false'}
      data-motion-paused={ambientPaused ? 'true' : 'false'}
    >
      {/* Layered Cinematic Nordic Environment (Wallpaper + OGL Aurora + Dual Mist + Vignette) */}
      <AmbientStage bg={bg} dimmed={tab !== 'Dashboard'} />

      {/* Single continuous cold-launch splash coordinator (no duplicate animation) */}
      <StartupIntro lang={lang} readyToDecide={data !== null || bootSettled} />

      {/* Frameless Nordic Top Navigation Bar with Motion layoutId Indicator */}
      <TopBar
        tab={tab}
        lang={lang}
        serverStatus={serverStatus}
        updateNavBadge={updateNavBadge}
        wallpaperTitle={bg.title}
        windowMaximized={Boolean(data?.windowMaximized)}
        onSelectTab={switchTab}
        onRefreshServer={refreshServer}
        onCycleWallpaper={handleCycleWallpaper}
        onMinimize={() => void window.launcher.minimizeWindow().catch(() => {})}
        onMaximize={() => void window.launcher.maximizeWindow().then(mergeDashboard).catch(() => {})}
        onClose={() => void window.launcher.closeWindow().catch(() => {})}
      />

      {/* Steam QR Modal Overlay using crisp SVG <SteamQrSvg> */}
      {runtimeState?.authQr && <SteamQrModal authQr={runtimeState.authQr} lang={lang} onCancel={cancelActive} />}

      {/* Redacted Support Bundle Preview Modal */}
      {supportPreview && (
        <SupportPreviewModal
          lang={lang}
          preview={supportPreview}
          onSave={() => void handleConfirmSaveSupportBundle()}
          onCopyJson={() => {
            void navigator.clipboard?.writeText(supportPreview.json).catch(() => {});
            pushToast('success', t(lang, 'diag.copied'), 'copy-support-json');
          }}
          onClose={() => setSupportPreview(null)}
        />
      )}

      {/* Realm Offline/Maintenance Play Confirmation Modal */}
      {offlineConfirmOpen && (
        <div
          className="confirm-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={t(lang, 'play.offlineConfirmTitle')}
          data-testid="offline-confirm-modal"
          onClick={event => {
            if (event.target === event.currentTarget) setOfflineConfirmOpen(false);
          }}
        >
          <FocusTrap active onEscape={() => setOfflineConfirmOpen(false)}>
            <div className="confirm-modal">
              <h3>{t(lang, 'play.offlineConfirmTitle')}</h3>
              <p className="muted fv-modal-body">
                {t(lang, 'play.offlineConfirmBody', {state: serverStatus?.state?.toUpperCase() ?? 'OFFLINE'})}
              </p>
              <div className="actions fv-modal-actions">
                <button
                  type="button"
                  className="secondary"
                  data-testid="offline-confirm-cancel"
                  onClick={() => setOfflineConfirmOpen(false)}
                >
                  {t(lang, 'play.closeConfirmNo')}
                </button>
                <button
                  type="button"
                  className="primary"
                  data-testid="offline-confirm-proceed"
                  onClick={() => {
                    setOfflineConfirmOpen(false);
                    void act(() => window.launcher.play(), 'Dashboard');
                  }}
                >
                  {t(lang, 'play.offlineConfirmProceed')}
                </button>
              </div>
            </div>
          </FocusTrap>
        </div>
      )}

      {/* Smooth Animated View Container */}
      <div className="fv-view-host">
        <AnimatePresence mode="wait">
          {tab === 'Dashboard' && (
            <m.div
              key="Dashboard"
              className="fv-view-panel fv-view-dashboard"
              variants={pageVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              transition={PAGE_TRANSITION}
            >
              <DashboardView
                data={data}
                lang={lang}
                busy={busy}
                updateBannerVisible={updateBannerVisible}
                contextualError={renderContextualError('Dashboard')}
                onRefreshScan={() => void refresh()}
                onRefreshServer={refreshServer}
                onSwitchToUpdates={() => switchTab('Updates')}
                onSwitchToInstallation={() => switchTab('Installation')}
                onSelectLibrary={dir => void act(() => window.launcher.selectDiscoveredLibrary(dir), 'Dashboard')}
                onBrowseManual={() => void act(() => window.launcher.chooseDirectory(), 'Dashboard')}
                onDownloadUpdate={() => {
                  setExplicitUpdateAction(true);
                  setUpdateErrorDismissed(false);
                  void act(() => window.launcher.downloadUpdate(), 'Dashboard');
                }}
                onInstallUpdate={() => {
                  setExplicitUpdateAction(true);
                  setUpdateErrorDismissed(false);
                  void act(() => window.launcher.installUpdate(), 'Dashboard');
                }}
                onRetryUpdate={() => {
                  setExplicitUpdateAction(true);
                  setUpdateErrorDismissed(false);
                  void act(() => window.launcher.checkUpdate(), 'Dashboard');
                }}
                onDismissUpdateError={() => setUpdateErrorDismissed(true)}
                onStartPreDownload={() => void act(() => window.launcher.startPreDownload(), 'Dashboard')}
                onApplyPreDownload={() => void act(() => window.launcher.applyPreDownload(), 'Dashboard')}
                onOpenCommunityLink={url => void window.launcher.openCommunityLink(url).catch(() => {})}
              />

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
                onRequestClose={handleRequestCloseGame}
                onPause={() => {
                  void window.launcher.pauseDownload().then(mergeDashboard).catch(() => {});
                }}
                onResume={() => {
                  void window.launcher.resumeDownload().then(mergeDashboard).catch(() => {});
                }}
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
            </m.div>
          )}

          {tab === 'Installation' && (
            <m.div
              key="Installation"
              className="fv-view-panel"
              variants={pageVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              transition={PAGE_TRANSITION}
            >
              <InstallationView
                data={data}
                lang={lang}
                busy={busy}
                contextualError={renderContextualError('Installation')}
                onChooseDirectory={() => void act(() => window.launcher.chooseDirectory())}
                onRescan={() => void refresh()}
                onOpenGameFolder={() => void window.launcher.openGameFolder()}
                onInspectRuntime={() => void act(() => window.launcher.inspectRuntime())}
                onVerifyRuntime={() => void act(() => window.launcher.verifyRuntime())}
                onPrepareRuntime={() => void act(() => window.launcher.prepareRuntime())}
                onCancelRuntime={cancelActive}
                onInspectStorage={() => void act(() => window.launcher.inspectStorage())}
                onCleanStorage={categories => void act(() => window.launcher.cleanStorage(categories))}
                onBackup={() => void act(() => window.launcher.backup())}
              />
            </m.div>
          )}

          {tab === 'Updates' && (
            <m.div
              key="Updates"
              className="fv-view-panel"
              variants={pageVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              transition={PAGE_TRANSITION}
            >
              <UpdatesView
                data={data}
                lang={lang}
                busy={busy}
                contextualError={renderContextualError('Updates')}
                onCheckUpdate={() => void act(() => window.launcher.checkUpdate())}
                onDownloadUpdate={() => void act(() => window.launcher.downloadUpdate())}
                onInstallUpdate={() => void act(() => window.launcher.installUpdate())}
                onDeferUpdate={() => void act(() => window.launcher.deferUpdate())}
                onSetChannel={channel => void act(() => window.launcher.setChannel(channel))}
                onDownloadServerFiles={() => void act(() => window.launcher.downloadServerFiles())}
                onCancelServerFiles={() => void act(() => window.launcher.cancelServerFiles())}
                onOpenSkyUISource={() => void act(() => window.launcher.openSkyUISource())}
                onInspectSkyUI={() => void act(() => window.launcher.inspectSkyUI())}
                onDownloadGraphicsPack={() => void act(() => window.launcher.downloadGraphicsPack())}
                onCancelGraphicsPack={() => void act(() => window.launcher.cancelGraphicsPack())}
                onOpenCommunityLink={url => void window.launcher.openCommunityLink(url).catch(() => {})}
                onInspectManagement={() => void act(() => window.launcher.inspectManagement())}
                onPrepareManagement={intent => void act(() => window.launcher.prepareManagement(intent))}
                onApplyManagement={hash => void act(() => window.launcher.applyManagement(hash))}
                onCancelManagement={() => void act(() => window.launcher.cancelManagement())}
                onRollbackManagement={() => void act(() => window.launcher.rollbackManagement())}
                onRecoverManagement={() => void act(() => window.launcher.recoverManagement())}
                onRunManagementFixture={() => void act(() => window.launcher.runManagementFixture())}
                onScanModpack={() => void act(() => window.launcher.scanModpack())}
                onCancelModpackScan={() => {
                  void window.launcher.cancelModpackScan().catch(e => setActiveError({tab: 'Updates', error: parseIpcError(e)}));
                }}
                onRunLevelBSandbox={() => void act(() => window.launcher.runLevelBSandbox())}
                onCheckDistribution={() => void act(() => window.launcher.checkDistribution())}
                onRunDistributionSandbox={() => void act(() => window.launcher.runDistributionSandbox())}
                onCancelDistribution={() => {
                  void window.launcher.cancelDistribution().catch(e => setActiveError({tab: 'Updates', error: parseIpcError(e)}));
                }}
                onRollbackDistribution={() => void act(() => window.launcher.rollbackDistribution())}
                onRecoverDistribution={() => void act(() => window.launcher.recoverDistribution())}
                onRunInstallerSandbox={() => void act(() => window.launcher.runInstallerSandbox())}
                onCancelInstallerSandbox={() => {
                  void window.launcher.cancelInstallerSandbox().catch(e => setActiveError({tab: 'Updates', error: parseIpcError(e)}));
                }}
              />
            </m.div>
          )}

          {tab === 'Diagnostics' && (
            <m.div
              key="Diagnostics"
              className="fv-view-panel"
              variants={pageVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              transition={PAGE_TRANSITION}
            >
              <DiagnosticsView
                data={data}
                lang={lang}
                contextualError={renderContextualError('Diagnostics')}
                onCopySummary={() => void handleCopySummary()}
                onExportBundle={() => void handleExportBundle()}
                onOpenGameFolder={() => void window.launcher.openGameFolder()}
                onOpenLogsFolder={() => void window.launcher.openLogsFolder()}
              />
            </m.div>
          )}

          {tab === 'Settings' && (
            <m.div
              key="Settings"
              className="fv-view-panel"
              variants={pageVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              transition={PAGE_TRANSITION}
            >
              <SettingsView
                data={data}
                lang={lang}
                busy={busy}
                contextualError={renderContextualError('Settings')}
                onPatch={patchSettings}
              />
            </m.div>
          )}
        </AnimatePresence>
      </div>

      {/* Auto-expiring Toast Stack */}
      <ToastStack toasts={toasts} lang={lang} onDismiss={id => setToasts(prev => prev.filter(item => item.id !== id))} />
    </div>
  );
}

function App() {
  const [data, setData] = useState<Dashboard | null>(null);
  const [windowPaused, setWindowPaused] = useState(false);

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
    if (typeof next.windowPaused === 'boolean') {
      setWindowPaused(next.windowPaused);
    }
  }, []);

  // IPC subscriptions owned at root so MotionRuntimeProvider receives real-time game & visibility state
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
  useEffect(
    () =>
      window.launcher.onWindowVisibility(vis => {
        setWindowPaused(Boolean(vis?.paused || vis?.hidden || vis?.minimized));
      }),
    []
  );
  useEffect(() => window.launcher.onOperationProgress(operationProgress => setData(prev => (prev ? {...prev, operationProgress} : prev))), []);
  useEffect(() => window.launcher.onPreDownload(preDownload => setData(prev => (prev ? {...prev, preDownload} : prev))), []);

  return (
    <MotionRuntimeProvider
      reducedMotionPref={Boolean(data?.settings.reducedMotion)}
      lowPerformanceMode={Boolean(data?.settings.lowPerformanceMode)}
      startupAnimationPref={data?.settings.startupAnimation ?? DEFAULT_USER_PREFERENCES.startupAnimation}
      windowPaused={windowPaused}
      gamePhase={data?.gameLifecycle?.phase}
      smokeMode={Boolean(data?.smokeMode)}
    >
      <LauncherShell data={data} setData={setData} mergeDashboard={mergeDashboard} />
    </MotionRuntimeProvider>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
