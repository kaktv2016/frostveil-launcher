import React from 'react';
import type {Dashboard, Settings} from '../../shared/contracts';
import type {Language} from '../../shared/lifecycle';
import {t} from '../../shared/i18n';
import {ScrollArea} from '../components/ScrollArea';
import {SettingsPanel} from '../SettingsPanel';

export function SettingsView({
  data,
  lang,
  busy,
  contextualError,
  onPatch,
}: {
  data: Dashboard | null;
  lang: Language;
  busy: boolean;
  contextualError: React.ReactNode;
  onPatch: (patch: Partial<Omit<Settings, 'schemaVersion'>>) => void;
}) {
  return (
    <ScrollArea className="fv-subview-scroll">
      <div className="fv-subview-inner">
        <header className="fv-subview-header">
          <div>
            <span className="eyebrow">PREFERENCES · PERFORMANCE · ACCESSIBILITY</span>
            <h1>{t(lang, 'settings.title')}</h1>
          </div>
        </header>
        {contextualError}
        {data && (
          <SettingsPanel
            settings={data.settings}
            discordPresence={data.discordPresence}
            busy={busy}
            lang={lang}
            onPatch={onPatch}
          />
        )}
      </div>
    </ScrollArea>
  );
}
