import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const workspaceRoot = path.resolve(repoRoot, '..');
const runtimeLocalPath = path.join(repoRoot, 'assets', 'runtime-1170.json');
const r2RuntimeUrl = 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/runtime/steam-1170.json';
const packLatestUrl = 'https://api.github.com/repos/kaktv2016/frostveil-distribution/releases/latest';
const defaultKeyPath = path.join(
  os.homedir(),
  '.codex',
  'frostveil-signing',
  'production-candidates-20261016',
  'modpack-publisher-private.pem',
);

const args = process.argv.slice(2);
const mode = args.includes('--renew-pack')
  ? 'renew-pack'
  : args.includes('--renew')
    ? 'renew'
    : 'check';
const dryRun = args.includes('--dry-run');
const skipR2 = args.includes('--skip-r2');
const flagValue = (name, fallback) => {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};
const warnHours = Number(flagValue('--warn-hours', '48'));
const renewDays = Math.max(1, Math.min(7, Number(flagValue('--days', '7'))));
const keyPath = flagValue('--key', defaultKeyPath);

// Load validators directly from TypeScript source (single source of truth).
const policyBundle = buildSync({
  stdin: {
    contents: [
      "export { authenticateRuntimeCohort } from './src/main/runtime/policy';",
      "export { productionSource, authenticateRelease } from './src/main/distribution/policy';",
      "export { verifyEnvelope } from './src/main/modpack/trust';",
      "export { prepareRelease } from './src/main/distribution/prepare';",
      "export { GitHubDistributionProvider } from './src/main/distribution/github';",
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
} = policyModule.exports;

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

function formatExpiry(iso) {
  const ms = Date.parse(iso) - Date.now();
  const hours = ms / 3_600_000;
  const days = hours / 24;
  return {
    expiresAt: iso,
    hoursRemaining: Number(hours.toFixed(1)),
    daysRemaining: Number(days.toFixed(2)),
    status: hours <= 0 ? 'EXPIRED' : hours < warnHours ? 'EXPIRING_SOON' : 'OK',
  };
}

async function inspectAll() {
  const report = {};

  // 1. Bundled assets/runtime-1170.json
  const localBytes = await fs.readFile(runtimeLocalPath);
  const localEnv = JSON.parse(localBytes.toString('utf8'));
  const localBody = authenticateRuntimeCohort(localEnv);
  report.localRuntime = {
    sha256: sha256(localBytes),
    createdAt: localBody.createdAt,
    managedFiles: localBody.managedFiles.length,
    ...formatExpiry(localBody.expiresAt),
  };

  // 2. Remote R2 runtime/steam-1170.json
  const r2Res = await fetch(r2RuntimeUrl, {
    headers: { 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(15000),
  });
  if (!r2Res.ok) {
    report.r2Runtime = { status: 'HTTP_ERROR', httpStatus: r2Res.status };
  } else {
    const r2Bytes = Buffer.from(await r2Res.arrayBuffer());
    const r2Body = authenticateRuntimeCohort(JSON.parse(r2Bytes.toString('utf8')));
    report.r2Runtime = {
      sha256: sha256(r2Bytes),
      matchesLocal: sha256(r2Bytes) === report.localRuntime.sha256,
      createdAt: r2Body.createdAt,
      managedFiles: r2Body.managedFiles.length,
      ...formatExpiry(r2Body.expiresAt),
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
    const manifestAsset = (rel.assets ?? []).find(a => a.name === 'frostveil-manifest.json');
    if (!manifestAsset) {
      report.distributionPack = { tag: rel.tag_name, status: 'MISSING_MANIFEST' };
    } else {
      const mRes = await fetch(manifestAsset.browser_download_url, { signal: AbortSignal.timeout(15000) });
      const env = await mRes.json();
      const payload = JSON.parse(Buffer.from(env.payloadBase64, 'base64').toString('utf8'));
      const exp = payload.server?.expiresAt ?? payload.manifest?.expiresAt;
      report.distributionPack = {
        tag: rel.tag_name,
        packVersion: payload.manifest?.packVersion,
        ...(exp ? formatExpiry(exp) : { status: 'NO_EXPIRY' }),
      };
    }
  }

  console.log(JSON.stringify(report, null, 2));
  const statuses = [report.localRuntime?.status, report.r2Runtime?.status, report.distributionPack?.status];
  if (statuses.some(s => s && s !== 'OK')) {
    console.error(`[METADATA WARNING] One or more signed artifacts need renewal (warn threshold: ${warnHours}h).`);
    process.exitCode = 2;
  } else if (report.r2Runtime && !report.r2Runtime.matchesLocal) {
    console.error('[METADATA WARNING] Local assets/runtime-1170.json differs from R2 runtime/steam-1170.json.');
    process.exitCode = 2;
  } else {
    console.log('[METADATA OK] All signed runtime & pack artifacts are valid and synchronized.');
  }
}

async function renewRuntime() {
  const oldEnv = JSON.parse(await fs.readFile(runtimeLocalPath, 'utf8'));
  const body = JSON.parse(Buffer.from(oldEnv.payloadBase64, 'base64').toString('utf8'));
  const now = Date.now();
  const prevCreated = Date.parse(body.createdAt);
  const nextCreated = Math.max(now, Number.isFinite(prevCreated) ? prevCreated + 1000 : now);
  body.createdAt = new Date(nextCreated).toISOString();
  body.expiresAt = new Date(nextCreated + renewDays * 86_400_000).toISOString();

  const privateKey = crypto.createPrivateKey(await fs.readFile(keyPath, 'utf8'));
  const payloadBytes = Buffer.from(JSON.stringify(body), 'utf8');
  const signature = crypto.sign(null, payloadBytes, privateKey);
  const nextEnv = {
    keyId: oldEnv.keyId,
    payloadBase64: payloadBytes.toString('base64'),
    signatureBase64: signature.toString('base64'),
  };

  // Verify cryptographically before touching disk or R2.
  const verified = authenticateRuntimeCohort(nextEnv);
  const outBytes = Buffer.from(JSON.stringify(nextEnv, null, 2) + '\n', 'utf8');
  const outSha = sha256(outBytes);

  if (dryRun) {
    console.log('[DRY-RUN OK] Would renew runtime-1170.json:', {
      createdAt: verified.createdAt,
      expiresAt: verified.expiresAt,
      sha256: outSha,
    });
    return;
  }

  await fs.writeFile(runtimeLocalPath, outBytes);
  console.log('[LOCAL UPDATED]', { path: runtimeLocalPath, createdAt: verified.createdAt, expiresAt: verified.expiresAt, sha256: outSha });

  if (skipR2) return;

  const r2Pkg = path.join(workspaceRoot, 'scripts', 'package.json');
  const r2SrcPath = path.join(workspaceRoot, 'scripts', 'upload-to-r2.mjs');
  const { S3Client, PutObjectCommand } = createRequire(r2Pkg)('@aws-sdk/client-s3');
  const r2Src = await fs.readFile(r2SrcPath, 'utf8');
  const setting = name => {
    const match = r2Src.match(new RegExp(`const ${name} = ['"]([^'"]+)['"]`));
    assert.ok(match, `Missing R2 setting ${name} in ${r2SrcPath}`);
    return match[1];
  };
  const s3 = new S3Client({
    region: 'auto',
    endpoint: `https://${setting('accountId')}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: setting('accessKeyId'), secretAccessKey: setting('secretAccessKey') },
  });
  await s3.send(new PutObjectCommand({
    Bucket: setting('bucketName'),
    Key: 'runtime/steam-1170.json',
    Body: outBytes,
    ContentType: 'application/json',
    CacheControl: 'no-cache',
  }));

  const verifyRes = await fetch(r2RuntimeUrl, {
    headers: { 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(20000),
  });
  assert.equal(verifyRes.status, 200, `R2 readback HTTP ${verifyRes.status}`);
  const actual = Buffer.from(await verifyRes.arrayBuffer());
  assert.equal(sha256(actual), outSha, 'R2 readback SHA-256 mismatch');
  authenticateRuntimeCohort(JSON.parse(actual.toString('utf8')));
  console.log('[R2 VERIFIED]', { url: r2RuntimeUrl, sha256: outSha, expiresAt: verified.expiresAt });
}

async function renewPack() {
  const repo = 'kaktv2016/frostveil-distribution';
  const provider = new GitHubDistributionProvider();
  const keyId = Object.keys(productionSource.keys)[0];
  const privateKey = crypto.createPrivateKey(await fs.readFile(keyPath, 'utf8'));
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
  const parts = prevVer.split('.').map(Number);
  assert.equal(parts.length, 3, `Unexpected semver packVersion: ${prevVer}`);
  const nextVer = `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
  const nextTag = `pack-v${nextVer}`;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-pack-renew-'));
  try {
    const contentDir = path.join(tmpDir, 'content');
    await fs.mkdir(contentDir, { recursive: true });
    const manifest = structuredClone(prevBundle.manifest);
    const server = structuredClone(prevBundle.server);
    const mapping = {};
    const assetBuffers = new Map();

    for (const f of manifest.files.filter(x => x.package)) {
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
    const expIso = new Date(nowMs + renewDays * 86_400_000).toISOString();
    manifest.packVersion = nextVer;
    manifest.generatedAt = nowIso;
    manifest.serverProfileVersion = nextVer;
    manifest.distribution.release.tag = nextTag;
    server.packVersion = nextVer;
    server.version = nextVer;
    server.generatedAt = nowIso;
    server.expiresAt = expIso;
    for (const f of manifest.files.filter(x => x.package)) {
      f.package.tag = nextTag;
      f.package.packVersion = nextVer;
    }

    const fileId = f => ({ path: f.path, size: f.size, sha256: f.sha256 });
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

    // Load GitHub token in memory only (NEVER log or print!)
    const token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', windowsHide: true }).trim();
    assert.ok(token.length > 0, 'Missing gh auth token');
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

    // 1. Create draft release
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

    // 2. Upload all verified payload assets to draft release
    for (const [name, info] of assetBuffers.entries()) {
      const uploaded = await uploadAsset(name, info.bytes, 'application/octet-stream');
      if (uploaded.digest) assert.equal(uploaded.digest, `sha256:${info.sha256}`);
    }

    // 3. Refresh draft release to bind exact GitHub asset IDs and sign final frostveil-manifest.json
    release = await ghJson(`repos/${repo}/releases/${release.id}`);
    const finalManifest = structuredClone(manifest);
    for (const f of finalManifest.files.filter(x => x.package)) {
      const asset = release.assets.find(a => a.name === f.package.assetName);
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

    // 4. Verify complete release before publishing draft -> live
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

    // 5. End-to-end live readback verification through GitHubDistributionProvider (wait briefly for /releases/latest propagation)
    let liveRelease = null;
    for (let attempt = 1; attempt <= 6; attempt++) {
      const candidate = await provider.resolve('stable');
      if (candidate.tag_name === nextTag) {
        liveRelease = candidate;
        break;
      }
      await new Promise(r => setTimeout(r, 1500));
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

if (mode === 'renew') {
  await renewRuntime();
} else if (mode === 'renew-pack') {
  await renewPack();
} else {
  await inspectAll();
}
