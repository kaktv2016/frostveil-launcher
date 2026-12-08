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
  acquireRenewalLock,
  assertAuthorizedForRenewal,
  buildRenewedCasManifest,
  buildRenewedRuntimeEnvelope,
  bumpPatchSemver,
  durableWriteJson,
  formatExpiryStatus,
  loadRevocationPolicy,
  METADATA_POLICY_BOUNDS,
  resolveSafeCasManifestUrl,
  sha256Hex,
  validateCasPointerName,
  verifyPublishedReadback,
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

const warnHours = Number(flagValue('--warn-hours', '48'));
const casWarnHours = Number(flagValue('--cas-warn-hours', '336')); // 14 days default warning for CAS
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

async function createR2Client() {
  const { S3Client, PutObjectCommand } = resolveAwsS3Module();

  const envAccount = process.env.FROSTVEIL_R2_ACCOUNT_ID?.trim();
  const envBucket = process.env.FROSTVEIL_R2_BUCKET?.trim();
  const envAccess = process.env.FROSTVEIL_R2_ACCESS_KEY_ID?.trim();
  const envSecret = process.env.FROSTVEIL_R2_SECRET_ACCESS_KEY?.trim();

  if (envAccount && envBucket && envAccess && envSecret) {
    return {
      PutObjectCommand,
      bucketName: envBucket,
      s3: new S3Client({
        region: 'auto',
        endpoint: `https://${envAccount}.r2.cloudflarestorage.com`,
        credentials: { accessKeyId: envAccess, secretAccessKey: envSecret },
      }),
    };
  }

  const r2SrcPath = path.join(workspaceRoot, 'scripts', 'upload-to-r2.mjs');
  const r2Src = await fs.readFile(r2SrcPath, 'utf8');
  const setting = (name) => {
    const match = r2Src.match(new RegExp(`const ${name} = ['"]([^'"]+)['"]`));
    assert.ok(match, `Missing R2 setting ${name} in env or ${r2SrcPath}`);
    return match[1];
  };
  return {
    PutObjectCommand,
    bucketName: setting('bucketName'),
    s3: new S3Client({
      region: 'auto',
      endpoint: `https://${setting('accountId')}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: setting('accessKeyId'), secretAccessKey: setting('secretAccessKey') },
    }),
  };
}

async function loadEffectiveRevocations() {
  const extra = {
    revokedKeyIds: flagList('--revoked-keys'),
    revokedReleaseIds: flagList('--revoked-releases'),
    revokedPackVersions: flagList('--revoked-packs'),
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

async function fetchCasCurrent() {
  const pointerUrl = new URL(casPointerName, r2CasBaseUrl).toString();
  const ptrRes = await fetch(pointerUrl, {
    headers: { 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(15000),
  });
  if (!ptrRes.ok) {
    return { ok: false, stage: 'pointer', httpStatus: ptrRes.status, url: pointerUrl };
  }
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
  return { ok: true, pointerUrl, manifestUrl, pointer, envelope, manifestBytes };
}

function inspectSignedRuntimeBytes(bytes, revocations) {
  const env = JSON.parse(bytes.toString('utf8'));
  // Always verify Ed25519 signature first (tampered bytes throw and exit 1).
  const body = verifyRuntimeEnvelopeSignature(env, productionSource.keys);
  const expiry = formatExpiryStatus(body.expiresAt, { warnHours });
  if (expiry.status !== 'EXPIRED') {
    authenticateRuntimeCohort(env);
  }
  const revoked = revocations.revokedKeyIds.includes(env.keyId);
  return {
    sha256: sha256(bytes),
    keyId: env.keyId,
    createdAt: body.createdAt,
    managedFiles: Array.isArray(body.managedFiles) ? body.managedFiles.length : 0,
    ...expiry,
    ...(revoked ? { status: 'REVOKED' } : {}),
  };
}

async function inspectAll() {
  const revocations = await loadEffectiveRevocations();
  const report = {};

  // 1. Bundled assets/runtime-1170.json (skipped when --remote-only is passed by CI)
  if (!remoteOnly) {
    const localBytes = await fs.readFile(runtimeLocalPath);
    report.localRuntime = inspectSignedRuntimeBytes(localBytes, revocations);
  }

  // 2. Remote R2 runtime/steam-1170.json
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

  // 3. Remote GitHub pack release (frostveil-distribution)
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
      const revoked =
        revocations.revokedKeyIds.includes(keyId) ||
        revocations.revokedPackVersions.includes(packVer);
      report.distributionPack = {
        tag: rel.tag_name,
        packVersion: packVer,
        keyId,
        manifestHash: sha256(Buffer.from(env.payloadBase64, 'base64')),
        ...expiry,
        ...(revoked ? { status: 'REVOKED' } : {}),
      };
    }
  }

  // 4. Remote R2 Live Per-File CAS Manifest (cas/latest.json)
  const casCurrent = await fetchCasCurrent();
  if (!casCurrent.ok) {
    report.r2CasManifest = { status: 'HTTP_ERROR', ...casCurrent };
  } else {
    const rawExp = casCurrent.envelope?.payload?.expiresAt;
    const expiry = formatExpiryStatus(rawExp, { warnHours: casWarnHours });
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
      expectedChannel: casCurrent.pointer.channel ?? 'stable',
      nowMs: verifyNowMs,
    });
    const hashMatchesPointer =
      verifiedCas.manifestSha256 === casCurrent.pointer.manifestSha256 &&
      verifiedCas.envelope.payload.releaseId === casCurrent.pointer.releaseId &&
      verifiedCas.envelope.payload.sequence === casCurrent.pointer.sequence;
    const revoked =
      revocations.revokedKeyIds.includes(casCurrent.envelope.keyId) ||
      revocations.revokedReleaseIds.includes(verifiedCas.envelope.payload.releaseId) ||
      PRODUCTION_CAS_CONFIG.revokedReleaseIds.includes(verifiedCas.envelope.payload.releaseId);
    report.r2CasManifest = {
      releaseId: verifiedCas.envelope.payload.releaseId,
      version: verifiedCas.envelope.payload.version,
      sequence: verifiedCas.envelope.payload.sequence,
      channel: verifiedCas.envelope.payload.channel,
      keyId: casCurrent.envelope.keyId,
      fileCount: verifiedCas.envelope.payload.files.length,
      manifestSha256: verifiedCas.manifestSha256,
      pointerConsistent: hashMatchesPointer,
      ...expiry,
      ...(revoked ? { status: 'REVOKED' } : !hashMatchesPointer ? { status: 'POINTER_MISMATCH' } : {}),
    };
  }

  const needsRenewal = {
    runtime:
      report.r2Runtime?.status === 'EXPIRING_SOON' ||
      report.r2Runtime?.status === 'EXPIRED' ||
      (!remoteOnly &&
        (report.localRuntime?.status === 'EXPIRING_SOON' ||
          report.localRuntime?.status === 'EXPIRED' ||
          report.r2Runtime?.matchesLocal === false)),
    pack:
      report.distributionPack?.status === 'EXPIRING_SOON' ||
      report.distributionPack?.status === 'EXPIRED',
    cas:
      report.r2CasManifest?.status === 'EXPIRING_SOON' ||
      report.r2CasManifest?.status === 'EXPIRED',
  };
  report.needsRenewal = needsRenewal;

  console.log(JSON.stringify(report, null, 2));

  const hardErrors = [
    report.localRuntime?.status,
    report.r2Runtime?.status,
    report.distributionPack?.status,
    report.r2CasManifest?.status,
  ].some((s) => s && ['HTTP_ERROR', 'MISSING_MANIFEST', 'POINTER_MISMATCH', 'REVOKED', 'INVALID_EXPIRY'].includes(s));

  if (hardErrors) {
    console.error('[METADATA ERROR] Hard verification, revocation, pointer, or HTTP error detected.');
    process.exitCode = 1;
  } else if (needsRenewal.runtime || needsRenewal.pack || needsRenewal.cas) {
    console.error(
      `[METADATA WARNING] Renewal needed (runtime=${needsRenewal.runtime}, pack=${needsRenewal.pack}, cas=${needsRenewal.cas}; warn=${warnHours}h / casWarn=${casWarnHours}h).`,
    );
    process.exitCode = 2;
  } else {
    console.log('[METADATA OK] All signed runtime, pack & CAS artifacts are valid and synchronized.');
  }
}

async function renewRuntime() {
  const revocations = await loadEffectiveRevocations();
  const oldEnv = JSON.parse(await fs.readFile(runtimeLocalPath, 'utf8'));
  const privateKey = await loadSigningPrivateKey();

  const renewed = buildRenewedRuntimeEnvelope(oldEnv, {
    privateKey,
    renewDays: requestedDays,
    revocations,
    trustKeys: productionSource.keys,
    validateRuntime: (env) => authenticateRuntimeCohort(env),
  });

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          mode: 'renew-runtime',
          createdAt: renewed.createdAt,
          expiresAt: renewed.expiresAt,
          sha256: renewed.sha256,
          contentFingerprint: renewed.contentFingerprint,
        },
        null,
        2,
      ),
    );
    return;
  }

  // Publish & verify R2 readback BEFORE atomically updating local fallback so R2 failure never diverges local.
  if (!skipR2) {
    const { s3, PutObjectCommand, bucketName } = await createR2Client();
    await s3.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: 'runtime/steam-1170.json',
        Body: renewed.bytes,
        ContentType: 'application/json',
        CacheControl: 'no-cache',
      }),
    );

    const verifyRes = await fetch(r2RuntimeUrl, {
      headers: { 'Cache-Control': 'no-cache' },
      signal: AbortSignal.timeout(20000),
    });
    assert.equal(verifyRes.status, 200, `R2 readback HTTP ${verifyRes.status}`);
    const actual = Buffer.from(await verifyRes.arrayBuffer());
    verifyPublishedReadback({
      expectedSha256: renewed.sha256,
      actualBytes: actual,
      parseAndValidate: (parsed) => authenticateRuntimeCohort(parsed),
      label: 'R2 runtime/steam-1170.json',
    });
    console.log('[R2 VERIFIED]', { url: r2RuntimeUrl, sha256: renewed.sha256, expiresAt: renewed.expiresAt });
  }

  await durableWriteJson(runtimeLocalPath, renewed.bytes);
  console.log('[LOCAL UPDATED]', {
    path: runtimeLocalPath,
    createdAt: renewed.createdAt,
    expiresAt: renewed.expiresAt,
    sha256: renewed.sha256,
  });
}

async function renewPack() {
  if (!Number.isInteger(requestedDays) || requestedDays < 1 || requestedDays > METADATA_POLICY_BOUNDS.packV1MaxDays) {
    throw new Error(
      `Pack v1 renewal days (${String(requestedDays)}) exceeds installed v0.2.0 hard limit (1..${METADATA_POLICY_BOUNDS.packV1MaxDays} days)`,
    );
  }
  const revocations = await loadEffectiveRevocations();
  const repo = 'kaktv2016/frostveil-distribution';
  const provider = new GitHubDistributionProvider();
  const keyId = Object.keys(productionSource.keys)[0];
  const privateKey = await loadSigningPrivateKey();
  assert.equal(
    crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString(),
    productionSource.keys[keyId].publicKey,
    'Private key does not match pinned productionSource public key',
  );

  const prevRelease = await provider.resolve('stable');
  const prevEnvelope = await provider.envelope(prevRelease);
  const prevBundle = verifyEnvelope(prevEnvelope, { [keyId]: productionSource.keys[keyId].publicKey }, []);
  assert.equal(prevBundle.trust, 'AUTHENTICATED', 'Previous pack manifest signature must be valid');

  const prevVer = prevBundle.manifest.packVersion;
  assertAuthorizedForRenewal({
    keyId,
    packVersion: prevVer,
    revocations,
    trustKeys: productionSource.keys,
  });

  const nextVer = bumpPatchSemver(prevVer);
  const nextTag = `pack-v${nextVer}`;
  assertAuthorizedForRenewal({
    keyId,
    packVersion: nextVer,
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

    const fileId = (f) => ({ path: f.path, size: f.size, sha256: f.sha256 });
    assert.deepEqual(manifest.files.map(fileId), prevBundle.manifest.files.map(fileId));
    assert.deepEqual(server.plugins, prevBundle.server.plugins);
    assert.deepEqual(server.archives, prevBundle.server.archives);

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
            dryRun: true,
            mode: 'renew-pack',
            previousTag: prevRelease.tag_name,
            nextTag,
            nextVersion: nextVer,
            generatedAt: nowIso,
            expiresAt: expIso,
            unchangedPayloads: assetBuffers.size,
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
      const text = await r.text();
      if (!r.ok) throw new Error(`GitHub API ${urlPath} failed (HTTP ${r.status}): ${text.slice(0, 300)}`);
      return JSON.parse(text);
    };

    const me = await ghJson('user');
    assert.equal(me.login, 'kaktv2016', `Unexpected GitHub user: ${me.login}`);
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

async function renewCas() {
  const revocations = await loadEffectiveRevocations();
  const casCurrent = await fetchCasCurrent();
  assert.ok(casCurrent.ok, `Failed to load current CAS manifest: ${JSON.stringify(casCurrent)}`);

  // Verify pointer-to-manifest cryptographic consistency BEFORE renewing
  const rawExp = casCurrent.envelope?.payload?.expiresAt;
  const sourceVerifyNow = Math.min(Date.now(), Date.parse(rawExp) - 1000);
  const verifiedSource = verifyCasManifest(casCurrent.envelope, {
    trustKeys: PRODUCTION_CAS_CONFIG.trustKeys,
    expectedChannel: casCurrent.pointer.channel ?? 'stable',
    nowMs: sourceVerifyNow,
    revokedReleaseIds: [
      ...PRODUCTION_CAS_CONFIG.revokedReleaseIds,
      ...revocations.revokedReleaseIds,
    ],
  });
  assert.equal(
    verifiedSource.manifestSha256,
    casCurrent.pointer.manifestSha256,
    'Current CAS pointer manifestSha256 disagrees with verified manifest payload',
  );
  assert.equal(
    verifiedSource.envelope.payload.releaseId,
    casCurrent.pointer.releaseId,
    'Current CAS pointer releaseId disagrees with manifest',
  );
  assert.equal(
    verifiedSource.envelope.payload.sequence,
    casCurrent.pointer.sequence,
    'Current CAS pointer sequence disagrees with manifest',
  );

  const privateKey = await loadSigningPrivateKey();
  const renewed = buildRenewedCasManifest(casCurrent.envelope, {
    privateKey,
    renewDays: requestedDays,
    revocations,
    trustKeys: PRODUCTION_CAS_CONFIG.trustKeys,
    validateCas: (env, opts) =>
      verifyCasManifest(env, {
        trustKeys: PRODUCTION_CAS_CONFIG.trustKeys,
        expectedChannel: casCurrent.pointer.channel ?? 'stable',
        revokedReleaseIds: [
          ...PRODUCTION_CAS_CONFIG.revokedReleaseIds,
          ...revocations.revokedReleaseIds,
        ],
        ...(opts ?? {}),
      }),
  });

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          mode: 'renew-cas',
          previousReleaseId: renewed.previousReleaseId,
          previousSequence: renewed.previousSequence,
          releaseId: renewed.releaseId,
          version: renewed.version,
          sequence: renewed.sequence,
          channel: renewed.channel,
          createdAt: renewed.createdAt,
          expiresAt: renewed.expiresAt,
          fileCount: renewed.fileCount,
          blobsReuploaded: 0,
          manifestPayloadSha256: renewed.manifestPayloadSha256,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (skipR2) {
    throw new Error('--skip-r2 is unsupported for live --renew-cas (use --dry-run to test without R2 upload)');
  }

  const { s3, PutObjectCommand, bucketName } = await createR2Client();
  const manifestKey = `cas/${renewed.manifestRelPath}`;
  const pointerKey = `cas/${casPointerName}`;

  // 1. Upload newly signed immutable manifest ONLY (zero blob re-uploads)
  await s3.send(
    new PutObjectCommand({
      Bucket: bucketName,
      Key: manifestKey,
      Body: renewed.manifestBytes,
      ContentType: 'application/json',
      CacheControl: 'public, max-age=300',
    }),
  );

  // 2. Verify manifest readback BEFORE promoting pointer
  const manReadbackUrl = resolveSafeCasManifestUrl(r2CasBaseUrl, renewed.manifestRelPath);
  const manRes = await fetch(manReadbackUrl, {
    headers: { 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(manRes.status, 200, `CAS manifest readback HTTP ${manRes.status}`);
  verifyPublishedReadback({
    expectedSha256: renewed.manifestFileSha256,
    actualBytes: Buffer.from(await manRes.arrayBuffer()),
    parseAndValidate: (parsed) =>
      verifyCasManifest(parsed, {
        trustKeys: PRODUCTION_CAS_CONFIG.trustKeys,
        expectedChannel: renewed.channel,
      }),
    label: manifestKey,
  });

  // 3. Atomically promote pointer
  await s3.send(
    new PutObjectCommand({
      Bucket: bucketName,
      Key: pointerKey,
      Body: renewed.pointerBytes,
      ContentType: 'application/json',
      CacheControl: 'no-cache',
    }),
  );

  // 4. Verify live pointer readback
  const ptrReadbackUrl = new URL(casPointerName, r2CasBaseUrl).toString();
  const ptrRes = await fetch(ptrReadbackUrl, {
    headers: { 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(20000),
  });
  assert.equal(ptrRes.status, 200, `CAS pointer readback HTTP ${ptrRes.status}`);
  verifyPublishedReadback({
    expectedSha256: renewed.pointerSha256,
    actualBytes: Buffer.from(await ptrRes.arrayBuffer()),
    parseAndValidate: (p) => {
      assert.equal(p.releaseId, renewed.releaseId);
      assert.equal(p.sequence, renewed.sequence);
      assert.equal(p.manifestSha256, renewed.manifestPayloadSha256);
      return p;
    },
    label: pointerKey,
  });

  console.log(
    JSON.stringify(
      {
        status: 'CAS_RENEWED_AND_VERIFIED',
        previousReleaseId: renewed.previousReleaseId,
        releaseId: renewed.releaseId,
        version: renewed.version,
        sequence: renewed.sequence,
        expiresAt: renewed.expiresAt,
        fileCount: renewed.fileCount,
        blobsReuploaded: 0,
        manifestSha256: renewed.manifestPayloadSha256,
      },
      null,
      2,
    ),
  );
}

if (mode === 'check') {
  await inspectAll();
} else {
  const lock = dryRun ? null : await acquireRenewalLock(lockPath, { mode });
  try {
    if (mode === 'renew') {
      await renewRuntime();
    } else if (mode === 'renew-pack') {
      await renewPack();
    } else if (mode === 'renew-cas') {
      await renewCas();
    }
  } finally {
    await lock?.release();
  }
}
