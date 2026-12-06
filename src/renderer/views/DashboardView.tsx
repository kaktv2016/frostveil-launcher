import React, {useRef, useState} from 'react';
import {m} from 'motion/react';
import {ArrowUpRight, CheckCircle2, ExternalLink, RefreshCw, ShieldCheck, Sparkles, Wifi, WifiOff} from 'lucide-react';
import type {Dashboard} from '../../shared/contracts';
import type {Language} from '../../shared/lifecycle';
import {localizeUpdateMessage, t} from '../../shared/i18n';
import {NORDIC_EASE} from '../motion/tokens';
import {useMotionRuntime} from '../motion/MotionRuntimeContext';
import {ScrollArea} from '../components/ScrollArea';
import {MetallicSurface} from '../components/MetallicSurface';
import {ExploreCue} from '../components/ExploreCue';
import {OnboardingCard} from '../Onboarding';
import frostveilLogo from '../assets/frostveil-logo.png';

export interface DashboardViewProps {
  data: Dashboard | null;
  lang: Language;
  busy: boolean;
  updateBannerVisible: boolean;
  contextualError: React.ReactNode;
  onRefreshScan: () => void;
  onRefreshServer: () => void;
  onSwitchToUpdates: () => void;
  onSwitchToInstallation: () => void;
  onSelectLibrary: (dir: string) => void;
  onBrowseManual: () => void;
  onDownloadUpdate: () => void;
  onInstallUpdate: () => void;
  onRetryUpdate: () => void;
  onDismissUpdateError: () => void;
  onStartPreDownload: () => void;
  onApplyPreDownload: () => void;
  onOpenCommunityLink: (url: string) => void;
}

export function DashboardView({
  data,
  lang,
  busy,
  updateBannerVisible,
  contextualError,
  onRefreshScan,
  onRefreshServer,
  onSwitchToUpdates,
  onSwitchToInstallation,
  onSelectLibrary,
  onBrowseManual,
  onDownloadUpdate,
  onInstallUpdate,
  onRetryUpdate,
  onDismissUpdateError,
  onStartPreDownload,
  onApplyPreDownload,
  onOpenCommunityLink,
}: DashboardViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const belowFoldRef = useRef<HTMLDivElement | null>(null);
  const [atTop, setAtTop] = useState(true);
  const {reducedMotion, lowPerformance} = useMotionRuntime();

  const scan = data?.scan;
  const serverStatus = data?.serverStatus;
  const metadataHealth = data?.metadataHealth;
  const updateState = data?.launcherUpdate;
  const preDownload = data?.preDownload;
  const graphicsState = data?.graphicsPack;
  const communityFeed = data?.communityFeed;
  const clientFiles = scan?.files.filter(f => f.component === 'client' || f.component === 'configuration') ?? [];
  const clientMatch = clientFiles.length > 0 && clientFiles.every(f => f.status === 'LOCAL BASELINE MATCH');
  const featuredItem = communityFeed?.items[0];

  const handleScroll = () => {
    const top = scrollRef.current?.scrollTop ?? 0;
    setAtTop(top < 36);
  };

  const handleExploreMore = () => {
    belowFoldRef.current?.scrollIntoView({
      behavior: reducedMotion || lowPerformance ? 'auto' : 'smooth',
      block: 'start',
    });
  };

  const realmStatusLine =
    serverStatus?.state === 'online'
      ? `${lang === 'th' ? 'ออนไลน์' : 'ONLINE'} · ${serverStatus.name}`
      : serverStatus?.state === 'maintenance'
        ? `${lang === 'th' ? 'ปิดปรับปรุง' : 'MAINTENANCE'} · ${serverStatus.maintenanceMessage ?? 'Scheduled'}`
        : serverStatus?.state === 'offline'
          ? lang === 'th'
            ? 'เซิร์ฟเวอร์ออฟไลน์'
            : 'OFFLINE'
          : serverStatus?.state === 'unreachable'
            ? lang === 'th'
              ? 'เชื่อมต่อสถานะไม่ได้'
              : 'UNREACHABLE'
            : lang === 'th'
              ? 'ยังไม่ได้ตรวจสอบ'
              : 'NOT TESTED';

  return (
    <ScrollArea
      ref={scrollRef}
      className="fv-dashboard-scroll"
      data-testid="dashboard-scroll"
      onScroll={handleScroll}
    >
      {/* ==================== ABOVE THE FOLD: CINEMATIC HERO STAGE ==================== */}
      <section className="fv-hero-stage">
        <div className="fv-hero-grid">
          {/* Left Hero Focal Point */}
          <m.div
            className="fv-hero-left"
            initial={reducedMotion || lowPerformance ? undefined : {opacity: 0, y: 10}}
            animate={{opacity: 1, y: 0}}
            transition={{duration: 0.35, ease: NORDIC_EASE}}
          >
            <span className="eyebrow">A WORLD TO CALL YOUR OWN</span>
            <h1 className="sr-only">FROSTVEIL</h1>
            <img src={frostveilLogo} alt="Frostveil" className="fv-hero-logo" draggable={false} />
            <p className="fv-hero-tagline">
              {lang === 'th'
                ? 'กลับสู่โลก Skyrim กับตัวละครและเรื่องราวของคุณ'
                : 'Return to Skyrim with your character and story'}
            </p>

            {/* Signed Metadata Expiry Warning (<48h) */}
            {(metadataHealth?.runtimeStatus === 'expiring-soon' || metadataHealth?.runtimeStatus === 'expired') && (
              <div className="fv-inline-alert warn" role="status" data-testid="metadata-expiry-banner">
                <span>⚠ {t(lang, 'card.metadataExpiryWarn', {hours: Math.max(0, metadataHealth.runtimeHoursRemaining ?? 0)})}</span>
              </div>
            )}

            {/* Actionable Launcher Update Banner */}
            {updateBannerVisible && updateState && (
              <div className="fv-update-banner" role="status" data-testid="dashboard-update-banner">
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
                      className="fv-native-progress"
                    />
                  )}
                </div>
                <div className="fv-update-banner-actions">
                  {updateState.canDownload && (
                    <button type="button" className="primary" disabled={busy} onClick={onDownloadUpdate}>
                      {t(lang, 'update.downloadBtn', {version: updateState.availableVersion ?? ''})}
                    </button>
                  )}
                  {updateState.canInstall && (
                    <button type="button" className="primary" disabled={busy} onClick={onInstallUpdate}>
                      {t(lang, 'update.installBtn')}
                    </button>
                  )}
                  {updateState.state === 'error' && (
                    <>
                      <button type="button" className="secondary" disabled={busy} onClick={onRetryUpdate}>
                        {t(lang, 'update.retryBtn')}
                      </button>
                      <button type="button" className="ghost-link" onClick={onDismissUpdateError}>
                        {t(lang, 'err.dismiss')}
                      </button>
                    </>
                  )}
                  <button type="button" className="ghost-link" onClick={onSwitchToUpdates}>
                    {t(lang, 'update.detailsBtn')}
                  </button>
                </div>
              </div>
            )}

            {/* Pre-Download Banner */}
            {preDownload && preDownload.phase !== 'idle' && (
              <div className="fv-update-banner" role="status" data-testid="predownload-banner">
                <div>
                  <strong>{t(lang, 'predownload.title', {version: preDownload.targetVersion ?? ''})}</strong>
                  <span>{preDownload.phase === 'staged' ? t(lang, 'predownload.staged') : preDownload.message}</span>
                </div>
                <div className="fv-update-banner-actions">
                  {preDownload.canDownload && (
                    <button type="button" className="secondary" disabled={busy} onClick={onStartPreDownload}>
                      {t(lang, 'predownload.start')}
                    </button>
                  )}
                  {preDownload.canApply && (
                    <button type="button" className="primary" disabled={busy} onClick={onApplyPreDownload}>
                      {t(lang, 'predownload.apply')}
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* First-time Onboarding */}
            <OnboardingCard
              libraries={data?.discoveredLibraries ?? []}
              hasDirectory={Boolean(data?.settings.directory)}
              busy={busy}
              lang={lang}
              onSelectLibrary={onSelectLibrary}
              onBrowseManual={onBrowseManual}
            />
          </m.div>

          {/* Right Frameless Atmospheric Telemetry Rail (replaces 3 repetitive boxes) */}
          <aside className="fv-telemetry-rail" aria-label="Realm and readiness summary">
            <div className="fv-telemetry-block">
              <div className="fv-telemetry-head">
                <span className="fv-telemetry-kicker">{t(lang, 'card.realmTitle')}</span>
                <button
                  type="button"
                  className="fv-inline-link"
                  onClick={onRefreshServer}
                  title={t(lang, 'card.refresh')}
                >
                  <RefreshCw size={11} strokeWidth={1.8} aria-hidden="true" />
                  {t(lang, 'card.refresh')}
                </button>
              </div>
              <div
                className={`fv-telemetry-value ${
                  serverStatus?.state === 'online'
                    ? 'ok'
                    : serverStatus?.state === 'offline' || serverStatus?.state === 'unreachable'
                      ? 'failure'
                      : ''
                }`}
              >
                {serverStatus?.state === 'online' ? (
                  <Wifi size={14} strokeWidth={1.8} aria-hidden="true" />
                ) : (
                  <WifiOff size={14} strokeWidth={1.8} aria-hidden="true" />
                )}
                <span>{realmStatusLine}</span>
              </div>
              <div className="fv-telemetry-meta fv-tabular">
                <span>
                  {serverStatus?.state === 'online'
                    ? t(lang, 'card.players', {players: serverStatus.players ?? 0, maxPlayers: serverStatus.maxPlayers ?? 0})
                    : t(lang, 'card.playersUnknown')}
                </span>
                <span>·</span>
                <span>
                  {serverStatus?.apiRttMs ?? serverStatus?.pingMs
                    ? t(lang, 'card.apiRtt', {ms: serverStatus.apiRttMs ?? serverStatus.pingMs ?? 0})
                    : t(lang, 'card.apiRttUnknown')}
                </span>
              </div>
            </div>

            <div className="fv-telemetry-block">
              <div className="fv-telemetry-head">
                <span className="fv-telemetry-kicker">{t(lang, 'card.installTitle')}</span>
                <button
                  type="button"
                  className="fv-inline-link"
                  disabled={busy}
                  onClick={onRefreshScan}
                >
                  {t(lang, 'card.rescan')}
                </button>
              </div>
              <p className={`fv-readiness-line ${scan?.ready ? 'ok' : 'muted'}`}>
                {scan?.ready ? t(lang, 'card.readyText') : t(lang, 'card.notReadyText')}
              </p>
              <div className="fv-telemetry-pills">
                <span className={`fv-mini-tag ${scan?.runtime === '1.6.1170.0' ? 'ready' : ''}`}>
                  SE {scan?.runtime || '—'}
                </span>
                <span className={`fv-mini-tag ${scan?.skseRuntime === '0.2.2.6' ? 'ready' : ''}`}>
                  SKSE {scan?.skseRuntime === '0.2.2.6' ? '2.2.6' : scan?.skseRuntime || '—'}
                </span>
                <span className={`fv-mini-tag ${clientMatch ? 'ready' : ''}`}>
                  {clientMatch ? 'Client OK' : 'Client Check'}
                </span>
              </div>
              {scan?.errors.slice(0, 1).map(err => (
                <p key={err} className="failure fv-telemetry-err">
                  {err}
                </p>
              ))}
            </div>

            <div className="fv-telemetry-block">
              <div className="fv-telemetry-head">
                <span className="fv-telemetry-kicker">{t(lang, 'card.packTitle')}</span>
                <button type="button" className="fv-inline-link" onClick={onSwitchToUpdates}>
                  {t(lang, 'card.patchNotes')}
                  <ArrowUpRight size={11} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </div>
              <p className={`fv-readiness-line ${graphicsState?.installed ? 'ok' : 'muted'}`}>
                {graphicsState?.installed ? (
                  <>
                    <ShieldCheck size={13} strokeWidth={1.8} className="fv-inline-icon" aria-hidden="true" />
                    World &amp; Anti-Cheat v{graphicsState.version ?? '1.0.6'}
                  </>
                ) : lang === 'th' ? (
                  'ตรวจและซิงก์ชุดโลกอัตโนมัติเมื่อกดเล่น'
                ) : (
                  'Auto-verifies World & SkyMP packs on Play'
                )}
              </p>
            </div>
          </aside>
        </div>

        {/* Contextual Error Card directly above Explore Cue / Launch Dock */}
        {contextualError}

        {/* Bottom-Center Explore More Indicator */}
        <div className="fv-explore-row">
          <ExploreCue lang={lang} visible={atTop} onExplore={handleExploreMore} />
        </div>
      </section>

      {/* ==================== BELOW THE FOLD: ASYMMETRIC CHRONICLE & INTEGRITY ==================== */}
      <section ref={belowFoldRef} className="fv-below-fold" data-testid="dashboard-chronicle">
        <div className="fv-below-grid">
          {/* Left 62%: Editorial Dispatch with restrained cursor-tracked metallic frost sheen */}
          <MetallicSurface className="fv-chronicle-feature">
            <div className="fv-chronicle-top">
              <span className="eyebrow">
                <Sparkles size={11} strokeWidth={1.8} className="fv-inline-icon" aria-hidden="true" />
                {t(lang, 'explore.chronicleEyebrow')}
              </span>
              <button type="button" className="ghost-link" onClick={onSwitchToUpdates}>
                {t(lang, 'explore.readAll')}
                <ArrowUpRight size={12} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>
            <h2 className="fv-chronicle-heading">
              {featuredItem?.title ?? t(lang, 'explore.chronicleTitle')}
            </h2>
            <p className="fv-chronicle-lead">
              {featuredItem?.summary ??
                (lang === 'th'
                  ? 'ระบบตรวจสอบลายเซ็น Ed25519, ชุดม็อดกราฟิกมาตรฐาน และการจัดการโปรเซสเกมอัจฉริยะพร้อมทำงาน'
                  : 'Ed25519 signed distribution, mandatory world pack verification, and real-time game lifecycle protection active.')}
            </p>
            {communityFeed && communityFeed.items.length > 1 && (
              <div className="fv-chronicle-secondary-list">
                {communityFeed.items.slice(1, 3).map(item => (
                  <div key={item.id} className="fv-chronicle-mini">
                    <span className="fv-chip">{item.kind}</span>
                    <strong>{item.title}</strong>
                    <span className="muted">{item.summary}</span>
                  </div>
                ))}
              </div>
            )}
          </MetallicSurface>

          {/* Right 38%: Integrity & Community Strip */}
          <MetallicSurface className="fv-community-strip" interactiveSheen={false}>
            <span className="eyebrow">{t(lang, 'explore.integrityTitle')}</span>
            <ul className="fv-integrity-list">
              <li>
                <CheckCircle2 size={14} strokeWidth={1.7} className={scan?.ready ? 'ok' : 'muted'} aria-hidden="true" />
                <span>Skyrim SE {scan?.runtime || '1.6.1170.0'} · SKSE 2.2.6</span>
              </li>
              <li>
                <ShieldCheck size={14} strokeWidth={1.7} className="fv-ice-icon" aria-hidden="true" />
                <span>Ed25519 Signed Distribution &amp; Anti-Rollback</span>
              </li>
              <li>
                <CheckCircle2 size={14} strokeWidth={1.7} className={graphicsState?.installed ? 'ok' : 'muted'} aria-hidden="true" />
                <span>
                  {graphicsState?.installed
                    ? `World Pack v${graphicsState.version ?? '1.0.6'} Locked`
                    : 'World Pack Auto-Sync Ready'}
                </span>
              </li>
            </ul>

            <div className="fv-community-actions">
              <button type="button" className="secondary" onClick={onSwitchToInstallation}>
                {t(lang, 'nav.installation')}
              </button>
              {communityFeed?.links.discord && (
                <button
                  type="button"
                  className="ghost-link"
                  onClick={() => onOpenCommunityLink(communityFeed.links.discord!)}
                >
                  Discord
                  <ExternalLink size={11} strokeWidth={1.75} aria-hidden="true" />
                </button>
              )}
              {communityFeed?.links.rules && (
                <button
                  type="button"
                  className="ghost-link"
                  onClick={() => onOpenCommunityLink(communityFeed.links.rules!)}
                >
                  Rules / GitHub
                  <ExternalLink size={11} strokeWidth={1.75} aria-hidden="true" />
                </button>
              )}
            </div>
          </MetallicSurface>
        </div>
      </section>
    </ScrollArea>
  );
}
