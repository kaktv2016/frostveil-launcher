import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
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
const mode = args.includes('--renew') ? 'renew' : 'check';
const dryRun = args.includes('--dry-run');
const skipR2 = args.includes('--skip-r2');
const flagValue = (name, fallback) => {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};
const warnHours = Number(flagValue('--warn-hours', '48'));
const renewDays = Math.max(1, Math.min(14, Number(flagValue('--days', '7'))));
const keyPath = flagValue('--key', defaultKeyPath);

// Load authenticateRuntimeCohort directly from TypeScript source (single source of truth).
const policyBundle = buildSync({
  entryPoints: [path.join(repoRoot, 'src/main/runtime/policy.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
const policyModule = { exports: {} };
const localRequire = createRequire(import.meta.url);
new Function('require', 'module', 'exports', policyBundle.outputFiles[0].text)(
  localRequire,
  policyModule,
  policyModule.exports,
);
const { authenticateRuntimeCohort } = policyModule.exports;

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

if (mode === 'renew') {
  await renewRuntime();
} else {
  await inspectAll();
}
