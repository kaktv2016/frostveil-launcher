import React from 'react';
import {m} from 'motion/react';
import {AlertCircle, Check, Circle, Loader2} from 'lucide-react';
import type {Dashboard, Scan} from '../../shared/contracts';
import type {Language} from '../../shared/lifecycle';
import type {RuntimePreparationState} from '../../shared/runtime-contracts';
import {t} from '../../shared/i18n';
import {NORDIC_EASE} from '../motion/tokens';

export type StepStatus = 'done' | 'active' | 'pending' | 'error';

export interface InstallationStepItem {
  id: string;
  labelKey: 'stepper.step1' | 'stepper.step2' | 'stepper.step3' | 'stepper.step4' | 'stepper.step5';
  status: StepStatus;
  detail: string;
}

export function deriveInstallationSteps(params: {
  directory: string;
  scan: Scan | null | undefined;
  runtimeState: RuntimePreparationState | undefined;
  productionDownloads: Dashboard['productionDownloads'];
  graphicsPack: Dashboard['graphicsPack'];
}): {steps: InstallationStepItem[]; completedRatio: number} {
  const {directory, scan, runtimeState, productionDownloads, graphicsPack} = params;
  const rtPhase = runtimeState?.phase ?? 'idle';
  const rtActive = ['checking', 'authentication', 'downloading', 'staging', 'applying'].includes(rtPhase);
  const gpActive = ['checking', 'downloading', 'extracting'].includes(graphicsPack?.phase ?? '');
  const dlActive = Boolean(
    productionDownloads && !['idle', 'complete', 'error', 'cancelled'].includes(productionDownloads.phase)
  );

  const hasDir = Boolean(directory);
  const runtimeOk = scan?.runtime === '1.6.1170.0';
  const skseOk = scan?.skseRuntime === '0.2.2.6';
  const packsOk = Boolean(productionDownloads?.installed || graphicsPack?.installed || scan?.ready);
  const allReady = Boolean(hasDir && scan?.ready && !rtActive && !gpActive && !dlActive);

  const step1Status: StepStatus = hasDir ? 'done' : 'active';
  const step2Status: StepStatus = !hasDir
    ? 'pending'
    : rtActive
      ? 'active'
      : rtPhase === 'blocked'
        ? 'error'
        : runtimeOk
          ? 'done'
          : 'pending';
  const step3Status: StepStatus = !runtimeOk
    ? 'pending'
    : skseOk
      ? 'done'
      : rtActive
        ? 'active'
        : 'pending';
  const step4Status: StepStatus =
    gpActive || dlActive
      ? 'active'
      : graphicsPack?.phase === 'error' || productionDownloads?.phase === 'error'
        ? 'error'
        : packsOk && runtimeOk
          ? 'done'
          : 'pending';
  const step5Status: StepStatus = allReady ? 'done' : 'pending';

  const steps: InstallationStepItem[] = [
    {
      id: 'locate',
      labelKey: 'stepper.step1',
      status: step1Status,
      detail: hasDir ? 'SkyrimSE.exe' : '—',
    },
    {
      id: 'runtime',
      labelKey: 'stepper.step2',
      status: step2Status,
      detail: scan?.runtime || (rtActive ? rtPhase : '1.6.1170.0'),
    },
    {
      id: 'skse',
      labelKey: 'stepper.step3',
      status: step3Status,
      detail: skseOk ? 'SKSE 2.2.6' : scan?.skseRuntime || 'SKSE 2.2.6',
    },
    {
      id: 'packs',
      labelKey: 'stepper.step4',
      status: step4Status,
      detail: graphicsPack?.installed
        ? `v${graphicsPack.version ?? '1.0.6'}`
        : productionDownloads?.installed
          ? `v${productionDownloads.version ?? '1.0'}`
          : gpActive || dlActive
            ? 'Syncing…'
            : 'Auto-sync',
    },
    {
      id: 'ready',
      labelKey: 'stepper.step5',
      status: step5Status,
      detail: allReady ? 'READY' : '—',
    },
  ];

  const doneCount = steps.filter(s => s.status === 'done').length;
  const completedRatio = Math.min(1, Math.max(0, (doneCount - 0.5) / (steps.length - 1)));
  return {steps, completedRatio: doneCount === 0 ? 0 : doneCount === steps.length ? 1 : completedRatio};
}

export function InstallationStepper({
  lang,
  directory,
  scan,
  runtimeState,
  productionDownloads,
  graphicsPack,
  busy,
  onInspect,
  onVerify,
  onPrepare,
  onCancel,
}: {
  lang: Language;
  directory: string;
  scan: Scan | null | undefined;
  runtimeState: RuntimePreparationState | undefined;
  productionDownloads: Dashboard['productionDownloads'];
  graphicsPack: Dashboard['graphicsPack'];
  busy: boolean;
  onInspect: () => void;
  onVerify: () => void;
  onPrepare: () => void;
  onCancel: () => void;
}) {
  const {steps, completedRatio} = deriveInstallationSteps({
    directory,
    scan,
    runtimeState,
    productionDownloads,
    graphicsPack,
  });

  const formatGb = (n: number) =>
    new Intl.NumberFormat(lang === 'th' ? 'th-TH' : 'en-US', {maximumFractionDigits: 1}).format(n / 1024 ** 3) + ' GB';

  const statusText = (s: StepStatus) => {
    switch (s) {
      case 'done':
        return t(lang, 'stepper.statusDone');
      case 'active':
        return t(lang, 'stepper.statusActive');
      case 'error':
        return t(lang, 'stepper.statusError');
      default:
        return t(lang, 'stepper.statusPending');
    }
  };

  return (
    <section className="fv-stepper-hero" data-testid="installation-stepper">
      <div className="fv-stepper-head">
        <div>
          <span className="eyebrow">{t(lang, 'stepper.eyebrow')}</span>
          <h2>{t(lang, 'stepper.title')}</h2>
        </div>
        <div className="fv-stepper-actions">
          <button type="button" disabled={busy} className="secondary" onClick={onInspect}>
            {lang === 'th' ? 'ตรวจและดูพื้นที่' : 'Inspect & Disk Check'}
          </button>
          <button type="button" disabled={busy} className="secondary" onClick={onVerify}>
            {lang === 'th' ? 'ตรวจไฟล์ครบทุกไบต์' : 'Full Byte Verify'}
          </button>
          <button type="button" disabled={busy} className="primary" onClick={onPrepare}>
            {lang === 'th' ? 'เตรียมเกม' : 'Prepare Game'}
          </button>
          {busy && (
            <button type="button" className="secondary" onClick={onCancel}>
              {lang === 'th' ? 'ยกเลิก' : 'Cancel'}
            </button>
          )}
        </div>
      </div>

      {/* 5-Stage Animated Spine */}
      <div className="fv-stepper-track-wrap" role="list" aria-label={t(lang, 'stepper.title')}>
        <div className="fv-stepper-spine-bg" aria-hidden="true">
          <m.div
            className="fv-stepper-spine-fill"
            initial={{scaleX: 0}}
            animate={{scaleX: completedRatio}}
            transition={{duration: 0.45, ease: NORDIC_EASE}}
          />
        </div>
        {steps.map((step, index) => (
          <div
            key={step.id}
            role="listitem"
            className={`fv-step-node status-${step.status}`}
            data-step-id={step.id}
            data-step-status={step.status}
          >
            <div className="fv-step-circle" aria-hidden="true">
              {step.status === 'done' ? (
                <Check size={14} strokeWidth={2.2} />
              ) : step.status === 'active' ? (
                <Loader2 size={14} strokeWidth={2} className="fv-spin" />
              ) : step.status === 'error' ? (
                <AlertCircle size={14} strokeWidth={2} />
              ) : (
                <Circle size={8} strokeWidth={2} />
              )}
            </div>
            <span className="fv-step-index fv-tabular">0{index + 1}</span>
            <strong className="fv-step-label">{t(lang, step.labelKey)}</strong>
            <span className="fv-step-meta">{step.detail}</span>
            <span className="sr-only">{statusText(step.status)}</span>
          </div>
        ))}
      </div>

      {/* Real-time Telemetry Bar */}
      <div className="fv-stepper-telemetry" data-testid="runtime-preparation">
        <p role="status" className="fv-stepper-message">
          {runtimeState?.message ??
            (lang === 'th'
              ? 'กดเข้าเล่นเพื่อเตรียม Skyrim 1.6.1170 และติดตั้งชุดม็อดอัตโนมัติ (รองรับ Steam Windows / English)'
              : 'Press Play to prepare Skyrim 1.6.1170 and sync packs automatically (Steam Windows / English)')}
        </p>
        {runtimeState?.progress && runtimeState.progress.total > 0 && (
          <progress
            aria-label="Verification progress"
            max={runtimeState.progress.total}
            value={runtimeState.progress.current}
            className="fv-native-progress"
          />
        )}
        {!!runtimeState?.changedFiles && (
          <p className="muted fv-tabular fv-stepper-bytes">
            {runtimeState.changedFiles} {lang === 'th' ? 'ไฟล์' : 'files'} ·{' '}
            {lang === 'th' ? 'ดาวน์โหลด' : 'Download'} {formatGb(runtimeState.downloadBytes)} ·{' '}
            {lang === 'th' ? 'สำรองต้นฉบับ' : 'Backups'} {formatGb(runtimeState.backupBytes)} · staging{' '}
            {formatGb(runtimeState.stagingBytes)}
          </p>
        )}
      </div>
    </section>
  );
}
