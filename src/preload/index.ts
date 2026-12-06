import type {DistributionState} from '../shared/distribution-contracts';
import {contextBridge, ipcRenderer} from 'electron';
import type {LauncherApi, Dashboard, Channel, LauncherUpdate, Settings} from '../shared/contracts';
import type {InstallerDemoState} from '../shared/installer-contracts';
import type {ModpackState} from '../shared/modpack-contracts';
import type {GameLifecycleSnapshot, OperationProgress, PreDownloadState, WindowVisibilityState} from '../shared/lifecycle';

const call = <T = Dashboard>(name: string, arg?: unknown): Promise<T> => ipcRenderer.invoke('launcher:' + name, arg);

const subscribe = <T>(channel: string, listener: (state: T) => void): (() => void) => {
  if (typeof listener !== 'function') throw Error('Listener required');
  const handler = (_event: unknown, state: T) => listener(state);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
};

const api: LauncherApi = {
  inspectRuntime: () => call('inspect-runtime'),
  verifyRuntime: () => call('verify-runtime'),
  prepareRuntime: () => call('prepare-runtime'),
  cancelRuntime: () => call('cancel-runtime'),
  inspectStorage: () => call('inspect-storage'),
  cleanStorage: categories => call('clean-storage', categories),
  checkServerStatus: () => call('server-status'),
  minimizeWindow: () => call('minimize-window'),
  maximizeWindow: () => call('maximize-window'),
  closeWindow: () => call('close-window'),
  updateSettings: (patch: Partial<Omit<Settings, 'schemaVersion'>>) => call('update-settings', patch),
  selectDiscoveredLibrary: (libraryPath: string) => call('select-discovered-library', libraryPath),
  returnToGame: () => call<{ok: boolean; message: string}>('return-to-game'),
  requestCloseGame: () => call<{ok: boolean; message: string}>('request-close-game'),
  dismissCrashNotice: () => call('dismiss-crash-notice'),
  pauseDownload: () => call('pause-download'),
  resumeDownload: () => call('resume-download'),
  checkPreDownload: () => call('check-predownload'),
  startPreDownload: () => call('start-predownload'),
  cancelPreDownload: () => call('cancel-predownload'),
  applyPreDownload: () => call('apply-predownload'),
  copyDiagnosticSummary: () => call<{ok: boolean; summary: string}>('copy-diagnostic-summary'),
  previewSupportBundle: () => call<{ok: boolean; json: string; bytes: number; redactionPolicy: string}>('preview-support-bundle'),
  exportSupportBundle: () => call<{ok: boolean; cancelled?: boolean; path?: string; bytes?: number}>('export-support-bundle'),
  openGameFolder: () => call<{ok: boolean}>('open-game-folder'),
  openLogsFolder: () => call<{ok: boolean}>('open-logs-folder'),
  refreshCommunityFeed: () => call('refresh-community-feed'),
  openCommunityLink: (url: string) => call<{ok: boolean}>('open-community-link', url),
  onRuntimePreparation: listener => subscribe('launcher:runtime-preparation-state', listener),
  onServerStatus: listener => subscribe('launcher:server-status-state', listener),
  onGameState: listener => subscribe<GameLifecycleSnapshot>('launcher:game-state', listener),
  onWindowVisibility: listener => subscribe<WindowVisibilityState>('launcher:window-visibility', listener),
  onOperationProgress: listener => subscribe<OperationProgress | null>('launcher:operation-progress', listener),
  onPreDownload: listener => subscribe<PreDownloadState>('launcher:predownload-state', listener),
  downloadServerFiles: () => call('download-server-files'),
  cancelServerFiles: () => call('cancel-server-files'),
  downloadGraphicsPack: () => call('download-graphics-pack'),
  cancelGraphicsPack: () => call('cancel-graphics-pack'),
  onGraphicsPack: listener => subscribe('launcher:graphics-pack-state', listener),
  openSkyUISource: () => call('open-skyui-source'),
  inspectSkyUI: () => call('inspect-skyui'),
  onProductionDownloads: listener => subscribe('launcher:production-downloads-state', listener),
  inspectManagement: () => call('inspect-management'),
  prepareManagement: intent => call('prepare-management', intent),
  applyManagement: hash => call('apply-management', hash),
  cancelManagement: () => call('cancel-management'),
  rollbackManagement: () => call('rollback-management'),
  recoverManagement: () => call('recover-management'),
  runManagementFixture: () => call('management-fixture'),
  onManagement: listener => subscribe('launcher:management-state', listener),
  onManagementFixture: listener => subscribe('launcher:management-fixture-state', listener),
  runLevelBSandbox: () => call('level-b-sandbox'),
  checkDistribution: () => call('check-distribution'),
  runDistributionSandbox: () => call('distribution-sandbox'),
  cancelDistribution: () => call('cancel-distribution'),
  rollbackDistribution: () => call('rollback-distribution'),
  recoverDistribution: () => call('recover-distribution'),
  onDistribution: listener => subscribe<DistributionState>('launcher:distribution-state', listener),
  status: () => call('status'),
  scan: () => call('scan'),
  chooseDirectory: () => call('choose'),
  setChannel: (channel: Channel) => call('channel', channel),
  backup: () => call('backup'),
  play: () => call('play'),
  checkUpdate: () => call('check-update'),
  downloadUpdate: () => call('download-update'),
  installUpdate: () => call('install-update'),
  deferUpdate: () => call('defer-update'),
  scanModpack: () => call('scan-modpack'),
  cancelModpackScan: () => call('cancel-modpack'),
  runInstallerSandbox: () => call('installer-sandbox'),
  cancelInstallerSandbox: () => call('cancel-installer-sandbox'),
  onInstaller: listener => subscribe<InstallerDemoState>('launcher:installer-state', listener),
  onModpack: listener => subscribe<ModpackState>('launcher:modpack-state', listener),
  onUpdate: listener => subscribe<LauncherUpdate>('launcher:update-state', listener),
};

contextBridge.exposeInMainWorld('launcher', Object.freeze(api));
