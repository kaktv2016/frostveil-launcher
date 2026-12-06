import React, {useId, useRef} from 'react';
import {ClipboardCopy, FileDown, ShieldCheck, X} from 'lucide-react';
import type {Language} from '../../shared/lifecycle';
import {t} from '../../shared/i18n';
import {FocusTrap} from './FocusTrap';

export interface SupportPreviewData {
  json: string;
  bytes: number;
  redactionPolicy: string;
}

export function SupportPreviewModal({
  lang,
  preview,
  onSave,
  onCopyJson,
  onClose,
}: {
  lang: Language;
  preview: SupportPreviewData;
  onSave: () => void;
  onCopyJson: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const descId = useId();
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  return (
    <div
      className="qr-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descId}
      data-testid="support-preview-modal"
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <FocusTrap active onEscape={onClose} initialFocusRef={closeBtnRef}>
        <div className="qr-modal fv-modal-left fv-support-preview-modal">
          <div className="fv-support-preview-head">
            <h3 id={titleId} className="fv-modal-title fv-icon-heading">
              <ShieldCheck size={16} strokeWidth={1.8} className="fv-ice-icon" aria-hidden="true" />
              {t(lang, 'diag.previewTitle')}
            </h3>
            <button
              ref={closeBtnRef}
              type="button"
              className="ghost-link"
              aria-label={t(lang, 'diag.previewClose')}
              data-testid="support-preview-close"
              onClick={onClose}
            >
              <X size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
          <p id={descId} className="muted fv-modal-body">
            {t(lang, 'diag.previewDesc')}
          </p>
          <p className="muted fv-tabular fv-support-preview-meta">
            {t(lang, 'diag.previewSize', {bytes: preview.bytes.toLocaleString()})}
          </p>
          <pre className="fv-support-preview-pre" data-testid="support-preview-json" tabIndex={0}>
            {preview.json}
          </pre>
          <div className="actions fv-modal-actions">
            <button
              type="button"
              className="secondary"
              data-testid="support-preview-copy"
              onClick={onCopyJson}
            >
              <ClipboardCopy size={13} strokeWidth={1.75} aria-hidden="true" />
              {t(lang, 'diag.previewCopyJson')}
            </button>
            <button
              type="button"
              className="secondary"
              data-testid="support-preview-cancel"
              onClick={onClose}
            >
              {t(lang, 'diag.previewClose')}
            </button>
            <button
              type="button"
              className="primary"
              data-testid="support-preview-save"
              onClick={onSave}
            >
              <FileDown size={13} strokeWidth={1.8} aria-hidden="true" />
              {t(lang, 'diag.previewSave')}
            </button>
          </div>
        </div>
      </FocusTrap>
    </div>
  );
}
