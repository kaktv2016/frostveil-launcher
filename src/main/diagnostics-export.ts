import fs from 'node:fs/promises';
import path from 'node:path';
import type {Dashboard} from '../shared/contracts';
import {redactSensitiveText} from '../shared/errors';
import {noLinks} from './files';

export const MAX_SUPPORT_BUNDLE_BYTES = 2 * 1024 * 1024; // 2 MiB hard ceiling
const MAX_EVENTS_EXPORT = 200;

export interface RedactedSupportBundle {
  schemaVersion: 1;
  generatedAt: string;
  launcherVersion: string;
  platform: string;
  arch: string;
  settings: {
    schemaVersion?: number;
    channel: string;
    language?: string;
    closeBehavior?: string;
    minimizeOnLaunch?: boolean;
    restoreOnExit?: boolean;
    resourceSaver?: boolean;
    downloadLimitKBps?: number;
    discordRpc?: boolean;
    reducedMotion?: boolean;
    lowPerformanceMode?: boolean;
    startupAnimation?: boolean;
    hasDirectory: boolean;
  };
  gameLifecycle?: {
    phase: string;
    managed: boolean;
    exitCode: number | null;
    crashReason?: string;
  };
  scan?: {
    ready: boolean;
    runtime: string;
    skseLoader: string;
    skseRuntime: string;
    scannedAt: string;
    fileCount: number;
    errorCount: number;
    errors: string[];
  };
  serverStatus?: {
    state: string;
    mode: string;
    apiRttMs?: number;
    checkedAt?: string;
    error?: string;
  };
  metadataHealth?: Dashboard['metadataHealth'];
  launcherUpdate?: {
    state: string;
    installedVersion: string;
    availableVersion?: string;
    verification?: string;
    message: string;
  };
  events: string[];
  redactionPolicy: string;
}

export function buildRedactedSupportBundle(
  state: Dashboard,
  extraLogLines: string[] = []
): RedactedSupportBundle {
  const combinedEvents = [...state.events, ...extraLogLines]
    .slice(0, MAX_EVENTS_EXPORT)
    .map(line => redactSensitiveText(line));

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    launcherVersion: state.version,
    platform: process.platform,
    arch: process.arch,
    settings: {
      schemaVersion: state.settings.schemaVersion,
      channel: state.settings.channel,
      language: state.settings.language,
      closeBehavior: state.settings.closeBehavior,
      minimizeOnLaunch: state.settings.minimizeOnLaunch,
      restoreOnExit: state.settings.restoreOnExit,
      resourceSaver: state.settings.resourceSaver,
      downloadLimitKBps: state.settings.downloadLimitKBps,
      discordRpc: state.settings.discordRpc,
      reducedMotion: state.settings.reducedMotion,
      lowPerformanceMode: state.settings.lowPerformanceMode,
      startupAnimation: state.settings.startupAnimation,
      hasDirectory: Boolean(state.settings.directory),
    },
    gameLifecycle: state.gameLifecycle
      ? {
          phase: state.gameLifecycle.phase,
          managed: state.gameLifecycle.managed,
          exitCode: state.gameLifecycle.exitCode,
          crashReason: state.gameLifecycle.crashEvidence?.reason,
        }
      : undefined,
    scan: state.scan
      ? {
          ready: state.scan.ready,
          runtime: state.scan.runtime,
          skseLoader: state.scan.skseLoader,
          skseRuntime: state.scan.skseRuntime,
          scannedAt: state.scan.scannedAt,
          fileCount: state.scan.files.length,
          errorCount: state.scan.errors.length,
          errors: state.scan.errors.slice(0, 20).map(redactSensitiveText),
        }
      : undefined,
    serverStatus: state.serverStatus
      ? {
          state: state.serverStatus.state,
          mode: state.serverStatus.mode,
          apiRttMs: state.serverStatus.apiRttMs ?? state.serverStatus.pingMs,
          checkedAt: state.serverStatus.checkedAt,
          error: state.serverStatus.error ? redactSensitiveText(state.serverStatus.error) : undefined,
        }
      : undefined,
    metadataHealth: state.metadataHealth,
    launcherUpdate: state.launcherUpdate
      ? {
          state: state.launcherUpdate.state,
          installedVersion: state.launcherUpdate.installedVersion,
          availableVersion: state.launcherUpdate.availableVersion,
          verification: state.launcherUpdate.verification,
          message: redactSensitiveText(state.launcherUpdate.message),
        }
      : undefined,
    events: combinedEvents,
    redactionPolicy:
      'Usernames, local user paths, SteamID64, auth tokens, private IPs, VDFs, auth keys, and raw .dmp crash dumps are excluded/redacted. Manual export only.',
  };
}

export function buildDiagnosticSummaryText(state: Dashboard): string {
  const bundle = buildRedactedSupportBundle(state);
  const lines = [
    `Frostveil Launcher v${bundle.launcherVersion} (${bundle.platform}/${bundle.arch})`,
    `Generated: ${bundle.generatedAt}`,
    `Scan Ready: ${bundle.scan ? (bundle.scan.ready ? 'YES' : 'NO') : 'NOT SCANNED'} · Runtime: ${bundle.scan?.runtime ?? '—'} · SKSE: ${bundle.scan?.skseRuntime ?? '—'}`,
    `Game State: ${bundle.gameLifecycle?.phase ?? 'IDLE'} · Realm: ${bundle.serverStatus?.state ?? 'not-tested'}`,
    `Policy Health: ${bundle.metadataHealth?.runtimeStatus ?? 'unknown'} (${bundle.metadataHealth?.runtimeHoursRemaining ?? '—'}h)`,
    `Recent Events (${Math.min(5, bundle.events.length)}):`,
    ...bundle.events.slice(0, 5).map(e => `  - ${e}`),
  ];
  return lines.join('\n');
}

export function serializeRedactedSupportBundle(
  state: Dashboard,
  extraLogLines: string[] = []
): {json: string; bytes: number; redactionPolicy: string} {
  const bundle = buildRedactedSupportBundle(state, extraLogLines);
  let serialized = JSON.stringify(bundle, null, 2);
  let buf = Buffer.from(serialized, 'utf8');
  if (buf.length > MAX_SUPPORT_BUNDLE_BYTES) {
    bundle.events = bundle.events.slice(0, 20);
    serialized = JSON.stringify(bundle, null, 2);
    buf = Buffer.from(serialized, 'utf8');
  }
  if (buf.length > MAX_SUPPORT_BUNDLE_BYTES) {
    throw Error('Support bundle exceeds 2 MiB maximum size bound');
  }
  return {json: serialized, bytes: buf.length, redactionPolicy: bundle.redactionPolicy};
}

export async function writeRedactedSupportBundle(
  destinationPath: string,
  state: Dashboard,
  extraLogLines: string[] = []
): Promise<{path: string; bytes: number}> {
  if (!path.isAbsolute(destinationPath)) throw Error('Export destination must be an absolute path');
  try {
    await noLinks(destinationPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const {json, bytes} = serializeRedactedSupportBundle(state, extraLogLines);
  await fs.writeFile(destinationPath, json, 'utf8');
  return {path: destinationPath, bytes};
}
