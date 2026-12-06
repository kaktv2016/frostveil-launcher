import React from 'react';
import type {DiscoveredLibrary, Language} from '../shared/lifecycle';
import {t} from '../shared/i18n';

export function OnboardingCard({
  libraries,
  hasDirectory,
  busy,
  lang,
  onSelectLibrary,
  onBrowseManual,
}: {
  libraries: DiscoveredLibrary[];
  hasDirectory: boolean;
  busy: boolean;
  lang: Language;
  onSelectLibrary: (dir: string) => void;
  onBrowseManual: () => void;
}) {
  if (hasDirectory) return null;

  return (
    <section className="glass-card onboarding-card" data-testid="onboarding-card">
      <span className="eyebrow">{t(lang, 'onboarding.eyebrow')}</span>
      <h3>{t(lang, 'onboarding.title')}</h3>
      <p className="muted">
        {libraries.length > 1 ? t(lang, 'onboarding.multiLibrary') : t(lang, 'onboarding.noLibrary')}
      </p>
      {libraries.length > 0 && (
        <div className="library-list">
          {libraries.map(lib => (
            <button
              key={lib.path}
              type="button"
              className="secondary library-choice"
              disabled={busy}
              onClick={() => onSelectLibrary(lib.path)}
            >
              <span>{lib.label}</span>
              <small className="path">{lib.path}</small>
            </button>
          ))}
        </div>
      )}
      <p className="muted" style={{fontSize: '12px', marginTop: '8px'}}>
        {t(lang, 'onboarding.storagePreview')}
      </p>
      <div className="actions" style={{marginTop: '10px'}}>
        <button type="button" className="primary" disabled={busy} onClick={onBrowseManual}>
          {t(lang, 'onboarding.chooseManual')}
        </button>
      </div>
    </section>
  );
}
