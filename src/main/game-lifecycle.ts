import {spawn, type ChildProcess} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {
  initialGameLifecycle,
  type CrashEvidence,
  type GameLifecyclePhase,
  type GameLifecycleSnapshot,
} from '../shared/lifecycle';

export type PollingMode = 'normal' | 'resource-saver' | 'paused';

export interface ProcessInfo {
  pid: number;
  name: string;
  exePath: string | null;
  creationTimeMs: number | null;
  hasMainWindow?: boolean;
  mainWindowHandle?: number | null;
}

export interface VerifiedProcessTarget {
  pid: number;
  creationTimeMs: number | null;
  exePath: string | null;
}

export interface WindowActionResult {
  ok: boolean;
  message: string;
}

export interface ProcessInspector {
  listProcesses(names: readonly string[]): Promise<ProcessInfo[]>;
  dispose?(): Promise<void> | void;
}

export interface WindowController {
  focusWindow(target: VerifiedProcessTarget): Promise<WindowActionResult>;
  requestGracefulClose(target: VerifiedProcessTarget): Promise<WindowActionResult>;
  dispose?(): Promise<void> | void;
}

export interface CrashLogEntry {
  path: string;
  mtimeMs: number;
}

export interface CrashLogReader {
  findFreshCrashLog(sinceMs: number, gameDirectory?: string | null): Promise<CrashLogEntry | null>;
}

export interface GameLifecycleMonitorOptions {
  inspector?: ProcessInspector;
  windowController?: WindowController;
  crashLogReader?: CrashLogReader;
  now?: () => number;
  gameProcessNames?: readonly string[];
  loaderProcessNames?: readonly string[];
  launchTimeoutMs?: number;
  creationSkewMs?: number;
  earlyCrashWindowMs?: number;
  shortSessionWindowMs?: number;
  intervals?: {
    idleNormalMs?: number;
    idleResourceSaverMs?: number;
    launchingNormalMs?: number;
    launchingResourceSaverMs?: number;
    runningNormalMs?: number;
    runningResourceSaverMs?: number;
  };
}

const DEFAULT_GAME_PROCESS_NAMES = ['SkyrimSE'] as const;
const DEFAULT_LOADER_PROCESS_NAMES = ['skse64_loader'] as const;
const DEFAULT_LAUNCH_TIMEOUT_MS = 60_000;
const DEFAULT_CREATION_SKEW_MS = 5_000;
const DEFAULT_EARLY_CRASH_WINDOW_MS = 10_000;
const DEFAULT_SHORT_SESSION_WINDOW_MS = 20_000;
const CREATION_TIME_TOLERANCE_MS = 50;

const UNSAFE_WRITE_PHASES: ReadonlySet<GameLifecyclePhase> = new Set([
  'LAUNCHING',
  'RUNNING_MANAGED',
  'RUNNING_EXTERNAL',
  'EXITING',
  'UNKNOWN',
]);

const ACTIVE_GAME_PHASES: ReadonlySet<GameLifecyclePhase> = new Set([
  'LAUNCHING',
  'RUNNING_MANAGED',
  'RUNNING_EXTERNAL',
  'EXITING',
]);

const SAFE_PROCESS_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Canonicalize a Windows executable path for case-insensitive identity checks.
 */
export function canonicalizeExePath(exePath: string | null | undefined): string {
  if (!exePath || typeof exePath !== 'string') return '';
  let trimmed = exePath.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('\\\\?\\')) {
    trimmed = trimmed.slice(4);
  }
  const normalized = path.win32.normalize(trimmed.replace(/\//g, '\\'));
  return normalized.toLowerCase();
}

export function exePathsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const ca = canonicalizeExePath(a);
  const cb = canonicalizeExePath(b);
  return ca.length > 0 && cb.length > 0 && ca === cb;
}

export function normalizeProcessName(name: string): string {
  return name.trim().replace(/\.exe$/i, '').toLowerCase();
}

function sameProcessInstance(
  a: {pid: number | null; creationTimeMs: number | null; exePath: string | null},
  b: {pid: number | null; creationTimeMs: number | null; exePath: string | null},
): boolean {
  if (a.pid === null || b.pid === null || a.pid !== b.pid) return false;
  if (a.creationTimeMs !== null && b.creationTimeMs !== null) {
    if (Math.abs(a.creationTimeMs - b.creationTimeMs) > CREATION_TIME_TOLERANCE_MS) {
      return false;
    }
  } else if (a.creationTimeMs !== b.creationTimeMs) {
    return false;
  }
  if (a.exePath !== null && b.exePath !== null) {
    if (!exePathsMatch(a.exePath, b.exePath)) return false;
  } else if (a.exePath !== b.exePath) {
    return false;
  }
  return true;
}

function cloneSnapshot(snapshot: GameLifecycleSnapshot): GameLifecycleSnapshot {
  return {
    ...snapshot,
    crashEvidence: snapshot.crashEvidence ? {...snapshot.crashEvidence} : undefined,
  };
}

function snapshotMeaningfullyEqual(a: GameLifecycleSnapshot, b: GameLifecycleSnapshot): boolean {
  if (
    a.phase !== b.phase ||
    a.pid !== b.pid ||
    a.creationTimeMs !== b.creationTimeMs ||
    a.exePath !== b.exePath ||
    a.startedAt !== b.startedAt ||
    a.exitedAt !== b.exitedAt ||
    a.exitCode !== b.exitCode ||
    a.managed !== b.managed ||
    a.canPlay !== b.canPlay ||
    a.canReturnToGame !== b.canReturnToGame ||
    a.canRequestClose !== b.canRequestClose
  ) {
    return false;
  }
  const ca = a.crashEvidence;
  const cb = b.crashEvidence;
  if (!ca && !cb) return true;
  if (!ca || !cb) return false;
  return (
    ca.reason === cb.reason &&
    ca.elapsedMs === cb.elapsedMs &&
    ca.exitCode === cb.exitCode &&
    ca.logPath === cb.logPath &&
    ca.logTimestamp === cb.logTimestamp
  );
}

/**
 * Default read-only crash log scanner for CrashLogger, NetScriptFramework, and SkyrimPlatform.
 * Never deletes, modifies, or uploads any file.
 */
export class DefaultCrashLogReader implements CrashLogReader {
  private readonly extraDirs: readonly string[];

  constructor(options?: {extraDirs?: readonly string[]}) {
    this.extraDirs = options?.extraDirs ?? [];
  }

  async findFreshCrashLog(sinceMs: number, gameDirectory?: string | null): Promise<CrashLogEntry | null> {
    const candidateDirs: string[] = [...this.extraDirs];
    const home = os.homedir();
    if (home) {
      candidateDirs.push(path.join(home, 'Documents', 'My Games', 'Skyrim Special Edition', 'SKSE'));
      candidateDirs.push(path.join(home, 'Documents', 'My Games', 'Skyrim Special Edition', 'SKSE', 'Crashlogs'));
    }
    if (gameDirectory) {
      candidateDirs.push(path.join(gameDirectory, 'Data', 'NetScriptFramework', 'Crash'));
      candidateDirs.push(path.join(gameDirectory, 'Data', 'SKSE', 'Plugins'));
      candidateDirs.push(path.join(gameDirectory, 'Data', 'Platform', 'Logs'));
    }

    let newest: CrashLogEntry | null = null;
    for (const dir of candidateDirs) {
      let entries: string[];
      try {
        entries = await fs.readdir(dir);
      } catch {
        continue;
      }

      for (const name of entries) {
        const lower = name.toLowerCase();
        // Real CrashLogger SSE crash dumps are named crash-YYYY-MM-DD-HH-MM-SS.log;
        // CrashLogger.log itself is an always-written normal startup log and must be marker-checked.
        const isExplicitCrashFile =
          /^crash[-_.].*\.(log|txt|dmp)$/i.test(name) ||
          lower === 'crash.log';
        const isMarkerScannedLog =
          /^skyrimplatform.*\.log$/i.test(name) ||
          /^crashlogger.*\.(log|txt)$/i.test(name);
        if (!isExplicitCrashFile && !isMarkerScannedLog) continue;

        const fullPath = path.join(dir, name);
        let stat;
        try {
          stat = await fs.stat(fullPath);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.mtimeMs < sinceMs) continue;

        if (isMarkerScannedLog && !isExplicitCrashFile) {
          const hasFatal = await this.fileContainsCrashMarker(fullPath);
          if (!hasFatal) continue;
        }

        if (!newest || stat.mtimeMs > newest.mtimeMs) {
          newest = {path: fullPath, mtimeMs: stat.mtimeMs};
        }
      }
    }

    return newest;
  }

  private async fileContainsCrashMarker(filePath: string): Promise<boolean> {
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(filePath, 'r');
      const stat = await handle.stat();
      const readSize = Math.min(stat.size, 16 * 1024);
      if (readSize <= 0) return false;
      const offset = Math.max(0, stat.size - readSize);
      const buffer = Buffer.alloc(readSize);
      await handle.read(buffer, 0, readSize, offset);
      const text = buffer.toString('utf8');
      return /unhandled exception|exception_access_violation|fatal error|crash dump/i.test(text);
    } catch {
      return false;
    } finally {
      await handle?.close().catch(() => {});
    }
  }
}

const POWERSHELL_EXE = path.join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);

/**
 * Persistent warm Windows PowerShell worker using strictly read-only process metadata
 * and non-destructive Win32 window messaging (SetForegroundWindow / PostMessageW WM_CLOSE).
 *
 * Security & Anti-Cheat invariants:
 * - Never calls TerminateProcess, Process.Kill, Stop-Process, or taskkill /F.
 * - Never opens target process with PROCESS_VM_READ or injects DLLs.
 * - Never evaluates untrusted input as PowerShell source (JSON-line protocol only).
 */
const WORKER_POWERSHELL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

$script:win32Loaded = $false
function Ensure-Win32 {
  if ($script:win32Loaded) { return }
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class FrostveilWin32 {
  public const int SW_SHOW = 5;
  public const int SW_RESTORE = 9;
  public const uint WM_CLOSE = 0x0010;
  public const uint GW_OWNER = 4;
  public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

  public static string QueryProcessImagePathLimited(int pid) {
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      uint size = 1024;
      StringBuilder sb = new StringBuilder((int)size);
      if (QueryFullProcessImageNameW(h, 0, sb, ref size)) {
        return sb.ToString();
      }
      return null;
    } finally {
      CloseHandle(h);
    }
  }

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

  public static IntPtr FindTopWindow(int pid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hWnd, lParam) => {
      uint winPid = 0;
      GetWindowThreadProcessId(hWnd, out winPid);
      if ((int)winPid == pid && IsWindowVisible(hWnd) && GetWindow(hWnd, GW_OWNER) == IntPtr.Zero) {
        found = hWnd;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
  $script:win32Loaded = $true
}

function Normalize-PathKey([string]$p) {
  if ([string]::IsNullOrWhiteSpace($p)) { return '' }
  $t = $p.Trim()
  if ($t.StartsWith('\\?\')) { $t = $t.Substring(4) }
  return [System.IO.Path]::GetFullPath($t).ToLowerInvariant()
}

function Get-ProcessMeta([System.Diagnostics.Process]$p) {
  Ensure-Win32
  $ct = $null
  $ep = $null
  try { $ct = [int64]([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } catch {}
  try { $ep = [FrostveilWin32]::QueryProcessImagePathLimited([int]$p.Id) } catch {}
  if (-not $ep -or $null -eq $ct) {
    try {
      $cim = Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = " + [int]$p.Id) -Property ExecutablePath,CreationDate -ErrorAction SilentlyContinue
      if ($cim) {
        if (-not $ep -and $cim.ExecutablePath) { $ep = [string]$cim.ExecutablePath }
        if ($null -eq $ct -and $cim.CreationDate) {
          $ct = [int64]([DateTimeOffset]$cim.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds()
        }
      }
    } catch {}
  }
  $hwndVal = 0L
  try {
    if ($p.MainWindowHandle -ne [IntPtr]::Zero) { $hwndVal = $p.MainWindowHandle.ToInt64() }
  } catch {}
  return @{
    pid = [int]$p.Id
    name = [string]$p.ProcessName
    exePath = $ep
    creationTimeMs = $ct
    hasMainWindow = ($hwndVal -ne 0L)
    mainWindowHandle = $hwndVal
  }
}

function Resolve-VerifiedWindow($req) {
  Ensure-Win32
  $targetPid = [int]$req.pid
  $p = $null
  try {
    $p = [System.Diagnostics.Process]::GetProcessById($targetPid)
    $meta = Get-ProcessMeta $p
    if ($null -ne $req.creationTimeMs -and $null -ne $meta.creationTimeMs) {
      if ([Math]::Abs([int64]$meta.creationTimeMs - [int64]$req.creationTimeMs) -gt 50) {
        return @{ ok = $false; message = 'Process identity mismatch (creation time changed)' }
      }
    }
    if (-not [string]::IsNullOrWhiteSpace([string]$req.exePath)) {
      $expectedKey = Normalize-PathKey ([string]$req.exePath)
      $actualKey = Normalize-PathKey ([string]$meta.exePath)
      if ($actualKey -ne $expectedKey) {
        return @{ ok = $false; message = 'Process identity mismatch (executable path changed)' }
      }
    }
    $hwnd = [IntPtr]::Zero
    try { $hwnd = $p.MainWindowHandle } catch {}
    if ($hwnd -eq [IntPtr]::Zero) {
      $hwnd = [FrostveilWin32]::FindTopWindow($targetPid)
    }
    if ($hwnd -eq [IntPtr]::Zero) {
      return @{ ok = $false; message = 'No visible game window found for tracked process' }
    }
    return @{ ok = $true; hwnd = $hwnd }
  } catch {
    return @{ ok = $false; message = 'Tracked game process is no longer running' }
  } finally {
    if ($null -ne $p) { $p.Dispose() }
  }
}

Ensure-Win32
$null = '{}' | ConvertFrom-Json
$null = (@{ ok = $true; processes = @() } | ConvertTo-Json -Compress)
$null = [System.Diagnostics.Process]::GetProcessesByName('__frostveil_warmup_noop__')
[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $id = 0
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    if ($req.cmd -eq 'exit') {
      [Console]::Out.WriteLine((@{ id = $id; ok = $true } | ConvertTo-Json -Compress))
      [Console]::Out.Flush()
      break
    } elseif ($req.cmd -eq 'list') {
      $results = New-Object System.Collections.Generic.List[object]
      foreach ($rawName in @($req.names)) {
        $n = [string]$rawName
        if ([string]::IsNullOrWhiteSpace($n)) { continue }
        $procs = [System.Diagnostics.Process]::GetProcessesByName($n)
        foreach ($p in $procs) {
          try {
            $results.Add((Get-ProcessMeta $p))
          } finally {
            $p.Dispose()
          }
        }
      }
      $payload = @{ id = $id; ok = $true; processes = @($results.ToArray()) }
      [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress -Depth 4))
      [Console]::Out.Flush()
    } elseif ($req.cmd -eq 'focus') {
      $v = Resolve-VerifiedWindow $req
      if (-not $v.ok) {
        [Console]::Out.WriteLine((@{ id = $id; ok = $false; message = $v.message } | ConvertTo-Json -Compress))
        [Console]::Out.Flush()
      } else {
        $hwnd = [IntPtr]$v.hwnd
        if ([FrostveilWin32]::IsIconic($hwnd)) {
          [void][FrostveilWin32]::ShowWindow($hwnd, [FrostveilWin32]::SW_RESTORE)
        } else {
          [void][FrostveilWin32]::ShowWindow($hwnd, [FrostveilWin32]::SW_SHOW)
        }
        $sf = [FrostveilWin32]::SetForegroundWindow($hwnd)
        $fg = ([FrostveilWin32]::GetForegroundWindow() -eq $hwnd)
        $ok = ($sf -or $fg)
        $msg = if ($ok) { 'Game window focused' } else { 'Windows prevented bringing the game window to the foreground' }
        [Console]::Out.WriteLine((@{ id = $id; ok = $ok; message = $msg } | ConvertTo-Json -Compress))
        [Console]::Out.Flush()
      }
    } elseif ($req.cmd -eq 'close') {
      $v = Resolve-VerifiedWindow $req
      if (-not $v.ok) {
        [Console]::Out.WriteLine((@{ id = $id; ok = $false; message = $v.message } | ConvertTo-Json -Compress))
        [Console]::Out.Flush()
      } else {
        $hwnd = [IntPtr]$v.hwnd
        $posted = [FrostveilWin32]::PostMessageW($hwnd, [FrostveilWin32]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero)
        $msg = if ($posted) { 'Graceful close request (WM_CLOSE) posted to game window' } else { 'Failed to post WM_CLOSE to game window' }
        [Console]::Out.WriteLine((@{ id = $id; ok = $posted; message = $msg } | ConvertTo-Json -Compress))
        [Console]::Out.Flush()
      }
    } else {
      [Console]::Out.WriteLine((@{ id = $id; ok = $false; error = 'Unknown command' } | ConvertTo-Json -Compress))
      [Console]::Out.Flush()
    }
  } catch {
    [Console]::Out.WriteLine((@{ id = $id; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
  }
}
`;

interface WorkerResponse {
  ready?: boolean;
  id?: number;
  ok?: boolean;
  error?: string;
  message?: string;
  processes?: ProcessInfo | ProcessInfo[] | null;
}

export class WindowsProcessHelper implements ProcessInspector, WindowController {
  private child: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private readyPromise: Promise<void> | null = null;
  private pending: {
    id: number;
    resolve: (res: WorkerResponse) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private queue: Promise<void> = Promise.resolve();
  private seq = 0;
  private disposed = false;
  private readonly requestTimeoutMs: number;
  private readonly startupTimeoutMs: number;

  constructor(options?: {requestTimeoutMs?: number; startupTimeoutMs?: number}) {
    this.requestTimeoutMs = options?.requestTimeoutMs ?? 5_000;
    this.startupTimeoutMs = options?.startupTimeoutMs ?? 15_000;
  }

  private ensureWorker(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error('WindowsProcessHelper has been disposed'));
    }
    if (this.readyPromise && this.child && this.child.exitCode === null && !this.child.killed) {
      return this.readyPromise;
    }

    const encoded = Buffer.from(WORKER_POWERSHELL_SCRIPT, 'utf16le').toString('base64');
    const child = spawn(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    const rl = readline.createInterface({input: child.stdout!, crlfDelay: Infinity});
    this.rl = rl;

    let stderrBuf = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-1024);
    });

    this.readyPromise = new Promise<void>((resolveReady, rejectReady) => {
      let settledReady = false;
      const startTimer = setTimeout(() => {
        if (!settledReady) {
          settledReady = true;
          this.teardownWorker(new Error('Process inspection helper startup timed out'));
          rejectReady(new Error('Process inspection helper startup timed out'));
        }
      }, this.startupTimeoutMs);

      rl.on('line', (line: string) => {
        const trimmed = line.trim().replace(/^\uFEFF/, '');
        if (!trimmed) return;
        let parsed: WorkerResponse;
        try {
          parsed = JSON.parse(trimmed) as WorkerResponse;
        } catch {
          return;
        }
        if (parsed.ready === true && !settledReady) {
          settledReady = true;
          clearTimeout(startTimer);
          resolveReady();
          return;
        }
        if (this.pending && parsed.id === this.pending.id) {
          const current = this.pending;
          this.pending = null;
          clearTimeout(current.timer);
          current.resolve(parsed);
        }
      });

      const handleDeath = (reason: string) => {
        clearTimeout(startTimer);
        const detail = stderrBuf.trim() ? `${reason}: ${stderrBuf.trim()}` : reason;
        const err = new Error(detail);
        if (!settledReady) {
          settledReady = true;
          rejectReady(err);
        }
        this.teardownWorker(err);
      };

      child.once('error', err => handleDeath(`Process helper spawn error: ${err.message}`));
      child.once('exit', (code, signal) => {
        if (!this.disposed) {
          handleDeath(`Process helper exited unexpectedly (${signal ?? code ?? 'unknown'})`);
        } else {
          this.teardownWorker(new Error('Process helper disposed'));
        }
      });
    });

    return this.readyPromise;
  }

  private teardownWorker(err: Error): void {
    if (this.pending) {
      const current = this.pending;
      this.pending = null;
      clearTimeout(current.timer);
      current.reject(err);
    }
    this.rl?.close();
    this.rl = null;
    this.child = null;
    this.readyPromise = null;
  }

  private sendCommand(payload: Record<string, unknown>): Promise<WorkerResponse> {
    const run = async (): Promise<WorkerResponse> => {
      await this.ensureWorker();
      const child = this.child;
      if (!child || !child.stdin || child.stdin.destroyed) {
        throw new Error('Process helper stdin is unavailable');
      }
      const id = ++this.seq;
      const requestLine = JSON.stringify({...payload, id}) + '\n';

      return await new Promise<WorkerResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.pending && this.pending.id === id) {
            this.pending = null;
            const timeoutErr = new Error('Process inspection command timed out');
            try {
              child.stdin?.end();
            } catch {
              /* ignore */
            }
            this.teardownWorker(timeoutErr);
            reject(timeoutErr);
          }
        }, this.requestTimeoutMs);

        this.pending = {id, resolve, reject, timer};
        child.stdin!.write(requestLine, 'utf8', writeErr => {
          if (writeErr && this.pending && this.pending.id === id) {
            this.pending = null;
            clearTimeout(timer);
            reject(writeErr);
          }
        });
      });
    };

    const resultPromise = this.queue.then(run, run);
    this.queue = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  async warmup(): Promise<void> {
    await this.ensureWorker();
  }

  async listProcesses(names: readonly string[]): Promise<ProcessInfo[]> {
    const cleanNames: string[] = [];
    for (const raw of names) {
      const stripped = raw.trim().replace(/\.exe$/i, '');
      if (!stripped || !SAFE_PROCESS_NAME_RE.test(stripped)) {
        throw new Error(`Invalid process name requested: ${raw}`);
      }
      cleanNames.push(stripped);
    }
    if (cleanNames.length === 0) return [];

    const res = await this.sendCommand({cmd: 'list', names: cleanNames});
    if (res.ok !== true) {
      throw new Error(res.error || 'Process inspection failed');
    }
    const rawList = Array.isArray(res.processes)
      ? res.processes
      : res.processes
        ? [res.processes]
        : [];
    return rawList
      .filter((item): item is ProcessInfo => Boolean(item && typeof item.pid === 'number'))
      .map(item => ({
        pid: item.pid,
        name: String(item.name ?? ''),
        exePath: typeof item.exePath === 'string' && item.exePath.length > 0 ? item.exePath : null,
        creationTimeMs: typeof item.creationTimeMs === 'number' && Number.isFinite(item.creationTimeMs)
          ? item.creationTimeMs
          : null,
        hasMainWindow: Boolean(item.hasMainWindow),
        mainWindowHandle: typeof item.mainWindowHandle === 'number' ? item.mainWindowHandle : null,
      }));
  }

  async focusWindow(target: VerifiedProcessTarget): Promise<WindowActionResult> {
    try {
      const res = await this.sendCommand({
        cmd: 'focus',
        pid: target.pid,
        creationTimeMs: target.creationTimeMs,
        exePath: target.exePath,
      });
      return {
        ok: res.ok === true,
        message: res.message || res.error || (res.ok ? 'Game window focused' : 'Failed to focus game window'),
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to focus game window',
      };
    }
  }

  async requestGracefulClose(target: VerifiedProcessTarget): Promise<WindowActionResult> {
    try {
      const res = await this.sendCommand({
        cmd: 'close',
        pid: target.pid,
        creationTimeMs: target.creationTimeMs,
        exePath: target.exePath,
      });
      return {
        ok: res.ok === true,
        message: res.message || res.error || (res.ok ? 'Graceful close requested' : 'Failed to request graceful close'),
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to request graceful close',
      };
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    if (!child) {
      this.teardownWorker(new Error('Disposed'));
      return;
    }

    const exitPromise = new Promise<void>(resolve => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const fallback = setTimeout(resolve, 1_500);
      child.once('exit', () => {
        clearTimeout(fallback);
        resolve();
      });
    });

    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(JSON.stringify({id: ++this.seq, cmd: 'exit'}) + '\n', 'utf8');
        child.stdin.end();
      }
    } catch {
      /* ignore */
    }

    await exitPromise;
    this.teardownWorker(new Error('Disposed'));
  }
}

interface LaunchContext {
  expectedExePath: string;
  gameDirectory: string | null;
  launchStartedAtMs: number;
  launchDeadlineMs: number;
  loaderSeen: boolean;
  loaderExitCode: number | null;
}

interface ActiveManagedSession {
  pid: number;
  creationTimeMs: number | null;
  exePath: string | null;
  launchStartedAtMs: number;
  managedStartedAtMs: number;
  gameDirectory: string | null;
  gracefulCloseRequested: boolean;
  observedExitCode: number | null;
}

export class GameLifecycleMonitor {
  private readonly inspector: ProcessInspector;
  private readonly windowController: WindowController;
  private readonly crashLogReader: CrashLogReader;
  private readonly defaultHelper: WindowsProcessHelper | null;
  private readonly now: () => number;
  private readonly gameProcessNames: readonly string[];
  private readonly loaderProcessNames: readonly string[];
  private readonly allProcessNames: readonly string[];
  private readonly gameNameSet: ReadonlySet<string>;
  private readonly loaderNameSet: ReadonlySet<string>;
  private readonly launchTimeoutMs: number;
  private readonly creationSkewMs: number;
  private readonly earlyCrashWindowMs: number;
  private readonly shortSessionWindowMs: number;
  private readonly intervals: {
    idleNormalMs: number;
    idleResourceSaverMs: number;
    launchingNormalMs: number;
    launchingResourceSaverMs: number;
    runningNormalMs: number;
    runningResourceSaverMs: number;
  };

  private snapshot: GameLifecycleSnapshot;
  private readonly listeners = new Set<(snapshot: GameLifecycleSnapshot) => void>();
  private pollingMode: PollingMode = 'normal';
  private started = false;
  private disposed = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollInFlight: Promise<GameLifecycleSnapshot> | null = null;

  private launchContext: LaunchContext | null = null;
  private managedSession: ActiveManagedSession | null = null;

  constructor(options: GameLifecycleMonitorOptions = {}) {
    let defaultHelper: WindowsProcessHelper | null = null;
    if (!options.inspector || !options.windowController) {
      defaultHelper = new WindowsProcessHelper();
    }
    this.defaultHelper = defaultHelper;
    this.inspector = options.inspector ?? defaultHelper!;
    this.windowController = options.windowController ?? defaultHelper!;
    this.crashLogReader = options.crashLogReader ?? new DefaultCrashLogReader();
    this.now = options.now ?? (() => Date.now());

    this.gameProcessNames = options.gameProcessNames ?? DEFAULT_GAME_PROCESS_NAMES;
    this.loaderProcessNames = options.loaderProcessNames ?? DEFAULT_LOADER_PROCESS_NAMES;
    this.allProcessNames = [...new Set([...this.gameProcessNames, ...this.loaderProcessNames])];
    this.gameNameSet = new Set(this.gameProcessNames.map(normalizeProcessName));
    this.loaderNameSet = new Set(this.loaderProcessNames.map(normalizeProcessName));

    this.launchTimeoutMs = options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
    this.creationSkewMs = options.creationSkewMs ?? DEFAULT_CREATION_SKEW_MS;
    this.earlyCrashWindowMs = options.earlyCrashWindowMs ?? DEFAULT_EARLY_CRASH_WINDOW_MS;
    this.shortSessionWindowMs = options.shortSessionWindowMs ?? DEFAULT_SHORT_SESSION_WINDOW_MS;
    this.intervals = {
      idleNormalMs: options.intervals?.idleNormalMs ?? 3_000,
      idleResourceSaverMs: options.intervals?.idleResourceSaverMs ?? 10_000,
      launchingNormalMs: options.intervals?.launchingNormalMs ?? 750,
      launchingResourceSaverMs: options.intervals?.launchingResourceSaverMs ?? 1_500,
      runningNormalMs: options.intervals?.runningNormalMs ?? 2_500,
      runningResourceSaverMs: options.intervals?.runningResourceSaverMs ?? 5_000,
    };

    const initial = initialGameLifecycle();
    initial.updatedAt = new Date(this.now()).toISOString();
    this.snapshot = initial;
  }

  getSnapshot(): GameLifecycleSnapshot {
    return cloneSnapshot(this.snapshot);
  }

  subscribe(listener: (snapshot: GameLifecycleSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Fail-closed write guard for Main backend:
   * returns true for LAUNCHING, RUNNING_MANAGED, RUNNING_EXTERNAL, EXITING, UNKNOWN.
   */
  isRunningOrUnsafe(): boolean {
    return UNSAFE_WRITE_PHASES.has(this.snapshot.phase);
  }

  /**
   * Alias for isRunningOrUnsafe() used by file-writing guards.
   */
  isUnsafeForWrites(): boolean {
    return this.isRunningOrUnsafe();
  }

  getPollingMode(): PollingMode {
    return this.pollingMode;
  }

  setPollingMode(mode: PollingMode): void {
    if (this.pollingMode === mode) return;
    this.pollingMode = mode;
    if (this.started && !this.disposed) {
      this.reschedulePolling();
    }
  }

  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    void this.pollNow().catch(() => {});
  }

  stop(): void {
    this.started = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    if (this.pollInFlight) {
      await this.pollInFlight.catch(() => {});
    }
    this.listeners.clear();
    if (this.defaultHelper) {
      await this.defaultHelper.dispose();
    }
    if ((this.inspector as unknown) !== (this.defaultHelper as unknown)) {
      await this.inspector.dispose?.();
    }
    if (
      (this.windowController as unknown) !== (this.defaultHelper as unknown) &&
      (this.windowController as unknown) !== (this.inspector as unknown)
    ) {
      await this.windowController.dispose?.();
    }
  }

  /**
   * Mark the start of a launcher-initiated game launch so the subsequent SkyrimSE.exe
   * process matching the canonical executable path and creation window is attributed
   * as RUNNING_MANAGED.
   */
  markLaunchStarted(
    expectedExePath: string,
    options?: {gameDirectory?: string; launchWindowMs?: number},
  ): GameLifecycleSnapshot {
    const nowMs = this.now();
    const resolvedExe = /\.exe$/i.test(expectedExePath.trim())
      ? expectedExePath.trim()
      : path.win32.join(expectedExePath.trim(), 'SkyrimSE.exe');
    const gameDirectory = options?.gameDirectory ?? path.win32.dirname(resolvedExe);

    this.launchContext = {
      expectedExePath: resolvedExe,
      gameDirectory,
      launchStartedAtMs: nowMs,
      launchDeadlineMs: nowMs + (options?.launchWindowMs ?? this.launchTimeoutMs),
      loaderSeen: false,
      loaderExitCode: null,
    };
    this.managedSession = null;

    this.commit({
      phase: 'LAUNCHING',
      pid: null,
      creationTimeMs: null,
      exePath: resolvedExe,
      startedAt: new Date(nowMs).toISOString(),
      exitedAt: null,
      exitCode: null,
      managed: true,
      canPlay: false,
      canReturnToGame: false,
      canRequestClose: false,
      crashEvidence: undefined,
    });

    if (this.started && !this.disposed) {
      this.reschedulePolling();
    }
    return this.getSnapshot();
  }

  /**
   * Notify monitor of an observed loader exit code (e.g. from observeStartup).
   * Exit code 0 keeps phase in LAUNCHING until SkyrimSE.exe starts or launch times out.
   * Nonzero exit code immediately surfaces CRASH_SUSPECTED.
   */
  reportLoaderExit(exitCode: number | null): GameLifecycleSnapshot {
    if (!this.launchContext || this.snapshot.phase !== 'LAUNCHING') {
      return this.getSnapshot();
    }
    this.launchContext.loaderExitCode = exitCode;
    if (exitCode !== null && exitCode !== 0) {
      const nowMs = this.now();
      const elapsedMs = Math.max(0, nowMs - this.launchContext.launchStartedAtMs);
      this.launchContext = null;
      this.commit({
        phase: 'CRASH_SUSPECTED',
        pid: null,
        creationTimeMs: null,
        exePath: this.snapshot.exePath,
        startedAt: this.snapshot.startedAt,
        exitedAt: new Date(nowMs).toISOString(),
        exitCode,
        managed: false,
        canPlay: true,
        canReturnToGame: false,
        canRequestClose: false,
        crashEvidence: {
          reason: 'nonzero-exit',
          elapsedMs,
          exitCode,
        },
      });
    }
    return this.getSnapshot();
  }

  /**
   * Record an externally observed exit code for the currently tracked managed process
   * (if available from an OS wait handle).
   */
  reportObservedExitCode(pid: number, creationTimeMs: number | null, exitCode: number | null): void {
    if (
      this.managedSession &&
      this.managedSession.pid === pid &&
      (creationTimeMs === null ||
        this.managedSession.creationTimeMs === null ||
        Math.abs(this.managedSession.creationTimeMs - creationTimeMs) <= CREATION_TIME_TOLERANCE_MS)
    ) {
      this.managedSession.observedExitCode = exitCode;
    }
  }

  dismissCrashNotice(): GameLifecycleSnapshot {
    if (this.snapshot.phase !== 'CRASH_SUSPECTED') {
      return this.getSnapshot();
    }
    this.commit({
      phase: 'IDLE',
      pid: null,
      creationTimeMs: null,
      exePath: null,
      startedAt: null,
      exitedAt: this.snapshot.exitedAt,
      exitCode: null,
      managed: false,
      canPlay: true,
      canReturnToGame: false,
      canRequestClose: false,
      crashEvidence: undefined,
    });
    return this.getSnapshot();
  }

  async returnToGame(): Promise<WindowActionResult> {
    const snap = this.snapshot;
    if (
      (snap.phase !== 'RUNNING_MANAGED' && snap.phase !== 'RUNNING_EXTERNAL' && snap.phase !== 'EXITING') ||
      snap.pid === null
    ) {
      return {ok: false, message: 'No running game process is currently tracked'};
    }

    const verified = await this.verifyTrackedProcessAlive(snap);
    if (!verified) {
      await this.pollNow();
      return {
        ok: false,
        message: 'Tracked game process is no longer running or process identity changed',
      };
    }

    return await this.windowController.focusWindow({
      pid: verified.pid,
      creationTimeMs: verified.creationTimeMs,
      exePath: verified.exePath,
    });
  }

  async requestGracefulClose(): Promise<WindowActionResult> {
    const snap = this.snapshot;
    if (snap.phase === 'EXITING' && snap.managed) {
      return {
        ok: true,
        message: 'Graceful close request already sent; waiting for Skyrim to exit',
      };
    }
    if (!snap.managed || snap.phase !== 'RUNNING_MANAGED' || snap.pid === null) {
      return {
        ok: false,
        message: 'Graceful close is only permitted for launcher-managed game sessions',
      };
    }

    const verified = await this.verifyTrackedProcessAlive(snap);
    if (!verified) {
      await this.pollNow();
      return {
        ok: false,
        message: 'Tracked game process is no longer running or process identity changed',
      };
    }

    const res = await this.windowController.requestGracefulClose({
      pid: verified.pid,
      creationTimeMs: verified.creationTimeMs,
      exePath: verified.exePath,
    });

    if (res.ok) {
      if (this.managedSession && this.managedSession.pid === verified.pid) {
        this.managedSession.gracefulCloseRequested = true;
      }
      this.commit({
        phase: 'EXITING',
        pid: verified.pid,
        creationTimeMs: verified.creationTimeMs,
        exePath: verified.exePath,
        startedAt: snap.startedAt,
        exitedAt: null,
        exitCode: null,
        managed: true,
        canPlay: false,
        canReturnToGame: true,
        canRequestClose: false,
        crashEvidence: undefined,
      });
      if (this.started && !this.disposed) {
        this.reschedulePolling();
      }
    }

    return res;
  }

  /**
   * Perform a single serialized process poll and update lifecycle state.
   */
  async pollNow(): Promise<GameLifecycleSnapshot> {
    if (this.disposed) return this.getSnapshot();
    if (this.pollInFlight) {
      return await this.pollInFlight;
    }

    const run = this.executePoll();
    this.pollInFlight = run;
    try {
      return await run;
    } finally {
      if (this.pollInFlight === run) {
        this.pollInFlight = null;
      }
      if (this.started && !this.disposed) {
        this.reschedulePolling();
      }
    }
  }

  private async verifyTrackedProcessAlive(snap: GameLifecycleSnapshot): Promise<ProcessInfo | null> {
    if (snap.pid === null) return null;
    try {
      const processes = await this.inspector.listProcesses(this.allProcessNames);
      const match = processes.find(p => sameProcessInstance(p, snap));
      return match ?? null;
    } catch {
      return null;
    }
  }

  private async executePoll(): Promise<GameLifecycleSnapshot> {
    let processes: ProcessInfo[];
    try {
      processes = await this.inspector.listProcesses(this.allProcessNames);
    } catch {
      this.commit({
        phase: 'UNKNOWN',
        pid: null,
        creationTimeMs: null,
        exePath: null,
        startedAt: this.snapshot.startedAt,
        exitedAt: null,
        exitCode: null,
        managed: false,
        canPlay: false,
        canReturnToGame: false,
        canRequestClose: false,
        crashEvidence: undefined,
      });
      return this.getSnapshot();
    }

    const nowMs = this.now();
    const gameProcs = processes.filter(p => this.gameNameSet.has(normalizeProcessName(p.name)));
    const loaderProcs = processes.filter(p => this.loaderNameSet.has(normalizeProcessName(p.name)));

    // 1. Currently LAUNCHING (managed launch window)
    if (this.launchContext) {
      await this.handleLaunchingPoll(gameProcs, loaderProcs, nowMs);
      return this.getSnapshot();
    }

    // 2. Currently RUNNING_MANAGED or EXITING (or recovering from UNKNOWN while managedSession existed)
    if (this.managedSession) {
      const stillTracked = gameProcs.find(p => sameProcessInstance(p, this.managedSession!));
      if (stillTracked) {
        const nextPhase: GameLifecyclePhase =
          this.managedSession.gracefulCloseRequested ? 'EXITING' : 'RUNNING_MANAGED';
        this.commit({
          phase: nextPhase,
          pid: stillTracked.pid,
          creationTimeMs: stillTracked.creationTimeMs,
          exePath: stillTracked.exePath,
          startedAt: this.snapshot.startedAt ?? new Date(this.managedSession.managedStartedAtMs).toISOString(),
          exitedAt: null,
          exitCode: null,
          managed: true,
          canPlay: false,
          canReturnToGame: true,
          canRequestClose: nextPhase === 'RUNNING_MANAGED',
          crashEvidence: undefined,
        });
        return this.getSnapshot();
      }

      // Managed process exited (or PID was reused by a different process instance)
      const endedSession = this.managedSession;
      this.managedSession = null;

      if (gameProcs.length > 0) {
        // Another SkyrimSE process (or reused PID with different creationTimeMs/exePath) is running -> classify as external
        this.enterExternal(gameProcs[0]!, nowMs);
        return this.getSnapshot();
      }

      await this.handleManagedExit(endedSession, nowMs);
      return this.getSnapshot();
    }

    // 3. Currently RUNNING_EXTERNAL
    if (this.snapshot.phase === 'RUNNING_EXTERNAL') {
      const sameExternal =
        gameProcs.find(p => sameProcessInstance(p, this.snapshot)) ??
        (gameProcs.length === 0 ? loaderProcs.find(p => sameProcessInstance(p, this.snapshot)) : undefined);
      if (sameExternal) {
        return this.getSnapshot();
      }
      if (gameProcs.length > 0) {
        // PID reused or another external game instance took over -> re-classify cleanly
        this.enterExternal(gameProcs[0]!, nowMs);
        return this.getSnapshot();
      }
      if (loaderProcs.length > 0) {
        this.enterExternal(loaderProcs[0]!, nowMs);
        return this.getSnapshot();
      }
      // External process exited -> always cleanly to IDLE, NEVER CRASH_SUSPECTED
      this.commit({
        phase: 'IDLE',
        pid: null,
        creationTimeMs: null,
        exePath: null,
        startedAt: null,
        exitedAt: new Date(nowMs).toISOString(),
        exitCode: null,
        managed: false,
        canPlay: true,
        canReturnToGame: false,
        canRequestClose: false,
        crashEvidence: undefined,
      });
      return this.getSnapshot();
    }

    // 4. IDLE / EXITED / CRASH_SUSPECTED / UNKNOWN (recovered)
    if (gameProcs.length > 0) {
      this.enterExternal(gameProcs[0]!, nowMs);
      return this.getSnapshot();
    }
    if (loaderProcs.length > 0) {
      this.enterExternal(loaderProcs[0]!, nowMs);
      return this.getSnapshot();
    }

    if (this.snapshot.phase === 'UNKNOWN' || this.snapshot.phase === 'EXITED') {
      this.commit({
        phase: 'IDLE',
        pid: null,
        creationTimeMs: null,
        exePath: null,
        startedAt: null,
        exitedAt: this.snapshot.exitedAt,
        exitCode: null,
        managed: false,
        canPlay: true,
        canReturnToGame: false,
        canRequestClose: false,
        crashEvidence: undefined,
      });
    }

    return this.getSnapshot();
  }

  private async handleLaunchingPoll(
    gameProcs: readonly ProcessInfo[],
    loaderProcs: readonly ProcessInfo[],
    nowMs: number,
  ): Promise<void> {
    const ctx = this.launchContext!;

    if (loaderProcs.length > 0) {
      ctx.loaderSeen = true;
    }

    if (gameProcs.length > 0) {
      // Check if any observed game process satisfies strict managed attribution:
      // canonical exePath matches AND creationTimeMs >= launchStartedAtMs - creationSkewMs
      const managedMatch = gameProcs.find(
        p =>
          exePathsMatch(p.exePath, ctx.expectedExePath) &&
          p.creationTimeMs !== null &&
          p.creationTimeMs >= ctx.launchStartedAtMs - this.creationSkewMs,
      );

      this.launchContext = null;

      if (managedMatch) {
        this.managedSession = {
          pid: managedMatch.pid,
          creationTimeMs: managedMatch.creationTimeMs,
          exePath: managedMatch.exePath,
          launchStartedAtMs: ctx.launchStartedAtMs,
          managedStartedAtMs: nowMs,
          gameDirectory: ctx.gameDirectory,
          gracefulCloseRequested: false,
          observedExitCode: null,
        };
        this.commit({
          phase: 'RUNNING_MANAGED',
          pid: managedMatch.pid,
          creationTimeMs: managedMatch.creationTimeMs,
          exePath: managedMatch.exePath,
          startedAt: new Date(nowMs).toISOString(),
          exitedAt: null,
          exitCode: null,
          managed: true,
          canPlay: false,
          canReturnToGame: true,
          canRequestClose: true,
          crashEvidence: undefined,
        });
        return;
      }

      // A game process is running, but does NOT match our managed attribution -> RUNNING_EXTERNAL
      this.enterExternal(gameProcs[0]!, nowMs);
      return;
    }

    // No game process yet: remain in LAUNCHING while within launch deadline
    // (even if skse64_loader.exe already exited 0 during handoff!)
    if (nowMs < ctx.launchDeadlineMs) {
      if (this.snapshot.phase !== 'LAUNCHING') {
        this.commit({
          phase: 'LAUNCHING',
          pid: null,
          creationTimeMs: null,
          exePath: ctx.expectedExePath,
          startedAt: new Date(ctx.launchStartedAtMs).toISOString(),
          exitedAt: null,
          exitCode: null,
          managed: true,
          canPlay: false,
          canReturnToGame: false,
          canRequestClose: false,
          crashEvidence: undefined,
        });
      }
      return;
    }

    // Launch deadline expired without SkyrimSE.exe appearing
    this.launchContext = null;
    const elapsedMs = Math.max(0, nowMs - ctx.launchStartedAtMs);
    const freshLog = await this.safeFindCrashLog(ctx.launchStartedAtMs, ctx.gameDirectory);

    if (ctx.loaderExitCode !== null && ctx.loaderExitCode !== 0) {
      this.commit({
        phase: 'CRASH_SUSPECTED',
        pid: null,
        creationTimeMs: null,
        exePath: ctx.expectedExePath,
        startedAt: new Date(ctx.launchStartedAtMs).toISOString(),
        exitedAt: new Date(nowMs).toISOString(),
        exitCode: ctx.loaderExitCode,
        managed: false,
        canPlay: true,
        canReturnToGame: false,
        canRequestClose: false,
        crashEvidence: {
          reason: 'nonzero-exit',
          elapsedMs,
          exitCode: ctx.loaderExitCode,
        },
      });
      return;
    }

    if (freshLog) {
      this.commit({
        phase: 'CRASH_SUSPECTED',
        pid: null,
        creationTimeMs: null,
        exePath: ctx.expectedExePath,
        startedAt: new Date(ctx.launchStartedAtMs).toISOString(),
        exitedAt: new Date(nowMs).toISOString(),
        exitCode: null,
        managed: false,
        canPlay: true,
        canReturnToGame: false,
        canRequestClose: false,
        crashEvidence: {
          reason: 'fresh-crash-log',
          elapsedMs,
          logPath: freshLog.path,
          logTimestamp: new Date(freshLog.mtimeMs).toISOString(),
        },
      });
      return;
    }

    this.commit({
      phase: 'IDLE',
      pid: null,
      creationTimeMs: null,
      exePath: null,
      startedAt: null,
      exitedAt: new Date(nowMs).toISOString(),
      exitCode: null,
      managed: false,
      canPlay: true,
      canReturnToGame: false,
      canRequestClose: false,
      crashEvidence: undefined,
    });
  }

  private async handleManagedExit(session: ActiveManagedSession, nowMs: number): Promise<void> {
    const elapsedMs = Math.max(0, nowMs - session.managedStartedAtMs);
    const exitedAt = new Date(nowMs).toISOString();

    let crashEvidence: CrashEvidence | undefined;

    if (session.observedExitCode !== null && session.observedExitCode !== 0) {
      crashEvidence = {
        reason: 'nonzero-exit',
        elapsedMs,
        exitCode: session.observedExitCode,
      };
    } else if (!session.gracefulCloseRequested) {
      const freshLog = await this.safeFindCrashLog(session.launchStartedAtMs, session.gameDirectory);
      if (freshLog) {
        crashEvidence = {
          reason: 'fresh-crash-log',
          elapsedMs,
          exitCode: session.observedExitCode,
          logPath: freshLog.path,
          logTimestamp: new Date(freshLog.mtimeMs).toISOString(),
        };
      } else if (
        elapsedMs < this.shortSessionWindowMs &&
        elapsedMs < this.earlyCrashWindowMs
      ) {
        crashEvidence = {
          reason: 'early-exit',
          elapsedMs,
          exitCode: session.observedExitCode,
        };
      }
    }

    if (crashEvidence) {
      this.commit({
        phase: 'CRASH_SUSPECTED',
        pid: null,
        creationTimeMs: null,
        exePath: session.exePath,
        startedAt: new Date(session.managedStartedAtMs).toISOString(),
        exitedAt,
        exitCode: session.observedExitCode,
        managed: false,
        canPlay: true,
        canReturnToGame: false,
        canRequestClose: false,
        crashEvidence,
      });
      return;
    }

    this.commit({
      phase: 'IDLE',
      pid: null,
      creationTimeMs: null,
      exePath: null,
      startedAt: null,
      exitedAt,
      exitCode: session.observedExitCode,
      managed: false,
      canPlay: true,
      canReturnToGame: false,
      canRequestClose: false,
      crashEvidence: undefined,
    });
  }

  private enterExternal(proc: ProcessInfo, nowMs: number): void {
    const isGameProcess = this.gameNameSet.has(normalizeProcessName(proc.name));
    this.commit({
      phase: 'RUNNING_EXTERNAL',
      pid: proc.pid,
      creationTimeMs: proc.creationTimeMs,
      exePath: proc.exePath,
      startedAt:
        proc.creationTimeMs !== null
          ? new Date(proc.creationTimeMs).toISOString()
          : new Date(nowMs).toISOString(),
      exitedAt: null,
      exitCode: null,
      managed: false,
      canPlay: false,
      canReturnToGame: isGameProcess,
      canRequestClose: false,
      crashEvidence: undefined,
    });
  }

  private async safeFindCrashLog(sinceMs: number, gameDirectory: string | null): Promise<CrashLogEntry | null> {
    try {
      return await this.crashLogReader.findFreshCrashLog(sinceMs, gameDirectory);
    } catch {
      return null;
    }
  }

  private commit(nextFields: Omit<GameLifecycleSnapshot, 'revision' | 'updatedAt'>): void {
    const candidate: GameLifecycleSnapshot = {
      ...nextFields,
      revision: this.snapshot.revision,
      updatedAt: new Date(this.now()).toISOString(),
    };
    if (snapshotMeaningfullyEqual(this.snapshot, candidate)) {
      return;
    }
    candidate.revision = this.snapshot.revision + 1;
    this.snapshot = candidate;
    const emitted = cloneSnapshot(this.snapshot);
    for (const listener of this.listeners) {
      try {
        listener(emitted);
      } catch {
        /* listener isolation */
      }
    }
  }

  private getNextPollIntervalMs(): number | null {
    const phase = this.snapshot.phase;
    const isActive = ACTIVE_GAME_PHASES.has(phase);

    if (this.pollingMode === 'paused') {
      // Keep game-exit / launch handoff detection active even when non-critical polling is paused
      if (!isActive) return null;
      return phase === 'LAUNCHING' || phase === 'EXITING'
        ? this.intervals.launchingResourceSaverMs
        : this.intervals.runningResourceSaverMs;
    }

    if (this.pollingMode === 'resource-saver') {
      if (phase === 'LAUNCHING' || phase === 'EXITING') return this.intervals.launchingResourceSaverMs;
      if (phase === 'RUNNING_MANAGED' || phase === 'RUNNING_EXTERNAL') return this.intervals.runningResourceSaverMs;
      return this.intervals.idleResourceSaverMs;
    }

    // normal mode
    if (phase === 'LAUNCHING' || phase === 'EXITING') return this.intervals.launchingNormalMs;
    if (phase === 'RUNNING_MANAGED' || phase === 'RUNNING_EXTERNAL') return this.intervals.runningNormalMs;
    return this.intervals.idleNormalMs;
  }

  private reschedulePolling(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (!this.started || this.disposed) return;

    const intervalMs = this.getNextPollIntervalMs();
    if (intervalMs === null) return;

    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (!this.started || this.disposed) return;
      void this.pollNow().catch(() => {});
    }, intervalMs);
  }
}
