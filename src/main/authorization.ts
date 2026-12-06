import type {Settings} from '../shared/contracts';
import type {CloseBehavior, Language, WindowBounds} from '../shared/lifecycle';
import path from 'node:path';

export function authorize(url: string, isMainFrame: boolean): boolean {
  return isMainFrame && url === 'app://launcher/index.html';
}

const ALLOWED_SETTINGS_KEYS = new Set([
  'schemaVersion',
  'directory',
  'channel',
  'language',
  'closeBehavior',
  'minimizeOnLaunch',
  'restoreOnExit',
  'resourceSaver',
  'startWithWindows',
  'downloadLimitKBps',
  'wallpaperId',
  'notificationsEnabled',
  'notificationSound',
  'discordRpc',
  'reducedMotion',
  'lowPerformanceMode',
  'startupAnimation',
  'windowBounds',
]);

const ALLOWED_PREFERENCE_PATCH_KEYS = new Set([
  'language',
  'closeBehavior',
  'minimizeOnLaunch',
  'restoreOnExit',
  'resourceSaver',
  'startWithWindows',
  'downloadLimitKBps',
  'wallpaperId',
  'notificationsEnabled',
  'notificationSound',
  'discordRpc',
  'reducedMotion',
  'lowPerformanceMode',
  'startupAnimation',
  'windowBounds',
]);

export function validatePreferencePatch(raw: unknown): Partial<Omit<Settings, 'schemaVersion' | 'directory' | 'channel'>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid settings');
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(k => !ALLOWED_PREFERENCE_PATCH_KEYS.has(k))) {
    throw Error('Invalid settings');
  }
  const validated = validateSettings({directory: '', channel: 'stable', ...value});
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    patch[key] = (validated as unknown as Record<string, unknown>)[key];
  }
  return patch as Partial<Omit<Settings, 'schemaVersion' | 'directory' | 'channel'>>;
}

function validateWindowBounds(raw: unknown): WindowBounds {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid windowBounds');
  const v = raw as Record<string, unknown>;
  const allowed = new Set(['x', 'y', 'width', 'height', 'maximized']);
  if (Object.keys(v).some(k => !allowed.has(k))) throw Error('Invalid windowBounds');
  if (
    typeof v.x !== 'number' || !Number.isFinite(v.x) ||
    typeof v.y !== 'number' || !Number.isFinite(v.y) ||
    typeof v.width !== 'number' || !Number.isFinite(v.width) || v.width < 640 || v.width > 7680 ||
    typeof v.height !== 'number' || !Number.isFinite(v.height) || v.height < 480 || v.height > 4320 ||
    typeof v.maximized !== 'boolean'
  ) {
    throw Error('Invalid windowBounds');
  }
  return {x: Math.round(v.x), y: Math.round(v.y), width: Math.round(v.width), height: Math.round(v.height), maximized: v.maximized};
}

export function validateSettings(raw: unknown): Settings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid settings');
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(k => !ALLOWED_SETTINGS_KEYS.has(k))) throw Error('Invalid settings');

  if (
    typeof value.directory !== 'string' ||
    (value.directory !== '' && (!path.isAbsolute(value.directory) || /^\\\\/.test(value.directory) || /^\/\//.test(value.directory))) ||
    value.directory.length > 4096 ||
    /[\x00-\x1f]/.test(value.directory) ||
    !['stable', 'beta'].includes(value.channel as string)
  ) {
    throw Error('Invalid settings');
  }

  const out: Settings = {
    directory: value.directory,
    channel: value.channel as Settings['channel'],
  };

  if (value.schemaVersion !== undefined) {
    if (value.schemaVersion !== 2) throw Error('Invalid settings');
    out.schemaVersion = 2;
  }
  if (value.language !== undefined) {
    if (value.language !== 'th' && value.language !== 'en') throw Error('Invalid settings');
    out.language = value.language as Language;
  }
  if (value.closeBehavior !== undefined) {
    if (value.closeBehavior !== 'minimize-to-tray' && value.closeBehavior !== 'quit') throw Error('Invalid settings');
    out.closeBehavior = value.closeBehavior as CloseBehavior;
  }
  const boolFields = [
    'minimizeOnLaunch',
    'restoreOnExit',
    'resourceSaver',
    'startWithWindows',
    'notificationsEnabled',
    'notificationSound',
    'discordRpc',
    'reducedMotion',
    'lowPerformanceMode',
    'startupAnimation',
  ] as const;
  for (const field of boolFields) {
    if (value[field] !== undefined) {
      if (typeof value[field] !== 'boolean') throw Error('Invalid settings');
      out[field] = value[field] as boolean;
    }
  }
  if (value.downloadLimitKBps !== undefined) {
    if (
      typeof value.downloadLimitKBps !== 'number' ||
      !Number.isFinite(value.downloadLimitKBps) ||
      !Number.isInteger(value.downloadLimitKBps) ||
      (value.downloadLimitKBps !== 0 && (value.downloadLimitKBps < 256 || value.downloadLimitKBps > 512000))
    ) {
      throw Error('Invalid settings');
    }
    out.downloadLimitKBps = value.downloadLimitKBps;
  }
  if (value.wallpaperId !== undefined) {
    if (typeof value.wallpaperId !== 'string' || value.wallpaperId.length === 0 || value.wallpaperId.length > 64 || !/^[a-z0-9-]+$/i.test(value.wallpaperId)) {
      throw Error('Invalid settings');
    }
    out.wallpaperId = value.wallpaperId;
  }
  if (value.windowBounds !== undefined) {
    out.windowBounds = validateWindowBounds(value.windowBounds);
  }
  return out;
}
