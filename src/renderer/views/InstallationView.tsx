import React from 'react';
import {FolderOpen, HardDrive, RefreshCw, Shield, Archive} from 'lucide-react';
import type {Dashboard} from '../../shared/contracts';
import type {CleanableStorageCategoryId} from '../../shared/storage-contracts';
import type {Language} from '../../shared/lifecycle';
import {t} from '../../shared/i18n';
import {ScrollArea} from '../components/ScrollArea';
import {InstallationStepper} from '../components/InstallationStepper';
import {Accordion} from '../components/Accordion';
import {StoragePanel} from '../StoragePanel';

export interface InstallationViewProps {
  data: Dashboard | null;
  lang: Language;
  busy: boolean;
  contextualError: React.ReactNode;
  onChooseDirectory: () => void;
  onRescan: () => void;
  onOpenGameFolder: () => void;
  onInspectRuntime: () => void;
  onVerifyRuntime: () => void;
  onPrepareRuntime: () => void;
  onCancelRuntime: () => void;
  onInspectStorage: () => void;
  onCleanStorage: (categories?: CleanableStorageCategoryId[]) => void;
  onBackup: () => void;
}

export function InstallationView({
  data,
  lang,
  busy,
  contextualError,
  onChooseDirectory,
  onRescan,
  onOpenGameFolder,
  onInspectRuntime,
  onVerifyRuntime,
  onPrepareRuntime,
  onCancelRuntime,
  onInspectStorage,
  onCleanStorage,
  onBackup,
}: InstallationViewProps) {
  const scan = data?.scan;
  const matchedCount = scan?.files.filter(f => f.status === 'LOCAL BASELINE MATCH').length ?? 0;
  const totalCount = scan?.files.length ?? 0;

  return (
    <ScrollArea className="fv-subview-scroll">
      <div className="fv-subview-inner">
        <header className="fv-subview-header">
          <div>
            <span className="eyebrow">{t(lang, 'install.eyebrow')}</span>
            <h1>{t(lang, 'nav.installation')}</h1>
          </div>
          <div className="fv-header-inline-actions">
            <button
              type="button"
              className="secondary"
              data-testid="install-select-folder-btn"
              disabled={busy}
              onClick={onChooseDirectory}
            >
              <FolderOpen size={14} strokeWidth={1.7} aria-hidden="true" />
              {t(lang, 'card.selectFolder')}
            </button>
            <button
              type="button"
              className="secondary"
              data-testid="install-rescan-btn"
              disabled={busy}
              onClick={onRescan}
            >
              <RefreshCw size={14} strokeWidth={1.7} aria-hidden="true" />
              {t(lang, 'card.rescan')}
            </button>
            <button type="button" className="ghost-link" onClick={onOpenGameFolder}>
              {t(lang, 'diag.openGameFolder')}
            </button>
          </div>
        </header>

        {contextualError}

        {/* Active Directory Strip */}
        <div className="fv-path-strip">
          <HardDrive size={14} strokeWidth={1.7} className="fv-ice-icon" aria-hidden="true" />
          <span className="fv-path-label">Skyrim Special Edition</span>
          <span className="path fv-path-value">
            {data?.settings.directory || t(lang, 'install.noDirectorySelected')}
          </span>
        </div>

        {/* 5-Stage Immersive Installation Stepper */}
        <InstallationStepper
          lang={lang}
          directory={data?.settings.directory ?? ''}
          scan={scan}
          runtimeState={data?.runtimePreparation}
          productionDownloads={data?.productionDownloads}
          graphicsPack={data?.graphicsPack}
          busy={busy}
          onInspect={onInspectRuntime}
          onVerify={onVerifyRuntime}
          onPrepare={onPrepareRuntime}
          onCancel={onCancelRuntime}
        />

        {/* Lower Split Composition: Storage + Steam Verify on Left, Backup + Manifest Accordion on Right */}
        <div className="fv-install-split">
          <div className="fv-install-col-main">
            <StoragePanel
              lang={lang}
              state={data?.storage}
              busy={busy}
              onInspect={onInspectStorage}
              onClean={onCleanStorage}
            />

            {/* Official Steam Verify Guidance (replaces removed retail Restore-to-Steam) */}
            <aside className="fv-steam-guide" data-testid="steam-verify-guide">
              <div className="fv-steam-guide-head">
                <Shield size={14} strokeWidth={1.75} className="fv-ice-icon" aria-hidden="true" />
                <strong>{t(lang, 'steamGuide.title')}</strong>
              </div>
              <p className="muted">{t(lang, 'steamGuide.body')}</p>
            </aside>
          </div>

          <div className="fv-install-col-side">
            <section className="fv-surface-block" data-testid="baseline-backup-panel">
              <div className="fv-block-head">
                <Archive size={15} strokeWidth={1.7} className="fv-ice-icon" aria-hidden="true" />
                <h3>{t(lang, 'install.backupTitle')}</h3>
              </div>
              <p className="muted">{t(lang, 'install.backupDesc')}</p>
              <div className="actions">
                <button
                  type="button"
                  className="secondary"
                  data-testid="create-baseline-backup-btn"
                  disabled={busy || !data?.settings.directory}
                  onClick={onBackup}
                >
                  {t(lang, 'install.backupBtn')}
                </button>
              </div>
              {data?.backup && (
                <div className="fv-backup-receipt" data-testid="baseline-backup-receipt">
                  <p className="ok fv-tabular">
                    {t(lang, 'install.backupVerified', {
                      files: data.backup.files,
                      bytes: data.backup.bytes.toLocaleString(),
                    })}
                  </p>
                  <p className="path">{data.backup.directory}</p>
                  {data.backup.skipped.map(p => (
                    <p key={p} className="muted">
                      {t(lang, 'install.backupSkipped', {path: p})}
                    </p>
                  ))}
                </div>
              )}
            </section>

            {/* Collapsed-by-default Component Manifest */}
            <Accordion
              title={t(lang, 'install.filesAccordion', {matched: matchedCount, total: totalCount})}
              subtitle={t(lang, 'diag.advancedHint')}
              badge={`${matchedCount}/${totalCount}`}
              testId="install-manifest-accordion"
            >
              <div className="file-list">
                {scan?.files.map(file => (
                  <div key={file.path}>
                    <span>{file.path}</span>
                    <small className={file.status === 'LOCAL BASELINE MATCH' ? 'ok' : 'failure'}>
                      {file.status}
                    </small>
                  </div>
                ))}
              </div>
            </Accordion>
          </div>
        </div>
      </div>
    </ScrollArea>
  );
}
