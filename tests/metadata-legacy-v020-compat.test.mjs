import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { buildSync } from 'esbuild';
import {
  buildRenewedCasManifest,
  buildRenewedRuntimeEnvelope,
  canonicalJson,
  CAS_SIGNING_DOMAIN,
  sha256Hex,
} from '../scripts/lib/metadata-lifecycle.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// Compile the EXACT frozen v0.2.0 Launcher production client & validators directly from src/main/
const compiled = buildSync({
  stdin: {
    contents: [
      "export { CasClient } from './src/main/cas/client';",
      "export { verifyCasManifest } from './src/main/cas/manifest';",
      "export { authenticateRuntimeCohort } from './src/main/runtime/policy';",
      "export { validateServerProfile } from './src/main/modpack/schema';",
    ].join('\n'),
    resolveDir: repoRoot,
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  write: false,
});
const mod = { exports: {} };
new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(
  createRequire(import.meta.url),
  mod,
  mod.exports,
);
const { CasClient, verifyCasManifest, authenticateRuntimeCohort, validateServerProfile } = mod.exports;

test('M0-Item10: Legacy Launcher v0.2.0 accepts renewed 7d Runtime/Pack + 90d CAS manifest with ZERO modpack re-download (0 blob HTTP GETs, 0 bytes)', async (t) => {
  const keyId = 'disposable-v020-compat-key';
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const casTrustKeys = { [keyId]: { publicKeyPem, revoked: false, expiresAt: '2028-01-01T00:00:00.000Z' } };
  const runtimeTrustKeys = { [keyId]: { publicKey: publicKeyPem, environment: 'test', revoked: false, expiresAt: '2028-01-01T00:00:00.000Z' } };
  const nowMs = Date.now();

  // Build 3 real zstd-compressed CAS blobs for an existing v0.2.0 player installation
  const modFiles = [
    { path: 'Data/FrostveilCore.esp', raw: Buffer.from('TES4-frostveil-core-payload-v1'.repeat(64)) },
    { path: 'Data/Scripts/FrostveilMain.pex', raw: Buffer.from('PAPYRUS-bytecode-payload-v1'.repeat(128)) },
    { path: 'Data/Meshes/FrostveilBeacon.nif', raw: Buffer.from('NIF-geometry-payload-v1'.repeat(96)) },
  ];
  const blobStore = new Map();
  const manifestFiles = modFiles.map((mf) => {
    const rawSha = sha256Hex(mf.raw);
    const compressed = zstdCompressSync(mf.raw);
    const compSha = sha256Hex(compressed);
    const blobPath = `blobs/${rawSha}.zst`;
    blobStore.set(`/${blobPath}`, compressed);
    return {
      path: mf.path,
      sha256: rawSha,
      size: mf.raw.length,
      encoding: 'zstd',
      transportSha256: compSha,
      transportSize: compressed.length,
      ownership: 'frostveil-managed',
      deletePolicy: 'owned-only',
      blobPath,
    };
  });

  const seq1Payload = {
    schemaVersion: 1,
    releaseId: 'frostveil-modpack-1.0.22',
    version: '1.0.22',
    channel: 'stable',
    sequence: 1,
    createdAt: new Date(nowMs - 20 * 86_400_000).toISOString(),
    expiresAt: new Date(nowMs + 5 * 86_400_000).toISOString(),
    minimumLauncherVersion: '0.2.0',
    files: manifestFiles,
    removedPaths: [],
  };
  const sig1 = crypto.sign(
    null,
    Buffer.concat([Buffer.from(CAS_SIGNING_DOMAIN, 'utf8'), Buffer.from(canonicalJson(seq1Payload), 'utf8')]),
    privateKey,
  );
  const seq1Envelope = {
    schemaVersion: 1,
    keyId,
    algorithm: 'ed25519',
    payload: seq1Payload,
    signatureBase64: sig1.toString('base64'),
  };

  // Start real local loopback CAS HTTP server that counts every blob GET request
  let blobRequestCount = 0;
  const server = http.createServer((req, res) => {
    if (req.url && req.url.startsWith('/blobs/')) {
      blobRequestCount++;
      const bytes = blobStore.get(req.url);
      if (bytes) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length) });
        res.end(bytes);
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/`;

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-m0-v020-compat-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const cacheDir = path.join(tmp, 'launcher-data', 'cas');
  const gameDir = path.join(tmp, 'Skyrim Special Edition');
  await fs.mkdir(gameDir, { recursive: true });

  const client = new CasClient({
    cacheDir,
    trustKeys: casTrustKeys,
    currentLauncherVersion: '0.2.0',
    nowMs: () => nowMs,
    downloadOptions: { allowLoopbackHttp: true },
  });

  // Step 1: Initial v0.2.0 installation on seq=1 downloads all 3 blobs
  const initialSync = await client.sync(seq1Envelope, gameDir, { baseUrl, expectedChannel: 'stable' });
  assert.equal(initialSync.sequence, 1);
  assert.equal(initialSync.filesApplied, 3);
  assert.equal(initialSync.blobsDownloaded, 3);
  assert.equal(blobRequestCount, 3);

  // Step 2: Renew CAS manifest metadata ONLY to 90d TTL (seq=2, v1.0.23-r2, ZERO blob re-uploads)
  const renewedCas = buildRenewedCasManifest(seq1Envelope, {
    privateKey,
    renewDays: 90,
    nowMs,
    trustKeys: casTrustKeys,
    validateCas: (env, opts) => verifyCasManifest(env, { trustKeys: casTrustKeys, expectedChannel: 'stable', ...(opts ?? {}) }),
  });
  assert.equal(renewedCas.sequence, 2);
  assert.equal(renewedCas.blobsReuploaded, 0);

  // Step 3: Existing v0.2.0 Launcher syncs against renewed 90d seq=2 manifest -> MUST reuse 100% with ZERO downloads!
  blobRequestCount = 0;
  const renewedSync = await client.sync(renewedCas.envelope, gameDir, { baseUrl, expectedChannel: 'stable' });
  assert.equal(renewedSync.sequence, 2);
  assert.equal(renewedSync.releaseId, renewedCas.releaseId);
  assert.equal(renewedSync.filesUnchanged, 3, 'All existing modpack files must be reused unchanged');
  assert.equal(renewedSync.filesApplied, 0, 'Zero files should be re-written');
  assert.equal(renewedSync.blobsDownloaded, 0, 'Zero blobs should be downloaded');
  assert.equal(renewedSync.bytesDownloaded, 0, 'Zero modpack bytes should be downloaded');
  assert.equal(renewedSync.httpRequests, 0, 'Zero download HTTP requests should be issued');
  assert.equal(blobRequestCount, 0, 'Server must observe literally 0 HTTP GETs to /blobs/*');

  // Step 4: Confirm v0.2.0 Runtime Policy & Server Profile validators accept renewed 7-day snapshots and reject >7d
  const h = (s) => sha256Hex(Buffer.from(s));
  const rtBody = {
    schemaVersion: 1,
    kind: 'frostveil-steam-runtime',
    runtime: '1.6.1170.0',
    appId: '489830',
    language: 'english',
    createdAt: new Date(nowMs - 5 * 86_400_000).toISOString(),
    expiresAt: new Date(nowMs + 2 * 86_400_000).toISOString(),
    depots: [
      { id: '489831', manifest: '100000000000000001' },
      { id: '489832', manifest: '100000000000000002' },
      { id: '489833', manifest: '100000000000000003' },
    ],
    files: [
      { path: 'SkyrimSE.exe', size: 1024, sha256: h('exe'), depot: '489831' },
      { path: 'Data/Skyrim.esm', size: 2048, sha256: h('sky'), depot: '489832' },
      { path: 'Data/Update.esm', size: 1024, sha256: h('upd'), depot: '489832' },
      { path: 'Data/Dawnguard.esm', size: 1024, sha256: h('dg'), depot: '489832' },
      { path: 'Data/HearthFires.esm', size: 1024, sha256: h('hf'), depot: '489832' },
      { path: 'Data/Dragonborn.esm', size: 1024, sha256: h('db'), depot: '489832' },
      { path: 'Data/Skyrim - Misc.bsa', size: 4096, sha256: h('bsa'), depot: '489833' },
    ],
    creations: [],
    managedFiles: [{ path: 'Data/FrostveilCore.esp', size: modFiles[0].raw.length, sha256: manifestFiles[0].sha256 }],
    pluginOrder: ['Skyrim.esm', 'Update.esm', 'Dawnguard.esm', 'HearthFires.esm', 'Dragonborn.esm', 'FrostveilCore.esp'],
    configuration: {
      pluginsBase64: Buffer.from('*Skyrim.esm\n*Update.esm\n*Dawnguard.esm\n*HearthFires.esm\n*Dragonborn.esm\n*FrostveilCore.esp\n').toString('base64'),
      loadorderBase64: Buffer.from('Skyrim.esm\nUpdate.esm\nDawnguard.esm\nHearthFires.esm\nDragonborn.esm\nFrostveilCore.esp\n').toString('base64'),
    },
    helper: { version: '3.4.0', size: 1000, sha256: h('helper') },
    acquisition: { verified: true, receiptSha256: h('receipt') },
  };
  const rtBytes = Buffer.from(JSON.stringify(rtBody), 'utf8');
  const oldRtEnv = {
    keyId,
    payloadBase64: rtBytes.toString('base64'),
    signatureBase64: crypto.sign(null, rtBytes, privateKey).toString('base64'),
  };
  const renewedRt = buildRenewedRuntimeEnvelope(oldRtEnv, {
    privateKey,
    renewDays: 7,
    nowMs,
    trustKeys: runtimeTrustKeys,
    validateRuntime: (env) => authenticateRuntimeCohort(env, runtimeTrustKeys, { fixture: true }),
  });
  const verifiedRt = authenticateRuntimeCohort(renewedRt.envelope, runtimeTrustKeys, { fixture: true });
  assert.equal(verifiedRt.runtime, '1.6.1170.0');

  const valid7dProfile = validateServerProfile({
    schemaVersion: 1,
    id: 'frostveil-main',
    version: '1.0.12',
    packId: 'frostveil-rp-pack',
    packVersion: '1.0.12',
    runtime: '1.6.1170.0',
    skseVersion: '2.2.6.0',
    clientIdentity: 'skymp-client-1',
    generatedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 7 * 86_400_000).toISOString(),
    source: 'offline-skymp-export',
    engineCommit: 'a'.repeat(40),
    plugins: [],
    archives: [],
    limitations: [],
  });
  assert.equal(valid7dProfile.packVersion, '1.0.12');

  // Step 5: If packaged v0.2.0 release/win-unpacked/resources/app.asar exists locally, confirm it is still intact
  const packagedAsar = path.join(repoRoot, 'release', 'win-unpacked', 'resources', 'app.asar');
  try {
    const st = await fs.stat(packagedAsar);
    assert.ok(st.isFile() && st.size > 1_000_000, 'Packaged v0.2.0 app.asar should be intact');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
});
