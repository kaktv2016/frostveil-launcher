import {app, Menu, Notification, Tray, dialog, nativeImage, type BrowserWindow} from 'electron';
import type {Language} from '../shared/lifecycle';
import {t} from '../shared/i18n';

export interface TrayCallbacks {
  getLanguage: () => Language;
  isGameRunning: () => boolean;
  isOperationActive: () => boolean;
  canPlay: () => boolean;
  onShow: () => void;
  onPlay: () => void;
  onReturnToGame: () => void;
  onQuit: () => void;
}

export class LauncherTrayController {
  private tray: Tray | null = null;
  private quitting = false;

  constructor(
    private readonly iconPath: string,
    private readonly window: BrowserWindow,
    private readonly callbacks: TrayCallbacks
  ) {}

  init(): void {
    if (this.tray) return;
    try {
      const icon = nativeImage.createFromPath(this.iconPath);
      this.tray = new Tray(icon);
      this.tray.setToolTip('Frostveil Launcher');
      this.tray.on('click', () => this.callbacks.onShow());
      this.tray.on('double-click', () => this.callbacks.onShow());
      this.refreshMenu();
    } catch {
      /* headless / unsupported environment: degrade safely without crashing */
      this.tray = null;
    }
  }

  refreshMenu(): void {
    if (!this.tray) return;
    const lang = this.callbacks.getLanguage();
    const running = this.callbacks.isGameRunning();
    const canPlay = this.callbacks.canPlay();

    const menu = Menu.buildFromTemplate([
      {label: t(lang, 'tray.open'), click: () => this.callbacks.onShow()},
      {
        label: running ? t(lang, 'tray.statusRunning') : t(lang, 'tray.statusIdle'),
        enabled: false,
      },
      {type: 'separator'},
      running
        ? {label: t(lang, 'tray.returnToGame'), click: () => this.callbacks.onReturnToGame()}
        : {label: t(lang, 'tray.play'), enabled: canPlay, click: () => this.callbacks.onPlay()},
      {type: 'separator'},
      {label: t(lang, 'tray.quit'), click: () => void this.requestQuit()},
    ]);
    this.tray.setContextMenu(menu);
  }

  minimizeToTray(): void {
    if (!this.window.isDestroyed()) {
      this.window.hide();
    }
    this.refreshMenu();
  }

  restoreFromTray(): void {
    if (this.window.isDestroyed()) return;
    if (!this.window.isVisible()) this.window.show();
    if (this.window.isMinimized()) this.window.restore();
    this.window.focus();
    this.refreshMenu();
  }

  isQuitting(): boolean {
    return this.quitting;
  }

  async requestQuit(): Promise<void> {
    if (this.callbacks.isOperationActive() && !this.window.isDestroyed()) {
      const lang = this.callbacks.getLanguage();
      const result = await dialog.showMessageBox(this.window, {
        type: 'warning',
        title: t(lang, 'tray.quitGuardTitle'),
        message: t(lang, 'tray.quitGuardTitle'),
        detail: t(lang, 'tray.quitGuardBody'),
        buttons: [t(lang, 'tray.quitGuardTray'), t(lang, 'tray.quitGuardStay'), t(lang, 'tray.quitGuardQuit')],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (result.response === 0) {
        this.minimizeToTray();
        return;
      }
      if (result.response === 1) {
        return;
      }
    }
    this.quitting = true;
    this.callbacks.onQuit();
  }

  notify(title: string, body: string, enabled: boolean): void {
    if (!enabled || this.callbacks.isGameRunning()) return;
    if (!Notification.isSupported()) return;
    try {
      new Notification({title, body, silent: true}).show();
    } catch {
      /* ignore OS notification failure */
    }
  }

  dispose(): void {
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }
}

export function applyStartWithWindows(enabled: boolean, isPackaged: boolean, isSmokeOrTest: boolean): boolean {
  if (!isPackaged || isSmokeOrTest) return false;
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      args: enabled ? ['--minimized'] : [],
    });
    return true;
  } catch {
    return false;
  }
}
