export type Language = 'th' | 'en';
export type CloseBehavior = 'minimize-to-tray' | 'quit';

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized: boolean;
}

export type GameLifecyclePhase =
  | 'UNKNOWN'
  | 'IDLE'
  | 'LAUNCHING'
  | 'RUNNING_MANAGED'
  | 'RUNNING_EXTERNAL'
  | 'EXITING'
  | 'EXITED'
  | 'CRASH_SUSPECTED';

export interface CrashEvidence {
  reason: 'early-exit' | 'nonzero-exit' | 'fresh-crash-log';
  elapsedMs?: number;
  exitCode?: number | null;
  logPath?: string;
  logTimestamp?: string;
}

export interface GameLifecycleSnapshot {
  revision: number;
  phase: GameLifecyclePhase;
  pid: number | null;
  creationTimeMs: number | null;
  exePath: string | null;
  startedAt: string | null;
  exitedAt: string | null;
  exitCode: number | null;
  managed: boolean;
  canPlay: boolean;
  canReturnToGame: boolean;
  canRequestClose: boolean;
  crashEvidence?: CrashEvidence;
  updatedAt: string;
}

export interface OperationProgress {
  operationId: string;
  kind: 'runtime' | 'graphics' | 'pack' | 'cas' | 'predownload' | 'updater' | 'scan';
  phase: string;
  bytesTransferred: number;
  totalBytes: number;
  speedBps: number;
  etaSeconds: number | null;
  measurable: boolean;
  pausable: boolean;
  cancellable?: boolean;
  paused: boolean;
  messageKey?: string;
  message: string;
}

export interface DiscoveredLibrary {
  path: string;
  valid: boolean;
  runtime?: string;
  label: string;
}

export interface WindowVisibilityState {
  hidden: boolean;
  minimized: boolean;
  paused: boolean;
}

export interface UserPreferences {
  schemaVersion: 2;
  language: Language;
  closeBehavior: CloseBehavior;
  minimizeOnLaunch: boolean;
  restoreOnExit: boolean;
  resourceSaver: boolean;
  startWithWindows: boolean;
  downloadLimitKBps: number; // 0 = unlimited, otherwise 256..512000
  wallpaperId: string; // 'random' or background id
  notificationsEnabled: boolean;
  notificationSound: boolean;
  discordRpc: boolean;
  reducedMotion: boolean;
  lowPerformanceMode: boolean;
  startupAnimation: boolean;
  windowBounds?: WindowBounds;
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  schemaVersion: 2,
  language: 'th',
  closeBehavior: 'minimize-to-tray',
  minimizeOnLaunch: true,
  restoreOnExit: true,
  resourceSaver: true,
  startWithWindows: false,
  downloadLimitKBps: 0,
  wallpaperId: 'random',
  notificationsEnabled: true,
  notificationSound: false,
  discordRpc: false,
  reducedMotion: false,
  lowPerformanceMode: false,
  startupAnimation: true,
};

export interface PreDownloadState {
  phase: 'idle' | 'available' | 'downloading' | 'paused' | 'staged' | 'verifying' | 'applying' | 'error' | 'cancelled';
  targetVersion?: string;
  releaseId?: string;
  bytesTransferred: number;
  totalBytes: number;
  speedBps: number;
  etaSeconds: number | null;
  message: string;
  canDownload: boolean;
  canApply: boolean;
  paused: boolean;
}

export interface CommunityFeedItem {
  id: string;
  kind: 'announcement' | 'patch-note' | 'known-issue';
  title: string;
  summary: string;
  publishedAt: string;
  url?: string;
}

export interface CommunityLinks {
  discord?: string;
  rules?: string;
  beginnerGuide?: string;
  statusPage?: string;
}

export interface CommunityFeedState {
  status: 'idle' | 'loaded' | 'offline-fallback' | 'error';
  updatedAt?: string;
  items: CommunityFeedItem[];
  links: CommunityLinks;
}

export type DiscordPresenceStatusKey = 'disabled' | 'awaiting-app-id' | 'connected' | 'not-detected';

export interface DiscordPresenceState {
  enabled: boolean;
  configured: boolean;
  connected: boolean;
  statusKey?: DiscordPresenceStatusKey;
  statusText: string;
}

export function initialGameLifecycle(): GameLifecycleSnapshot {
  return {
    revision: 0,
    phase: 'IDLE',
    pid: null,
    creationTimeMs: null,
    exePath: null,
    startedAt: null,
    exitedAt: null,
    exitCode: null,
    managed: false,
    canPlay: true,
    canReturnToGame: false,
    canRequestClose: false,
    updatedAt: new Date().toISOString(),
  };
}
