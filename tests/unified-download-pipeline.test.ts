import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createHash, generateKeyPairSync, randomBytes, sign} from 'node:crypto';
import {GraphicsPackService, type GraphicsManifest, type SignedGraphicsManifestEnvelope} from '../src/main/management/graphics-pack';
import {ProductionDownloads} from '../src/main/management/downloads';
import {GitHubDistributionProvider} from '../src/main/distribution/github';
import {DistributionTransport} from '../src/main/distribution/transport';
import type {DistributionSource} from '../src/main/distribution/policy';
import type {PackManifest} from '../src/shared/modpack-contracts';
import {nativeClientTargets} from '../src/main/modpack/native-requirements';
import {derivePlayDockViewModel} from '../src/renderer/PlayDock';
import {initialGameLifecycle} from '../src/shared/lifecycle';
import cp from 'node:child_process';

async function startFixtureServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{server: http.Server; baseUrl: string}> {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return {server, baseUrl: `http://127.0.0.1:${addr.port}`};
}

function serveRangePayload(
  payload: Buffer,
  etag: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: {chunkSize?: number; chunkDelayMs?: number; onRequest?: (rangeHeader?: string) => void} = {}
) {
  const range = req.headers.range;
  const ifRange = req.headers['if-range'];
  opts.onRequest?.(range);
  const chunkSize = opts.chunkSize ?? 32 * 1024;
  const chunkDelayMs = opts.chunkDelayMs ?? 0;

  let start = 0;
  let status = 200;
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/octet-stream',
    ETag: etag,
    'Accept-Ranges': 'bytes',
  };

  if (range && (!ifRange || ifRange === etag)) {
    const m = /^bytes=(\d+)-$/.exec(range);
    if (m) {
      start = Number(m[1]);
      if (start >= payload.length) {
        res.writeHead(416, {'Content-Range': `bytes */${payload.length}`});
        res.end();
        return;
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${payload.length - 1}/${payload.length}`;
    }
  }

  const slice = payload.subarray(start);
  headers['Content-Length'] = slice.length;
  res.writeHead(status, headers);

  let offset = 0;
  const pushNext = () => {
    if (res.destroyed || req.destroyed) return;
    if (offset >= slice.length) {
      res.end();
      return;
    }
    const end = Math.min(slice.length, offset + chunkSize);
    res.write(slice.subarray(offset, end));
    offset = end;
    if (offset < slice.length) {
      if (chunkDelayMs > 0) setTimeout(pushNext, chunkDelayMs);
      else setImmediate(pushNext);
    } else {
      res.end();
    }
  };
  pushNext();
}

async function createMinimalZipArchive(tmpRoot: string, files: Record<string, Buffer>): Promise<Buffer> {
  const stage = path.join(tmpRoot, 'zip-src-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fs.mkdir(stage, {recursive: true});
  for (const [rel, data] of Object.entries(files)) {
    const dest = path.join(stage, rel);
    await fs.mkdir(path.dirname(dest), {recursive: true});
    await fs.writeFile(dest, data);
  }
  const zipPath = path.join(tmpRoot, 'pkg-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.zip');
  const tarExe = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : '/usr/bin/tar';
  const res = cp.spawnSync(tarExe, ['-a', '-cf', zipPath, '-C', stage, ...Object.keys(files)], {encoding: 'utf8'});
  assert.equal(res.status, 0, `tar zip failed: ${res.stderr}`);
  return await fs.readFile(zipPath);
}

test('C02: GraphicsPackService supports live Pause/Resume (HTTP 206 Range + If-Range) and bandwidth cap', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-c02-gfx-'));
  const storageDir = path.join(root, 'storage');
  const gameDir = path.join(root, 'game');
  const orderDir = path.join(root, 'order');
  const docsDir = path.join(root, 'docs');
  await fs.mkdir(path.join(gameDir, 'Data'), {recursive: true});
  await fs.mkdir(orderDir, {recursive: true});
  await fs.mkdir(docsDir, {recursive: true});

  // Build real incompressible zip archive (~480 KiB) so pause & bandwidth cap are reliably observable
  const bigBlob = randomBytes(480 * 1024);
  const archive = await createMinimalZipArchive(root, {
    'd3dx9_42.dll': Buffer.from('inert-dll'),
    'Data/Lux.esp': Buffer.from('TES4-lux'),
    'Data/Ulvenwald.esp': Buffer.from('TES4-ulv'),
    'Data/BlendedRoads.esp': Buffer.from('TES4-roads'),
    'Data/Parallax TXST Fixes.esp': Buffer.from('TES4-parallax'),
    'Data/large-test.bin': bigBlob,
  });
  const archiveSha = createHash('sha256').update(archive).digest('hex');
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const etag = '"gfx-c02-v1"';
  const rangeRequests: Array<string | undefined> = [];

  let baseUrl = '';
  const {server, baseUrl: url} = await startFixtureServer((req, res) => {
    if (req.url === '/manifest.json') {
      const manifest: GraphicsManifest = {
        schemaVersion: 1,
        version: '2.0.0',
        sequence: 1,
        generatedAt: new Date(Date.now() - 10_000).toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        packageName: 'graphics-test.zip',
        downloadUrl: `${baseUrl}/graphics-test.zip`,
        size: archive.length,
        extractedSize: archive.length * 2,
        sha256: archiveSha,
        activePlugins: [],
        masterPlugins: [],
        forbiddenPlugins: [],
        integrityFiles: {},
      };
      const payloadBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
      const envelope: SignedGraphicsManifestEnvelope = {
        keyId: 'test-gfx-key',
        payloadBase64: payloadBuf.toString('base64'),
        signatureBase64: sign(null, payloadBuf, privateKey).toString('base64'),
      };
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(envelope));
      return;
    }
    if (req.url === '/graphics-test.zip') {
      serveRangePayload(archive, etag, req, res, {
        chunkSize: 32 * 1024,
        chunkDelayMs: 15,
        onRequest: r => rangeRequests.push(r),
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  baseUrl = url;

  try {
    const svc = new GraphicsPackService(storageDir, {
      documentsDir: docsDir,
      manifestUrl: `${baseUrl}/manifest.json`,
      requireSignedManifest: true,
      allowTestKeys: true,
      trustedManifestKeys: {
        'test-gfx-key': {
          publicKey: publicKey.export({type: 'spki', format: 'pem'}).toString(),
          environment: 'test',
          revoked: false,
          expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        },
      },
      // 384 KiB/s cap (within valid [256 KiB/s, 500 MiB/s] clamp)
      maxBytesPerSecond: 384 * 1024,
      diskSafetyHeadroomBytes: 1024,
    });

    let pausedOnce = false;
    let sawPausedPhase = false;
    svc.subscribe(st => {
      if (st.phase === 'paused') sawPausedPhase = true;
      if (!pausedOnce && st.phase === 'downloading' && st.bytes >= 64 * 1024) {
        pausedOnce = true;
        assert.equal(st.pausable, true);
        assert.equal(svc.pause(), true);
        setTimeout(() => svc.resume(), 120);
      }
    });

    const started = Date.now();
    const finalState = await svc.downloadAndInstall(gameDir, orderDir);
    const elapsedMs = Date.now() - started;

    assert.equal(finalState.phase, 'complete');
    assert.equal(pausedOnce, true, 'Expected live pause to trigger mid-download');
    assert.equal(sawPausedPhase, true, 'Expected GraphicsPackState to transition to paused');
    assert.ok(rangeRequests.length >= 2, `Expected initial + resumed Range request, got ${JSON.stringify(rangeRequests)}`);
    assert.ok(rangeRequests.slice(1).some(r => typeof r === 'string' && /^bytes=\d+-$/.test(r)), `Expected HTTP Range header on resume: ${JSON.stringify(rangeRequests)}`);
    // Bandwidth cap check: ~600 KiB at 384 KiB/s + 120ms pause should take >= 700ms
    assert.ok(elapsedMs >= 500, `Expected throttled + paused transfer duration >= 500ms, got ${elapsedMs}ms`);
    const extracted = await fs.readFile(path.join(gameDir, 'Data', 'large-test.bin'));
    assert.equal(createHash('sha256').update(extracted).digest('hex'), createHash('sha256').update(bigBlob).digest('hex'));
  } finally {
    server.close();
    await fs.rm(root, {recursive: true, force: true});
  }
});

test('C02: ProductionDownloads supports live Pause/Resume (HTTP 206 Range) AND configured bandwidth cap', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-c02-prod-'));
  const storageDir = path.join(root, 'storage');
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const payload = Buffer.alloc(420 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 73 + 19) & 0xff;
  const payloadSha = createHash('sha256').update(payload).digest('hex');
  const etag = '"prod-c02-v1"';
  const rangeRequests: Array<string | undefined> = [];

  const now = Date.now();
  const nativeTargets = nativeClientTargets('1.6.1170.0');
  const dummySha = createHash('sha256').update('inert-native').digest('hex');
  const manifest: PackManifest = {
    schemaVersion: 1,
    packId: 'frostveil-c02-test',
    packVersion: '1.0.10',
    channel: 'stable',
    generatedAt: new Date(now - 5_000).toISOString(),
    minimumLauncherVersion: '0.1.0',
    requiredSkyrimRuntime: '1.6.1170.0',
    requiredSKSEVersion: '0.2.2.6',
    requiredSkyMPClientVersion: 'c02-test',
    serverProfileId: 'c02-profile',
    serverProfileVersion: '1.0.0',
    components: [
      {id: 'core', name: 'Core', category: 'developer-owned', required: true, dependencies: []},
      {id: 'native-ext', name: 'Native Runtime', category: 'skse-skymp', required: true, dependencies: []},
    ],
    files: [
      {
        path: 'Data/Platform/UI/c02-test-asset.txt',
        size: payload.length,
        sha256: payloadSha,
        componentId: 'core',
        role: 'client',
        required: true,
        ownership: 'custom-rp',
        permission: 'Frostveil test fixture',
        distribution: 'allowed',
        package: {
          componentId: 'core',
          owner: 'kaktv2016',
          repo: 'frostveil-distribution',
          tag: 'pack-v1.0.10',
          packVersion: '1.0.10',
          assetId: 9101,
          assetName: 'c02-test-asset.txt',
          size: payload.length,
          sha256: payloadSha,
          rights: {kind: 'owned', evidence: 'test-only fixture', scope: 'redistribution', reviewer: 'frostveil-test'},
        },
      },
      ...nativeTargets.map(targetPath => ({
        path: targetPath,
        size: 12,
        sha256: dummySha,
        componentId: 'native-ext',
        role: 'client' as const,
        required: true,
        ownership: 'external-install' as const,
        permission: 'external-only',
        distribution: 'external-only' as const,
      })),
    ],
    requiredPlugins: [],
    skyMPClientRequirements: {identity: 'c02-test', nativeFiles: [...nativeTargets]},
    distribution: {
      source: 'signed-release',
      release: {owner: 'kaktv2016', repo: 'frostveil-distribution', tag: 'pack-v1.0.10'},
    },
    signing: {algorithm: 'Ed25519', keyId: 'test-c02-prod'},
  };
  const serverProfile = {
    schemaVersion: 1,
    id: 'c02-profile',
    version: '1.0.0',
    packId: 'frostveil-c02-test',
    packVersion: '1.0.10',
    runtime: '1.6.1170.0',
    skseVersion: '0.2.2.6',
    clientIdentity: 'c02-test',
    generatedAt: new Date(now - 5_000).toISOString(),
    expiresAt: new Date(now + 86_400_000).toISOString(),
    source: 'offline-skymp-export',
    engineCommit: 'a'.repeat(40),
    plugins: [],
    archives: [],
    limitations: [],
  };
  const envelopePayloadBytes = Buffer.from(JSON.stringify({manifest, server: serverProfile}), 'utf8');
  const envelope = {
    keyId: 'test-c02-prod',
    payloadBase64: envelopePayloadBytes.toString('base64'),
    signatureBase64: sign(null, envelopePayloadBytes, privateKey).toString('base64'),
  };
  const envelopeBytes = Buffer.from(JSON.stringify(envelope), 'utf8');
  const release = {
    id: 9001,
    tag_name: 'pack-v1.0.10',
    draft: false,
    prerelease: false,
    immutable: true,
    published_at: manifest.generatedAt,
    body: 'C02 fixture release',
    assets: [
      {
        id: 9100,
        name: 'frostveil-manifest.json',
        size: envelopeBytes.length,
        state: 'uploaded',
        digest: `sha256:${createHash('sha256').update(envelopeBytes).digest('hex')}`,
      },
      {
        id: 9101,
        name: 'c02-test-asset.txt',
        size: payload.length,
        state: 'uploaded',
        digest: `sha256:${payloadSha}`,
      },
    ],
  };

  const {server, baseUrl} = await startFixtureServer((req, res) => {
    const p = (req.url ?? '').replace(/^\/repos\/kaktv2016\/frostveil-distribution/, '');
    if (p === '/releases/latest') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(release));
      return;
    }
    if (p.startsWith('/releases?')) {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify([release]));
      return;
    }
    if (p === '/releases/assets/9100') {
      res.writeHead(200, {'Content-Type': 'application/octet-stream', 'Content-Length': envelopeBytes.length});
      res.end(envelopeBytes);
      return;
    }
    if (p === '/releases/assets/9101') {
      serveRangePayload(payload, etag, req, res, {
        chunkSize: 32 * 1024,
        chunkDelayMs: 12,
        onRequest: r => rangeRequests.push(r),
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const source: DistributionSource = {
      mode: 'sandbox-test',
      packId: 'frostveil-c02-test',
      channel: 'stable',
      permittedReviews: [],
      keys: {
        'test-c02-prod': {
          publicKey: publicKey.export({type: 'spki', format: 'pem'}).toString(),
          environment: 'test',
          revoked: false,
          expiresAt: new Date(now + 7 * 86_400_000).toISOString(),
        },
      },
    };
    const transport = DistributionTransport.loopback(baseUrl, 'sandbox-test');
    const downloads = new ProductionDownloads(
      storageDir,
      '0.2.0',
      source,
      () => new GitHubDistributionProvider(transport),
      async () => false,
      {limitBytesPerSec: 256 * 1024} // 256 KiB/s
    );
    assert.equal(downloads.getMaxBytesPerSecond(), 256 * 1024);

    let pausedOnce = false;
    let sawPaused = false;
    downloads.subscribe(st => {
      if (st.phase === 'paused') sawPaused = true;
      if (!pausedOnce && st.phase === 'downloading' && st.bytes >= 64 * 1024) {
        pausedOnce = true;
        assert.equal(st.pausable, true);
        assert.equal(downloads.pause(), true);
        setTimeout(() => downloads.resume(), 120);
      }
    });

    const started = Date.now();
    const result = await downloads.download();
    const elapsedMs = Date.now() - started;

    assert.equal(result.phase, 'complete', `ProductionDownloads failed: ${result.message}`);
    assert.equal(pausedOnce, true, 'Expected ProductionDownloads pause mid-transfer');
    assert.equal(sawPaused, true, 'Expected ProductionDownloads paused state');
    assert.ok(rangeRequests.length >= 2, `Expected resumed Range request on ProductionDownloads: ${JSON.stringify(rangeRequests)}`);
    assert.ok(rangeRequests.slice(1).some(r => typeof r === 'string' && /^bytes=\d+-$/.test(r)));
    // 420 KiB at 256 KiB/s (~1.6s) + 120ms pause -> must take clearly > 900ms
    assert.ok(elapsedMs >= 900, `Expected bandwidth-capped ProductionDownloads duration >= 900ms, got ${elapsedMs}ms`);
    downloads.dispose();
  } finally {
    server.close();
    await fs.rm(root, {recursive: true, force: true});
  }
});

test('C02: PlayDock hides Pause/Resume for non-pausable stages and hides Cancel during atomic commit', () => {
  const nonPausableVm = derivePlayDockViewModel({
    lang: 'en',
    lifecycle: initialGameLifecycle(),
    operationProgress: {
      operationId: 'rt-1',
      kind: 'runtime',
      phase: 'downloading',
      bytesTransferred: 50,
      totalBytes: 100,
      speedBps: 0,
      etaSeconds: null,
      measurable: false,
      pausable: false,
      cancellable: true,
      paused: false,
      message: 'DepotDownloader running',
    },
    hasDirectory: true,
    scanReady: false,
    busy: true,
    canCancel: true,
    hasSelectFolderHandler: true,
  });
  assert.equal(nonPausableVm.showPause, false);
  assert.equal(nonPausableVm.showResume, false);
  assert.equal(nonPausableVm.showCancel, true);

  const atomicCommitVm = derivePlayDockViewModel({
    lang: 'en',
    lifecycle: initialGameLifecycle(),
    operationProgress: {
      operationId: 'cas-commit-1',
      kind: 'cas',
      phase: 'applying',
      bytesTransferred: 100,
      totalBytes: 100,
      speedBps: 0,
      etaSeconds: null,
      measurable: true,
      pausable: false,
      cancellable: false,
      paused: false,
      message: 'Atomic commit in progress',
    },
    hasDirectory: true,
    scanReady: false,
    busy: true,
    canCancel: true,
    hasSelectFolderHandler: true,
  });
  assert.equal(atomicCommitVm.showPause, false);
  assert.equal(atomicCommitVm.showResume, false);
  assert.equal(atomicCommitVm.showCancel, false, 'Must not expose Cancel during atomic commit');
});
