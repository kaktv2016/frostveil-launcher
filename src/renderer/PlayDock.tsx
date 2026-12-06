import React, {useEffect, useId, useRef, useState} from 'react';
import {AnimatePresence, m} from 'motion/react';
import {AlertTriangle, ArrowUpRight, CornerUpRight, FolderOpen, Pause, Play, Power, X} from 'lucide-react';
import type {LauncherUpdate} from '../shared/contracts';
import {
  initialGameLifecycle,
  type GameLifecyclePhase,
  type GameLifecycleSnapshot,
  type Language,
  type OperationProgress,
} from '../shared/lifecycle';
import {t} from '../shared/i18n';
import {NORDIC_EASE, PRESS_SPRING} from './motion/tokens';
import {useMotionRuntime} from './motion/MotionRuntimeContext';
import {FocusTrap} from './components/FocusTrap';

export interface PlayDockProps {
  lang: Language;
  lifecycle?: GameLifecycleSnapshot | null;
  operationProgress?: OperationProgress | null;
  launcherUpdate?: LauncherUpdate | null;
  version?: string;
  hasDirectory: boolean;
  scanReady: boolean;
  busy: boolean;
  wallpaperTitle?: string;
  canCancel?: boolean;
  onPlay: () => void | Promise<void>;
  onSelectFolder?: () => void | Promise<void>;
  onReturnToGame?: () => void | Promise<{ok: boolean; message: string} | void>;
  onRequestClose?: () => void | Promise<{ok: boolean; message: string} | void>;
  onPause?: () => void | Promise<void>;
  onResume?: () => void | Promise<void>;
  onCancel?: () => void | Promise<void>;
  onVerifyFull?: () => void | Promise<void>;
  onOpenCrashLogs?: () => void | Promise<void>;
  onExportSupportBundle?: () => void | Promise<void>;
  onDismissCrash?: () => void | Promise<void>;
}

const BLOCKING_LIFECYCLE_PHASES: ReadonlySet<GameLifecyclePhase> = new Set([
  'LAUNCHING',
  'RUNNING_MANAGED',
  'RUNNING_EXTERNAL',
  'EXITING',
  'UNKNOWN',
]);

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const decimals = idx === 0 ? 0 : value >= 100 ? 0 : 1;
  return `${value.toFixed(decimals)} ${units[idx]}`;
}

export function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  return `${formatBytes(bps)}/s`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.ceil(seconds);
  if (total < 60) return `${total}s`;
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

export interface PlayDockViewModel {
  ctaLabel: string;
  ctaMode: 'play' | 'select-folder' | 'close-game';
  ctaVariant: 'primary' | 'danger';
  ctaDisabled: boolean;
  statusText: string;
  footnoteLeft: string;
  progressPercent: number | null;
  progressIndeterminate: boolean;
  progressValue: number;
  progressMax: number;
  metricsText: string | null;
  showReturnToGame: boolean;
  showRequestClose: boolean;
  showPause: boolean;
  showResume: boolean;
  showCancel: boolean;
  showCrashCard: boolean;
}

export function derivePlayDockViewModel(params: {
  lang: Language;
  lifecycle: GameLifecycleSnapshot;
  operationProgress?: OperationProgress | null;
  launcherUpdate?: LauncherUpdate | null;
  hasDirectory: boolean;
  scanReady: boolean;
  busy: boolean;
  canCancel?: boolean;
  hasSelectFolderHandler: boolean;
}): PlayDockViewModel {
  const {
    lang,
    lifecycle,
    operationProgress,
    launcherUpdate,
    hasDirectory,
    scanReady,
    busy,
    canCancel,
    hasSelectFolderHandler,
  } = params;

  const updaterBlocking =
    launcherUpdate?.state === 'downloading' || launcherUpdate?.state === 'installing';
  const lifecycleBlocking = BLOCKING_LIFECYCLE_PHASES.has(lifecycle.phase) || !lifecycle.canPlay;
  const isRunning = lifecycle.phase === 'RUNNING_MANAGED' || lifecycle.phase === 'RUNNING_EXTERNAL';
  const hasActiveOp = Boolean(operationProgress);

  let ctaLabel: string;
  let ctaMode: 'play' | 'select-folder' | 'close-game' = 'play';
  let ctaVariant: 'primary' | 'danger' = 'primary';
  let ctaDisabled: boolean;

  if (updaterBlocking) {
    ctaLabel = t(lang, 'play.updating');
    ctaDisabled = true;
  } else if (lifecycle.phase === 'LAUNCHING') {
    ctaLabel = t(lang, 'play.launching');
    ctaDisabled = true;
  } else if (lifecycle.phase === 'RUNNING_MANAGED') {
    if (lifecycle.managed && lifecycle.canRequestClose) {
      ctaLabel = t(lang, 'play.closeGame');
      ctaMode = 'close-game';
      ctaVariant = 'danger';
      ctaDisabled = false;
    } else {
      ctaLabel = t(lang, 'play.runningManaged');
      ctaDisabled = true;
    }
  } else if (lifecycle.phase === 'RUNNING_EXTERNAL') {
    ctaLabel = t(lang, 'play.runningExternal');
    ctaDisabled = true;
  } else if (lifecycle.phase === 'EXITING') {
    ctaLabel = t(lang, 'play.exiting');
    ctaDisabled = true;
  } else if (lifecycle.phase === 'UNKNOWN') {
    ctaLabel = t(lang, 'play.unknown');
    ctaDisabled = true;
  } else if (busy || hasActiveOp) {
    ctaLabel = t(lang, 'play.working');
    ctaDisabled = true;
  } else if (!hasDirectory) {
    ctaLabel = t(lang, 'play.selectFolder');
    ctaMode = 'select-folder';
    ctaDisabled = !hasSelectFolderHandler;
  } else {
    ctaLabel = t(lang, 'play.ready');
    ctaDisabled = lifecycleBlocking;
  }

  let statusText: string;
  if (operationProgress) {
    statusText = operationProgress.messageKey
      ? t(lang, operationProgress.messageKey)
      : operationProgress.message;
  } else if (lifecycle.phase === 'LAUNCHING') {
    statusText = t(lang, 'dock.launchingStatus');
  } else if (lifecycle.phase === 'RUNNING_MANAGED') {
    statusText = t(lang, 'dock.runningManagedStatus');
  } else if (lifecycle.phase === 'RUNNING_EXTERNAL') {
    statusText = t(lang, 'dock.runningExternalStatus');
  } else if (lifecycle.phase === 'UNKNOWN') {
    statusText = t(lang, 'dock.unknownStatus');
  } else if (scanReady) {
    statusText = t(lang, 'dock.readyStatus');
  } else {
    statusText = t(lang, 'dock.autoPrepareStatus');
  }

  let footnoteLeft: string;
  if (isRunning) {
    footnoteLeft = t(lang, 'dock.footnoteRunning');
  } else if (busy || hasActiveOp || lifecycle.phase === 'LAUNCHING' || lifecycle.phase === 'EXITING') {
    footnoteLeft = t(lang, 'dock.footnoteWorking');
  } else if (scanReady) {
    footnoteLeft = t(lang, 'dock.footnoteReady');
  } else {
    footnoteLeft = t(lang, 'dock.footnoteAuto');
  }

  let progressPercent: number | null = scanReady ? 100 : 0;
  let progressIndeterminate = false;
  let progressValue = scanReady ? 100 : 0;
  let progressMax = 100;
  let metricsText: string | null = null;

  if (operationProgress) {
    if (operationProgress.measurable && operationProgress.totalBytes > 0) {
      progressMax = operationProgress.totalBytes;
      progressValue = Math.min(operationProgress.bytesTransferred, operationProgress.totalBytes);
      progressPercent = Math.min(
        100,
        Math.max(0, Math.round((progressValue / operationProgress.totalBytes) * 100)),
      );
      progressIndeterminate = false;

      const parts: string[] = [
        `${formatBytes(operationProgress.bytesTransferred)} / ${formatBytes(operationProgress.totalBytes)}`,
      ];
      if (!operationProgress.paused && operationProgress.speedBps > 0) {
        parts.push(formatSpeed(operationProgress.speedBps));
      }
      if (!operationProgress.paused && operationProgress.etaSeconds !== null) {
        const eta = formatEta(operationProgress.etaSeconds);
        if (eta) parts.push(`ETA ${eta}`);
      }
      metricsText = parts.join(' · ');
    } else {
      // Never render a fake percentage or fake ETA when progress is not measurable
      progressIndeterminate = !operationProgress.paused;
      progressPercent = null;
      progressValue = 0;
      progressMax = 100;
      if (operationProgress.bytesTransferred > 0) {
        const parts: string[] = [formatBytes(operationProgress.bytesTransferred)];
        if (!operationProgress.paused && operationProgress.speedBps > 0) {
          parts.push(formatSpeed(operationProgress.speedBps));
        }
        metricsText = parts.join(' · ');
      }
    }
  } else if (busy || lifecycle.phase === 'LAUNCHING' || lifecycle.phase === 'EXITING') {
    progressIndeterminate = true;
    progressPercent = null;
    progressValue = 0;
    progressMax = 100;
  } else if (isRunning) {
    progressIndeterminate = false;
    progressPercent = 100;
    progressValue = 100;
    progressMax = 100;
  }

  return {
    ctaLabel,
    ctaMode,
    ctaVariant,
    ctaDisabled,
    statusText,
    footnoteLeft,
    progressPercent,
    progressIndeterminate,
    progressValue,
    progressMax,
    metricsText,
    showReturnToGame: lifecycle.canReturnToGame,
    showRequestClose: lifecycle.canRequestClose && lifecycle.managed && lifecycle.phase === 'RUNNING_MANAGED',
    showPause: Boolean(operationProgress?.pausable && !operationProgress.paused),
    showResume: Boolean(operationProgress?.pausable && operationProgress.paused),
    showCancel: Boolean((canCancel ?? (busy || hasActiveOp)) && operationProgress?.cancellable !== false),
    showCrashCard: lifecycle.phase === 'CRASH_SUSPECTED',
  };
}

function getSafeLogFileName(logPath?: string): string | null {
  if (!logPath) return null;
  const parts = logPath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? null;
}

export function PlayDock({
  lang,
  lifecycle: rawLifecycle,
  operationProgress,
  launcherUpdate,
  version,
  hasDirectory,
  scanReady,
  busy,
  wallpaperTitle,
  canCancel,
  onPlay,
  onSelectFolder,
  onReturnToGame,
  onRequestClose,
  onPause,
  onResume,
  onCancel,
  onVerifyFull,
  onOpenCrashLogs,
  onExportSupportBundle,
  onDismissCrash,
}: PlayDockProps) {
  const lifecycle = rawLifecycle ?? initialGameLifecycle();
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<{ok: boolean; message: string} | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const modalTitleId = useId();
  const modalDescId = useId();

  const vm = derivePlayDockViewModel({
    lang,
    lifecycle,
    operationProgress,
    launcherUpdate,
    hasDirectory,
    scanReady,
    busy,
    canCancel,
    hasSelectFolderHandler: Boolean(onSelectFolder),
  });

  // Close confirmation dialog automatically if game stops being closable
  useEffect(() => {
    if (!vm.showRequestClose && confirmCloseOpen) {
      setConfirmCloseOpen(false);
    }
  }, [vm.showRequestClose, confirmCloseOpen]);

  // Clear stale action feedback on lifecycle phase transitions
  useEffect(() => {
    setActionFeedback(null);
  }, [lifecycle.phase, lifecycle.revision]);

  // Accessible Escape-to-cancel & initial focus for the graceful close confirmation modal
  useEffect(() => {
    if (!confirmCloseOpen) return;
    cancelBtnRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setConfirmCloseOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [confirmCloseOpen]);

  const handlePrimaryClick = () => {
    if (vm.ctaDisabled || actionBusy) return;
    if (vm.ctaMode === 'close-game') {
      if (onRequestClose) setConfirmCloseOpen(true);
      return;
    }
    if (vm.ctaMode === 'select-folder') {
      void onSelectFolder?.();
      return;
    }
    void onPlay();
  };

  const handleReturnToGame = async () => {
    if (!onReturnToGame || actionBusy) return;
    setActionBusy(true);
    setActionFeedback(null);
    try {
      const res = await onReturnToGame();
      if (res && typeof res.ok === 'boolean' && !res.ok) {
        setActionFeedback({ok: false, message: res.message});
      }
    } catch (err) {
      setActionFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Unable to focus game window',
      });
    } finally {
      setActionBusy(false);
    }
  };

  const handleConfirmGracefulClose = async () => {
    setConfirmCloseOpen(false);
    if (!onRequestClose || actionBusy) return;
    setActionBusy(true);
    setActionFeedback(null);
    try {
      const res = await onRequestClose();
      if (res && typeof res.ok === 'boolean') {
        setActionFeedback({ok: res.ok, message: res.message});
      }
    } catch (err) {
      setActionFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Unable to send close request',
      });
    } finally {
      setActionBusy(false);
    }
  };

  const crashLogName = getSafeLogFileName(lifecycle.crashEvidence?.logPath);
  const {ambientPaused, lowPerformance, reducedMotion} = useMotionRuntime();
  const showSheen =
    vm.ctaMode === 'play' && !vm.ctaDisabled && !ambientPaused && !lowPerformance && !reducedMotion;

  return (
    <>
      <AnimatePresence>
        {vm.showCrashCard && (
          <m.section
            className="fv-crash-card"
            role="alert"
            aria-live="assertive"
            initial={{opacity: 0, y: 10}}
            animate={{opacity: 1, y: 0}}
            exit={{opacity: 0, y: 8}}
            transition={{duration: 0.2, ease: NORDIC_EASE}}
          >
            <div className="section-title">
              <h3 className="fv-crash-title">
                <AlertTriangle size={16} strokeWidth={1.8} aria-hidden="true" />
                {t(lang, 'crash.title')}
              </h3>
              {onDismissCrash && (
                <button
                  type="button"
                  className="ghost-link"
                  onClick={() => {
                    void onDismissCrash();
                  }}
                >
                  {t(lang, 'crash.dismiss')}
                </button>
              )}
            </div>
            <p className="fv-crash-body">{t(lang, 'crash.body')}</p>
            {lifecycle.crashEvidence && (
              <div className="chip-row">
                {typeof lifecycle.crashEvidence.elapsedMs === 'number' && (
                  <span className="chip">
                    {(lifecycle.crashEvidence.elapsedMs / 1000).toFixed(1)}s
                  </span>
                )}
                {typeof lifecycle.crashEvidence.exitCode === 'number' && (
                  <span className="chip">
                    exit 0x{(lifecycle.crashEvidence.exitCode >>> 0).toString(16)}
                  </span>
                )}
                {crashLogName && <span className="chip">{crashLogName}</span>}
              </div>
            )}
            <div className="actions">
              {onVerifyFull && (
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={() => {
                    void onVerifyFull();
                  }}
                >
                  {t(lang, 'crash.verifyFull')}
                </button>
              )}
              {onOpenCrashLogs && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    void onOpenCrashLogs();
                  }}
                >
                  {t(lang, 'crash.openLogs')}
                </button>
              )}
              {onExportSupportBundle && (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    void onExportSupportBundle();
                  }}
                >
                  {t(lang, 'crash.exportBundle')}
                </button>
              )}
            </div>
          </m.section>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {confirmCloseOpen && (
          <m.div
            className="qr-overlay"
            role="dialog"
            aria-modal="true"
            aria-labelledby={modalTitleId}
            aria-describedby={modalDescId}
            data-testid="close-confirm-modal"
            initial={{opacity: 0}}
            animate={{opacity: 1}}
            exit={{opacity: 0}}
            transition={{duration: 0.16}}
            onClick={event => {
              if (event.target === event.currentTarget) {
                setConfirmCloseOpen(false);
              }
            }}
          >
            <FocusTrap active onEscape={() => setConfirmCloseOpen(false)} initialFocusRef={cancelBtnRef}>
              <m.div
                className="qr-modal fv-modal-left"
                initial={{opacity: 0, scale: 0.96, y: 8}}
                animate={{opacity: 1, scale: 1, y: 0}}
                exit={{opacity: 0, scale: 0.97, y: 6}}
                transition={{duration: 0.2, ease: NORDIC_EASE}}
              >
                <h3 id={modalTitleId} className="fv-modal-title">
                  {t(lang, 'play.closeConfirmTitle')}
                </h3>
                <p id={modalDescId} className="muted fv-modal-body">
                  {t(lang, 'play.closeConfirmBody')}
                </p>
                <div className="actions fv-modal-actions">
                  <button
                    ref={cancelBtnRef}
                    type="button"
                    className="secondary"
                    data-testid="close-confirm-cancel"
                    onClick={() => setConfirmCloseOpen(false)}
                  >
                    {t(lang, 'play.closeConfirmNo')}
                  </button>
                  <button
                    type="button"
                    className="primary danger"
                    data-testid="close-confirm-yes"
                    onClick={() => {
                      void handleConfirmGracefulClose();
                    }}
                  >
                    {t(lang, 'play.closeConfirmYes')}
                  </button>
                </div>
              </m.div>
            </FocusTrap>
          </m.div>
        )}
      </AnimatePresence>

      <section className="launch-dock" aria-label="Game launch controls">
        <div className="dock-progress-wrap">
          <div className="dock-status-row">
            <p className="dock-status-text" role="status">
              {vm.statusText}
            </p>
            <div className="dock-status-meta">
              {vm.metricsText && <span className="fv-tabular">{vm.metricsText}</span>}
              {vm.progressPercent !== null && <span className="fv-tabular">{vm.progressPercent}%</span>}
              {vm.showPause && onPause && (
                <button
                  type="button"
                  className="ghost-link"
                  data-testid="dock-pause-btn"
                  onClick={() => {
                    void onPause();
                  }}
                >
                  <Pause size={11} strokeWidth={1.8} aria-hidden="true" />
                  {t(lang, 'dock.pause')}
                </button>
              )}
              {vm.showResume && onResume && (
                <button
                  type="button"
                  className="ghost-link"
                  data-testid="dock-resume-btn"
                  onClick={() => {
                    void onResume();
                  }}
                >
                  <Play size={11} strokeWidth={1.8} aria-hidden="true" />
                  {t(lang, 'dock.resume')}
                </button>
              )}
              {vm.showCancel && onCancel && (
                <button
                  type="button"
                  className="ghost-link"
                  data-testid="dock-cancel-btn"
                  onClick={() => {
                    void onCancel();
                  }}
                >
                  <X size={11} strokeWidth={1.8} aria-hidden="true" />
                  {t(lang, 'dock.cancel')}
                </button>
              )}
            </div>
          </div>

          <div className="progress-track">
            <div
              className={`progress-fill ${vm.progressIndeterminate ? 'indeterminate' : ''}`}
              style={vm.progressIndeterminate ? undefined : {width: `${vm.progressPercent ?? 0}%`}}
            />
            <progress
              className="sr-progress"
              aria-label="Play verification progress"
              max={vm.progressMax}
              value={vm.progressIndeterminate ? undefined : vm.progressValue}
            />
          </div>

          <div className="dock-footnote">
            <span>{vm.footnoteLeft}</span>
            <span>
              {wallpaperTitle ? `${wallpaperTitle} · ` : ''}
              {t(lang, 'dock.footnoteNoServerClaim')}
            </span>
          </div>

          {actionFeedback && (
            <p
              className={`fv-dock-feedback ${actionFeedback.ok ? 'ok' : 'failure'}`}
              role={actionFeedback.ok ? 'status' : 'alert'}
            >
              {actionFeedback.message}
            </p>
          )}
        </div>

        <div className="dock-cta">
          <div className="fv-cta-group">
            {vm.showReturnToGame && onReturnToGame && (
              <m.button
                type="button"
                className="secondary fv-return-btn"
                data-testid="return-to-game-btn"
                disabled={actionBusy}
                whileTap={reducedMotion ? undefined : {scale: 0.985}}
                transition={PRESS_SPRING}
                onClick={() => {
                  void handleReturnToGame();
                }}
              >
                <CornerUpRight size={14} strokeWidth={1.75} aria-hidden="true" />
                {t(lang, 'play.returnToGame')}
              </m.button>
            )}
            <m.button
              type="button"
              data-testid="play-cta"
              className={`${vm.ctaVariant === 'danger' ? 'play-cta danger' : 'play-cta'} ${showSheen ? 'has-sheen' : ''}`}
              disabled={vm.ctaDisabled || (vm.ctaMode === 'close-game' && actionBusy)}
              whileTap={vm.ctaDisabled || reducedMotion ? undefined : {scale: 0.985}}
              transition={PRESS_SPRING}
              onClick={handlePrimaryClick}
            >
              {showSheen && <span className="fv-cta-sheen" aria-hidden="true" />}
              <span className="fv-cta-content">
                {vm.ctaLabel}
                {vm.ctaMode === 'close-game' ? (
                  <Power size={15} strokeWidth={2} aria-hidden="true" />
                ) : vm.ctaMode === 'select-folder' ? (
                  <FolderOpen size={15} strokeWidth={1.85} aria-hidden="true" />
                ) : (
                  <ArrowUpRight size={16} strokeWidth={2} aria-hidden="true" />
                )}
              </span>
            </m.button>
          </div>
          <span className="dock-version">
            Launcher v{version ?? '0.2.0'} · Signed Distribution
          </span>
        </div>
      </section>
    </>
  );
}
