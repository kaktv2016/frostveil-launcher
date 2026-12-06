import React, {useEffect} from 'react';
import {HardDrive, Trash2} from 'lucide-react';
import type {Language} from '../shared/lifecycle';
import type {CleanableStorageCategoryId, StorageSummary} from '../shared/storage-contracts';
import {t} from '../shared/i18n';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GB';
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

export function StoragePanel({
  lang = 'th',
  state,
  busy,
  onInspect,
  onClean,
}: {
  lang?: Language;
  state?: StorageSummary;
  busy: boolean;
  onInspect: () => void;
  onClean: (categories?: CleanableStorageCategoryId[]) => void;
}) {
  useEffect(() => {
    if (!state && !busy) onInspect();
  }, [state, busy]);

  const totalBarBase = state ? Math.max(1, state.totalBytes) : 1;
  const protectedPct = state ? Math.min(100, (state.protectedBytes / totalBarBase) * 100) : 0;
  const reclaimPct = state ? Math.min(100 - protectedPct, (state.reclaimableBytes / totalBarBase) * 100) : 0;

  const catLabel = (id: string, fallback: string) => {
    const key = `storage.cat.${id}.label`;
    const translated = t(lang, key);
    return translated === key ? fallback : translated;
  };
  const catDesc = (id: string, fallback: string) => {
    const key = `storage.cat.${id}.desc`;
    const translated = t(lang, key);
    return translated === key ? fallback : translated;
  };

  return (
    <section className="fv-surface-block" data-testid="storage-dashboard">
      <div className="section-title">
        <div>
          <span className="eyebrow">{t(lang, 'storage.eyebrow')}</span>
          <h3 className="fv-icon-heading">
            <HardDrive size={15} strokeWidth={1.7} className="fv-ice-icon" aria-hidden="true" />
            {t(lang, 'storage.title')}
          </h3>
        </div>
        <div className="actions fv-compact-actions">
          <button
            type="button"
            className="secondary"
            data-testid="storage-recalculate-btn"
            disabled={busy}
            onClick={onInspect}
          >
            {t(lang, 'storage.recalculate')}
          </button>
          <button
            type="button"
            className="primary"
            data-testid="storage-clean-all-btn"
            disabled={busy || !state || state.reclaimableBytes === 0}
            onClick={() => onClean()}
          >
            <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
            {state && state.reclaimableBytes > 0
              ? t(lang, 'storage.cleanSafe', {size: formatBytes(state.reclaimableBytes)})
              : t(lang, 'storage.noCache')}
          </button>
        </div>
      </div>

      {!state ? (
        <p className="muted">{t(lang, 'storage.calculating')}</p>
      ) : (
        <>
          <p className="path">{state.storageDirectory}</p>
          {/* Segmented Visual Storage Bar */}
          <div className="fv-storage-bar" aria-hidden="true">
            <div className="fv-storage-seg protected" style={{width: `${protectedPct}%`}} />
            <div className="fv-storage-seg reclaimable" style={{width: `${reclaimPct}%`}} />
          </div>
          <p className="fv-tabular">
            {t(lang, 'storage.summaryUsed')} <strong>{formatBytes(state.totalBytes)}</strong> ·{' '}
            {t(lang, 'storage.summaryReclaimable')}{' '}
            <strong className="ok">{formatBytes(state.reclaimableBytes)}</strong> ·{' '}
            {t(lang, 'storage.summaryProtected')}{' '}
            <strong>{formatBytes(state.protectedBytes)}</strong>
            {state.freeDiskBytes > 0
              ? ` · ${t(lang, 'storage.summaryFreeDisk', {size: formatBytes(state.freeDiskBytes)})}`
              : ''}
          </p>
          {state.lastCleanup && (
            <p className="ok" role="status">
              {t(lang, 'storage.lastCleanup', {
                size: formatBytes(state.lastCleanup.freedBytes),
                files: state.lastCleanup.removedFiles.toLocaleString(),
              })}
            </p>
          )}
          <div className="file-list">
            {state.categories.map(cat => (
              <div key={cat.id} className="fv-storage-cat-row" data-testid={`storage-cat-${cat.id}`}>
                <div className="fv-storage-cat-info">
                  <strong>{catLabel(cat.id, cat.label)}</strong>{' '}
                  <small className={cat.cleanable ? 'ok' : 'muted'}>
                    {cat.cleanable ? t(lang, 'storage.badgeCleanable') : t(lang, 'storage.badgeProtected')}
                  </small>
                  <div className="muted fv-storage-cat-desc">
                    {catDesc(cat.id, cat.description)}{' '}
                    {t(lang, 'storage.filesCount', {count: cat.files.toLocaleString()})}
                  </div>
                </div>
                <div className="fv-storage-cat-actions">
                  <strong className="fv-tabular">{formatBytes(cat.bytes)}</strong>
                  {cat.cleanable && (
                    <button
                      type="button"
                      className="secondary"
                      data-testid={`storage-clean-${cat.id}`}
                      disabled={busy || cat.bytes === 0}
                      onClick={() => onClean([cat.id as CleanableStorageCategoryId])}
                    >
                      {t(lang, 'storage.cleanCategory')}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
