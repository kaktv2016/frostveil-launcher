import React from 'react';
import type {Settings} from '../shared/contracts';
import type {CloseBehavior, DiscordPresenceState, Language} from '../shared/lifecycle';
import {DEFAULT_USER_PREFERENCES} from '../shared/lifecycle';
import {t} from '../shared/i18n';
import {LAUNCHER_BACKGROUNDS} from './backgrounds';

export function SettingsPanel({
  settings,
  discordPresence,
  busy,
  lang,
  onPatch,
}: {
  settings: Settings;
  discordPresence?: DiscordPresenceState;
  busy: boolean;
  lang: Language;
  onPatch: (patch: Partial<Omit<Settings, 'schemaVersion'>>) => void;
}) {
  const effective = {...DEFAULT_USER_PREFERENCES, ...settings};

  return (
    <div className="settings-grid" data-testid="settings-panel">
      <section className="panel">
        <h3>{t(lang, 'settings.general')}</h3>
        <label className="setting-row">
          <span>{t(lang, 'settings.language')}</span>
          <select
            aria-label={t(lang, 'settings.language')}
            disabled={busy}
            value={effective.language}
            onChange={e => onPatch({language: e.target.value as Language})}
          >
            <option value="th">{t(lang, 'settings.languageTh')}</option>
            <option value="en">{t(lang, 'settings.languageEn')}</option>
          </select>
        </label>
        <label className="setting-row">
          <span>{t(lang, 'settings.wallpaper')}</span>
          <select
            aria-label={t(lang, 'settings.wallpaper')}
            disabled={busy}
            value={effective.wallpaperId}
            onChange={e => onPatch({wallpaperId: e.target.value})}
          >
            <option value="random">{t(lang, 'settings.wallpaperRandom')}</option>
            {LAUNCHER_BACKGROUNDS.map(bg => (
              <option key={bg.id} value={bg.id}>
                {bg.title}
              </option>
            ))}
          </select>
        </label>
      </section>

      <section className="panel">
        <h3>{t(lang, 'settings.trayAndLaunch')}</h3>
        <label className="setting-check">
          <input
            type="checkbox"
            disabled={busy}
            checked={effective.minimizeOnLaunch}
            onChange={e => onPatch({minimizeOnLaunch: e.target.checked})}
          />
          <span>{t(lang, 'settings.minimizeOnLaunch')}</span>
        </label>
        <label className="setting-check">
          <input
            type="checkbox"
            disabled={busy}
            checked={effective.restoreOnExit}
            onChange={e => onPatch({restoreOnExit: e.target.checked})}
          />
          <span>{t(lang, 'settings.restoreOnExit')}</span>
        </label>
        <label className="setting-row">
          <span>{t(lang, 'settings.closeBehavior')}</span>
          <select
            aria-label={t(lang, 'settings.closeBehavior')}
            disabled={busy}
            value={effective.closeBehavior}
            onChange={e => onPatch({closeBehavior: e.target.value as CloseBehavior})}
          >
            <option value="minimize-to-tray">{t(lang, 'settings.closeTray')}</option>
            <option value="quit">{t(lang, 'settings.closeQuit')}</option>
          </select>
        </label>
        <label className="setting-check">
          <input
            type="checkbox"
            disabled={busy}
            checked={effective.resourceSaver}
            onChange={e => onPatch({resourceSaver: e.target.checked})}
          />
          <span>{t(lang, 'settings.resourceSaver')}</span>
        </label>
        <label className="setting-check">
          <input
            type="checkbox"
            disabled={busy}
            checked={effective.startWithWindows}
            onChange={e => onPatch({startWithWindows: e.target.checked})}
          />
          <span>{t(lang, 'settings.startWithWindows')}</span>
        </label>
      </section>

      <section className="panel">
        <h3>{t(lang, 'settings.downloads')}</h3>
        <label className="setting-row">
          <span>{t(lang, 'settings.bandwidthLimit')}</span>
          <select
            aria-label={t(lang, 'settings.bandwidthLimit')}
            disabled={busy}
            value={String(effective.downloadLimitKBps)}
            onChange={e => onPatch({downloadLimitKBps: Number(e.target.value)})}
          >
            <option value="0">0 (Unlimited)</option>
            <option value="512">512 KB/s</option>
            <option value="1024">1 MB/s (1024 KB/s)</option>
            <option value="2048">2 MB/s (2048 KB/s)</option>
            <option value="5120">5 MB/s (5120 KB/s)</option>
            <option value="10240">10 MB/s (10240 KB/s)</option>
            <option value="25600">25 MB/s (25600 KB/s)</option>
            <option value="51200">50 MB/s (51200 KB/s)</option>
          </select>
        </label>
      </section>

      <section className="panel">
        <h3>{t(lang, 'settings.notifications')}</h3>
        <label className="setting-check">
          <input
            type="checkbox"
            disabled={busy}
            checked={effective.notificationsEnabled}
            onChange={e => onPatch({notificationsEnabled: e.target.checked})}
          />
          <span>{t(lang, 'settings.notificationsEnabled')}</span>
        </label>
        <label className="setting-check">
          <input
            type="checkbox"
            disabled={busy}
            checked={effective.notificationSound}
            onChange={e => onPatch({notificationSound: e.target.checked})}
          />
          <span>{t(lang, 'settings.notificationSound')}</span>
        </label>
      </section>

      <section className="panel">
        <h3>{t(lang, 'settings.community')}</h3>
        <label className="setting-check">
          <input
            type="checkbox"
            disabled={busy}
            checked={effective.discordRpc}
            onChange={e => onPatch({discordRpc: e.target.checked})}
          />
          <span>{t(lang, 'settings.discordRpc')}</span>
        </label>
        {discordPresence && (
          <p className="muted" style={{fontSize: '12px', marginTop: '6px'}}>
            Discord IPC: {discordPresence.statusText}
          </p>
        )}
      </section>

      <section className="panel">
        <h3>{t(lang, 'settings.accessibility')}</h3>
        <label className="setting-check">
          <input
            type="checkbox"
            disabled={busy}
            checked={effective.reducedMotion}
            onChange={e => onPatch({reducedMotion: e.target.checked})}
          />
          <span>{t(lang, 'settings.reducedMotion')}</span>
        </label>
      </section>
    </div>
  );
}
