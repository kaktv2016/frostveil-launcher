export type ErrorSeverity = 'info' | 'warning' | 'error' | 'security';

export type RecoveryActionId =
  | 'none'
  | 'select-folder'
  | 'rescan'
  | 'verify-full'
  | 'open-installation'
  | 'open-updates'
  | 'open-diagnostics'
  | 'open-settings'
  | 'retry'
  | 'return-to-game'
  | 'open-crash-logs'
  | 'export-support'
  | 'cancel';

export const ALLOWED_RECOVERY_ACTIONS: ReadonlySet<RecoveryActionId> = new Set([
  'none',
  'select-folder',
  'rescan',
  'verify-full',
  'open-installation',
  'open-updates',
  'open-diagnostics',
  'open-settings',
  'retry',
  'return-to-game',
  'open-crash-logs',
  'export-support',
  'cancel',
]);

export interface LauncherError {
  code: string;
  severity: ErrorSeverity;
  recoverable: boolean;
  messageKey: string;
  params?: Record<string, string | number>;
  suggestedAction: RecoveryActionId;
  operationId: string;
  technicalDetails?: string;
}

export const IPC_ERROR_MARKER = 'FV_ERR:';

export function stripElectronIpcPrefix(raw: string): string {
  let text = raw.trim();
  const pattern = /^Error invoking remote method ['"][^'"]+['"]:\s*(?:Error:\s*)*/i;
  while (pattern.test(text)) {
    text = text.replace(pattern, '').trim();
  }
  if (/^Error:\s*/i.test(text)) {
    text = text.replace(/^Error:\s*/i, '').trim();
  }
  return text;
}

export function redactSensitiveText(input: string): string {
  if (!input) return '';
  let out = input;
  // Redact Windows user profile directory names (including usernames with spaces)
  out = out.replace(/([A-Za-z]:[\\/]+Users[\\/]+)([^\\/"'<>|\r\n]+)/gi, '$1<user>');
  out = out.replace(/(\/home\/)([^/"'<>|\r\n]+)/gi, '$1<user>');
  // Redact SteamID64 (17-digit 7656119xxxxxxxxxx)
  out = out.replace(/\b7656119\d{10}\b/g, '<steamid>');
  // Redact bearer / auth tokens / hex secrets >= 32 chars following token-like labels
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1<redacted>');
  out = out.replace(/((?:token|secret|apikey|api_key|password|authorization|cookie)\s*[:=]\s*['"]?)([^\s'",;}{]+)/gi, '$1<redacted>');
  // Redact non-loopback private IPv4 addresses (10.x, 192.168.x, 172.16-31.x)
  out = out.replace(/\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g, '<private-ip>');
  return out.slice(0, 1024);
}

let opSeq = 0;
export function nextOperationId(prefix = 'op'): string {
  opSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${opSeq}`;
}

export function classifyError(err: unknown, operationId = nextOperationId()): LauncherError {
  if (err && typeof err === 'object' && 'code' in err && 'messageKey' in err && 'severity' in err) {
    const existing = err as LauncherError;
    return {
      ...existing,
      suggestedAction: ALLOWED_RECOVERY_ACTIONS.has(existing.suggestedAction) ? existing.suggestedAction : 'none',
      operationId: existing.operationId || operationId,
      technicalDetails: existing.technicalDetails ? redactSensitiveText(existing.technicalDetails) : undefined,
    };
  }

  const rawText = err instanceof Error ? err.message : typeof err === 'string' ? err : 'Operation failed';
  const markerIndex = rawText.indexOf(IPC_ERROR_MARKER);
  if (markerIndex >= 0) {
    try {
      const parsed = JSON.parse(rawText.slice(markerIndex + IPC_ERROR_MARKER.length)) as LauncherError;
      if (parsed && typeof parsed.code === 'string' && typeof parsed.messageKey === 'string') {
        return classifyError(parsed, operationId);
      }
    } catch {
      /* fall through to text classification */
    }
  }

  const clean = stripElectronIpcPrefix(rawText);
  const redacted = redactSensitiveText(clean);
  const lower = clean.toLowerCase();

  if (lower.includes('a launch is already in progress')) {
    return {
      code: 'FV-LAUNCH-002',
      severity: 'info',
      recoverable: true,
      messageKey: 'err.launchInProgress',
      suggestedAction: 'none',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (
    lower.includes('already running') ||
    lower.includes('close skyrim/skse') ||
    lower.includes('skyrim/skse is running') ||
    lower.includes('game is currently running')
  ) {
    return {
      code: 'FV-LAUNCH-001',
      severity: 'warning',
      recoverable: true,
      messageKey: 'err.gameRunning',
      suggestedAction: 'return-to-game',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (lower.includes('game process state is unknown')) {
    return {
      code: 'FV-LAUNCH-003',
      severity: 'warning',
      recoverable: true,
      messageKey: 'err.gameStateUnknown',
      suggestedAction: 'rescan',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (lower.includes('another operation is in progress') || lower.includes('preparation is already running')) {
    return {
      code: 'FV-BUSY-001',
      severity: 'info',
      recoverable: true,
      messageKey: 'err.operationBusy',
      suggestedAction: 'none',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (lower.includes('insufficient disk space') || lower.includes('enospc') || lower.includes('not enough space')) {
    return {
      code: 'FV-DISK-001',
      severity: 'error',
      recoverable: true,
      messageKey: 'err.insufficientDisk',
      suggestedAction: 'open-installation',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (
    lower.includes('signature') ||
    lower.includes('tamper') ||
    lower.includes('sha-256') ||
    lower.includes('sha256') ||
    lower.includes('rollback') ||
    lower.includes('integrity') ||
    lower.includes('untrusted') ||
    lower.includes('path traversal') ||
    lower.includes('symlink') ||
    lower.includes('reparse') ||
    lower.includes('unauthorized ipc')
  ) {
    return {
      code: 'FV-SEC-001',
      severity: 'security',
      recoverable: true,
      messageKey: 'err.securityIntegrity',
      suggestedAction: 'verify-full',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (lower.includes('expired') || lower.includes('invalid/expired runtime policy')) {
    return {
      code: 'FV-POLICY-001',
      severity: 'security',
      recoverable: true,
      messageKey: 'err.policyExpired',
      suggestedAction: 'open-updates',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (lower.includes('unreviewed installation assets')) {
    return {
      code: 'FV-MOD-001',
      severity: 'warning',
      recoverable: true,
      messageKey: 'err.unreviewedAssets',
      suggestedAction: 'open-diagnostics',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (
    lower.includes('select your') ||
    lower.includes('select a game') ||
    lower.includes('no installation selected') ||
    lower.includes('no steam installation')
  ) {
    return {
      code: 'FV-DIR-001',
      severity: 'warning',
      recoverable: true,
      messageKey: 'err.noDirectory',
      suggestedAction: 'select-folder',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (lower.includes('incompatible or unverified')) {
    return {
      code: 'FV-SCAN-001',
      severity: 'warning',
      recoverable: true,
      messageKey: 'err.installationUnverified',
      suggestedAction: 'open-installation',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (lower.includes('finish launcher update')) {
    return {
      code: 'FV-UPD-001',
      severity: 'info',
      recoverable: true,
      messageKey: 'err.updateInProgress',
      suggestedAction: 'open-updates',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (lower.includes('cancel') || lower.includes('aborted')) {
    return {
      code: 'FV-CANCEL-001',
      severity: 'info',
      recoverable: true,
      messageKey: 'err.cancelled',
      suggestedAction: 'none',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (
    lower.includes('http ') ||
    lower.includes('fetch') ||
    lower.includes('network') ||
    lower.includes('timeout') ||
    lower.includes('econn') ||
    lower.includes('enotfound') ||
    lower.includes('502') ||
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('416')
  ) {
    return {
      code: 'FV-NET-001',
      severity: 'error',
      recoverable: true,
      messageKey: 'err.networkFailure',
      suggestedAction: 'retry',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (lower.includes('beta is disabled')) {
    return {
      code: 'FV-CHAN-001',
      severity: 'info',
      recoverable: true,
      messageKey: 'err.betaDisabled',
      suggestedAction: 'none',
      operationId,
      technicalDetails: redacted,
    };
  }
  if (lower.includes('real game launch blocked in fixture smoke')) {
    return {
      code: 'FV-SMOKE-001',
      severity: 'info',
      recoverable: true,
      messageKey: 'err.smokeLaunchBlocked',
      suggestedAction: 'none',
      operationId,
      technicalDetails: redacted,
    };
  }

  return {
    code: 'FV-UNKNOWN-001',
    severity: 'error',
    recoverable: true,
    messageKey: 'err.unknown',
    suggestedAction: 'open-diagnostics',
    operationId,
    technicalDetails: redacted,
  };
}

export function formatIpcErrorMessage(err: LauncherError): string {
  return `${err.technicalDetails || err.code} ${IPC_ERROR_MARKER}${JSON.stringify(err)}`;
}

export function parseIpcError(err: unknown): LauncherError {
  return classifyError(err);
}
