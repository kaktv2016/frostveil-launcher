import React from 'react';
import {Bell, Download, Gauge, Globe, Monitor, Users} from 'lucide-react';
import type {Settings} from '../shared/contracts';
import type {CloseBehavior, DiscordPresenceState, Language} from '../shared/lifecycle';
import {DEFAULT_USER_PREFERENCES} from '../shared/lifecycle';
import {t} from '../shared/i18n';
import {LAUNCHER_BACKGROUNDS} from './backgrounds';
import {useMotionRuntime} from './motion/MotionRuntimeContext';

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
  const {reducedMotion, lowPerformance} = useMotionRuntime();

  const scrollTo = (id: string) => {
    document
      .getElementById(id)
      ?.scrollIntoView({behavior: reducedMotion || lowPerformance ? 'auto' : 'smooth', block: 'start'});
  };

  return (
    <div className="fv-settings-layout" data-testid="settings-panel">
      {/* Left Sticky Category Rail */}
      <aside className="fv-settings-rail" aria-label="Settings categories">
        <button type="button" className="fv-settings-anchor" onClick={() => scrollTo('set-general')}>
          <Globe size={14} strokeWidth={1.7} aria-hidden="true" />
          <span>{t(lang, 'settings.general')}</span>
        </button>
        <button type="button" className="fv-settings-anchor" onClick={() => scrollTo('set-launch')}>
          <Monitor size={14} strokeWidth={1.7} aria-hidden="true" />
          <span>{t(lang, 'settings.trayAndLaunch')}</span>
        </button>
        <button type="button" className="fv-settings-anchor" onClick={() => scrollTo('set-perf')}>
          <Gauge size={14} strokeWidth={1.7} aria-hidden="true" />
          <span>{t(lang, 'settings.performanceSection')}</span>
        </button>
        <button type="button" className="fv-settings-anchor" onClick={() => scrollTo('set-downloads')}>
          <Download size={14} strokeWidth={1.7} aria-hidden="true" />
          <span>{t(lang, 'settings.downloads')}</span>
        </button>
        <button type="button" className="fv-settings-anchor" onClick={() => scrollTo('set-notify')}>
          <Bell size={14} strokeWidth={1.7} aria-hidden="true" />
          <span>{t(lang, 'settings.notifications')}</span>
        </button>
        <button type="button" className="fv-settings-anchor" onClick={() => scrollTo('set-community')}>
          <Users size={14} strokeWidth={1.7} aria-hidden="true" />
          <span>{t(lang, 'settings.community')}</span>
        </button>
      </aside>

      {/* Right Hairline-Separated Preference Matrix */}
      <div className="fv-settings-content">
        <section id="set-general" className="fv-settings-group">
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

        <section id="set-launch" className="fv-settings-group">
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
              checked={effective.startWithWindows}
              onChange={e => onPatch({startWithWindows: e.target.checked})}
            />
            <span>{t(lang, 'settings.startWithWindows')}</span>
          </label>
        </section>

        <section id="set-perf" className="fv-settings-group">
          <h3>{t(lang, 'settings.accessibility')}</h3>
          <label className="setting-check">
            <input
              type="checkbox"
              data-testid="toggle-reduced-motion"
              disabled={busy}
              checked={effective.reducedMotion}
              onChange={e => onPatch({reducedMotion: e.target.checked})}
            />
            <span>{t(lang, 'settings.reducedMotion')}</span>
          </label>
          <label className="setting-check">
            <input
              type="checkbox"
              data-testid="toggle-low-performance"
              disabled={busy}
              checked={effective.lowPerformanceMode}
              onChange={e => onPatch({lowPerformanceMode: e.target.checked})}
            />
            <span>{t(lang, 'settings.lowPerformanceMode')}</span>
          </label>
          <label className="setting-check">
            <input
              type="checkbox"
              data-testid="toggle-startup-animation"
              disabled={busy}
              checked={effective.startupAnimation}
              onChange={e => onPatch({startupAnimation: e.target.checked})}
            />
            <span>{t(lang, 'settings.startupAnimation')}</span>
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
        </section>

        <section id="set-downloads" className="fv-settings-group">
          <h3>{t(lang, 'settings.downloads')}</h3>
          <label className="setting-row">
            <span>{t(lang, 'settings.bandwidthLimit')}</span>
            <select
              aria-label={t(lang, 'settings.bandwidthLimit')}
              disabled={busy}
              value={String(effective.downloadLimitKBps)}
              onChange={e => onPatch({downloadLimitKBps: Number(e.target.value)})}
            >
              <option value="0">{t(lang, 'settings.bandwidthUnlimited')}</option>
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

        <section id="set-notify" className="fv-settings-group">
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

        <section id="set-community" className="fv-settings-group">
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
            <p className="muted fv-discord-note" data-testid="discord-rpc-status">
              Discord IPC:{' '}
              {discordPresence.statusKey
                ? t(lang, `discord.status.${discordPresence.statusKey}`)
                : discordPresence.statusText}
            </p>
          )}
        </section>
      </div>
    </div>
  );
}
