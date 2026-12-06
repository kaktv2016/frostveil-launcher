import type {
  CloseBehavior,
  CommunityFeedState,
  DiscoveredLibrary,
  DiscordPresenceState,
  GameLifecycleSnapshot,
  Language,
  OperationProgress,
  PreDownloadState,
  WindowBounds,
  WindowVisibilityState,
} from './lifecycle';

export type Channel = 'stable' | 'beta';
export type FileStatus = 'LOCAL BASELINE MATCH' | 'MISSING' | 'DIFFERENT' | 'UNVERIFIED';
export interface BaselineFile {
  path: string;
  size: number;
  sha256: string;
  component: 'game' | 'skse' | 'client' | 'configuration';
}
export interface Profile {
  id: string;
  runtime: string;
  skseVersion: string;
  skseDll: string;
  evidence: string;
  files: BaselineFile[];
  backupFiles: string[];
}
export interface Scan {
  directory: string;
  ready: boolean;
  runtime: string;
  skseLoader: string;
  skseRuntime: string;
  nativeLauncherAvailable: boolean;
  files: Array<BaselineFile & {status: FileStatus}>;
  errors: string[];
  scannedAt: string;
}
export interface Settings {
  schemaVersion?: 2;
  directory: string;
  channel: Channel;
  language?: Language;
  closeBehavior?: CloseBehavior;
  minimizeOnLaunch?: boolean;
  restoreOnExit?: boolean;
  resourceSaver?: boolean;
  startWithWindows?: boolean;
  downloadLimitKBps?: number;
  wallpaperId?: string;
  notificationsEnabled?: boolean;
  notificationSound?: boolean;
  discordRpc?: boolean;
  reducedMotion?: boolean;
  lowPerformanceMode?: boolean;
  startupAnimation?: boolean;
  windowBounds?: WindowBounds;
}
export interface BackupResult {
  directory: string;
  manifest: string;
  files: number;
  bytes: number;
  verified: boolean;
  skipped: string[];
}
export interface UpdateState {
  launcher: 'NOT CONFIGURED' | 'NOT AVAILABLE IN L1';
  modpack: 'NOT AVAILABLE IN L1';
  channel: Channel;
}
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'up-to-date'
  | 'deferred'
  | 'error'
  | 'unsupported';
export interface LauncherUpdate {
  state: UpdatePhase;
  installedVersion: string;
  availableVersion?: string;
  releaseNotes?: string;
  message: string;
  progress?: {percent: number; transferred: number; total: number; bytesPerSecond: number};
  canDownload: boolean;
  canInstall: boolean;
  source: string;
  publisherTrust?: string;
  verification?: string;
  keyId?: string;
  minimumLauncherVersion?: string;
  recoveryFallback?: string;
}
export interface Dashboard {
  runtimePreparation?: import('./runtime-contracts').RuntimePreparationState;
  storage?: import('./storage-contracts').StorageSummary;
  serverStatus?: import('./server-contracts').ServerLiveStatus;
  metadataHealth?: import('./server-contracts').MetadataHealth;
  gameLifecycle?: GameLifecycleSnapshot;
  operationProgress?: OperationProgress | null;
  discoveredLibraries?: DiscoveredLibrary[];
  preDownload?: PreDownloadState;
  communityFeed?: CommunityFeedState;
  discordPresence?: DiscordPresenceState;
  devMode?: boolean;
  smokeMode?: boolean;
  windowMaximized?: boolean;
  windowPaused?: boolean;
  productionDownloads?: import('./management-contracts').ProductionDownloadState;
  graphicsPack?: import('../main/management/graphics-pack').GraphicsPackState;
  externalMod?: {
    name: string;
    files: Array<{name: string; verified: boolean}>;
    filesVerified: boolean;
    light: boolean;
    installation: 'BLOCKED';
    message: string;
  };
  management?: import('./management-contracts').ManagementState;
  managementFixture?: {phase: string; message: string; stage: string; checks: string[]};
  version: string;
  settings: Settings;
  scan: Scan | null;
  backup: BackupResult | null;
  launcherUpdate?: LauncherUpdate;
  modpack?: import('./modpack-contracts').ModpackState;
  installer?: import('./installer-contracts').InstallerDemoState;
  distribution?: import('./distribution-contracts').DistributionState;
  events: string[];
}
export interface LauncherApi {
  inspectRuntime(): Promise<Dashboard>;
  verifyRuntime(): Promise<Dashboard>;
  prepareRuntime(): Promise<Dashboard>;
  cancelRuntime(): Promise<Dashboard>;
  inspectStorage(): Promise<Dashboard>;
  cleanStorage(categories?: import('./storage-contracts').CleanableStorageCategoryId[]): Promise<Dashboard>;
  checkServerStatus(): Promise<Dashboard>;
  minimizeWindow(): Promise<Dashboard>;
  maximizeWindow(): Promise<Dashboard>;
  closeWindow(): Promise<Dashboard>;
  updateSettings(patch: Partial<Omit<Settings, 'schemaVersion'>>): Promise<Dashboard>;
  selectDiscoveredLibrary(libraryPath: string): Promise<Dashboard>;
  returnToGame(): Promise<{ok: boolean; message: string}>;
  requestCloseGame(): Promise<{ok: boolean; message: string}>;
  dismissCrashNotice(): Promise<Dashboard>;
  pauseDownload(): Promise<Dashboard>;
  resumeDownload(): Promise<Dashboard>;
  checkPreDownload(): Promise<Dashboard>;
  startPreDownload(): Promise<Dashboard>;
  cancelPreDownload(): Promise<Dashboard>;
  applyPreDownload(): Promise<Dashboard>;
  copyDiagnosticSummary(): Promise<{ok: boolean; summary: string}>;
  previewSupportBundle(): Promise<{ok: boolean; json: string; bytes: number; redactionPolicy: string}>;
  exportSupportBundle(): Promise<{ok: boolean; cancelled?: boolean; path?: string; bytes?: number}>;
  openGameFolder(): Promise<{ok: boolean}>;
  openLogsFolder(): Promise<{ok: boolean}>;
  refreshCommunityFeed(): Promise<Dashboard>;
  openCommunityLink(url: string): Promise<{ok: boolean}>;
  onRuntimePreparation(listener: (state: import('./runtime-contracts').RuntimePreparationState) => void): () => void;
  onServerStatus(listener: (state: import('./server-contracts').ServerLiveStatus) => void): () => void;
  onGameState(listener: (state: GameLifecycleSnapshot) => void): () => void;
  onWindowVisibility(listener: (state: WindowVisibilityState) => void): () => void;
  onOperationProgress(listener: (state: OperationProgress | null) => void): () => void;
  onPreDownload(listener: (state: PreDownloadState) => void): () => void;
  downloadServerFiles(): Promise<Dashboard>;
  cancelServerFiles(): Promise<Dashboard>;
  downloadGraphicsPack(): Promise<Dashboard>;
  cancelGraphicsPack(): Promise<Dashboard>;
  onGraphicsPack(listener: (state: import('../main/management/graphics-pack').GraphicsPackState) => void): () => void;
  openSkyUISource(): Promise<Dashboard>;
  inspectSkyUI(): Promise<Dashboard>;
  onProductionDownloads(listener: (state: import('./management-contracts').ProductionDownloadState) => void): () => void;
  inspectManagement(): Promise<Dashboard>;
  prepareManagement(intent: import('./management-contracts').ManagementIntent): Promise<Dashboard>;
  applyManagement(planHash: string): Promise<Dashboard>;
  cancelManagement(): Promise<Dashboard>;
  rollbackManagement(): Promise<Dashboard>;
  recoverManagement(): Promise<Dashboard>;
  runManagementFixture(): Promise<Dashboard>;
  onManagement(listener: (state: import('./management-contracts').ManagementState) => void): () => void;
  onManagementFixture(listener: (state: NonNullable<Dashboard['managementFixture']>) => void): () => void;
  runLevelBSandbox(): Promise<Dashboard>;
  checkDistribution(): Promise<Dashboard>;
  runDistributionSandbox(): Promise<Dashboard>;
  cancelDistribution(): Promise<Dashboard>;
  rollbackDistribution(): Promise<Dashboard>;
  recoverDistribution(): Promise<Dashboard>;
  onDistribution(listener: (state: import('./distribution-contracts').DistributionState) => void): () => void;
  status(): Promise<Dashboard>;
  scan(): Promise<Dashboard>;
  chooseDirectory(): Promise<Dashboard>;
  setChannel(channel: Channel): Promise<Dashboard>;
  backup(): Promise<Dashboard>;
  play(): Promise<Dashboard>;
  checkUpdate(): Promise<Dashboard>;
  downloadUpdate(): Promise<Dashboard>;
  installUpdate(): Promise<Dashboard>;
  deferUpdate(): Promise<Dashboard>;
  scanModpack(): Promise<Dashboard>;
  cancelModpackScan(): Promise<Dashboard>;
  runInstallerSandbox(): Promise<Dashboard>;
  cancelInstallerSandbox(): Promise<Dashboard>;
  onInstaller(listener: (state: import('./installer-contracts').InstallerDemoState) => void): () => void;
  onModpack(listener: (state: import('./modpack-contracts').ModpackState) => void): () => void;
  onUpdate(listener: (state: LauncherUpdate) => void): () => void;
}
export type {PackFile, PackManifest} from './modpack-contracts';
export interface SignedManifestEnvelope {
  keyId: string;
  payloadBase64: string;
  signatureBase64: string;
}
export interface FutureUpdates {
  github: {owner: string; repository: string} | null;
  trustedManifestKeys: Readonly<Record<string, string>>;
}
