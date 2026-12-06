import React from 'react';
import type {RuntimePreparationState} from '../shared/runtime-contracts';
import type {Language} from '../shared/lifecycle';
import {t} from '../shared/i18n';

export function RuntimePanel({
  state,
  busy,
  lang = 'th',
  onInspect,
  onVerify,
  onPrepare,
  onCancel,
}: {
  state?: RuntimePreparationState;
  busy: boolean;
  lang?: Language;
  onInspect: () => void;
  onVerify: () => void;
  onPrepare: () => void;
  onCancel: () => void;
}) {
  const bytes = (n: number) =>
    new Intl.NumberFormat(lang === 'th' ? 'th-TH' : 'en-US', {maximumFractionDigits: 1}).format(n / 1024 ** 3) + ' GB';
  return (
    <section className="panel" data-testid="runtime-preparation">
      <h3>Steam Skyrim · 1.6.1170.0</h3>
      <p>
        {lang === 'th'
          ? 'ตรวจเกม → เตรียม 1.6.1170 → จัดชุดส่วนเสริม → ติดตั้ง modpack → เปิดเกม'
          : 'Inspect → Prepare 1.6.1170 → Align Creations → Verify Modpack → Play'}
      </p>
      <p role="status">
        {state?.message ??
          (lang === 'th'
            ? 'กด Play เพื่อเตรียมเกมอัตโนมัติ รองรับ Steam Windows / English'
            : 'Press Play to prepare automatically (Steam Windows / English)')}
      </p>
      {state?.progress && state.progress.total > 0 && (
        <progress
          aria-label="Verification progress"
          max={state.progress.total}
          value={state.progress.current}
          style={{width: '100%'}}
        />
      )}
      {!!state?.changedFiles && (
        <p>
          {state.changedFiles} {lang === 'th' ? 'ไฟล์' : 'files'} ·{' '}
          {lang === 'th' ? 'ดาวน์โหลด' : 'Download'} {bytes(state.downloadBytes)} ·{' '}
          {lang === 'th' ? 'สำรองต้นฉบับ' : 'Backups'} {bytes(state.backupBytes)} · staging {bytes(state.stagingBytes)}
        </p>
      )}
      <div className="actions">
        <button type="button" disabled={busy} className="secondary" onClick={onInspect}>
          {lang === 'th' ? 'ตรวจและดูพื้นที่' : 'Inspect & Disk Check'}
        </button>
        <button type="button" disabled={busy} className="secondary" onClick={onVerify}>
          {lang === 'th' ? 'ตรวจไฟล์ครบทุกไบต์ (Full Verify)' : 'Full Byte Verify'}
        </button>
        <button type="button" disabled={busy} className="primary" onClick={onPrepare}>
          {lang === 'th' ? 'เตรียมเกม' : 'Prepare Game'}
        </button>
        {busy && (
          <button type="button" className="secondary" onClick={onCancel}>
            {lang === 'th' ? 'ยกเลิกการเตรียมเกม' : 'Cancel Preparation'}
          </button>
        )}
      </div>
      <div className="steam-verify-guide" data-testid="steam-verify-guide">
        <strong>{t(lang, 'steamGuide.title')}</strong>
        <p className="muted" style={{marginTop: '4px'}}>
          {t(lang, 'steamGuide.body')}
        </p>
      </div>
    </section>
  );
}
