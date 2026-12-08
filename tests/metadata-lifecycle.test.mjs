import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import {
  acquireRenewalLock,
  assertAuthorizedForRenewal,
  buildRenewedCasManifest,
  buildRenewedRuntimeEnvelope,
  bumpPatchSemver,
  canonicalJson,
  CAS_SIGNING_DOMAIN,
  casContentFingerprint,
  formatExpiryStatus,
  loadRevocationPolicy,
  METADATA_POLICY_BOUNDS,
  packContentFingerprint,
  resolveSafeCasManifestUrl,
  runtimeContentFingerprint,
  sha256Hex,
  summarizeFiveClassHealth,
  validateCasPointerName,
  validateRevocationPolicy,
  verifyPublishedReadback,
} from '../scripts/lib/metadata-lifecycle.mjs';
import {
  evaluateContentAgainstFreshness,
  signFreshnessEnvelope,
  verifyFreshnessEnvelope,
} from '../scripts/lib/freshness-envelope.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// Compile actual production TypeScript validators in memory to verify 100% real compatibility.
const compiled = buildSync({
  stdin: {
    contents: [
      "export { authenticateRuntimeCohort } from './src/main/runtime/policy';",
      "export { validateServerProfile } from './src/main/modpack/schema';",
      "export { VersionLedger } from './src/main/distribution/policy';",
      "export { verifyCasManifest, CasManifestLedger } from './src/main/cas/manifest';",
      "export { signLauncherUpdateManifest, authenticateLauncherUpdate, LauncherUpdateLedger, LAUNCHER_MANIFEST_ASSET } from './src/main/update-integrity';",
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
const {
  authenticateRuntimeCohort,
  validateServerProfile,
  VersionLedger,
  verifyCasManifest,
  CasManifestLedger,
  signLauncherUpdateManifest,
  authenticateLauncherUpdate,
  LauncherUpdateLedger,
  LAUNCHER_MANIFEST_ASSET,
} = mod.exports;

function makeDisposableKeypair(keyId = 'disposable-test-key-2026', expiresAt = '2028-01-01T00:00:00.000Z') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const runtimeTrustKeys = {
    [keyId]: { publicKey: publicKeyPem, environment: 'test', revoked: false, expiresAt },
  };
  const casTrustKeys = {
    [keyId]: { publicKeyPem, revoked: false, expiresAt },
  };
  return { keyId, publicKey, privateKey, publicKeyPem, privateKeyPem, runtimeTrustKeys, casTrustKeys };
}

function makeSignedRuntimeFixture(kp, { createdAt, expiresAt }) {
  const h = (seed) => sha256Hex(Buffer.from(seed));
  const body = {
    schemaVersion: 1,
    kind: 'frostveil-steam-runtime',
    runtime: '1.6.1170.0',
    appId: '489830',
    language: 'english',
    createdAt,
    expiresAt,
    depots: [
      { id: '489831', manifest: '100000000000000001' },
      { id: '489832', manifest: '100000000000000002' },
      { id: '489833', manifest: '100000000000000003' },
    ],
    files: [
      { path: 'SkyrimSE.exe', size: 1024, sha256: h('exe'), depot: '489831' },
      { path: 'Data/Skyrim.esm', size: 2048, sha256: h('skyrim'), depot: '489832' },
      { path: 'Data/Update.esm', size: 1024, sha256: h('update'), depot: '489832' },
      { path: 'Data/Dawnguard.esm', size: 1024, sha256: h('dg'), depot: '489832' },
      { path: 'Data/HearthFires.esm', size: 1024, sha256: h('hf'), depot: '489832' },
      { path: 'Data/Dragonborn.esm', size: 1024, sha256: h('db'), depot: '489832' },
      { path: 'Data/Skyrim - Misc.bsa', size: 4096, sha256: h('bsa'), depot: '489833' },
    ],
    creations: [],
    managedFiles: [
      { path: 'Data/FrostveilCourierNavigation.esp', size: 512, sha256: h('fv-nav') },
    ],
    pluginOrder: ['Skyrim.esm', 'Update.esm', 'Dawnguard.esm', 'HearthFires.esm', 'Dragonborn.esm', 'FrostveilCourierNavigation.esp'],
    configuration: {
      pluginsBase64: Buffer.from('*Skyrim.esm\n*Update.esm\n*Dawnguard.esm\n*HearthFires.esm\n*Dragonborn.esm\n*FrostveilCourierNavigation.esp\n').toString('base64'),
      loadorderBase64: Buffer.from('Skyrim.esm\nUpdate.esm\nDawnguard.esm\nHearthFires.esm\nDragonborn.esm\nFrostveilCourierNavigation.esp\n').toString('base64'),
    },
    helper: { version: '3.4.0', size: 1000, sha256: h('helper') },
    acquisition: { verified: true, receiptSha256: h('receipt') },
  };
  const payloadBytes = Buffer.from(JSON.stringify(body), 'utf8');
  return {
    keyId: kp.keyId,
    payloadBase64: payloadBytes.toString('base64'),
    signatureBase64: crypto.sign(null, payloadBytes, kp.privateKey).toString('base64'),
  };
}

function makeSignedCasFixture(kp, { releaseId = 'frostveil-modpack-1.0.22', version = '1.0.22', sequence = 1, channel = 'stable', createdAt, expiresAt }) {
  const fileSha = sha256Hex(Buffer.from('mod-content-bytes'));
  const blobSha = sha256Hex(Buffer.from('compressed-zst-bytes'));
  const payload = {
    schemaVersion: 1,
    releaseId,
    version,
    channel,
    sequence,
    createdAt,
    expiresAt,
    minimumLauncherVersion: '0.2.0',
    files: [
      {
        path: 'Data/FrostveilCourierNavigation.esp',
        sha256: fileSha,
        size: 1024,
        encoding: 'zstd',
        transportSha256: blobSha,
        transportSize: 512,
        ownership: 'frostveil-managed',
        deletePolicy: 'owned-only',
        blobPath: `blobs/${fileSha}.zst`,
      },
    ],
    removedPaths: [],
  };
  const signedInput = Buffer.concat([
    Buffer.from(CAS_SIGNING_DOMAIN, 'utf8'),
    Buffer.from(canonicalJson(payload), 'utf8'),
  ]);
  return {
    schemaVersion: 1,
    keyId: kp.keyId,
    algorithm: 'ed25519',
    payload,
    signatureBase64: crypto.sign(null, signedInput, kp.privateKey).toString('base64'),
  };
}

test('M0-A1/A2: Runtime renewal verifies source signature, preserves content hashes, and enforces v0.2.0 7-day & key-expiry caps', () => {
  const kp = makeDisposableKeypair();
  const nowMs = Date.now();
  const oldEnv = makeSignedRuntimeFixture(kp, {
    createdAt: new Date(nowMs - 5 * 86_400_000).toISOString(),
    expiresAt: new Date(nowMs + 2 * 86_400_000).toISOString(),
  });

  // 1. Valid 7-day renewal accepted by REAL production authenticateRuntimeCohort
  const renewed = buildRenewedRuntimeEnvelope(oldEnv, {
    privateKey: kp.privateKey,
    renewDays: 7,
    nowMs,
    trustKeys: kp.runtimeTrustKeys,
    validateRuntime: (env) => authenticateRuntimeCohort(env, kp.runtimeTrustKeys, { fixture: true }),
  });
  const verified = authenticateRuntimeCohort(renewed.envelope, kp.runtimeTrustKeys, { fixture: true });
  assert.equal(verified.files.length, 7);
  assert.equal(verified.managedFiles.length, 1);

  // 2. Tampered source runtime payload MUST fail closed BEFORE re-signing (prevents signing oracle)
  const decoded = JSON.parse(Buffer.from(oldEnv.payloadBase64, 'base64').toString('utf8'));
  decoded.managedFiles[0].sha256 = '0'.repeat(64);
  const tamperedEnv = {
    ...oldEnv,
    payloadBase64: Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64'),
  };
  assert.throws(
    () =>
      buildRenewedRuntimeEnvelope(tamperedEnv, {
        privateKey: kp.privateKey,
        renewDays: 7,
        nowMs,
        trustKeys: kp.runtimeTrustKeys,
      }),
    /signature verification failed/i,
  );

  // 3. Attempting >7 days (e.g., 365d) on v1 runtime endpoint MUST fail closed for v0.2.0 safety
  assert.throws(
    () =>
      buildRenewedRuntimeEnvelope(oldEnv, {
        privateKey: kp.privateKey,
        renewDays: 365,
        nowMs,
        trustKeys: kp.runtimeTrustKeys,
      }),
    /hard limit/i,
  );

  // 4. Renewed runtime MUST NOT outlive its signing key expiry
  const shortKeyKp = makeDisposableKeypair('short-key', new Date(nowMs + 2 * 86_400_000).toISOString());
  const shortEnv = makeSignedRuntimeFixture(shortKeyKp, {
    createdAt: new Date(nowMs - 86_400_000).toISOString(),
    expiresAt: new Date(nowMs + 86_400_000).toISOString(),
  });
  assert.throws(
    () =>
      buildRenewedRuntimeEnvelope(shortEnv, {
        privateKey: shortKeyKp.privateKey,
        renewDays: 7,
        nowMs,
        trustKeys: shortKeyKp.runtimeTrustKeys,
      }),
    /exceeds signing key expiry/i,
  );

  // 5. ServerProfile validator in v0.2.0 also proves 7-day cap fail-closed
  assert.throws(
    () =>
      validateServerProfile({
        schemaVersion: 1,
        id: 'frostveil-main',
        version: '1.0.12',
        packId: 'frostveil-rp-pack',
        packVersion: '1.0.12',
        runtime: '1.6.1170.0',
        skseVersion: '2.2.6.0',
        clientIdentity: 'skymp-client-1',
        generatedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 90 * 86_400_000).toISOString(),
        source: 'offline-skymp-export',
        engineCommit: 'a'.repeat(40),
        plugins: [],
        archives: [],
        limitations: [],
      }),
    /Invalid snapshot lifetime/,
  );
});

test('M0-A2: CAS renewal extends to 90d (stable) / 30d (predownload) with ZERO blob re-uploads and valid CasManifestLedger progression', async () => {
  const kp = makeDisposableKeypair();
  const nowMs = Date.now();
  const oldEnv = makeSignedCasFixture(kp, {
    releaseId: 'frostveil-modpack-1.0.22',
    version: '1.0.22',
    sequence: 1,
    channel: 'stable',
    createdAt: new Date(nowMs - 20 * 86_400_000).toISOString(),
    expiresAt: new Date(nowMs + 10 * 86_400_000).toISOString(),
  });

  const renewed = buildRenewedCasManifest(oldEnv, {
    privateKey: kp.privateKey,
    renewDays: 90,
    nowMs,
    trustKeys: kp.casTrustKeys,
    validateCas: (env, opts) => verifyCasManifest(env, { trustKeys: kp.casTrustKeys, expectedChannel: 'stable', ...(opts ?? {}) }),
  });

  assert.equal(renewed.blobsReuploaded, 0);
  assert.equal(renewed.sequence, 2);
  assert.equal(renewed.version, '1.0.23');
  assert.equal(renewed.fileCount, oldEnv.payload.files.length);
  assert.deepEqual(renewed.envelope.payload.files, oldEnv.payload.files);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-m0-cas-ledger-'));
  try {
    const ledger = new CasManifestLedger(tmp);
    const v1 = verifyCasManifest(oldEnv, { trustKeys: kp.casTrustKeys, expectedChannel: 'stable', nowMs });
    const v2 = verifyCasManifest(renewed.envelope, { trustKeys: kp.casTrustKeys, expectedChannel: 'stable', nowMs });
    await ledger.record(v1.payload, v1.manifestSha256);
    await ledger.record(v2.payload, v2.manifestSha256);
    await assert.rejects(() => ledger.check(v1.payload, v1.manifestSha256), /anti-rollback/i);
    await assert.rejects(
      () => ledger.check(v2.payload, sha256Hex(Buffer.from('mutated'))),
      /replay\/mutation/i,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }

  // Predownload channel defaults cleanly to 30d when renewDays omitted and rejects >30d
  const preEnv = makeSignedCasFixture(kp, {
    releaseId: 'frostveil-pre-1.0.22',
    version: '1.0.22',
    sequence: 1,
    channel: 'predownload',
    createdAt: new Date(nowMs - 86_400_000).toISOString(),
    expiresAt: new Date(nowMs + 5 * 86_400_000).toISOString(),
  });
  assert.throws(
    () =>
      buildRenewedCasManifest(preEnv, {
        privateKey: kp.privateKey,
        renewDays: 90,
        nowMs,
        trustKeys: kp.casTrustKeys,
      }),
    /out of policy range/i,
  );
  const preRenewed = buildRenewedCasManifest(preEnv, {
    privateKey: kp.privateKey,
    nowMs,
    trustKeys: kp.casTrustKeys,
  });
  assert.equal(preRenewed.blobsReuploaded, 0);
  assert.equal(preRenewed.sequence, 2);

  // Pointer & manifestPath SSRF / traversal guards
  assert.equal(validateCasPointerName('latest.json'), 'latest.json');
  assert.throws(() => validateCasPointerName('../runtime/steam-1170.json'), /Invalid CAS pointer/);
  assert.throws(() => validateCasPointerName('https://evil.example/latest.json'), /Invalid CAS pointer/);
  assert.equal(
    resolveSafeCasManifestUrl('https://pub.example/cas/', 'manifests/frostveil-modpack-1.0.22.manifest.json'),
    'https://pub.example/cas/manifests/frostveil-modpack-1.0.22.manifest.json',
  );
  assert.throws(
    () => resolveSafeCasManifestUrl('https://pub.example/cas/', 'https://evil.example/manifests/a.manifest.json'),
    /Invalid CAS manifestPath/,
  );
  assert.throws(
    () => resolveSafeCasManifestUrl('https://pub.example/cas/', '../other/a.manifest.json'),
    /Invalid CAS manifestPath/,
  );
});

test('M0-A2: Revocation policy refuses revoked items, null fields, and untrimmed keyIds fail-closed', async () => {
  const kp = makeDisposableKeypair();
  const nowMs = Date.now();
  const revocations = {
    schemaVersion: 1,
    updatedAt: new Date(nowMs).toISOString(),
    revokedKeyIds: ['compromised-key'],
    revokedReleaseIds: ['frostveil-modpack-1.0.22'],
    revokedPackVersions: ['1.0.11'],
  };

  assert.throws(() => validateRevocationPolicy({ schemaVersion: 1, revokedKeyIds: null }), /Invalid revocation policy field/);
  assert.throws(() => assertAuthorizedForRenewal({ keyId: ' untrimmed ', revocations, nowMs }), /untrimmed/i);
  assert.throws(
    () => assertAuthorizedForRenewal({ keyId: 'compromised-key', revocations, nowMs }),
    /revoked/i,
  );
  assert.throws(
    () => assertAuthorizedForRenewal({ keyId: kp.keyId, packVersion: '1.0.11', revocations, trustKeys: kp.runtimeTrustKeys, nowMs }),
    /revoked/i,
  );

  const casEnv = makeSignedCasFixture(kp, {
    releaseId: 'frostveil-modpack-1.0.22',
    createdAt: new Date(nowMs - 86_400_000).toISOString(),
    expiresAt: new Date(nowMs + 86_400_000).toISOString(),
  });
  assert.throws(
    () =>
      buildRenewedCasManifest(casEnv, {
        privateKey: kp.privateKey,
        renewDays: 90,
        nowMs,
        revocations,
        trustKeys: kp.casTrustKeys,
      }),
    /revoked/i,
  );

  const checkedIn = await loadRevocationPolicy(path.join(repoRoot, 'docs', 'ops', 'metadata-revocations.json'));
  assert.equal(checkedIn.schemaVersion, 1);
});

test('M0-A2: Exclusive renewal lock prevents races, verifies owner token on release, and recovers dead stale locks safely', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-m0-lock-'));
  const lockFile = path.join(tmp, 'renewal.lock');
  try {
    const first = await acquireRenewalLock(lockFile, { mode: 'renew' });
    await assert.rejects(() => acquireRenewalLock(lockFile, { mode: 'renew-cas' }), /Concurrent metadata renewal/i);
    await first.release();

    // Atomic stale recovery for dead PID lock
    await fs.writeFile(
      lockFile,
      JSON.stringify({ token: 'dead-token', pid: 99999999, mode: 'renew', acquiredAtMs: Date.now() - 30 * 60_000 }),
      'utf8',
    );
    const recovered = await acquireRenewalLock(lockFile, {
      mode: 'renew-cas',
      staleAfterMs: 15 * 60_000,
      pidCheck: () => false,
    });
    assert.ok(recovered.ownerToken && recovered.ownerToken !== 'dead-token');
    // Calling stale first.release() again must NOT delete recovered's lock
    await first.release();
    const stillThere = JSON.parse(await fs.readFile(lockFile, 'utf8'));
    assert.equal(stillThere.token, recovered.ownerToken);
    await recovered.release();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('M0-A2: VersionLedger rejects same-version mutation and accepts semver patch bump; readback rejects tampered bytes', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-m0-ver-'));
  try {
    const ledger = new VersionLedger(tmp);
    const h1 = sha256Hex(Buffer.from('pack-1.0.11'));
    const h1Mutated = sha256Hex(Buffer.from('pack-1.0.11-mutated'));
    const h2 = sha256Hex(Buffer.from('pack-1.0.12'));

    await ledger.accept('frostveil-rp-pack', 'stable', '1.0.11', h1);
    await assert.rejects(() => ledger.accept('frostveil-rp-pack', 'stable', '1.0.11', h1Mutated), /same-version mutation/i);
    const bumped = bumpPatchSemver('1.0.11');
    assert.equal(bumped, '1.0.12');
    await ledger.accept('frostveil-rp-pack', 'stable', bumped, h2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }

  const expectedBytes = Buffer.from(JSON.stringify({ ok: true }), 'utf8');
  const tamperedBytes = Buffer.from(JSON.stringify({ ok: false }), 'utf8');
  assert.throws(
    () =>
      verifyPublishedReadback({
        expectedSha256: sha256Hex(expectedBytes),
        actualBytes: tamperedBytes,
        label: 'test-manifest',
      }),
    /Readback SHA-256 mismatch/i,
  );
  const ok = verifyPublishedReadback({
    expectedSha256: sha256Hex(expectedBytes),
    actualBytes: expectedBytes,
    label: 'test-manifest',
  });
  assert.equal(ok.validated.ok, true);
});

test('M0-A2: Phase B Freshness & Revocation envelope enforces brand, expiry, activeReleases pins, canonical semver, and revocations', () => {
  const kp = makeDisposableKeypair();
  const nowMs = Date.now();
  const pinnedRuntimeHash = sha256Hex(Buffer.from('runtime-v2-bytes'));
  const payload = {
    schemaVersion: 1,
    sequence: 5,
    issuedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 7 * 86_400_000).toISOString(),
    minimumSupportedLauncherVersion: '0.2.0',
    revokedKeyIds: [],
    revokedReleaseIds: ['frostveil-modpack-1.0.21'],
    revokedRuntimeSha256: [],
    activeReleases: {
      runtimeSha256: pinnedRuntimeHash,
      casReleaseId: 'frostveil-modpack-1.0.22',
      casSequence: 2,
      packVersion: '1.0.11',
      launcherVersion: '0.2.0',
    },
  };
  const env = signFreshnessEnvelope(payload, kp.keyId, kp.privateKey);
  const verified = verifyFreshnessEnvelope(env, { trustKeys: kp.casTrustKeys, nowMs, minSequence: 5 });

  // Active long-lived release + runtime pin allowed
  assert.deepEqual(
    evaluateContentAgainstFreshness(
      { keyId: kp.keyId, releaseId: 'frostveil-modpack-1.0.22', casSequence: 2, runtimeSha256: pinnedRuntimeHash },
      verified,
      { currentLauncherVersion: '0.2.0', nowMs },
    ),
    { allowed: true },
  );

  // Unverified plain object rejected
  assert.throws(
    () => evaluateContentAgainstFreshness({ releaseId: 'frostveil-modpack-1.0.22', casSequence: 2 }, payload, { nowMs }),
    /Unverified freshness payload/i,
  );

  // Empty content descriptor rejected
  assert.throws(() => evaluateContentAgainstFreshness({}, verified, { nowMs }), /must identify at least one/i);

  // Cached freshness past expiry rejected
  assert.throws(
    () =>
      evaluateContentAgainstFreshness(
        { releaseId: 'frostveil-modpack-1.0.22', casSequence: 2 },
        verified,
        { nowMs: nowMs + 8 * 86_400_000 },
      ),
    /Cached freshness envelope expired/i,
  );

  // Active pin mismatches rejected
  assert.throws(
    () =>
      evaluateContentAgainstFreshness(
        { runtimeSha256: 'f'.repeat(64) },
        verified,
        { nowMs },
      ),
    /does not match active pinned runtime/i,
  );
  assert.throws(
    () =>
      evaluateContentAgainstFreshness(
        { releaseId: 'frostveil-modpack-1.0.99', casSequence: 2 },
        verified,
        { nowMs },
      ),
    /does not match active pinned release/i,
  );

  // Revoked release immediately blocked even if its 90-day content manifest has not expired
  assert.throws(
    () =>
      evaluateContentAgainstFreshness(
        { keyId: kp.keyId, releaseId: 'frostveil-modpack-1.0.21', casSequence: 2 },
        verified,
        { currentLauncherVersion: '0.2.0', nowMs },
      ),
    /revoked/i,
  );

  // Stale CAS sequence blocked
  assert.throws(
    () =>
      evaluateContentAgainstFreshness(
        { keyId: kp.keyId, releaseId: 'frostveil-modpack-1.0.22', casSequence: 1 },
        verified,
        { currentLauncherVersion: '0.2.0', nowMs },
      ),
    /Stale CAS sequence/i,
  );

  // Non-canonical semver ('v0.2.0') rejected
  assert.throws(
    () => signFreshnessEnvelope({ ...payload, minimumSupportedLauncherVersion: 'v0.2.0' }, kp.keyId, kp.privateKey),
    /canonical semver/i,
  );

  // Over-TTL freshness envelope (> 14d) rejected
  assert.throws(
    () =>
      signFreshnessEnvelope(
        { ...payload, expiresAt: new Date(nowMs + (METADATA_POLICY_BOUNDS.freshnessMaxDays + 1) * 86_400_000).toISOString() },
        kp.keyId,
        kp.privateKey,
      ),
    /exceeds 14 days/i,
  );

  // Rollback sequence rejected
  assert.throws(
    () => verifyFreshnessEnvelope(env, { trustKeys: kp.casTrustKeys, nowMs, minSequence: 6 }),
    /rollback/i,
  );

  // Expiry status formatting (inclusive <= warnHours threshold: 96h runtime/pack, 336h CAS)
  assert.equal(formatExpiryStatus(new Date(nowMs - 1000).toISOString(), { nowMs }).status, 'EXPIRED');
  assert.equal(formatExpiryStatus(new Date(nowMs + 96 * 3_600_000).toISOString(), { nowMs, warnHours: 96 }).status, 'EXPIRING_SOON');
  assert.equal(formatExpiryStatus(new Date(nowMs + 97 * 3_600_000).toISOString(), { nowMs, warnHours: 96 }).status, 'OK');
  assert.equal(formatExpiryStatus(new Date(nowMs + 336 * 3_600_000).toISOString(), { nowMs, warnHours: 336 }).status, 'EXPIRING_SOON');
  assert.equal(formatExpiryStatus(new Date(nowMs + 337 * 3_600_000).toISOString(), { nowMs, warnHours: 336 }).status, 'OK');
});

test('M0-Item2/5: Strict 7d boundary and Revocation Bypass defense across releaseId, sequence, version, and contentFingerprint', () => {
  const kp = makeDisposableKeypair();
  const nowMs = Date.now();
  const oldRuntime = makeSignedRuntimeFixture(kp, {
    createdAt: new Date(nowMs - 5 * 86_400_000).toISOString(),
    expiresAt: new Date(nowMs + 2 * 86_400_000).toISOString(),
  });
  for (const badDays of [0, -1, 7.5, 8, 90, Number.NaN]) {
    assert.throws(
      () => buildRenewedRuntimeEnvelope(oldRuntime, { privateKey: kp.privateKey, renewDays: badDays, nowMs, trustKeys: kp.runtimeTrustKeys }),
      /hard limit/i,
      `renewDays=${String(badDays)} must fail closed`,
    );
  }

  // Revocation bypass test 1: CAS payload revoked by contentFingerprint cannot be bypassed by changing releaseId, version, or sequence!
  const casEnv1 = makeSignedCasFixture(kp, {
    releaseId: 'frostveil-modpack-1.0.22',
    version: '1.0.22',
    sequence: 1,
    createdAt: new Date(nowMs - 86_400_000).toISOString(),
    expiresAt: new Date(nowMs + 86_400_000).toISOString(),
  });
  const compromisedFp = casContentFingerprint(casEnv1.payload);
  const renamedCasEnv = makeSignedCasFixture(kp, {
    releaseId: 'frostveil-modpack-9.9.9-clean-looking',
    version: '9.9.9',
    sequence: 99,
    createdAt: new Date(nowMs - 86_400_000).toISOString(),
    expiresAt: new Date(nowMs + 86_400_000).toISOString(),
  });
  assert.equal(casContentFingerprint(renamedCasEnv.payload), compromisedFp);
  const fpRevocations = validateRevocationPolicy({
    schemaVersion: 1,
    revokedContentFingerprints: [compromisedFp],
  });
  assert.throws(
    () =>
      buildRenewedCasManifest(renamedCasEnv, {
        privateKey: kp.privateKey,
        renewDays: 90,
        nowMs,
        revocations: fpRevocations,
        trustKeys: kp.casTrustKeys,
      }),
    /content fingerprint.*revoked/i,
  );

  // Revocation bypass test 2: CAS revoked by version or sequence fails closed
  const verSeqRevocations = validateRevocationPolicy({
    schemaVersion: 1,
    revokedPackVersions: ['9.9.9'],
    revokedSequences: [99],
  });
  assert.throws(
    () =>
      buildRenewedCasManifest(renamedCasEnv, {
        privateKey: kp.privateKey,
        renewDays: 90,
        nowMs,
        revocations: verSeqRevocations,
        trustKeys: kp.casTrustKeys,
      }),
    /revoked/i,
  );

  // Revocation bypass test 3: Runtime Policy revoked by contentFingerprint fails closed
  const oldBody = JSON.parse(Buffer.from(oldRuntime.payloadBase64, 'base64').toString('utf8'));
  const rtFp = runtimeContentFingerprint(oldBody);
  assert.throws(
    () =>
      buildRenewedRuntimeEnvelope(oldRuntime, {
        privateKey: kp.privateKey,
        renewDays: 7,
        nowMs,
        revocations: validateRevocationPolicy({ schemaVersion: 1, revokedContentFingerprints: [rtFp] }),
        trustKeys: kp.runtimeTrustKeys,
      }),
    /content fingerprint.*revoked/i,
  );

  // Revocation bypass test 4: Pack contentFingerprint matches even after version/tag bump
  const packFpBefore = packContentFingerprint(
    { files: [{ path: 'a.esp', size: 10, sha256: 'a'.repeat(64) }] },
    { plugins: ['Skyrim.esm'], archives: [], runtime: '1.6.1170.0', skseVersion: '2.2.6.0' },
  );
  const packFpAfterBump = packContentFingerprint(
    { files: [{ path: 'a.esp', size: 10, sha256: 'a'.repeat(64) }] },
    { plugins: ['Skyrim.esm'], archives: [], runtime: '1.6.1170.0', skseVersion: '2.2.6.0' },
  );
  assert.equal(packFpAfterBump, packFpBefore);
  assert.throws(
    () =>
      assertAuthorizedForRenewal({
        keyId: kp.keyId,
        packVersion: '9.9.9',
        contentFingerprint: packFpAfterBump,
        revocations: validateRevocationPolicy({ schemaVersion: 1, revokedContentFingerprints: [packFpBefore] }),
        trustKeys: kp.runtimeTrustKeys,
        nowMs,
      }),
    /content fingerprint.*revoked/i,
  );
});

test('M0-Item9: Production LauncherUpdateLedger enforces 90d TTL, anti-rollback downgrade, and same-version mutation refusal', async () => {
  const kp = makeDisposableKeypair('disposable-launcher-update-2026', '2028-01-01T00:00:00.000Z');
  const nowMs = Date.now();
  const source = {
    mode: 'disposable-test',
    owner: 'kaktv2016',
    repo: 'frostveil-launcher',
    channel: 'stable',
    keys: {
      [kp.keyId]: {
        publicKey: kp.publicKeyPem,
        environment: 'test',
        revoked: false,
        expiresAt: '2028-01-01T00:00:00.000Z',
      },
    },
  };

  const makeReleaseBundle = (ver, installerBytes, ttlDays = 90) => {
    const sha256 = sha256Hex(installerBytes);
    const sha512 = crypto.createHash('sha512').update(installerBytes).digest('base64');
    const manifest = {
      schemaVersion: 1,
      keyId: kp.keyId,
      owner: 'kaktv2016',
      repo: 'frostveil-launcher',
      tag: `v${ver}`,
      version: ver,
      channel: 'stable',
      minimumLauncherVersion: '0.2.0',
      publishedAt: new Date(nowMs - 60_000).toISOString(),
      expiresAt: new Date(nowMs + ttlDays * 86_400_000).toISOString(),
      releaseNotes: `Release ${ver}`,
      installer: {
        assetId: 5001,
        assetName: `SkyrimRPLauncher-${ver}-x64.exe`,
        size: installerBytes.length,
        sha512,
        sha256,
      },
    };
    const envelope = signLauncherUpdateManifest(manifest, kp.privateKey);
    const release = {
      id: 100,
      tag_name: `v${ver}`,
      draft: false,
      prerelease: false,
      published_at: manifest.publishedAt,
      body: manifest.releaseNotes,
      assets: [
        { id: 5000, name: LAUNCHER_MANIFEST_ASSET, size: 1024, state: 'uploaded', digest: null },
        { id: 5001, name: manifest.installer.assetName, size: installerBytes.length, state: 'uploaded', digest: `sha256:${sha256}` },
      ],
    };
    return { envelope, release };
  };

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-m0-lu-ledger-'));
  try {
    const ledger = new LauncherUpdateLedger(tmp);

    // 1. Valid 90-day Launcher Update v0.2.1 accepted by real authenticateLauncherUpdate + LauncherUpdateLedger
    const b1 = makeReleaseBundle('0.2.1', Buffer.from('MZ-installer-0.2.1'), 90);
    const auth1 = authenticateLauncherUpdate(b1.envelope, source, b1.release, '0.2.0', () => nowMs);
    await ledger.accept(auth1);

    // 2. Same-version payload mutation (0.2.1 with different installer bytes) MUST throw ERR_UPDATER_SAME_VERSION_MUTATION
    const b1Mutated = makeReleaseBundle('0.2.1', Buffer.from('MZ-installer-0.2.1-tampered'), 90);
    const auth1Mutated = authenticateLauncherUpdate(b1Mutated.envelope, source, b1Mutated.release, '0.2.0', () => nowMs);
    await assert.rejects(() => ledger.check(auth1Mutated), (err) => err?.code === 'ERR_UPDATER_SAME_VERSION_MUTATION');

    // 3. Downgrade (0.2.0 after 0.2.1 recorded) MUST throw ERR_UPDATER_DOWNGRADE
    const b0 = makeReleaseBundle('0.2.0', Buffer.from('MZ-installer-0.2.0'), 90);
    const auth0 = authenticateLauncherUpdate(b0.envelope, source, b0.release, '0.2.0', () => nowMs);
    await assert.rejects(() => ledger.check(auth0), (err) => err?.code === 'ERR_UPDATER_DOWNGRADE');

    // 4. Forward upgrade (0.2.2, 90d TTL) succeeds cleanly
    const b2 = makeReleaseBundle('0.2.2', Buffer.from('MZ-installer-0.2.2'), 90);
    const auth2 = authenticateLauncherUpdate(b2.envelope, source, b2.release, '0.2.1', () => nowMs);
    await ledger.accept(auth2);

    // 5. Expired launcher update manifest fails closed with ERR_UPDATER_EXPIRED_KEY
    assert.throws(
      () => authenticateLauncherUpdate(b2.envelope, source, b2.release, '0.2.1', () => nowMs + 91 * 86_400_000),
      (err) => err?.code === 'ERR_UPDATER_EXPIRED_KEY',
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('M0-Item7: 5-class health summary cleanly separates NOT_ACTIVE (exit 0) from EXPIRING_SOON (exit 2) and FAILED/REVOKED (exit 1)', () => {
  const allHealthyWithOptionalInactive = summarizeFiveClassHealth({
    localRuntime: { status: 'OK' },
    r2Runtime: { status: 'OK', matchesLocal: true },
    distributionPack: { status: 'OK' },
    r2CasManifest: { status: 'OK' },
    r2PredownloadManifest: { status: 'NOT_ACTIVE' },
    launcherUpdate: { status: 'NOT_ACTIVE' },
  });
  assert.equal(allHealthyWithOptionalInactive.exitCode, 0);
  assert.equal(allHealthyWithOptionalInactive.hardFailure, false);
  assert.equal(allHealthyWithOptionalInactive.classes.predownloadManifest, 'NOT_ACTIVE');
  assert.equal(allHealthyWithOptionalInactive.classes.launcherUpdateMetadata, 'NOT_ACTIVE');

  const expiringPack = summarizeFiveClassHealth({
    localRuntime: { status: 'OK' },
    r2Runtime: { status: 'OK', matchesLocal: true },
    distributionPack: { status: 'EXPIRING_SOON' },
    r2CasManifest: { status: 'OK' },
    r2PredownloadManifest: { status: 'NOT_ACTIVE' },
    launcherUpdate: { status: 'NOT_ACTIVE' },
  });
  assert.equal(expiringPack.exitCode, 2);
  assert.equal(expiringPack.needsRenewal.pack, true);
  assert.equal(expiringPack.needsRenewal.runtime, false);

  const failedPredownload = summarizeFiveClassHealth({
    localRuntime: { status: 'OK' },
    r2Runtime: { status: 'OK', matchesLocal: true },
    distributionPack: { status: 'OK' },
    r2CasManifest: { status: 'OK' },
    r2PredownloadManifest: { status: 'HTTP_ERROR', httpStatus: 503 },
    launcherUpdate: { status: 'NOT_ACTIVE' },
  });
  assert.equal(failedPredownload.exitCode, 1);
  assert.equal(failedPredownload.hardFailure, true);
  assert.equal(failedPredownload.classes.predownloadManifest, 'FAILED');

  // Class 5 (launcherUpdateMetadata) expiring or expired MUST return exitCode 2 (not 0)
  const expiringLauncherUpdate = summarizeFiveClassHealth({
    localRuntime: { status: 'OK' },
    r2Runtime: { status: 'OK', matchesLocal: true },
    distributionPack: { status: 'OK' },
    r2CasManifest: { status: 'OK' },
    r2PredownloadManifest: { status: 'NOT_ACTIVE' },
    launcherUpdate: { status: 'EXPIRING_SOON' },
  });
  assert.equal(expiringLauncherUpdate.exitCode, 2);
  assert.equal(expiringLauncherUpdate.needsRenewal.launcherUpdate, true);

  const expiredLauncherUpdate = summarizeFiveClassHealth({
    localRuntime: { status: 'OK' },
    r2Runtime: { status: 'OK', matchesLocal: true },
    distributionPack: { status: 'OK' },
    r2CasManifest: { status: 'OK' },
    r2PredownloadManifest: { status: 'NOT_ACTIVE' },
    launcherUpdate: { status: 'EXPIRED' },
  });
  assert.equal(expiredLauncherUpdate.exitCode, 2);
  assert.equal(expiredLauncherUpdate.needsRenewal.launcherUpdate, true);
});
