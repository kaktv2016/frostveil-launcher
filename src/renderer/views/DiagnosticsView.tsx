import React from 'react';
import {Activity, ClipboardCopy, FileDown, FolderOpen, HardDrive, ShieldCheck, Terminal, Wifi} from 'lucide-react';
import type {Dashboard} from '../../shared/contracts';
import type {Language} from '../../shared/lifecycle';
import {t} from '../../shared/i18n';
import {ScrollArea} from '../components/ScrollArea';
import {Accordion} from '../components/Accordion';

export interface DiagnosticsViewProps {
  data: Dashboard | null;
  lang: Language;
  contextualError: React.ReactNode;
  onCopySummary: () => void;
  onExportBundle: () => void;
  onOpenGameFolder: () => void;
  onOpenLogsFolder: () => void;
}

export function DiagnosticsView({
  data,
  lang,
  contextualError,
  onCopySummary,
  onExportBundle,
  onOpenGameFolder,
  onOpenLogsFolder,
}: DiagnosticsViewProps) {
  const scan = data?.scan;
  const gameLifecycle = data?.gameLifecycle;
  const serverStatus = data?.serverStatus;
  const metadataHealth = data?.metadataHealth;
  const events = data?.events ?? [];
  const files = scan?.files ?? [];

  return (
    <ScrollArea className="fv-subview-scroll">
      <div className="fv-subview-inner">
        <header className="fv-subview-header">
          <div>
            <span className="eyebrow">HEALTH OVERVIEW · REDACTED SUPPORT</span>
            <h1>{t(lang, 'nav.diagnostics')}</h1>
          </div>
        </header>

        {contextualError}

        {/* 4-Metric Glance Health Strip */}
        <section className="fv-health-strip" aria-label={t(lang, 'diag.healthOverviewAria')}>
          <div className="fv-health-cell">
            <span className="fv-health-kicker">
              <HardDrive size={12} strokeWidth={1.75} aria-hidden="true" />
              {t(lang, 'diag.healthInstall')}
            </span>
            <strong className={scan?.ready ? 'ok' : 'failure'}>
              {scan?.ready ? t(lang, 'diag.statusReady') : t(lang, 'diag.statusUnverified')}
            </strong>
            <span className="muted fv-tabular">SE {scan?.runtime || '—'} · SKSE {scan?.skseRuntime || '—'}</span>
          </div>

          <div className="fv-health-cell">
            <span className="fv-health-kicker">
              <Activity size={12} strokeWidth={1.75} aria-hidden="true" />
              {t(lang, 'diag.healthGame')}
            </span>
            <strong>{gameLifecycle?.phase ?? 'IDLE'}</strong>
            <span className="muted fv-tabular">rev {gameLifecycle?.revision ?? 0}</span>
          </div>

          <div className="fv-health-cell">
            <span className="fv-health-kicker">
              <Wifi size={12} strokeWidth={1.75} aria-hidden="true" />
              {t(lang, 'diag.healthRealm')}
            </span>
            <strong className={serverStatus?.state === 'online' ? 'ok' : ''}>
              {(serverStatus?.state ?? 'not-tested').toUpperCase()}
            </strong>
            <span className="muted fv-tabular">
              {serverStatus?.apiRttMs ?? serverStatus?.pingMs
                ? `API RTT ${serverStatus?.apiRttMs ?? serverStatus?.pingMs} ms`
                : `${serverStatus?.host ?? '127.0.0.1'}:${serverStatus?.gamePort ?? 7777}`}
            </span>
          </div>

          <div className="fv-health-cell">
            <span className="fv-health-kicker">
              <ShieldCheck size={12} strokeWidth={1.75} aria-hidden="true" />
              {t(lang, 'diag.healthPolicy')}
            </span>
            <strong
              className={
                metadataHealth?.runtimeStatus === 'ok'
                  ? 'ok'
                  : metadataHealth?.runtimeStatus === 'unknown'
                    ? 'muted'
                    : 'failure'
              }
            >
              {(metadataHealth?.runtimeStatus ?? 'unknown').toUpperCase()}
            </strong>
            <span className="muted fv-tabular">
              {metadataHealth?.runtimeHoursRemaining !== undefined
                ? t(lang, 'diag.hoursRemaining', {hours: metadataHealth.runtimeHoursRemaining})
                : '—'}
            </span>
          </div>
        </section>

        {/* Prominent Privacy-First Support Actions Bar */}
        <section className="fv-surface-block fv-support-bar" data-testid="support-tools">
          <div className="fv-support-copy">
            <h3>{t(lang, 'diag.supportTitle')}</h3>
            <p className="muted">{t(lang, 'diag.supportDesc')}</p>
          </div>
          <div className="actions">
            <button type="button" className="primary" data-testid="copy-summary-btn" onClick={onCopySummary}>
              <ClipboardCopy size={14} strokeWidth={1.75} aria-hidden="true" />
              {t(lang, 'diag.copySummary')}
            </button>
            <button type="button" className="secondary" data-testid="export-bundle-btn" onClick={onExportBundle}>
              <FileDown size={14} strokeWidth={1.75} aria-hidden="true" />
              {t(lang, 'diag.exportBundle')}
            </button>
            <button type="button" className="secondary" data-testid="open-game-folder-btn" onClick={onOpenGameFolder}>
              <FolderOpen size={14} strokeWidth={1.75} aria-hidden="true" />
              {t(lang, 'diag.openGameFolder')}
            </button>
            <button type="button" className="secondary" data-testid="open-logs-folder-btn" onClick={onOpenLogsFolder}>
              <Terminal size={14} strokeWidth={1.75} aria-hidden="true" />
              {t(lang, 'diag.openLogsFolder')}
            </button>
          </div>
        </section>

        {/* Expandable Advanced Technical Panels (collapsed by default) */}
        <div className="fv-accordion-stack">
          <Accordion
            title={t(lang, 'diag.advRuntime')}
            subtitle={t(lang, 'diag.advancedHint')}
            badge={scan?.runtime || '—'}
            testId="diag-accordion-runtime"
          >
            <div className="fv-kv-list">
              <div>
                <span className="muted">{t(lang, 'diag.kvLastScan')}</span>
                <span className="fv-tabular">{scan?.scannedAt ?? t(lang, 'diag.kvNotScanned')}</span>
              </div>
              <div>
                <span className="muted">{t(lang, 'diag.kvDirectory')}</span>
                <span className="path">{scan?.directory || '—'}</span>
              </div>
              <div>
                <span className="muted">{t(lang, 'diag.kvSkse')}</span>
                <span className="fv-tabular">
                  {scan?.skseLoader || 'UNVERIFIED'} · {scan?.skseRuntime || 'UNVERIFIED'}
                </span>
              </div>
              <div>
                <span className="muted">{t(lang, 'diag.kvPolicyExpiry')}</span>
                <span className="fv-tabular">
                  {metadataHealth?.runtimeExpiresAt
                    ? `${metadataHealth.runtimeExpiresAt} (${t(lang, 'diag.hoursRemaining', {hours: metadataHealth.runtimeHoursRemaining ?? 0})})`
                    : t(lang, 'diag.kvUnknown')}
                </span>
              </div>
            </div>
            {scan?.errors && scan.errors.length > 0 && (
              <div className="fv-diag-errors">
                {scan.errors.map(e => (
                  <p className="failure" key={e}>
                    {e}
                  </p>
                ))}
              </div>
            )}
          </Accordion>

          <Accordion
            title={t(lang, 'diag.advFiles', {count: files.length})}
            subtitle={t(lang, 'diag.advancedHint')}
            badge={`${files.filter(f => f.status === 'LOCAL BASELINE MATCH').length}/${files.length}`}
            testId="diag-accordion-files"
          >
            <div className="file-list">
              {files.map(file => (
                <div key={file.path}>
                  <span>{file.path}</span>
                  <small className={file.status === 'LOCAL BASELINE MATCH' ? 'ok' : 'failure'}>
                    {file.status}
                  </small>
                </div>
              ))}
            </div>
          </Accordion>

          <Accordion
            title={t(lang, 'diag.advEvents', {count: events.length})}
            subtitle={t(lang, 'diag.advancedHint')}
            badge={String(events.length)}
            testId="diag-accordion-events"
          >
            <div className="events">
              {events.map((event, i) => (
                <p key={i} className="fv-tabular">
                  {event}
                </p>
              ))}
            </div>
          </Accordion>
        </div>
      </div>
    </ScrollArea>
  );
}
