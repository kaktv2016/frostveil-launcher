import React from 'react';
import {Download, ExternalLink, RefreshCw, ShieldCheck, Sparkles} from 'lucide-react';
import type {Channel, Dashboard} from '../../shared/contracts';
import type {Language} from '../../shared/lifecycle';
import type {ManagementIntent} from '../../shared/management-contracts';
import {localizeUpdateMessage, t} from '../../shared/i18n';
import {ScrollArea} from '../components/ScrollArea';
import {MetallicSurface} from '../components/MetallicSurface';
import {DownloadPanel} from '../DownloadPanel';
import {ManagementPanel} from '../ManagementPanel';
import {ModpackPanel} from '../ModpackPanel';
import {DistributionPanel} from '../DistributionPanel';
import {InstallerPanel} from '../InstallerPanel';

export interface UpdatesViewProps {
  data: Dashboard | null;
  lang: Language;
  busy: boolean;
  contextualError: React.ReactNode;
  onCheckUpdate: () => void;
  onDownloadUpdate: () => void;
  onInstallUpdate: () => void;
  onDeferUpdate: () => void;
  onSetChannel: (channel: Channel) => void;
  onDownloadServerFiles: () => void;
  onCancelServerFiles: () => void;
  onOpenSkyUISource: () => void;
  onInspectSkyUI: () => void;
  onDownloadGraphicsPack: () => void;
  onCancelGraphicsPack: () => void;
  onOpenCommunityLink: (url: string) => void;
  onInspectManagement: () => void;
  onPrepareManagement: (intent: ManagementIntent) => void;
  onApplyManagement: (hash: string) => void;
  onCancelManagement: () => void;
  onRollbackManagement: () => void;
  onRecoverManagement: () => void;
  onRunManagementFixture: () => void;
  onScanModpack: () => void;
  onCancelModpackScan: () => void;
  onRunLevelBSandbox: () => void;
  onCheckDistribution: () => void;
  onRunDistributionSandbox: () => void;
  onCancelDistribution: () => void;
  onRollbackDistribution: () => void;
  onRecoverDistribution: () => void;
  onRunInstallerSandbox: () => void;
  onCancelInstallerSandbox: () => void;
}

export function UpdatesView(props: UpdatesViewProps) {
  const {data, lang, busy, contextualError} = props;
  const updateState = data?.launcherUpdate;
  const communityFeed = data?.communityFeed;
  const featured = communityFeed?.items[0];
  const timeline = communityFeed?.items.slice(1) ?? [];

  const kindLabel = (kind: string) => {
    if (lang === 'th') {
      if (kind === 'patch-note') return 'บันทึกแพตช์';
      if (kind === 'known-issue') return 'ปัญหาที่ทราบ';
      return 'ประกาศ';
    }
    if (kind === 'patch-note') return 'Patch Notes';
    if (kind === 'known-issue') return 'Known Issue';
    return 'Announcement';
  };

  return (
    <ScrollArea className="fv-subview-scroll">
      <div className="fv-subview-inner fv-editorial-container">
        <header className="fv-subview-header">
          <div>
            <span className="eyebrow">{t(lang, 'updates.editorialEyebrow')}</span>
            <h1>{t(lang, 'nav.updates')}</h1>
          </div>
          {communityFeed?.links.rules && (
            <button
              type="button"
              className="ghost-link"
              data-testid="updates-releases-link"
              onClick={() => props.onOpenCommunityLink(communityFeed.links.rules!)}
            >
              {t(lang, 'updates.githubReleases')}
              <ExternalLink size={12} strokeWidth={1.7} aria-hidden="true" />
            </button>
          )}
        </header>

        {contextualError}

        {/* Compact Top Launcher Update Status Ribbon */}
        <section className="fv-update-ribbon" data-testid="launcher-update-ribbon">
          <div className="fv-update-ribbon-info">
            <div className="fv-ribbon-head-row">
              <ShieldCheck size={15} strokeWidth={1.8} className="fv-ice-icon" aria-hidden="true" />
              <strong>{t(lang, 'updates.ribbonTitle')}</strong>
              <span className="fv-chip fv-tabular">v{data?.version ?? '0.2.0'}</span>
              <span className="fv-chip" data-testid="updater-state-chip">{updateState?.state ?? 'idle'}</span>
              {updateState?.availableVersion && (
                <span className="fv-chip fv-tabular">
                  {t(lang, 'updates.latestChip', {version: updateState.availableVersion})}
                </span>
              )}
              <span className="fv-chip">
                Ed25519: {updateState?.publisherTrust ?? 'unconfigured'}
              </span>
            </div>
            <p className="fv-ribbon-msg" data-testid="updater-status-message">{localizeUpdateMessage(lang, updateState?.message)}</p>
            {updateState?.progress && (
              <div className="fv-ribbon-progress">
                <progress
                  aria-label={t(lang, 'updates.downloadProgressAria')}
                  max="100"
                  value={updateState.progress.percent}
                  className="fv-native-progress"
                />
                <span className="muted fv-tabular">
                  {updateState.progress.percent.toFixed(1)}% · {updateState.progress.transferred.toLocaleString()} /{' '}
                  {updateState.progress.total.toLocaleString()} B · {updateState.progress.bytesPerSecond.toLocaleString()} B/s
                </span>
              </div>
            )}
          </div>

          <div className="fv-update-ribbon-actions">
            {!['downloading', 'installing', 'downloaded', 'deferred'].includes(updateState?.state ?? '') && (
              <button
                type="button"
                className="secondary"
                data-testid="check-updates-btn"
                disabled={busy}
                onClick={props.onCheckUpdate}
              >
                <RefreshCw size={13} strokeWidth={1.75} aria-hidden="true" />
                {updateState?.state === 'error' ? t(lang, 'updates.retryCheckBtn') : t(lang, 'updates.checkBtn')}
              </button>
            )}
            {updateState?.canDownload && (
              <button
                type="button"
                className="primary"
                data-testid="download-update-btn"
                disabled={busy}
                onClick={props.onDownloadUpdate}
              >
                <Download size={13} strokeWidth={1.8} aria-hidden="true" />
                {t(lang, 'updates.downloadBtn')}
              </button>
            )}
            {updateState?.canInstall && (
              <button
                type="button"
                className="primary"
                data-testid="install-update-btn"
                disabled={busy}
                onClick={props.onInstallUpdate}
              >
                {t(lang, 'updates.installBtn')}
              </button>
            )}
            {updateState?.state === 'downloaded' && (
              <button
                type="button"
                className="secondary"
                data-testid="defer-update-btn"
                disabled={busy}
                onClick={props.onDeferUpdate}
              >
                {t(lang, 'updates.laterBtn')}
              </button>
            )}
          </div>

          {data?.devMode && (
            <div className="fv-ribbon-dev-channel">
              <label>
                {t(lang, 'updates.channelLabel')}{' '}
                <select
                  disabled={busy}
                  value={data?.settings.channel ?? 'stable'}
                  onChange={e => props.onSetChannel(e.target.value as Channel)}
                >
                  <option value="stable">{t(lang, 'updates.channelStable')}</option>
                  <option value="beta" disabled>
                    {t(lang, 'updates.channelBetaDisabled')}
                  </option>
                </select>
              </label>
            </div>
          )}
        </section>

        {/* Editorial Two-Column Composition: 62% News/Patch Notes | 38% Managed Packs & Anti-Cheat */}
        <div className="fv-editorial-grid">
          <div className="fv-editorial-main">
            {/* Featured Editorial Dispatch */}
            <MetallicSurface className="fv-editorial-hero" data-testid="editorial-featured">
              <div className="fv-editorial-meta">
                <span className="fv-featured-pill">
                  <Sparkles size={11} strokeWidth={1.8} aria-hidden="true" />
                  {t(lang, 'updates.featuredBadge')}
                </span>
                {featured?.publishedAt && (
                  <span className="muted fv-tabular">{featured.publishedAt.slice(0, 10)}</span>
                )}
                {featured?.kind && <span className="fv-chip">{kindLabel(featured.kind)}</span>}
              </div>
              <h2 className="fv-editorial-title">
                {featured?.title ??
                  (lang === 'th'
                    ? 'Frostveil Launcher — ยุคใหม่แห่งความเสถียรและบรรยากาศนอร์ดิก'
                    : 'Frostveil Launcher — Signed Distribution & Nordic Atmosphere')}
              </h2>
              <p className="fv-editorial-prose">
                {featured?.summary ??
                  (lang === 'th'
                    ? 'ทุกแพ็กเกมและอัปเดตของ Frostveil ผ่านการลงลายเซ็น Ed25519 พร้อมระบบตรวจสอบความสมบูรณ์ก่อนเข้าสู่เกม'
                    : 'All Frostveil game packs and launcher updates are verified with Ed25519 signatures and anti-rollback checks prior to launch.')}
              </p>
              {updateState?.releaseNotes && (
                <div className="fv-editorial-release-notes">
                  <span className="eyebrow">{t(lang, 'updates.releaseNotesEyebrow')}</span>
                  <p className="release-notes">{updateState.releaseNotes}</p>
                </div>
              )}
            </MetallicSurface>

            {/* Chronological Patch Notes & Announcements (avoid duplicating single featured item) */}
            {timeline.length > 0 && (
              <section className="fv-editorial-timeline">
                <h3 className="fv-section-label">{t(lang, 'updates.timelineTitle')}</h3>
                <div className="fv-timeline-list">
                  {timeline.map(item => (
                    <article key={item.id} className="fv-article-entry">
                      <div className="fv-article-meta">
                        <span className="fv-chip">{kindLabel(item.kind)}</span>
                        <span className="muted fv-tabular">{item.publishedAt.slice(0, 10)}</span>
                      </div>
                      <h4>{item.title}</h4>
                      <p>{item.summary}</p>
                      {item.url && (
                        <button
                          type="button"
                          className="fv-inline-link"
                          onClick={() => props.onOpenCommunityLink(item.url!)}
                        >
                          {t(lang, 'updates.readMore')}
                          <ExternalLink size={11} strokeWidth={1.75} aria-hidden="true" />
                        </button>
                      )}
                    </article>
                  ))}
                </div>
              </section>
            )}
          </div>

          {/* Right Sidebar: Managed Packs & Anti-Cheat */}
          <aside className="fv-editorial-sidebar">
            <h3 className="fv-section-label">{t(lang, 'updates.managedPacksTitle')}</h3>
            <DownloadPanel
              lang={lang}
              state={data?.productionDownloads}
              external={data?.externalMod}
              graphicsPack={data?.graphicsPack}
              busy={busy}
              onDownload={props.onDownloadServerFiles}
              onCancel={props.onCancelServerFiles}
              onSource={props.onOpenSkyUISource}
              onInspect={props.onInspectSkyUI}
              onDownloadGraphics={props.onDownloadGraphicsPack}
              onCancelGraphics={props.onCancelGraphicsPack}
            />
          </aside>
        </div>

        {/* Developer-only sandbox panels: NEVER rendered in packaged retail builds! */}
        {data?.devMode && (
          <div className="fv-dev-drawer-group">
            <ManagementPanel
              state={data?.management}
              fixture={data?.managementFixture}
              busy={busy}
              onInspect={props.onInspectManagement}
              onPrepare={props.onPrepareManagement}
              onApply={props.onApplyManagement}
              onCancel={props.onCancelManagement}
              onRollback={props.onRollbackManagement}
              onRecover={props.onRecoverManagement}
              onFixture={props.onRunManagementFixture}
            />

            <details className="fv-surface-block" data-testid="development-tools">
              <summary>Developer tests</summary>
              <ModpackPanel
                state={data?.modpack}
                busy={busy}
                onScan={props.onScanModpack}
                onCancel={props.onCancelModpackScan}
              />
              <DistributionPanel
                onRunLevelB={props.onRunLevelBSandbox}
                state={data?.distribution}
                busy={busy}
                onCheck={props.onCheckDistribution}
                onRun={props.onRunDistributionSandbox}
                onCancel={props.onCancelDistribution}
                onRollback={props.onRollbackDistribution}
                onRecover={props.onRecoverDistribution}
              />
              <InstallerPanel
                state={data?.installer}
                busy={busy}
                onRun={props.onRunInstallerSandbox}
                onCancel={props.onCancelInstallerSandbox}
              />
            </details>
          </div>
        )}
      </div>
    </ScrollArea>
  );
}
