import React from 'react';
import type {Dashboard} from '../shared/contracts';
import type {Language} from '../shared/lifecycle';
import {t} from '../shared/i18n';

export function DownloadPanel({
  lang = 'th',
  state,
  external,
  graphicsPack,
  busy,
  onDownload,
  onCancel,
  onSource,
  onInspect,
  onDownloadGraphics,
  onCancelGraphics,
}: {
  lang?: Language;
  state: Dashboard['productionDownloads'];
  external: Dashboard['externalMod'];
  graphicsPack?: Dashboard['graphicsPack'];
  busy: boolean;
  onDownload: () => void;
  onCancel: () => void;
  onSource: () => void;
  onInspect: () => void;
  onDownloadGraphics?: () => void;
  onCancelGraphics?: () => void;
}) {
  return (
    <section className="panel" data-testid="production-download-panel">
      <div className="section-title">
        <h3>{t(lang, 'packs.serverTitle')}</h3>
        <button
          type="button"
          className="primary"
          data-testid="download-server-files-btn"
          disabled={busy}
          onClick={onDownload}
        >
          {state?.installed ? t(lang, 'packs.serverReinstall') : t(lang, 'packs.serverInstall')}
        </button>
      </div>
      <p>{t(lang, 'packs.serverHint')}</p>
      <p data-testid="production-download-status" className={state?.installed || state?.phase === 'complete' ? 'ok' : 'muted'}>
        {state?.message ?? t(lang, 'packs.notDownloaded')}
      </p>
      <p>
        {t(lang, 'packs.metaSummary', {
          packId: state?.packId ?? t(lang, 'packs.notChecked'),
          version: state?.version ?? t(lang, 'packs.unknown'),
          signature: state?.signature ?? 'UNVERIFIED',
          installed: state?.installed ? t(lang, 'packs.installedActive') : t(lang, 'packs.notInstalled'),
        })}
      </p>
      {state?.totalBytes ? (
        <>
          <progress aria-label={t(lang, 'packs.serverTitle')} max={state.totalBytes} value={state.bytes} />
          <p className="fv-tabular">
            {state.bytes.toLocaleString()} / {state.totalBytes.toLocaleString()} B
          </p>
        </>
      ) : null}
      {state?.files.map(f => (
        <p className="path" key={f.name}>
          {f.verified ? '✓' : '…'} {f.name} · {f.size.toLocaleString()} B
        </p>
      ))}
      {!!state?.externalRequirements && (
        <p className="muted">{t(lang, 'packs.externalReq', {count: state.externalRequirements})}</p>
      )}
      {['checking', 'downloading', 'paused'].includes(state?.phase ?? '') && (
        <button type="button" className="secondary" data-testid="cancel-server-files-btn" onClick={onCancel}>
          {t(lang, 'packs.cancelDownload')}
        </button>
      )}
      <p className="ok">{t(lang, 'packs.pluginsAutoNote')}</p>
      <hr />
      <div className="section-title">
        <h3>{t(lang, 'packs.graphicsTitle')}</h3>
        <button
          type="button"
          className="primary"
          data-testid="download-graphics-pack-btn"
          disabled={busy || graphicsPack?.phase === 'downloading' || graphicsPack?.phase === 'extracting'}
          onClick={onDownloadGraphics}
        >
          {graphicsPack?.installed ? t(lang, 'packs.graphicsVerify') : t(lang, 'packs.graphicsInstall')}
        </button>
      </div>
      <p>{t(lang, 'packs.graphicsDesc')}</p>
      <p className={graphicsPack?.installed ? 'ok' : 'muted'}>
        {graphicsPack?.message ?? t(lang, 'packs.graphicsReadyMsg')}
      </p>
      <p>
        {t(lang, 'packs.statusLabel')}:{' '}
        {graphicsPack?.installed
          ? t(lang, 'packs.graphicsStatusVerified', {version: graphicsPack.version ?? '1.0.1'})
          : t(lang, 'packs.graphicsStatusRequired')}
        {graphicsPack?.speedMBps
          ? ` · ${t(lang, 'packs.speedLabel')}: ${graphicsPack.speedMBps.toFixed(1)} MB/s`
          : ''}
      </p>
      {graphicsPack?.totalBytes && (graphicsPack.phase === 'downloading' || graphicsPack.bytes > 0) ? (
        <>
          <progress
            aria-label={t(lang, 'packs.graphicsTitle')}
            max={graphicsPack.totalBytes}
            value={graphicsPack.bytes}
          />
          <p className="fv-tabular">
            {(graphicsPack.bytes / (1024 * 1024)).toFixed(0)} MB /{' '}
            {(graphicsPack.totalBytes / (1024 * 1024)).toFixed(0)} MB
          </p>
        </>
      ) : null}
      {['checking', 'downloading', 'paused', 'extracting'].includes(graphicsPack?.phase ?? '') &&
        graphicsPack?.cancellable !== false && (
        <button type="button" className="secondary" data-testid="cancel-graphics-pack-btn" onClick={onCancelGraphics}>
          {t(lang, 'packs.cancelDownload')}
        </button>
      )}
      <p className="ok">{t(lang, 'packs.graphicsAutoNote')}</p>
      <hr />
      <h3>{t(lang, 'packs.skyuiTitle')}</h3>
      <p>{t(lang, 'packs.skyuiDesc')}</p>
      <div className="actions">
        <button type="button" className="secondary" data-testid="skyui-source-btn" disabled={busy} onClick={onSource}>
          {t(lang, 'packs.skyuiDownload')}
        </button>
        <button type="button" className="secondary" data-testid="skyui-inspect-btn" disabled={busy} onClick={onInspect}>
          {t(lang, 'packs.skyuiCheck')}
        </button>
      </div>
      {external && (
        <>
          <p className="muted">{external.message}</p>
          {external.files.map(f => (
            <p key={f.name}>
              {f.name}: {f.verified ? t(lang, 'packs.skyuiMatch') : t(lang, 'packs.skyuiMismatch')}
            </p>
          ))}
          <p>
            {t(lang, 'packs.skyuiSummary', {
              verified: String(external.filesVerified),
              light: String(external.light),
              installation: external.installation,
            })}
          </p>
        </>
      )}
    </section>
  );
}
