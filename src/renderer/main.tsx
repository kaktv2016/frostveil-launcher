import React, {useState, useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import type {Dashboard, LauncherApi} from '../shared/contracts';
import './style.css';
import {LAUNCHER_BACKGROUNDS, pickRandomBackgroundIndex} from './backgrounds';
import frostveilCrest from './assets/frostveil-crest.png';
import frostveilLogo from './assets/frostveil-logo.png';
import {RuntimePanel} from './RuntimePanel';
import {StoragePanel} from './StoragePanel';
import {DownloadPanel} from './DownloadPanel';
import {ManagementPanel} from './ManagementPanel';
import {DistributionPanel} from './DistributionPanel';
import {InstallerPanel} from './InstallerPanel';
import {ModpackPanel} from './ModpackPanel';

declare global {
  interface Window {
    launcher: LauncherApi;
  }
}

const ACTIVE_RUNTIME_PHASES = new Set([
  'checking',
  'authentication',
  'downloading',
  'staging',
  'applying',
  'restoring',
]);

function App() {
  const [data, setData] = useState<Dashboard | null>(null);
  const [tab, setTab] = useState<'Dashboard' | 'Installation' | 'Updates' | 'Diagnostics'>('Dashboard');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [bgIndex, setBgIndex] = useState<number>(() => pickRandomBackgroundIndex());

  const act = async (fn: () => Promise<Dashboard>) => {
    setBusy(true);
    setError('');
    try {
      setData(await fn());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Operation failed');
      try {
        setData(await window.launcher.status());
      } catch {
        /* preserve the displayed error if the bridge itself is unavailable */
      }
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void act(() => window.launcher.scan());
  }, []);
  useEffect(() => window.launcher.onProductionDownloads(productionDownloads => setData(prev => (prev ? {...prev, productionDownloads} : prev))), []);
  useEffect(() => window.launcher.onUpdate(launcherUpdate => setData(prev => (prev ? {...prev, launcherUpdate} : prev))), []);
  useEffect(() => window.launcher.onModpack(modpack => setData(prev => (prev ? {...prev, modpack} : prev))), []);
  useEffect(() => window.launcher.onInstaller(installer => setData(prev => (prev ? {...prev, installer} : prev))), []);
  useEffect(() => window.launcher.onDistribution(distribution => setData(prev => (prev ? {...prev, distribution} : prev))), []);
  useEffect(() => window.launcher.onManagement(management => setData(prev => (prev ? {...prev, management} : prev))), []);
  useEffect(() => window.launcher.onManagementFixture(managementFixture => setData(prev => (prev ? {...prev, managementFixture} : prev))), []);
  useEffect(() => window.launcher.onGraphicsPack(graphicsPack => setData(prev => (prev ? {...prev, graphicsPack} : prev))), []);
  useEffect(() => window.launcher.onRuntimePreparation(runtimePreparation => setData(prev => (prev ? {...prev, runtimePreparation} : prev))), []);
  useEffect(() => window.launcher.onServerStatus(serverStatus => setData(prev => (prev ? {...prev, serverStatus} : prev))), []);

  const bg = LAUNCHER_BACKGROUNDS[bgIndex] ?? LAUNCHER_BACKGROUNDS[0]!;
  const scan = data?.scan;
  const runtimeState = data?.runtimePreparation;
  const graphicsState = data?.graphicsPack;
  const downloadsState = data?.productionDownloads;
  const updateState = data?.launcherUpdate;
  const serverStatus = data?.serverStatus;
  const metadataHealth = data?.metadataHealth;
  const clientFiles = scan?.files.filter(file => file.component === 'client' || file.component === 'configuration') ?? [];
  const clientMatch = clientFiles.length > 0 && clientFiles.every(file => file.status === 'LOCAL BASELINE MATCH');
  const refresh = () => act(() => window.launcher.scan());
  const refreshServer = () => {
    void window.launcher.checkServerStatus().then(next => setData(next)).catch(() => {});
  };
  const cancelActive = () => {
    void window.launcher.cancelRuntime().catch(e => setError(e instanceof Error ? e.message : 'Cancel failed'));
  };

  const runtimeActive = ACTIVE_RUNTIME_PHASES.has(runtimeState?.phase ?? '');
  const graphicsActive = ['checking', 'downloading', 'extracting'].includes(graphicsState?.phase ?? '');
  const downloadsActive = downloadsState && !['idle', 'complete', 'error', 'cancelled'].includes(downloadsState.phase);
  const updateAvailable = updateState?.state === 'available' || updateState?.state === 'downloaded';

  // Compute unified launch dock status + progress percentage
  let dockStatus = scan?.ready
    ? 'พร้อมเข้าสู่ Frostveil · กด Play เพื่อตรวจไฟล์อัตโนมัติและเข้าเกมทันที'
    : 'กด Play เพื่อเตรียมเกม 1.6.1170 และติดตั้งชุดม็อดให้อัตโนมัติ';
  let progressPercent: number | null = scan?.ready ? 100 : 0;
  let progressIndeterminate = false;
  let progressMax = 100;
  let progressValue = scan?.ready ? 100 : 0;

  if (busy || runtimeActive || graphicsActive || downloadsActive) {
    if (graphicsActive && graphicsState) {
      dockStatus = graphicsState.message;
      if (graphicsState.totalBytes > 0 && graphicsState.bytes > 0) {
        progressMax = graphicsState.totalBytes;
        progressValue = graphicsState.bytes;
        progressPercent = Math.min(100, Math.round((graphicsState.bytes / graphicsState.totalBytes) * 100));
      } else {
        progressIndeterminate = true;
        progressPercent = null;
      }
    } else if (downloadsActive && downloadsState) {
      dockStatus = downloadsState.message;
      progressIndeterminate = true;
      progressPercent = null;
    } else if (runtimeActive && runtimeState) {
      dockStatus = runtimeState.message;
      if (runtimeState.progress && runtimeState.progress.total > 0) {
        progressMax = runtimeState.progress.total;
        progressValue = runtimeState.progress.current;
        progressPercent = Math.min(100, Math.round((runtimeState.progress.current / runtimeState.progress.total) * 100));
      } else {
        progressIndeterminate = true;
        progressPercent = null;
      }
    } else {
      dockStatus = runtimeState?.message ?? 'กำลังตรวจสอบความพร้อมก่อนเปิดเกม…';
      progressIndeterminate = true;
      progressPercent = null;
    }
  }

  return (
    <div className="launcher-frame">
      {/* Full-Bleed Atmospheric Skyrim Wallpaper */}
      <div className="bg-stage" aria-hidden="true">
        <img
          key={bg.id}
          src={bg.src}
          alt=""
          className={`bg-image ${tab !== 'Dashboard' ? 'dimmed' : ''}`}
          style={{objectPosition: bg.position}}
        />
        <div className="bg-vignette" />
      </div>

      {/* Custom Frameless Top Bar */}
      <header className="topbar">
        <div className="topbar-left">
          <span className="brand-crest">
            <img src={frostveilCrest} alt="Frostveil emblem" />
          </span>
          <div className="brand-wordmark">
            <strong>FROSTVEIL</strong>
            <span>Skyrim Multiplayer RP</span>
          </div>
        </div>

        <nav className="topbar-nav" aria-label="Launcher navigation">
          {(['Dashboard', 'Installation', 'Updates', 'Diagnostics'] as const).map(name => (
            <button
              key={name}
              className={tab === name ? 'selected' : ''}
              onClick={() => setTab(name)}
            >
              {name}
              {name === 'Updates' && updateAvailable && <span className="nav-badge" aria-label="Update available" />}
            </button>
          ))}
        </nav>

        <div className="topbar-right">
          <button
            className={`pill server-pill ${serverStatus?.state === 'online' ? 'online' : serverStatus?.state === 'offline' ? 'offline' : ''}`}
            title="รีเฟรชสถานะเซิฟเวอร์"
            onClick={refreshServer}
          >
            <span className="status-dot" aria-hidden="true" />
            {serverStatus?.state === 'online'
              ? `ONLINE · ${serverStatus.players ?? 0}/${serverStatus.maxPlayers ?? 0}`
              : serverStatus?.state === 'offline'
                ? 'SERVER OFFLINE'
                : 'SERVER STATUS'}
          </button>
          <span className="pill">STEAM · SE 1.6.1170</span>
          <button
            className="icon-btn"
            title={`เปลี่ยนภาพพื้นหลัง (${bg.title})`}
            aria-label="Switch background wallpaper"
            onClick={() => setBgIndex(i => (i + 1) % LAUNCHER_BACKGROUNDS.length)}
          >
            ❖
          </button>
          <button
            className="icon-btn"
            title="ย่อหน้าต่าง"
            aria-label="Minimize window"
            onClick={() => {
              void window.launcher.minimizeWindow().catch(() => {});
            }}
          >
            ─
          </button>
          <button
            className="icon-btn close"
            title="ปิด Launcher"
            aria-label="Close window"
            onClick={() => {
              void window.launcher.closeWindow().catch(() => {});
            }}
          >
            ✕
          </button>
        </div>
      </header>

      {/* Steam QR Modal Overlay (appears automatically on any tab if Steam login is needed) */}
      {runtimeState?.authQr && (
        <div className="qr-overlay" role="dialog" aria-label="Steam QR sign-in">
          <div className="qr-modal">
            <span className="eyebrow">STEAM AUTHENTICATION</span>
            <h3>สแกน QR ด้วยแอป Steam บนมือถือ</h3>
            <p className="muted">
              เพื่อยืนยันสิทธิ์เจ้าของเกม Skyrim SE 1.6.1170.0 (Launcher ไม่เก็บรหัสผ่านหรือเซสชัน Steam ของคุณ)
            </p>
            <pre className="qr-code" aria-label="Steam QR code">
              {runtimeState.authQr}
            </pre>
            <div className="actions" style={{justifyContent: 'center'}}>
              <button className="secondary" onClick={cancelActive}>
                ยกเลิก
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== HOME / DASHBOARD ==================== */}
      {tab === 'Dashboard' && (
        <>
          <main className="home-stage">
            <div className="home-top">
              <span className="eyebrow">A WORLD TO CALL YOUR OWN</span>
              <h1 className="sr-only">FROSTVEIL</h1>
              <img src={frostveilLogo} alt="Frostveil" className="home-logo" draggable={false} />
              <p className="home-subtitle">กลับสู่โลก Skyrim กับตัวละครและเรื่องราวของคุณ</p>
              {updateAvailable && updateState && (
                <div className="update-banner" role="status">
                  <div>
                    <strong>มีอัปเดต Launcher v{updateState.availableVersion} พร้อมใช้งาน</strong>
                    <span>{updateState.state === 'downloaded' ? 'ดาวน์โหลดและตรวจสอบลายเซ็นเสร็จแล้ว' : 'อัปเดตที่ลงลายเซ็น Ed25519 จาก GitHub Releases'}</span>
                  </div>
                  <div className="update-banner-actions">
                    {updateState.canDownload && (
                      <button className="primary" disabled={busy} onClick={() => act(() => window.launcher.downloadUpdate())}>
                        Download v{updateState.availableVersion}
                      </button>
                    )}
                    {updateState.canInstall && (
                      <button className="primary" disabled={busy} onClick={() => act(() => window.launcher.installUpdate())}>
                        Restart &amp; Update
                      </button>
                    )}
                    <button className="ghost-link" onClick={() => setTab('Updates')}>
                      รายละเอียด
                    </button>
                  </div>
                </div>
              )}
              {error && (
                <div className="error" role="alert">
                  {error}
                </div>
              )}
            </div>

            <div className="home-cards">
              <section className="glass-card">
                <div className="glass-card-head">
                  <h3>Realm Status</h3>
                  <button className="ghost-link" onClick={refreshServer}>
                    Refresh
                  </button>
                </div>
                <p className={serverStatus?.state === 'online' ? 'ok' : serverStatus?.state === 'offline' ? 'failure' : 'muted'}>
                  {serverStatus?.state === 'online'
                    ? `● ONLINE — ${serverStatus.name}`
                    : serverStatus?.state === 'offline'
                      ? `● OFFLINE — ${serverStatus.error ?? 'ยังไม่เปิดให้บริการ'}`
                      : '● NOT TESTED — กด Refresh เพื่อตรวจสถานะเซิฟเวอร์'}
                </p>
                <div className="chip-row">
                  <span className={`chip ${serverStatus?.state === 'online' ? 'ready' : ''}`}>
                    {serverStatus?.state === 'online'
                      ? `Players ${serverStatus.players ?? 0} / ${serverStatus.maxPlayers ?? 0}`
                      : 'Players —'}
                  </span>
                  <span className="chip">
                    {serverStatus?.pingMs ? `Ping ${serverStatus.pingMs} ms` : 'Ping —'}
                  </span>
                  <span className="chip">
                    {serverStatus ? `${serverStatus.host}:${serverStatus.gamePort}` : '127.0.0.1:7777'}
                  </span>
                </div>
              </section>

              <section className="glass-card">
                <div className="glass-card-head">
                  <h3>Installation Readiness</h3>
                  <button className="ghost-link" disabled={busy} onClick={refresh}>
                    Re-scan
                  </button>
                </div>
                <p className={scan?.ready ? 'ok' : 'muted'}>
                  {scan?.ready
                    ? 'READY — local compatibility baseline matches'
                    : 'NOT READY — scan or select your existing installation'}
                </p>
                <div className="chip-row">
                  <span className={`chip ${scan?.runtime === '1.6.1170.0' ? 'ready' : ''}`}>
                    Runtime {scan?.runtime || 'Not scanned'}
                  </span>
                  <span className={`chip ${scan?.skseRuntime === '0.2.2.6' ? 'ready' : ''}`}>
                    SKSE {scan?.skseRuntime === '0.2.2.6' ? '2.2.6' : scan?.skseRuntime || '—'}
                  </span>
                  <span className={`chip ${clientMatch ? 'ready' : ''}`}>
                    {clientMatch ? 'Client Match' : 'Client Check'}
                  </span>
                </div>
                {scan?.errors.slice(0, 2).map(e => (
                  <p className="failure" key={e} style={{fontSize: '11px', marginTop: '6px'}}>
                    {e}
                  </p>
                ))}
              </section>

              <section className="glass-card">
                <div className="glass-card-head">
                  <h3>World Pack &amp; Notes</h3>
                  <button className="ghost-link" onClick={() => setTab('Updates')}>
                    {updateAvailable ? `อัปเดต v${updateState?.availableVersion}` : 'Patch Notes'}
                  </button>
                </div>
                <p className={graphicsState?.installed ? 'ok' : 'muted'}>
                  {graphicsState?.installed
                    ? `✓ World & Anti-Cheat Pack v${graphicsState.version ?? '1.0.6'} verified`
                    : 'ตรวจและติดตั้งชุดโลก + ไฟล์ SkyMP อัตโนมัติเมื่อกด Play'}
                </p>
                <p className={downloadsState?.installed ? 'ok' : 'muted'}>
                  {downloadsState?.installed
                    ? '✓ Signed server pack · Fast Warm Play ready'
                    : 'รองรับการปรับเวอร์ชัน Steam 1.6.1170 และคืนค่าเกมเดิม'}
                </p>
                <p className="muted" style={{fontSize: '11px', marginTop: '6px'}}>
                  v{data?.version ?? '0.1.35'}: Live Realm Status · Frostveil Official Emblem · Fast Warm Cache
                </p>
              </section>
            </div>
          </main>

          {/* Bottom AAA Launch Dock */}
          <section className="launch-dock" aria-label="Game launch controls">
            <div className="dock-progress-wrap">
              <div className="dock-status-row">
                <p className="dock-status-text" role="status">
                  {dockStatus}
                </p>
                <div className="dock-status-meta">
                  {progressPercent !== null && <span>{progressPercent}%</span>}
                  {busy && (
                    <button className="ghost-link" onClick={cancelActive}>
                      ยกเลิก
                    </button>
                  )}
                </div>
              </div>
              <div className="progress-track">
                <div
                  className={`progress-fill ${progressIndeterminate ? 'indeterminate' : ''}`}
                  style={progressIndeterminate ? undefined : {width: `${progressPercent ?? 0}%`}}
                />
                <progress
                  className="sr-progress"
                  aria-label="Play verification progress"
                  max={progressMax}
                  value={progressIndeterminate ? undefined : progressValue}
                />
              </div>
              <div className="dock-footnote">
                <span>{busy ? 'OPERATION IN PROGRESS' : scan?.ready ? 'ALL SYSTEMS READY' : 'AUTO-PREPARE ON PLAY'}</span>
                <span>{bg.title} · Game launch ≠ verified multiplayer connection</span>
              </div>
            </div>

            <div className="dock-cta">
              <button
                className="play-cta"
                disabled={busy || !data?.settings.directory}
                onClick={() => act(() => window.launcher.play())}
              >
                {busy ? 'WORKING…' : 'PLAY SKYRIM RP'}
                <span aria-hidden="true">↗</span>
              </button>
              <span className="dock-version">Launcher v{data?.version ?? '0.1.35'} · Signed Distribution</span>
            </div>
          </section>
        </>
      )}

      {/* ==================== INSTALLATION TAB ==================== */}
      {tab === 'Installation' && (
        <main className="subview-scroll">
          <div className="subview-inner">
            <div className="subview-header">
              <div>
                <span className="eyebrow">INSTALLATION · MAINTENANCE · STORAGE</span>
                <h1>Installation</h1>
              </div>
            </div>
            {error && (
              <div className="error" role="alert">
                {error}
              </div>
            )}

            <section className="panel">
              <span className="eyebrow">EXISTING GAME INSTALLATION</span>
              <h3>Skyrim Special Edition</h3>
              <p className="path">{data?.settings.directory || 'No installation selected'}</p>
              <div className="actions">
                <button className="primary" disabled={busy} onClick={() => act(() => window.launcher.chooseDirectory())}>
                  Select folder
                </button>
                <button className="secondary" disabled={busy} onClick={refresh}>
                  Re-scan installation
                </button>
              </div>
            </section>

            <RuntimePanel
              state={runtimeState}
              busy={busy}
              onInspect={() => act(() => window.launcher.inspectRuntime())}
              onVerify={() => act(() => window.launcher.verifyRuntime())}
              onPrepare={() => act(() => window.launcher.prepareRuntime())}
              onRestore={() => act(() => window.launcher.restoreRuntime())}
              onCancel={cancelActive}
            />

            <StoragePanel
              state={data?.storage}
              busy={busy}
              onInspect={() => act(() => window.launcher.inspectStorage())}
              onClean={categories => act(() => window.launcher.cleanStorage(categories))}
            />

            <section className="panel">
              <h3>Baseline backup</h3>
              <p>สำรองเฉพาะไฟล์ client/config ที่กำหนด ไม่รวมตัวเกมหรือ saves</p>
              <button
                className="secondary"
                disabled={busy || !data?.settings.directory}
                onClick={() => act(() => window.launcher.backup())}
              >
                Create Baseline Backup
              </button>
              {data?.backup && (
                <>
                  <p className="ok">
                    VERIFIED · {data.backup.files} files · {data.backup.bytes.toLocaleString()} bytes
                  </p>
                  <p className="path">{data.backup.directory}</p>
                  {data.backup.skipped.map(p => (
                    <p key={p}>Not backed up: {p}</p>
                  ))}
                </>
              )}
            </section>

            <section className="panel">
              <h3>Component evidence</h3>
              <div className="file-list">
                {scan?.files.map(file => (
                  <div key={file.path}>
                    <span>{file.path}</span>
                    <small className={file.status === 'LOCAL BASELINE MATCH' ? 'ok' : 'failure'}>{file.status}</small>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </main>
      )}

      {/* ==================== UPDATES TAB ==================== */}
      {tab === 'Updates' && (
        <main className="subview-scroll">
          <div className="subview-inner">
            <div className="subview-header">
              <div>
                <span className="eyebrow">SIGNED UPDATES · PACK DISTRIBUTION</span>
                <h1>Updates</h1>
              </div>
            </div>
            {error && (
              <div className="error" role="alert">
                {error}
              </div>
            )}

            <section className="panel">
              <h3>Launcher updates</h3>
              <p>
                Installed: {data?.version} · Available: {updateState?.availableVersion ?? 'Not detected'}
                {updateState?.minimumLauncherVersion ? ` · Min launcher: ${updateState.minimumLauncherVersion}` : ''}
              </p>
              <p>
                Publisher trust: {updateState?.publisherTrust ?? 'unconfigured'} · Verification:{' '}
                {updateState?.verification ?? 'unconfigured'}
                {updateState?.keyId ? ` · Key: ${updateState.keyId}` : ''}
              </p>
              <p className="path">https://github.com/kaktv2016/frostveil-launcher/releases</p>
              <p className="ok">{updateState?.state ?? 'idle'}</p>
              <p>{updateState?.message}</p>
              <label>
                Active update channel: Stable
                <select
                  disabled={busy}
                  value={data?.settings.channel ?? 'stable'}
                  onChange={e => act(() => window.launcher.setChannel(e.target.value as 'stable' | 'beta'))}
                >
                  <option value="stable">Stable</option>
                  <option value="beta" disabled>
                    Beta — disabled in L2
                  </option>
                </select>
              </label>
              <p className="muted">Beta isolation is not yet verified. Retained beta preferences do not enable beta updates.</p>
              {updateState?.releaseNotes && <p className="release-notes">{updateState.releaseNotes}</p>}
              {updateState?.progress && (
                <div>
                  <progress aria-label="Download progress" max="100" value={updateState.progress.percent} />
                  <p>
                    {updateState.progress.percent.toFixed(1)}% · {updateState.progress.transferred.toLocaleString()} /{' '}
                    {updateState.progress.total.toLocaleString()} bytes · {updateState.progress.bytesPerSecond.toLocaleString()} bytes/s
                  </p>
                </div>
              )}
              <div className="actions">
                {!['downloading', 'installing', 'downloaded', 'deferred'].includes(updateState?.state ?? '') && (
                  <button className="secondary" disabled={busy} onClick={() => act(() => window.launcher.checkUpdate())}>
                    {updateState?.state === 'error' ? 'Retry / Check for Updates' : 'Check for Updates'}
                  </button>
                )}
                {updateState?.canDownload && (
                  <button className="primary" disabled={busy} onClick={() => act(() => window.launcher.downloadUpdate())}>
                    Download Update
                  </button>
                )}
                {updateState?.canInstall && (
                  <button className="primary" disabled={busy} onClick={() => act(() => window.launcher.installUpdate())}>
                    Restart &amp; Update
                  </button>
                )}
                {updateState?.state === 'downloaded' && (
                  <button className="secondary" disabled={busy} onClick={() => act(() => window.launcher.deferUpdate())}>
                    Later
                  </button>
                )}
              </div>
              <p className="muted">
                Self-install requires an Ed25519-verified release manifest, verified installer hashes, and an installed NSIS build.
              </p>
              {updateState?.recoveryFallback && <p className="muted">{updateState.recoveryFallback}</p>}
            </section>

            <DownloadPanel
              state={downloadsState}
              external={data?.externalMod}
              graphicsPack={graphicsState}
              busy={busy}
              onDownload={() => act(() => window.launcher.downloadServerFiles())}
              onCancel={() => act(() => window.launcher.cancelServerFiles())}
              onSource={() => act(() => window.launcher.openSkyUISource())}
              onInspect={() => act(() => window.launcher.inspectSkyUI())}
              onDownloadGraphics={() => act(() => window.launcher.downloadGraphicsPack())}
              onCancelGraphics={() => act(() => window.launcher.cancelGraphicsPack())}
            />

            <ManagementPanel
              state={data?.management}
              fixture={data?.managementFixture}
              busy={busy}
              onInspect={() => act(() => window.launcher.inspectManagement())}
              onPrepare={intent => act(() => window.launcher.prepareManagement(intent))}
              onApply={hash => act(() => window.launcher.applyManagement(hash))}
              onCancel={() => act(() => window.launcher.cancelManagement())}
              onRollback={() => act(() => window.launcher.rollbackManagement())}
              onRecover={() => act(() => window.launcher.recoverManagement())}
              onFixture={() => act(() => window.launcher.runManagementFixture())}
            />

            <details className="panel" data-testid="development-tools">
              <summary>Developer tests</summary>
              <ModpackPanel
                state={data?.modpack}
                busy={busy}
                onScan={() => void act(() => window.launcher.scanModpack())}
                onCancel={() => {
                  void window.launcher.cancelModpackScan().catch(() => setError('Could not cancel scan'));
                }}
              />
              <DistributionPanel
                onRunLevelB={() => void act(() => window.launcher.runLevelBSandbox())}
                state={data?.distribution}
                busy={busy}
                onCheck={() => void act(() => window.launcher.checkDistribution())}
                onRun={() => void act(() => window.launcher.runDistributionSandbox())}
                onCancel={() => {
                  void window.launcher.cancelDistribution().catch(() => setError('Could not cancel distribution'));
                }}
                onRollback={() => void act(() => window.launcher.rollbackDistribution())}
                onRecover={() => void act(() => window.launcher.recoverDistribution())}
              />
              <InstallerPanel
                state={data?.installer}
                busy={busy}
                onRun={() => void act(() => window.launcher.runInstallerSandbox())}
                onCancel={() => {
                  void window.launcher.cancelInstallerSandbox().catch(() => setError('Could not cancel sandbox'));
                }}
              />
            </details>
          </div>
        </main>
      )}

      {/* ==================== DIAGNOSTICS TAB ==================== */}
      {tab === 'Diagnostics' && (
        <main className="subview-scroll">
          <div className="subview-inner">
            <div className="subview-header">
              <div>
                <span className="eyebrow">LOCAL VERIFICATION EVIDENCE</span>
                <h1>Diagnostics</h1>
              </div>
            </div>
            <section className="panel">
              <h3>Local diagnostics</h3>
              <p>Last scan: {scan?.scannedAt ?? 'Not scanned'}</p>
              <p className="path">{scan?.directory}</p>
              <p>
                SKSE loader: {scan?.skseLoader || 'UNVERIFIED'} · runtime DLL: {scan?.skseRuntime || 'UNVERIFIED'}
              </p>
              <p>
                Optional SkyrimSELauncher.exe: {scan?.nativeLauncherAvailable ? 'Detected' : 'Not detected — SKSE launch path used'}
              </p>
              <p>
                Server status:{' '}
                {serverStatus?.state === 'online'
                  ? `ONLINE (${serverStatus.players ?? 0}/${serverStatus.maxPlayers ?? 0} · ${serverStatus.pingMs ?? '—'} ms · ${serverStatus.host}:${serverStatus.gamePort})`
                  : serverStatus?.state === 'offline'
                    ? `OFFLINE (${serverStatus.host}:${serverStatus.gamePort})`
                    : 'NOT TESTED'}
              </p>
              <p className={metadataHealth?.runtimeStatus === 'ok' ? 'ok' : metadataHealth?.runtimeStatus === 'unknown' ? 'muted' : 'failure'}>
                Signed runtime policy expiry:{' '}
                {metadataHealth?.runtimeExpiresAt
                  ? `${metadataHealth.runtimeExpiresAt} (${metadataHealth.runtimeHoursRemaining ?? 0}h remaining · ${metadataHealth.runtimeStatus.toUpperCase()})`
                  : 'Unknown'}
              </p>
              <p>Installation scans are read-only. Applying a reviewed plan requires confirmation.</p>
              {scan?.errors.map(e => (
                <p className="failure" key={e}>
                  {e}
                </p>
              ))}
              <div className="events">
                {data?.events.map((event, i) => (
                  <p key={i}>{event}</p>
                ))}
              </div>
            </section>
          </div>
        </main>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
