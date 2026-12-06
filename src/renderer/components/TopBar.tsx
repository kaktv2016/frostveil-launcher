import React from 'react';
import {m} from 'motion/react';
import {Copy, Image as ImageIcon, Minus, RefreshCw, Square, X} from 'lucide-react';
import type {Language} from '../../shared/lifecycle';
import type {ServerLiveStatus} from '../../shared/server-contracts';
import {t} from '../../shared/i18n';
import {NAV_INDICATOR_SPRING} from '../motion/tokens';
import frostveilCrest from '../assets/frostveil-crest.png';

export type TabId = 'Dashboard' | 'Installation' | 'Updates' | 'Diagnostics' | 'Settings';
export const TABS: readonly TabId[] = ['Dashboard', 'Installation', 'Updates', 'Diagnostics', 'Settings'];

export interface TopBarProps {
  tab: TabId;
  lang: Language;
  serverStatus?: ServerLiveStatus | null;
  updateNavBadge: boolean;
  wallpaperTitle: string;
  windowMaximized: boolean;
  onSelectTab: (tab: TabId) => void;
  onRefreshServer: () => void;
  onCycleWallpaper: () => void;
  onMinimize: () => void;
  onMaximize: () => void;
  onClose: () => void;
}

export function TopBar({
  tab,
  lang,
  serverStatus,
  updateNavBadge,
  wallpaperTitle,
  windowMaximized,
  onSelectTab,
  onRefreshServer,
  onCycleWallpaper,
  onMinimize,
  onMaximize,
  onClose,
}: TopBarProps) {
  const navLabel = (name: TabId) => {
    switch (name) {
      case 'Dashboard':
        return t(lang, 'nav.dashboard');
      case 'Installation':
        return t(lang, 'nav.installation');
      case 'Updates':
        return t(lang, 'nav.updates');
      case 'Diagnostics':
        return t(lang, 'nav.diagnostics');
      case 'Settings':
        return t(lang, 'nav.settings');
    }
  };

  const serverPillText =
    serverStatus?.state === 'online'
      ? t(lang, 'topbar.serverOnline', {players: serverStatus.players ?? 0, maxPlayers: serverStatus.maxPlayers ?? 0})
      : serverStatus?.state === 'maintenance'
        ? t(lang, 'topbar.serverMaintenance')
        : serverStatus?.state === 'offline'
          ? t(lang, 'topbar.serverOffline')
          : serverStatus?.state === 'unreachable'
            ? t(lang, 'topbar.serverUnreachable')
            : t(lang, 'topbar.serverUnknown');

  return (
    <header className="fv-topbar">
      <div className="fv-topbar-left">
        <span className="fv-brand-crest">
          <img src={frostveilCrest} alt="Frostveil emblem" draggable={false} />
        </span>
        <div className="fv-brand-wordmark">
          <strong>FROSTVEIL</strong>
          <span>{t(lang, 'topbar.subtitle')}</span>
        </div>
      </div>

      <nav className="fv-topbar-nav" role="tablist" aria-label="Launcher navigation">
        {TABS.map(name => {
          const active = tab === name;
          return (
            <button
              key={name}
              type="button"
              role="tab"
              aria-selected={active}
              data-tab={name}
              className={`fv-nav-btn ${active ? 'selected' : ''}`}
              onClick={() => onSelectTab(name)}
            >
              {active && (
                <m.span
                  layoutId="frostveil-nav-indicator"
                  className="fv-nav-indicator"
                  data-testid="nav-active-indicator"
                  transition={NAV_INDICATOR_SPRING}
                  aria-hidden="true"
                />
              )}
              <span className="fv-nav-label">
                {navLabel(name)}
                {name === 'Updates' && updateNavBadge && (
                  <span className="fv-nav-badge" aria-label="Update available" />
                )}
              </span>
            </button>
          );
        })}
      </nav>

      <div className="fv-topbar-right">
        <button
          type="button"
          className={`fv-realm-pill ${serverStatus?.state ?? 'unknown'}`}
          title={t(lang, 'topbar.refreshServer')}
          onClick={onRefreshServer}
        >
          <span className="fv-status-dot" aria-hidden="true" />
          <span>{serverPillText}</span>
          <RefreshCw size={11} strokeWidth={1.8} className="fv-pill-refresh" aria-hidden="true" />
        </button>

        <span className="fv-version-pill">SE 1.6.1170</span>

        <div className="fv-window-controls">
          <button
            type="button"
            className="fv-icon-btn"
            title={t(lang, 'topbar.switchWallpaper', {title: wallpaperTitle})}
            aria-label="Switch background wallpaper"
            onClick={onCycleWallpaper}
          >
            <ImageIcon size={14} strokeWidth={1.65} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="fv-icon-btn"
            title={t(lang, 'topbar.minimize')}
            aria-label="Minimize window"
            onClick={onMinimize}
          >
            <Minus size={14} strokeWidth={1.65} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="fv-icon-btn"
            title={t(lang, 'topbar.maximize')}
            aria-label="Maximize or restore window"
            onClick={onMaximize}
          >
            {windowMaximized ? (
              <Copy size={12} strokeWidth={1.65} aria-hidden="true" />
            ) : (
              <Square size={12} strokeWidth={1.65} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className="fv-icon-btn close"
            title={t(lang, 'topbar.close')}
            aria-label="Close window"
            onClick={onClose}
          >
            <X size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>
  );
}
