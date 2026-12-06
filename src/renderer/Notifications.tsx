import React, {useState} from 'react';
import type {LauncherError, RecoveryActionId} from '../shared/errors';
import type {Language} from '../shared/lifecycle';
import {t} from '../shared/i18n';

export interface ToastItem {
  id: string;
  operationId?: string;
  severity: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

export function ActionableErrorCard({
  error,
  lang,
  onDismiss,
  onAction,
  onCopyCode,
}: {
  error: LauncherError;
  lang: Language;
  onDismiss?: () => void;
  onAction?: (action: RecoveryActionId) => void;
  onCopyCode?: (code: string) => void;
}) {
  const [showDetails, setShowDetails] = useState(false);
  const isSecurity = error.severity === 'security';
  const actionLabel = error.suggestedAction !== 'none' ? t(lang, `action.${error.suggestedAction}`) : '';

  return (
    <div
      className={`error-card severity-${error.severity}`}
      role="alert"
      aria-live={isSecurity ? 'assertive' : 'polite'}
      data-testid="actionable-error"
      data-error-code={error.code}
    >
      <div className="error-card-head">
        <div className="error-card-title">
          <span className="error-badge" aria-hidden="true">
            {isSecurity ? '⚠' : error.severity === 'warning' ? '!' : error.severity === 'info' ? 'i' : '✕'}
          </span>
          <strong>{t(lang, error.messageKey, error.params)}</strong>
          <code className="error-code">{error.code}</code>
        </div>
        {!isSecurity && onDismiss && (
          <button type="button" className="ghost-link" onClick={onDismiss} aria-label={t(lang, 'err.dismiss')}>
            {t(lang, 'err.dismiss')}
          </button>
        )}
      </div>
      <div className="error-card-actions">
        {actionLabel && onAction && (
          <button type="button" className="secondary" onClick={() => onAction(error.suggestedAction)}>
            {actionLabel}
          </button>
        )}
        {onCopyCode && (
          <button type="button" className="ghost-link" onClick={() => onCopyCode(error.code)}>
            {t(lang, 'err.copyCode')}
          </button>
        )}
        {error.technicalDetails && (
          <button type="button" className="ghost-link" onClick={() => setShowDetails(v => !v)}>
            {showDetails ? t(lang, 'err.hideDetails') : t(lang, 'err.showDetails')}
          </button>
        )}
      </div>
      {showDetails && error.technicalDetails && (
        <pre className="error-details" data-testid="error-technical-details">
          {error.technicalDetails}
        </pre>
      )}
    </div>
  );
}

export function ToastStack({
  toasts,
  lang,
  onDismiss,
}: {
  toasts: ToastItem[];
  lang: Language;
  onDismiss: (id: string) => void;
}) {
  if (!toasts.length) return null;
  return (
    <div className="toast-stack" aria-live="polite" data-testid="toast-stack">
      {toasts.map(item => (
        <div key={item.id} className={`toast toast-${item.severity}`} role="status">
          <span>{item.message}</span>
          <button type="button" className="ghost-link" onClick={() => onDismiss(item.id)} aria-label={t(lang, 'err.dismiss')}>
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}
