import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import {
  acquireRemoteRenewalLease,
  acquireRenewalLock,
  assertAuthorizedForRenewal,
  bumpPatchSemver,
  casContentFingerprint,
  durableWriteJson,
  executeCasRenewalWorkflow,
  executeRuntimeRenewalWorkflow,
  formatExpiryStatus,
  loadRevocationPolicy,
  METADATA_POLICY_BOUNDS,
  packContentFingerprint,
  reconcilePackDraftReleases,
  REMOTE_LOCK_KEY,
  resolveSafeCasManifestUrl,
  runtimeContentFingerprint,
  sha256Hex,
  summarizeFiveClassHealth,
  validateCasPointerName,
  verifyRuntimeEnvelopeSignature,
} from './lib/metadata-lifecycle.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const workspaceRoot = path.resolve(repoRoot, '..');
const runtimeLocalPath = path.join(repoRoot, 'assets', 'runtime-1170.json');
const revocationsDefaultPath = path.join(repoRoot, 'docs', 'ops', 'metadata-revocations.json');
const defaultLockPath = path.join(os.tmpdir(), 'frostveil-metadata-renewal.lock');
const r2PublicBase = 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev';
const r2RuntimeUrl = `${r2PublicBase}/runtime/steam-1170.json`;
const r2CasBaseUrl = `${r2PublicBase}/cas/`;
const packLatestUrl = 'https://api.github.com/repos/kaktv2016/frostveil-distribution/releases/latest';
const defaultKeyPath = path.join(
  os.homedir(),
  '.codex',
  'frostveil-signing',
  'production-candidates-20261016',
  'modpack-publisher-private.pem',
);

const args = process.argv.slice(2);
const mode = args.includes('--renew-cas')
  ? 'renew-cas'
  : args.includes('--renew-pack')
    ? 'renew-pack'
    : args.includes('--renew')
      ? 'renew'
      : 'check';
const dryRun = args.includes('--dry-run');
const skipR2 = args.includes('--skip-r2');
const remoteOnly = args.includes('--remote-only');
const forceRenew = args.includes('--force');
const flagValue = (name, fallback) => {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};
const flagList = (name) => {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) {
      out.push(...args[i + 1].split(',').map((s) => s.trim()).filter(Boolean));
    }
  }
  return out;
};

// Owner M0 policy defaults: Runtime/Pack renew at <= 96h, CAS renew at <= 336h (14d)
const warnHours = Number(flagValue('--warn-hours', String(METADATA_POLICY_BOUNDS.defaultRuntimePackWarnHours)));
const casWarnHours = Number(flagValue('--cas-warn-hours', String(METADATA_POLICY_BOUNDS.defaultCasWarnHours)));
if (!Number.isFinite(warnHours) || warnHours <= 0) {
  throw new Error(`Invalid --warn-hours value: must be a positive number`);
}
if (!Number.isFinite(casWarnHours) || casWarnHours <= 0) {
  throw new Error(`Invalid --cas-warn-hours value: must be a positive number`);
}
const hasExplicitDays = args.includes('--days');
const requestedDays = hasExplicitDays ? Number(flagValue('--days', '7')) : mode === 'renew-cas' ? undefined : 7;
const keyPath = flagValue('--key', defaultKeyPath);
const revocationsPath = flagValue('--revocations', revocationsDefaultPath);
const lockPath = flagValue('--lock', defaultLockPath);
const casPointerName = validateCasPointerName(flagValue('--cas-pointer', 'latest.json'));

// Load production validators directly from TypeScript source (single source of truth).
const policyBundle = buildSync({
  stdin: {
    contents: [
      "export { authenticateRuntimeCohort } from './src/main/runtime/policy';",
      "export { productionSource, authenticateRelease } from './src/main/distribution/policy';",
      "export { verifyEnvelope } from './src/main/modpack/trust';",
      "export { prepareRelease } from './src/main/distribution/prepare';",
      "export { GitHubDistributionProvider } from './src/main/distribution/github';",
      "export { verifyCasManifest } from './src/main/cas/manifest';",
      "export { PRODUCTION_CAS_CONFIG } from './src/main/cas/distribution-config';",
      "export { authenticateLauncherUpdate, productionLauncherUpdateSource, LAUNCHER_MANIFEST_ASSET, LAUNCHER_UPDATE_API } from './src/main/update-integrity';",
    ].join('\n'),
    resolveDir: repoRoot,
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  write: false,
});
const policyModule = { exports: {} };
const localRequire = createRequire(import.meta.url);
new Function('require', 'module', 'exports', policyBundle.outputFiles[0].text)(
  localRequire,
  policyModule,
  policyModule.exports,
);
const {
  authenticateRuntimeCohort,
  productionSource,
  authenticateRelease,
  verifyEnvelope,
  prepareRelease,
  GitHubDistributionProvider,
  verifyCasManifest,
  PRODUCTION_CAS_CONFIG,
  authenticateLauncherUpdate,
  productionLauncherUpdateSource,
  LAUNCHER_MANIFEST_ASSET,
  LAUNCHER_UPDATE_API,
} = policyModule.exports;

const sha256 = sha256Hex;

async function loadSigningPrivateKey() {
  const envPem = process.env.FROSTVEIL_PUBLISHER_PRIVATE_KEY_PEM?.trim();
  if (envPem && !args.includes('--key')) {
    return crypto.createPrivateKey(envPem);
  }
  return crypto.createPrivateKey(await fs.readFile(keyPath, 'utf8'));
}

function resolveAwsS3Module() {
  const candidates = [
    path.join(repoRoot, 'package.json'),
    path.join(workspaceRoot, 'scripts', 'package.json'),
  ];
  for (const pkgPath of candidates) {
    try {
      return createRequire(pkgPath)('@aws-sdk/client-s3');
    } catch {
      // Try next candidate
    }
  }
  throw new Error(
    'Unable to resolve @aws-sdk/client-s3 in skyrim-rp-launcher or ../scripts/package.json. Install @aws-sdk/client-s3 in the renewal runner environment.',
  );
}

async function createR2StoreAdapter() {
  const { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } = resolveAwsS3Module();

  const envAccount = process.env.FROSTVEIL_R2_ACCOUNT_ID?.trim();
  const envBucket = process.env.FROSTVEIL_R2_BUCKET?.trim();
  const envAccess = process.env.FROSTVEIL_R2_ACCESS_KEY_ID?.trim();
  const envSecret = process.env.FROSTVEIL_R2_SECRET_ACCESS_KEY?.trim();

  let bucketName;
  let s3;
  if (envAccount && envBucket && envAccess && envSecret) {
    bucketName = envBucket;
    s3 = new S3Client({
      region: 'auto',
      endpoint: `https://${envAccount}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: envAccess, secretAccessKey: envSecret },
    });
  } else {
    const r2SrcPath = path.join(workspaceRoot, 'scripts', 'upload-to-r2.mjs');
    const r2Src = await fs.readFile(r2SrcPath, 'utf8');
    const setting = (name) => {
      const match = r2Src.match(new RegExp(`const ${name} = ['"]([^'"]+)['"]`));
      assert.ok(match, `Missing R2 setting ${name} in env or ${r2SrcPath}`);
      return match[1];
    };
    bucketName = setting('bucketName');
    s3 = new S3Client({
      region: 'auto',
      endpoint: `https://${setting('accountId')}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: setting('accessKeyId'), secretAccessKey: setting('secretAccessKey') },
    });
  }

  return {
    bucketName,
    async get(key) {
      try {
        const res = await s3.send(new GetObjectCommand({ Bucket: bucketName, Key: key }));
        const bytes = Buffer.from(await res.Body.transformToByteArray());
        return { body: bytes, etag: res.ETag ?? null };
      } catch (err) {
        const code = String(err?.name ?? err?.Code ?? '');
        const status = err?.$metadata?.httpStatusCode;
        if (status === 404 || code === 'NoSuchKey' || code === 'NotFound') return null;
        throw err;
      }
    },
    async put(key, body, opts = {}) {
      const res = await s3.send(
        new PutObjectCommand({
          Bucket: bucketName,
          Key: key,
          Body: body,
          ...(opts.contentType ? { ContentType: opts.contentType } : {}),
          ...(opts.cacheControl ? { CacheControl: opts.cacheControl } : {}),
          ...(opts.ifNoneMatch ? { IfNoneMatch: opts.ifNoneMatch } : {}),
          ...(opts.ifMatch ? { IfMatch: opts.ifMatch } : {}),
        }),
      );
      return { etag: res.ETag ?? null };
    },
    async del(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucketName, Key: key }));
    },
  };
}

async function loadEffectiveRevocations() {
  const rawSeqs = flagList('--revoked-sequences');
  const revokedSequences = rawSeqs.map((s) => {
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new Error(`Invalid --revoked-sequences entry: "${s}"`);
    }
    return n;
  });
  const extra = {
    revokedKeyIds: flagList('--revoked-keys'),
    revokedReleaseIds: flagList('--revoked-releases'),
    revokedPackVersions: flagList('--revoked-packs'),
    revokedContentFingerprints: flagList('--revoked-fingerprints'),
    revokedManifestHashes: flagList('--revoked-manifest-hashes'),
    revokedSequences,
  };
  try {
    await fs.lstat(revocationsPath);
    return await loadRevocationPolicy(revocationsPath, extra);
  } catch (err) {
    if (err?.code === 'ENOENT' && !args.includes('--revocations')) {
      return await loadRevocationPolicy(null, extra);
    }
    throw err;
  }
}

async function fetchCasSurface(pointerFileName) {
  validateCasPointerName(pointerFileName);
  const pointerUrl = new URL(pointerFileName, r2CasBaseUrl).toString();
  const ptrRes = await fetch(pointerUrl, {
    headers: { 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(15000),
  });
  if (!ptrRes.ok) {
    return { ok: false, stage: 'pointer', httpStatus: ptrRes.status, url: pointerUrl };
  }
  const pointerEtag = ptrRes.headers.get('etag');
  const pointer = await ptrRes.json();
  if (!pointer || typeof pointer.manifestPath !== 'string') {
    return { ok: false, stage: 'pointer', error: 'Invalid CAS pointer JSON' };
  }
  const manifestUrl = resolveSafeCasManifestUrl(r2CasBaseUrl, pointer.manifestPath);
  const manRes = await fetch(manifestUrl, {
    headers: { 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(30000),
  });
  if (!manRes.ok) {
    return { ok: false, stage: 'manifest', httpStatus: manRes.status, url: manifestUrl };
  }
  const manifestBytes = Buffer.from(await manRes.arrayBuffer());
  const envelope = JSON.parse(manifestBytes.toString('utf8'));
  return { ok: true, pointerUrl, manifestUrl, pointer, pointerEtag, envelope, manifestBytes };
}

function inspectSignedRuntimeBytes(bytes, revocations) {
  const env = JSON.parse(bytes.toString('utf8'));
  const body = verifyRuntimeEnvelopeSignature(env, productionSource.keys);
  const expiry = formatExpiryStatus(body.expiresAt, { warnHours });
  if (expiry.status !== 'EXPIRED') {
    authenticateRuntimeCohort(env);
  }
  const contentFingerprint = runtimeContentFingerprint(body);
  const manifestHash = sha256(Buffer.from(env.payloadBase64, 'base64'));
  const revoked =
    revocations.revokedKeyIds.includes(env.keyId) ||
    revocations.revokedContentFingerprints.includes(contentFingerprint) ||
    revocations.revokedManifestHashes.includes(manifestHash);
  return {
    sha256: sha256(bytes),
    keyId: env.keyId,
    createdAt: body.createdAt,
    managedFiles: Array.isArray(body.managedFiles) ? body.managedFiles.length : 0,
    contentFingerprint,
    ...expiry,
    ...(revoked ? { status: 'REVOKED' } : {}),
  };
}

function inspectVerifiedCasSurface(casCurrent, revocations, { expectedChannel, warnHrs }) {
  const rawExp = casCurrent.envelope?.payload?.expiresAt;
  const expiry = formatExpiryStatus(rawExp, { warnHours: warnHrs });
  const casPin = Object.hasOwn(PRODUCTION_CAS_CONFIG.trustKeys, casCurrent.envelope?.keyId)
    ? PRODUCTION_CAS_CONFIG.trustKeys[casCurrent.envelope.keyId]
    : undefined;
  assert.ok(casPin && !casPin.revoked, `Untrusted or revoked CAS signing key: ${String(casCurrent.envelope?.keyId)}`);
  if (casPin.expiresAt !== undefined) {
    assert.ok(Date.parse(casPin.expiresAt) > Date.now(), `CAS signing key expired at ${casPin.expiresAt}`);
  }
  const verifyNowMs = expiry.status === 'EXPIRED' ? Date.parse(rawExp) - 1000 : Date.now();
  const verifiedCas = verifyCasManifest(casCurrent.envelope, {
    trustKeys: PRODUCTION_CAS_CONFIG.trustKeys,
    expectedChannel,
    nowMs: verifyNowMs,
  });
  const payload = verifiedCas.envelope.payload;
  const contentFingerprint = casContentFingerprint(payload);
  const hashMatchesPointer =
    verifiedCas.manifestSha256 === casCurrent.pointer.manifestSha256 &&
    payload.releaseId === casCurrent.pointer.releaseId &&
    payload.sequence === casCurrent.pointer.sequence;
  const revoked =
    revocations.revokedKeyIds.includes(casCurrent.envelope.keyId) ||
    revocations.revokedReleaseIds.includes(payload.releaseId) ||
    revocations.revokedPackVersions.includes(payload.version) ||
    revocations.revokedSequences.includes(payload.sequence) ||
    revocations.revokedContentFingerprints.includes(contentFingerprint) ||
    revocations.revokedManifestHashes.includes(verifiedCas.manifestSha256) ||
    PRODUCTION_CAS_CONFIG.revokedReleaseIds.includes(payload.releaseId);
  return {
    releaseId: payload.releaseId,
    version: payload.version,
    sequence: payload.sequence,
    channel: payload.channel,
    keyId: casCurrent.envelope.keyId,
    fileCount: payload.files.length,
    manifestSha256: verifiedCas.manifestSha256,
    contentFingerprint,
    pointerConsistent: hashMatchesPointer,
    ...expiry,
    ...(revoked ? { status: 'REVOKED' } : !hashMatchesPointer ? { status: 'POINTER_MISMATCH' } : {}),
  };
}

async function inspectAll() {
  const revocations = await loadEffectiveRevocations();
  const report = {};

  // Class 1A: Bundled assets/runtime-1170.json (skipped when --remote-only is passed by CI)
  if (!remoteOnly) {
    const localBytes = await fs.readFile(runtimeLocalPath);
    report.localRuntime = inspectSignedRuntimeBytes(localBytes, revocations);
  }

  // Class 1B: Remote R2 runtime/steam-1170.json
  const r2Res = await fetch(r2RuntimeUrl, {
    headers: { 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(15000),
  });
  if (!r2Res.ok) {
    report.r2Runtime = { status: 'HTTP_ERROR', httpStatus: r2Res.status };
  } else {
    const r2Bytes = Buffer.from(await r2Res.arrayBuffer());
    const inspected = inspectSignedRuntimeBytes(r2Bytes, revocations);
    report.r2Runtime = {
      ...inspected,
      ...(report.localRuntime ? { matchesLocal: inspected.sha256 === report.localRuntime.sha256 } : {}),
    };
  }

  // Class 2: Remote GitHub pack release (frostveil-distribution)
  const ghRes = await fetch(packLatestUrl, {
    headers: { 'User-Agent': 'Frostveil-Metadata-Check' },
    signal: AbortSignal.timeout(15000),
  });
  if (!ghRes.ok) {
    report.distributionPack = { status: 'HTTP_ERROR', httpStatus: ghRes.status };
  } else {
    const rel = await ghRes.json();
    const manifestAsset = (rel.assets ?? []).find((a) => a.name === 'frostveil-manifest.json');
    if (!manifestAsset) {
      report.distributionPack = { tag: rel.tag_name, status: 'MISSING_MANIFEST' };
    } else {
      const mRes = await fetch(manifestAsset.browser_download_url, { signal: AbortSignal.timeout(15000) });
      const env = await mRes.json();
      const keyId = env.keyId;
      const pin = Object.hasOwn(productionSource.keys, keyId) ? productionSource.keys[keyId] : undefined;
      assert.ok(pin && !pin.revoked, `Untrusted or revoked pack publisher key: ${String(keyId)}`);
      const bundle = verifyEnvelope(env, { [keyId]: pin.publicKey }, []);
      assert.equal(bundle.trust, 'AUTHENTICATED', 'Pack manifest signature verification failed');
      const expiry = formatExpiryStatus(bundle.server.expiresAt, { warnHours });
      if (expiry.status !== 'EXPIRED') {
        authenticateRelease(env, productionSource, rel);
      }
      const packVer = bundle.manifest.packVersion;
      const manifestHash = sha256(Buffer.from(env.payloadBase64, 'base64'));
      const contentFingerprint = packContentFingerprint(bundle.manifest, bundle.server);
      const revoked =
        revocations.revokedKeyIds.includes(keyId) ||
        revocations.revokedPackVersions.includes(packVer) ||
        revocations.revokedContentFingerprints.includes(contentFingerprint) ||
        revocations.revokedManifestHashes.includes(manifestHash);
      report.distributionPack = {
        tag: rel.tag_name,
        packVersion: packVer,
        keyId,
        manifestHash,
        contentFingerprint,
        ...expiry,
        ...(revoked ? { status: 'REVOKED' } : {}),
      };
    }
  }

  // Class 3: Remote R2 Live Per-File CAS Manifest (cas/latest.json)
  const casCurrent = await fetchCasSurface(casPointerName);
  if (!casCurrent.ok) {
    report.r2CasManifest = { status: 'HTTP_ERROR', ...casCurrent };
  } else {
    report.r2CasManifest = inspectVerifiedCasSurface(casCurrent, revocations, {
      expectedChannel: casCurrent.pointer.channel ?? 'stable',
      warnHrs: casWarnHours,
    });
  }

  // Class 4: Remote R2 Pre-Download CAS Manifest (cas/latest-predownload.json) — 404 => NOT_ACTIVE
  const preCurrent = await fetchCasSurface('latest-predownload.json');
  if (!preCurrent.ok) {
    if (preCurrent.stage === 'pointer' && preCurrent.httpStatus === 404) {
      report.r2PredownloadManifest = {
        status: 'NOT_ACTIVE',
        reason: 'No pre-download release pointer currently staged on R2 (cas/latest-predownload.json HTTP 404)',
      };
    } else {
      report.r2PredownloadManifest = { status: 'HTTP_ERROR', ...preCurrent };
    }
  } else {
    report.r2PredownloadManifest = inspectVerifiedCasSurface(preCurrent, revocations, {
      expectedChannel: 'predownload',
      warnHrs: Math.min(casWarnHours, 168),
    });
  }

  // Class 5: Remote GitHub Launcher Update Metadata (kaktv2016/frostveil-launcher) — 404 / unpublished => NOT_ACTIVE
  const launcherLatestUrl = `${LAUNCHER_UPDATE_API}/releases/latest`;
  const luRes = await fetch(launcherLatestUrl, {
    headers: { 'User-Agent': 'Frostveil-Metadata-Check' },
    signal: AbortSignal.timeout(15000),
  });
  if (luRes.status === 404) {
    report.launcherUpdate = {
      status: 'NOT_ACTIVE',
      reason: 'No public Frostveil Launcher GitHub release published yet (HTTP 404; PUBLIC_RELEASE_READY=false)',
    };
  } else if (!luRes.ok) {
    report.launcherUpdate = { status: 'HTTP_ERROR', httpStatus: luRes.status, url: launcherLatestUrl };
  } else {
    const rel = await luRes.json();
    const manifestAsset = (rel.assets ?? []).find((a) => a.name === LAUNCHER_MANIFEST_ASSET);
    if (!manifestAsset) {
      report.launcherUpdate = {
        tag: rel.tag_name,
        status: 'NOT_ACTIVE',
        reason: `Latest Launcher release ${String(rel.tag_name)} does not publish ${LAUNCHER_MANIFEST_ASSET} (pre-public-release)`,
      };
    } else {
      const mRes = await fetch(manifestAsset.browser_download_url, { signal: AbortSignal.timeout(15000) });
      if (!mRes.ok) {
        report.launcherUpdate = { tag: rel.tag_name, status: 'HTTP_ERROR', httpStatus: mRes.status };
      } else {
        const env = await mRes.json();
        const rawPayload = JSON.parse(Buffer.from(env.payloadBase64, 'base64').toString('utf8'));
        const expiry = formatExpiryStatus(rawPayload.expiresAt, { warnHours: casWarnHours });
        const verifyNow = expiry.status === 'EXPIRED' ? Date.parse(rawPayload.expiresAt) - 1000 : Date.now();
        const checkInstalledVer =
          typeof rawPayload.minimumLauncherVersion === 'string' ? rawPayload.minimumLauncherVersion : '0.2.0';
        const auth = authenticateLauncherUpdate(
          env,
          productionLauncherUpdateSource,
          rel,
          checkInstalledVer,
          () => verifyNow,
          { allowDevBuildAhead: true },
        );
        const revoked =
          revocations.revokedKeyIds.includes(env.keyId) ||
          revocations.revokedManifestHashes.includes(auth.manifestHash);
        report.launcherUpdate = {
          tag: rel.tag_name,
          version: auth.manifest.version,
          keyId: env.keyId,
          manifestHash: auth.manifestHash,
          ...expiry,
          ...(revoked ? { status: 'REVOKED' } : {}),
        };
      }
    }
  }

  const summary = summarizeFiveClassHealth(report, { remoteOnly });
  report.classes = summary.classes;
  report.needsRenewal = summary.needsRenewal;

  console.log(JSON.stringify(report, null, 2));

  if (summary.exitCode === 1) {
    console.error('[METADATA ERROR] Hard verification, revocation, pointer, or HTTP error detected.');
    process.exitCode = 1;
  } else if (summary.exitCode === 2) {
    console.error(
      `[METADATA WARNING] Renewal needed (runtime=${summary.needsRenewal.runtime}, pack=${summary.needsRenewal.pack}, cas=${summary.needsRenewal.cas}, predownload=${summary.needsRenewal.predownload}, launcherUpdate=${summary.needsRenewal.launcherUpdate}; warn=${warnHours}h / casWarn=${casWarnHours}h).`,
    );
    process.exitCode = 2;
  } else {
    console.log('[METADATA OK] All active signed metadata classes are valid and synchronized (inactive optional classes reported as NOT_ACTIVE).');
  }
}

async function fetchRemoteRuntimeBytes() {
  const res = await fetch(r2RuntimeUrl, {
    headers: { 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(20000),
  });
  if (res.status === 404) return null;
  assert.equal(res.status, 200, `R2 runtime fetch HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function renewRuntime(r2Store, remoteLease) {
  const revocations = await loadEffectiveRevocations();
  const localBytes = await fs.readFile(runtimeLocalPath);
  const privateKey = await loadSigningPrivateKey();

  const result = await executeRuntimeRenewalWorkflow({
    localBytes,
    fetchRemoteBytes: skipR2 ? null : fetchRemoteRuntimeBytes,
    putRemoteObject: skipR2 ? null : (key, bytes, opts) => r2Store.put(key, bytes, opts),
    writeLocalBytes: (bytes) => durableWriteJson(runtimeLocalPath, bytes),
    assertLeaseHeld: remoteLease ? () => remoteLease.assertHeld() : null,
    privateKey,
    renewDays: requestedDays,
    warnHours,
    force: forceRenew,
    dryRun,
    skipR2,
    revocations,
    trustKeys: productionSource.keys,
    validateRuntime: (env) => authenticateRuntimeCohort(env),
  });

  console.log(JSON.stringify(result, null, 2));
}

async function renewPack(remoteLease) {
  if (skipR2 && !dryRun) {
    throw new Error('--skip-r2 is unsupported for live --renew-pack (cross-runner R2 lease required)');
  }
  if (!Number.isInteger(requestedDays) || requestedDays < 1 || requestedDays > METADATA_POLICY_BOUNDS.packV1MaxDays) {
    throw new Error(
      `Pack v1 renewal days (${String(requestedDays)}) exceeds installed v0.2.0 hard limit (1..${METADATA_POLICY_BOUNDS.packV1MaxDays} days)`,
    );
  }
  const revocations = await loadEffectiveRevocations();
  const repo = 'kaktv2016/frostveil-distribution';
  const provider = new GitHubDistributionProvider();
  const privateKey = await loadSigningPrivateKey();
  const derivedPubPem = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString().trim();

  const prevRelease = await provider.resolve('stable');
  const prevEnvelope = await provider.envelope(prevRelease);
  const sourceKeyId = prevEnvelope?.keyId;
  const sourcePin = Object.hasOwn(productionSource.keys, sourceKeyId) ? productionSource.keys[sourceKeyId] : undefined;
  assert.ok(sourcePin && !sourcePin.revoked, `Untrusted or revoked source pack signing key: ${String(sourceKeyId)}`);
  const prevBundle = verifyEnvelope(prevEnvelope, { [sourceKeyId]: sourcePin.publicKey }, []);
  assert.equal(prevBundle.trust, 'AUTHENTICATED', 'Previous pack manifest signature must be valid');

  // Resolve active signing keyId matching the provided private key (supports dual-key overlap rotation)
  const activeKeyEntry = Object.entries(productionSource.keys).find(
    ([, pin]) => !pin.revoked && String(pin.publicKey ?? '').trim() === derivedPubPem,
  );
  assert.ok(activeKeyEntry, 'Private key does not match any active pinned productionSource public key');
  const keyId = activeKeyEntry[0];

  const prevVer = prevBundle.manifest.packVersion;
  const inventoryHashBefore = packContentFingerprint(prevBundle.manifest, prevBundle.server);
  const prevManifestHash = sha256(Buffer.from(prevEnvelope.payloadBase64, 'base64'));
  assertAuthorizedForRenewal({
    keyId,
    packVersion: prevVer,
    contentFingerprint: inventoryHashBefore,
    manifestHash: prevManifestHash,
    revocations,
    trustKeys: productionSource.keys,
  });

  const currentExpiry = formatExpiryStatus(prevBundle.server.expiresAt, { warnHours });
  if (!forceRenew && currentExpiry.status === 'OK') {
    console.log(
      JSON.stringify(
        {
          status: 'ALREADY_FRESH',
          dryRun,
          skippedPublish: true,
          tag: prevRelease.tag_name,
          version: prevVer,
          expiresAt: prevBundle.server.expiresAt,
          hoursRemaining: currentExpiry.hoursRemaining,
          inventoryHashBefore,
          inventoryHashAfter: inventoryHashBefore,
        },
        null,
        2,
      ),
    );
    return;
  }

  const nextVer = bumpPatchSemver(prevVer);
  const nextTag = `pack-v${nextVer}`;
  assertAuthorizedForRenewal({
    keyId,
    packVersion: nextVer,
    contentFingerprint: inventoryHashBefore,
    revocations,
    trustKeys: productionSource.keys,
  });

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-pack-renew-'));
  try {
    const contentDir = path.join(tmpDir, 'content');
    await fs.mkdir(contentDir, { recursive: true });
    const manifest = structuredClone(prevBundle.manifest);
    const server = structuredClone(prevBundle.server);
    const mapping = {};
    const assetBuffers = new Map();

    for (const f of manifest.files.filter((x) => x.package)) {
      const res = await provider.transport.request('/releases/assets/' + f.package.assetId);
      assert.equal(res.status, 200, `Failed to fetch asset ${f.package.assetName}: HTTP ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      assert.equal(bytes.length, f.size, `Size mismatch for ${f.package.assetName}`);
      assert.equal(sha256(bytes), f.sha256, `SHA-256 mismatch for ${f.package.assetName}`);
      mapping[f.package.assetName] = f.package.assetName;
      assetBuffers.set(f.package.assetName, { bytes, size: f.size, sha256: f.sha256 });
      await fs.writeFile(path.join(contentDir, f.package.assetName), bytes);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expIso = new Date(nowMs + requestedDays * 86_400_000).toISOString();
    manifest.packVersion = nextVer;
    manifest.generatedAt = nowIso;
    manifest.serverProfileVersion = nextVer;
    manifest.distribution.release.tag = nextTag;
    server.packVersion = nextVer;
    server.version = nextVer;
    server.generatedAt = nowIso;
    server.expiresAt = expIso;
    for (const f of manifest.files.filter((x) => x.package)) {
      f.package.tag = nextTag;
      f.package.packVersion = nextVer;
    }

    const inventoryHashAfter = packContentFingerprint(manifest, server);
    assert.equal(inventoryHashAfter, inventoryHashBefore, 'Pack renewal unexpectedly altered content fingerprint');

    const previewRelease = { ...prevRelease, tag_name: nextTag, draft: false, prerelease: false, published_at: nowIso };
    const previewPrepared = await prepareRelease(
      manifest,
      server,
      contentDir,
      mapping,
      privateKey,
      productionSource,
      previewRelease,
    );

    if (dryRun) {
      console.log(
        JSON.stringify(
          {
            status: 'DRY_RUN_READY',
            dryRun: true,
            mode: 'renew-pack',
            previousTag: prevRelease.tag_name,
            nextTag,
            nextVersion: nextVer,
            generatedAt: nowIso,
            expiresAt: expIso,
            unchangedPayloads: assetBuffers.size,
            inventoryHashBefore,
            inventoryHashAfter,
            previewManifestHash: previewPrepared.summary.manifestHash,
          },
          null,
          2,
        ),
      );
      return;
    }

    const token =
      process.env.FROSTVEIL_DIST_GH_TOKEN?.trim() ||
      process.env.GH_TOKEN?.trim() ||
      execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', windowsHide: true }).trim();
    assert.ok(token.length > 0, 'Missing GitHub release token (FROSTVEIL_DIST_GH_TOKEN or gh auth token)');
    const ghJson = async (urlPath, init = {}) => {
      const r = await fetch(`https://api.github.com/${urlPath}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'Frostveil-Metadata-Renew',
          ...(init.headers ?? {}),
        },
        signal: AbortSignal.timeout(30000),
      });
      if (r.status === 204) return null;
      const text = await r.text();
      if (!r.ok) throw new Error(`GitHub API ${urlPath} failed (HTTP ${r.status}): ${text.slice(0, 300)}`);
      return JSON.parse(text);
    };

    const me = await ghJson('user');
    assert.equal(me.login, 'kaktv2016', `Unexpected GitHub user: ${me.login}`);

    // Idempotent recovery: clean up any orphaned DRAFT for nextTag from an interrupted prior run;
    // fail closed on REMOTE_STATE_DRIFT if nextTag is already published.
    if (remoteLease) await remoteLease.assertHeld();
    const recentReleases = await ghJson(`repos/${repo}/releases?per_page=10`);
    await reconcilePackDraftReleases({
      recentReleases,
      nextTag,
      deleteDraft: (id) => ghJson(`repos/${repo}/releases/${id}`, { method: 'DELETE' }),
    });

    const mainCommit = await ghJson(`repos/${repo}/commits/main`);
    let release = await ghJson(`repos/${repo}/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: nextTag,
        target_commitish: mainCommit.sha,
        name: `Frostveil RP Pack ${nextVer} — Signed Compatibility Snapshot Renewal`,
        draft: true,
        prerelease: false,
        body: `Renews the signed Frostveil compatibility snapshot (${prevRelease.tag_name} -> ${nextTag}). All ${assetBuffers.size} payload files and plugin requirements are byte-for-byte unchanged. No world reset or server deployment.`,
      }),
    });

    const uploadBase = release.upload_url.replace(/\{[^}]+\}$/, '');
    assert.equal(
      new URL(uploadBase).origin,
      'https://uploads.github.com',
      `Unexpected GitHub upload origin: ${uploadBase}`,
    );
    const uploadAsset = async (name, bytes, contentType) => {
      const r = await fetch(`${uploadBase}?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': contentType,
          'Content-Length': String(bytes.length),
          'User-Agent': 'Frostveil-Metadata-Renew',
        },
        body: bytes,
        signal: AbortSignal.timeout(60000),
      });
      const text = await r.text();
      if (!r.ok) throw new Error(`Upload asset ${name} failed (HTTP ${r.status}): ${text.slice(0, 300)}`);
      return JSON.parse(text);
    };

    for (const [name, info] of assetBuffers.entries()) {
      const uploaded = await uploadAsset(name, info.bytes, 'application/octet-stream');
      if (uploaded.digest) assert.equal(uploaded.digest, `sha256:${info.sha256}`);
    }

    release = await ghJson(`repos/${repo}/releases/${release.id}`);
    const finalManifest = structuredClone(manifest);
    for (const f of finalManifest.files.filter((x) => x.package)) {
      const asset = release.assets.find((a) => a.name === f.package.assetName);
      assert.ok(asset, `Missing uploaded asset ${f.package.assetName}`);
      if (asset.digest) assert.equal(asset.digest, `sha256:${f.sha256}`);
      f.package.assetId = asset.id;
    }

    const signed = await prepareRelease(
      finalManifest,
      server,
      contentDir,
      mapping,
      privateKey,
      productionSource,
      { ...release, draft: false, published_at: new Date().toISOString() },
    );
    const manifestBytes = Buffer.from(JSON.stringify(signed.envelope), 'utf8');
    await uploadAsset('frostveil-manifest.json', manifestBytes, 'application/json');

    release = await ghJson(`repos/${repo}/releases/${release.id}`);
    authenticateRelease(signed.envelope, productionSource, {
      ...release,
      draft: false,
      published_at: new Date().toISOString(),
    });

    // Final pre-publish remote state & distributed lease verification before exposing draft to players
    if (remoteLease) await remoteLease.assertHeld();
    const latestBeforePublish = await provider.resolve('stable');
    if (latestBeforePublish.tag_name !== prevRelease.tag_name) {
      throw new Error(
        `REMOTE_STATE_DRIFT: latest pack release changed before publish (expected ${prevRelease.tag_name}, observed ${latestBeforePublish.tag_name})`,
      );
    }

    release = await ghJson(`repos/${repo}/releases/${release.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: false }),
    });

    let liveRelease = null;
    for (let attempt = 1; attempt <= 6; attempt++) {
      const candidate = await provider.resolve('stable');
      if (candidate.tag_name === nextTag) {
        liveRelease = candidate;
        break;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    assert.ok(liveRelease && liveRelease.tag_name === nextTag, `Expected live latest tag ${nextTag} after propagation`);
    const liveEnvelope = await provider.envelope(liveRelease);
    const verified = authenticateRelease(liveEnvelope, productionSource, liveRelease);
    assert.equal(verified.manifestHash, signed.summary.manifestHash);

    console.log(
      JSON.stringify(
        {
          status: 'PACK_RENEWED_AND_VERIFIED',
          url: release.html_url,
          previousTag: prevRelease.tag_name,
          tag: liveRelease.tag_name,
          version: verified.manifest.packVersion,
          expiresAt: verified.server.expiresAt,
          manifestHash: verified.manifestHash,
          inventoryHashBefore,
          inventoryHashAfter,
          unchangedPayloads: assetBuffers.size,
        },
        null,
        2,
      ),
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function fetchCasSurfaceFromR2Store(r2Store, pointerFileName) {
  validateCasPointerName(pointerFileName);
  const pointerKey = `cas/${pointerFileName}`;
  const ptrObj = await r2Store.get(pointerKey);
  if (!ptrObj) {
    return { ok: false, stage: 'pointer', httpStatus: 404, key: pointerKey };
  }
  const pointer = JSON.parse(ptrObj.body.toString('utf8'));
  if (!pointer || typeof pointer.manifestPath !== 'string') {
    return { ok: false, stage: 'pointer', error: 'Invalid CAS pointer JSON' };
  }
  // Enforce exact manifestPath safety regex before building R2 object key
  resolveSafeCasManifestUrl(r2CasBaseUrl, pointer.manifestPath);
  const manifestKey = `cas/${pointer.manifestPath}`;
  const manObj = await r2Store.get(manifestKey);
  if (!manObj) {
    return { ok: false, stage: 'manifest', httpStatus: 404, key: manifestKey };
  }
  return {
    ok: true,
    pointer,
    pointerEtag: ptrObj.etag, // Authoritative strong S3/R2 ETag for conditional IfMatch
    envelope: JSON.parse(manObj.body.toString('utf8')),
    manifestBytes: manObj.body,
  };
}

async function renewCas(r2Store, remoteLease) {
  if (skipR2 && !dryRun) {
    throw new Error('--skip-r2 is unsupported for live --renew-cas (use --dry-run to test without R2 upload)');
  }
  const revocations = await loadEffectiveRevocations();
  const privateKey = await loadSigningPrivateKey();

  const result = await executeCasRenewalWorkflow({
    casPointerName,
    // On live runs, read authoritative pointer & strong S3 ETag directly from R2 S3 API (avoids CDN weak W/"..." ETag 412s)
    fetchCurrentCas: () => (dryRun ? fetchCasSurface(casPointerName) : fetchCasSurfaceFromR2Store(r2Store, casPointerName)),
    putRemoteObject: dryRun ? null : (key, bytes, opts) => r2Store.put(key, bytes, opts),
    assertLeaseHeld: remoteLease ? () => remoteLease.assertHeld() : null,
    fetchReadbackBytes: async (_key, relPath) => {
      const url = relPath.startsWith('manifests/')
        ? resolveSafeCasManifestUrl(r2CasBaseUrl, relPath)
        : new URL(relPath, r2CasBaseUrl).toString();
      const res = await fetch(url, {
        headers: { 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(30000),
      });
      assert.equal(res.status, 200, `CAS readback HTTP ${res.status} for ${url}`);
      return Buffer.from(await res.arrayBuffer());
    },
    privateKey,
    renewDays: requestedDays,
    warnHours: casWarnHours,
    force: forceRenew,
    dryRun,
    revocations,
    trustKeys: PRODUCTION_CAS_CONFIG.trustKeys,
    revokedReleaseIds: PRODUCTION_CAS_CONFIG.revokedReleaseIds,
    validateCas: (env, opts) =>
      verifyCasManifest(env, {
        trustKeys: PRODUCTION_CAS_CONFIG.trustKeys,
        revokedReleaseIds: [
          ...PRODUCTION_CAS_CONFIG.revokedReleaseIds,
          ...revocations.revokedReleaseIds,
        ],
        ...(opts ?? {}),
      }),
  });

  console.log(JSON.stringify(result, null, 2));
}

if (mode === 'check') {
  await inspectAll();
} else {
  const localLock = dryRun ? null : await acquireRenewalLock(lockPath, { mode });
  let r2Store = null;
  let remoteLease = null;
  try {
    if (!dryRun && !skipR2) {
      r2Store = await createR2StoreAdapter();
      remoteLease = await acquireRemoteRenewalLease({
        store: r2Store,
        key: REMOTE_LOCK_KEY,
        mode,
      });
    }
    if (mode === 'renew') {
      await renewRuntime(r2Store, remoteLease);
    } else if (mode === 'renew-pack') {
      await renewPack(remoteLease);
    } else if (mode === 'renew-cas') {
      await renewCas(r2Store, remoteLease);
    }
  } finally {
    await remoteLease?.release();
    await localLock?.release();
  }
}
