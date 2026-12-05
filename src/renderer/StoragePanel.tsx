import React, {useEffect} from 'react';
import type {CleanableStorageCategoryId, StorageSummary} from '../shared/storage-contracts';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GB';
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

export function StoragePanel({
  state,
  busy,
  onInspect,
  onClean,
}: {
  state?: StorageSummary;
  busy: boolean;
  onInspect: () => void;
  onClean: (categories?: CleanableStorageCategoryId[]) => void;
}) {
  useEffect(() => {
    if (!state && !busy) onInspect();
  }, [state, busy]);

  return (
    <section className="panel" data-testid="storage-dashboard">
      <div className="section-title">
        <div>
          <span className="eyebrow">STORAGE &amp; CACHE MANAGEMENT</span>
          <h3>พื้นที่จัดเก็บของ Launcher</h3>
        </div>
        <div className="actions">
          <button className="secondary" disabled={busy} onClick={onInspect}>
            คำนวณพื้นที่ใหม่
          </button>
          <button
            className="primary"
            disabled={busy || !state || state.reclaimableBytes === 0}
            onClick={() => onClean()}
          >
            {state && state.reclaimableBytes > 0
              ? `ล้างแคชที่ปลอดภัยทั้งหมด (${formatBytes(state.reclaimableBytes)})`
              : 'ไม่มีแคชค้างให้ล้าง'}
          </button>
        </div>
      </div>

      {!state ? (
        <p className="muted">กำลังคำนวณพื้นที่จัดเก็บ…</p>
      ) : (
        <>
          <p className="path">{state.storageDirectory}</p>
          <p>
            ใช้งานทั้งหมด <strong>{formatBytes(state.totalBytes)}</strong> · ล้างแคชได้ปลอดภัย{' '}
            <strong className="ok">{formatBytes(state.reclaimableBytes)}</strong> · ปกป้องไว้สำหรับ Restore/ระบบ{' '}
            <strong>{formatBytes(state.protectedBytes)}</strong>
            {state.freeDiskBytes > 0 ? ` · พื้นที่ว่างในไดรฟ์ ${formatBytes(state.freeDiskBytes)}` : ''}
          </p>
          {state.lastCleanup && (
            <p className="ok" role="status">
              ✓ ล้างแคชล่าสุดเรียบร้อย คืนพื้นที่ได้ {formatBytes(state.lastCleanup.freedBytes)} (
              {state.lastCleanup.removedFiles.toLocaleString()} ไฟล์) · ไฟล์สำรอง Restore และ HMAC Journals ยังอยู่ครบ
            </p>
          )}
          <div className="file-list">
            {state.categories.map(cat => (
              <div key={cat.id} style={{alignItems: 'center', gap: '12px'}}>
                <div style={{flex: 1}}>
                  <strong>{cat.label}</strong>{' '}
                  <small className={cat.cleanable ? 'ok' : 'muted'}>
                    {cat.cleanable ? '· ล้างแคชได้' : '· ปกป้องไว้'}
                  </small>
                  <div className="muted" style={{fontSize: '0.85em'}}>
                    {cat.description} ({cat.files.toLocaleString()} ไฟล์)
                  </div>
                </div>
                <div style={{display: 'flex', alignItems: 'center', gap: '8px'}}>
                  <strong>{formatBytes(cat.bytes)}</strong>
                  {cat.cleanable && (
                    <button
                      className="secondary"
                      disabled={busy || cat.bytes === 0}
                      onClick={() => onClean([cat.id as CleanableStorageCategoryId])}
                    >
                      ล้างแคชนี้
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
