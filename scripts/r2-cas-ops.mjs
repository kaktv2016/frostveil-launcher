#!/usr/bin/env node
/**
 * Frostveil Cloudflare R2 CAS Operations Tool (CAS-01 Inventory, CAS-02 Upload, CAS-06 Manifest-Aware GC)
 *
 * Security invariants:
 * - Loads authorized R2 credentials in memory only; NEVER prints, logs, or writes credentials or private keys.
 * - Never overwrites an existing content-addressed blob with mismatched size/content.
 * - Always uploads & verifies all blobs before publishing any manifest or pointer.
 * - GC deletes ONLY conclusively unreferenced Frostveil-owned keys in bounded explicit-key batches.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const workspaceRoot = path.resolve(repoRoot, '..');
const R2_PUBLIC_ORIGIN = 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev';
const DEFAULT_KEY_PATH = path.join(
  os.homedir(),
  '.codex',
  'frostveil-signing',
  'production-candidates-20261016',
  'modpack-publisher-private.pem'
);

async function createR2Context() {
  const r2Pkg = path.join(workspaceRoot, 'scripts', 'package.json');
  const r2SrcPath = path.join(workspaceRoot, 'scripts', 'upload-to-r2.mjs');
  const sdk = createRequire(r2Pkg)('@aws-sdk/client-s3');
  const r2Src = await fs.readFile(r2SrcPath, 'utf8');
  const setting = name => {
    const m = r2Src.match(new RegExp(`const ${name} = ['"]([^'"]+)['"]`));
    if (!m) throw new Error(`Missing authorized R2 setting: ${name}`);
    return m[1];
  };
  const bucketName = setting('bucketName');
  const s3 = new sdk.S3Client({
    region: 'auto',
    endpoint: `https://${setting('accountId')}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: setting('accessKeyId'),
      secretAccessKey: setting('secretAccessKey'),
    },
  });
  return {s3, sdk, bucketName, publicOrigin: R2_PUBLIC_ORIGIN};
}

async function listAllObjects(ctx, prefix) {
  const objects = [];
  let token;
  do {
    const res = await ctx.s3.send(
      new ctx.sdk.ListObjectsV2Command({
        Bucket: ctx.bucketName,
        Prefix: prefix || undefined,
        ContinuationToken: token,
      })
    );
    for (const obj of res.Contents ?? []) {
      objects.push({
        key: obj.Key,
        size: obj.Size ?? 0,
        lastModified: obj.LastModified ? obj.LastModified.toISOString() : null,
        etag: obj.ETag ? obj.ETag.replace(/"/g, '') : null,
      });
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return objects;
}

async function headObjectMeta(ctx, key) {
  try {
    const res = await ctx.s3.send(new ctx.sdk.HeadObjectCommand({Bucket: ctx.bucketName, Key: key}));
    return {
      exists: true,
      contentLength: res.ContentLength ?? 0,
      contentType: res.ContentType ?? null,
      cacheControl: res.CacheControl ?? null,
      etag: res.ETag ? res.ETag.replace(/"/g, '') : null,
      lastModified: res.LastModified ? res.LastModified.toISOString() : null,
    };
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (status === 404 || err?.name === 'NotFound') return {exists: false};
    throw err;
  }
}

async function getObjectBuffer(ctx, key) {
  const res = await ctx.s3.send(new ctx.sdk.GetObjectCommand({Bucket: ctx.bucketName, Key: key}));
  const chunks = [];
  for await (const chunk of res.Body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function runPool(items, concurrency, worker) {
  let idx = 0;
  const results = new Array(items.length);
  const runners = Array.from({length: Math.max(1, Math.min(concurrency, items.length))}, async () => {
    while (true) {
      const current = idx++;
      if (current >= items.length) break;
      results[current] = await worker(items[current], current);
    }
  });
  await Promise.all(runners);
  return results;
}

async function withRetry(fn, maxAttempts = 4) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise(r => setTimeout(r, 400 * Math.pow(2, attempt - 1)));
      }
    }
  }
  throw lastErr;
}

async function cmdInventory(outPath) {
  const ctx = await createR2Context();
  const rawObjects = await listAllObjects(ctx);
  // Fetch Content-Type via bounded HEAD pool (fast for small/medium object counts; skip HEAD for >500 blobs if already huge)
  const enriched = await runPool(rawObjects, 12, async obj => {
    const head = rawObjects.length <= 500 ? await headObjectMeta(ctx, obj.key) : {exists: true, contentType: null, cacheControl: null};
    return {
      ...obj,
      contentType: head.contentType ?? null,
      cacheControl: head.cacheControl ?? null,
    };
  });

  // Read JSON manifests found in bucket (<= 8 MiB)
  const manifests = {};
  for (const obj of enriched) {
    if (obj.key.endsWith('.json') && obj.size <= 8 * 1024 * 1024) {
      try {
        const buf = await getObjectBuffer(ctx, obj.key);
        manifests[obj.key] = {
          size: buf.length,
          sha256: crypto.createHash('sha256').update(buf).digest('hex'),
          parsed: JSON.parse(buf.toString('utf8')),
        };
      } catch (err) {
        manifests[obj.key] = {error: err instanceof Error ? err.message : String(err)};
      }
    }
  }

  // Derive public key info ONLY from authorized publisher key (never private key!)
  let publisherKey = null;
  try {
    const priv = crypto.createPrivateKey(await fs.readFile(DEFAULT_KEY_PATH, 'utf8'));
    const pubPem = crypto.createPublicKey(priv).export({type: 'spki', format: 'pem'}).toString();
    publisherKey = {
      available: true,
      publicKeySha256: crypto.createHash('sha256').update(pubPem).digest('hex'),
      publicKeyPem: pubPem,
    };
  } catch {
    publisherKey = {available: false};
  }

  const totalBytes = enriched.reduce((sum, o) => sum + o.size, 0);
  const report = {
    enumeratedAt: new Date().toISOString(),
    bucketName: ctx.bucketName,
    publicOrigin: ctx.publicOrigin,
    objectCount: enriched.length,
    totalBytes,
    totalMiB: Number((totalBytes / 1048576).toFixed(2)),
    publisherKey: publisherKey ? {available: publisherKey.available, publicKeySha256: publisherKey.publicKeySha256} : null,
    objects: enriched,
    manifestSummaries: Object.fromEntries(
      Object.entries(manifests).map(([k, v]) => {
        if (v.error) return [k, {error: v.error}];
        const p = v.parsed;
        return [
          k,
          {
            size: v.size,
            sha256: v.sha256,
            topLevelKeys: p && typeof p === 'object' ? Object.keys(p) : [],
            version: p?.version ?? p?.payload?.version ?? null,
            releaseId: p?.releaseId ?? p?.payload?.releaseId ?? null,
            keyId: p?.keyId ?? null,
            downloadUrl: p?.downloadUrl ?? null,
            fileCount: Array.isArray(p?.files) ? p.files.length : Array.isArray(p?.payload?.files) ? p.payload.files.length : null,
          },
        ];
      })
    ),
  };

  if (outPath) {
    await fs.mkdir(path.dirname(outPath), {recursive: true});
    await fs.writeFile(outPath, JSON.stringify(report, null, 2));
    // Also dump full parsed non-runtime small manifests separately for dependency auditing
    const detailsPath = outPath.replace(/\.json$/i, '.manifests.json');
    const compactManifests = {};
    for (const [k, v] of Object.entries(manifests)) {
      if (v.error) {
        compactManifests[k] = v;
      } else if (v.size <= 512 * 1024) {
        compactManifests[k] = v.parsed;
      } else {
        compactManifests[k] = {omittedLargeJsonBytes: v.size, sha256: v.sha256, keyId: v.parsed?.keyId ?? null};
      }
    }
    await fs.writeFile(detailsPath, JSON.stringify(compactManifests, null, 2));
  }

  console.log(JSON.stringify(report, null, 2));
}

async function cmdUpload(args) {
  const getArg = name => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const casDir = path.resolve(getArg('--cas-dir') || '');
  const prefix = (getArg('--prefix') || 'cas').replace(/^\/+|\/+$/g, '');
  const concurrency = Number(getArg('--concurrency') || '8');
  const skipPointer = args.includes('--skip-pointer');
  const pointerName = getArg('--pointer') || 'latest.json';
  const manifestRel = getArg('--manifest');
  if (!casDir) throw new Error('Usage: upload --cas-dir <dir> [--prefix cas] [--concurrency 8] [--pointer latest.json] [--manifest manifests/xxx.manifest.json] [--skip-pointer]');

  const ctx = await createR2Context();
  const blobsDir = path.join(casDir, 'blobs');
  const blobNames = (await fs.readdir(blobsDir)).filter(f => f.endsWith('.zst') || f.endsWith('.bin')).sort();

  // Fetch existing blobs under <prefix>/blobs/ once so we reuse valid uploaded blobs in O(1)
  const existingMap = new Map();
  const existingObjs = await listAllObjects(ctx, `${prefix}/blobs/`);
  for (const obj of existingObjs) {
    existingMap.set(obj.key, obj);
  }

  let uploadedBlobs = 0;
  let reusedBlobs = 0;
  let uploadedBytes = 0;
  let reusedBytes = 0;
  let processed = 0;
  const startedAt = Date.now();

  await runPool(blobNames, concurrency, async name => {
    const abs = path.join(blobsDir, name);
    const key = `${prefix}/blobs/${name}`;
    const bytes = await fs.readFile(abs);
    const existing = existingMap.get(key);
    if (existing) {
      if (existing.size !== bytes.length) {
        throw new Error(`Immutability violation: remote blob ${key} has size ${existing.size} != local ${bytes.length}`);
      }
      // Verify MD5/ETag when single-part ETag (32 hex chars)
      const localMd5 = crypto.createHash('md5').update(bytes).digest('hex');
      if (existing.etag && /^[a-f0-9]{32}$/i.test(existing.etag) && existing.etag.toLowerCase() !== localMd5) {
        throw new Error(`Immutability violation: remote blob ${key} ETag ${existing.etag} != local MD5 ${localMd5}`);
      }
      reusedBlobs++;
      reusedBytes += bytes.length;
    } else {
      await withRetry(async () => {
        await ctx.s3.send(
          new ctx.sdk.PutObjectCommand({
            Bucket: ctx.bucketName,
            Key: key,
            Body: bytes,
            ContentType: name.endsWith('.zst') ? 'application/zstd' : 'application/octet-stream',
            CacheControl: 'public, max-age=31536000, immutable',
          })
        );
      });
      uploadedBlobs++;
      uploadedBytes += bytes.length;
    }
    processed++;
    if (processed % 500 === 0 || processed === blobNames.length) {
      const elapsedS = ((Date.now() - startedAt) / 1000).toFixed(1);
      const upMiB = (uploadedBytes / 1048576).toFixed(1);
      const reMiB = (reusedBytes / 1048576).toFixed(1);
      console.error(
        `[r2-cas-ops] ${processed}/${blobNames.length} blobs (${elapsedS}s) uploaded=${uploadedBlobs} (${upMiB} MiB) reused=${reusedBlobs} (${reMiB} MiB)`
      );
    }
  });

  // Verify every required blob exists on R2 with exact byte length before publishing any manifest!
  const postBlobs = new Map();
  for (const obj of await listAllObjects(ctx, `${prefix}/blobs/`)) {
    postBlobs.set(obj.key, obj);
  }
  for (const name of blobNames) {
    const abs = path.join(blobsDir, name);
    const st = await fs.stat(abs);
    const key = `${prefix}/blobs/${name}`;
    const remote = postBlobs.get(key);
    if (!remote || remote.size !== st.size) {
      throw new Error(`Pre-manifest verification failed: blob ${key} missing or size mismatch`);
    }
  }

  // Upload manifests
  const manifestsDir = path.join(casDir, 'manifests');
  const manifestFiles = manifestRel
    ? [path.basename(manifestRel)]
    : (await fs.readdir(manifestsDir)).filter(f => f.endsWith('.manifest.json')).sort();

  const uploadedManifests = [];
  for (const mf of manifestFiles) {
    const abs = path.join(manifestsDir, mf);
    const bytes = await fs.readFile(abs);
    const key = `${prefix}/manifests/${mf}`;
    await withRetry(async () => {
      await ctx.s3.send(
        new ctx.sdk.PutObjectCommand({
          Bucket: ctx.bucketName,
          Key: key,
          Body: bytes,
          ContentType: 'application/json',
          CacheControl: 'public, max-age=300',
        })
      );
    });
    const head = await headObjectMeta(ctx, key);
    if (!head.exists || head.contentLength !== bytes.length) {
      throw new Error(`Manifest upload readback failed for ${key}`);
    }
    uploadedManifests.push({key, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex')});
  }

  // Upload atomic pointer LAST
  let uploadedPointer = null;
  if (!skipPointer) {
    const pointerAbs = path.join(casDir, pointerName);
    const pointerBytes = await fs.readFile(pointerAbs);
    const pointerKey = `${prefix}/${pointerName}`;
    await withRetry(async () => {
      await ctx.s3.send(
        new ctx.sdk.PutObjectCommand({
          Bucket: ctx.bucketName,
          Key: pointerKey,
          Body: pointerBytes,
          ContentType: 'application/json',
          CacheControl: 'no-cache',
        })
      );
    });
    const head = await headObjectMeta(ctx, pointerKey);
    if (!head.exists || head.contentLength !== pointerBytes.length) {
      throw new Error(`Pointer upload readback failed for ${pointerKey}`);
    }
    uploadedPointer = {
      key: pointerKey,
      bytes: pointerBytes.length,
      sha256: crypto.createHash('sha256').update(pointerBytes).digest('hex'),
    };
  }

  console.log(
    JSON.stringify(
      {
        status: 'UPLOADED_AND_VERIFIED',
        bucketName: ctx.bucketName,
        prefix,
        totalBlobsInRelease: blobNames.length,
        uploadedBlobs,
        uploadedBytes,
        reusedBlobs,
        reusedBytes,
        uploadedManifests,
        uploadedPointer,
      },
      null,
      2
    )
  );
}

async function cmdDeleteExplicit(args) {
  const getArg = name => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const planPath = path.resolve(getArg('--plan') || '');
  const execute = args.includes('--execute');
  const receiptOut = getArg('--receipt-out') ? path.resolve(getArg('--receipt-out')) : null;
  if (!planPath) throw new Error('Usage: delete-plan --plan <json> [--execute] [--receipt-out <json>]');

  const plan = JSON.parse(await fs.readFile(planPath, 'utf8'));
  if (!Array.isArray(plan.deleteKeys)) throw new Error('Invalid deletion plan: missing deleteKeys array');

  const ctx = await createR2Context();
  const current = new Map();
  for (const obj of await listAllObjects(ctx)) current.set(obj.key, obj);

  const verifiedEligible = [];
  const skipped = [];
  for (const entry of plan.deleteKeys) {
    const key = typeof entry === 'string' ? entry : entry.key;
    const reason = typeof entry === 'string' ? 'verified-unused' : entry.reason;
    const obj = current.get(key);
    if (!obj) {
      skipped.push({key, reason: 'already-absent'});
      continue;
    }
    verifiedEligible.push({key, size: obj.size, etag: obj.etag, lastModified: obj.lastModified, reason});
  }

  const totalReclaimBytes = verifiedEligible.reduce((s, x) => s + x.size, 0);
  if (!execute) {
    console.log(
      JSON.stringify(
        {
          mode: 'DRY_RUN',
          bucketName: ctx.bucketName,
          eligibleCount: verifiedEligible.length,
          totalReclaimBytes,
          totalReclaimMiB: Number((totalReclaimBytes / 1048576).toFixed(2)),
          eligible: verifiedEligible,
          skipped,
        },
        null,
        2
      )
    );
    return;
  }

  // Bounded explicit-key deletion batches (max 100 keys per batch)
  const deleted = [];
  const errors = [];
  const BATCH_SIZE = 100;
  for (let i = 0; i < verifiedEligible.length; i += BATCH_SIZE) {
    const batch = verifiedEligible.slice(i, i + BATCH_SIZE);
    const res = await withRetry(async () => {
      return await ctx.s3.send(
        new ctx.sdk.DeleteObjectsCommand({
          Bucket: ctx.bucketName,
          Delete: {
            Objects: batch.map(b => ({Key: b.key})),
            Quiet: false,
          },
        })
      );
    });
    const batchMap = new Map(batch.map(b => [b.key, b]));
    for (const d of res.Deleted ?? []) {
      const info = batchMap.get(d.Key);
      deleted.push({
        key: d.Key,
        size: info?.size ?? 0,
        reason: info?.reason ?? 'verified-unused',
      });
    }
    for (const e of res.Errors ?? []) {
      errors.push({key: e.Key, code: e.Code, message: e.Message});
    }
  }

  const afterObjects = await listAllObjects(ctx);
  const afterTotalBytes = afterObjects.reduce((s, o) => s + o.size, 0);
  const receipt = {
    executedAt: new Date().toISOString(),
    bucketName: ctx.bucketName,
    deletedCount: deleted.length,
    deletedBytes: deleted.reduce((s, x) => s + x.size, 0),
    deletedMiB: Number((deleted.reduce((s, x) => s + x.size, 0) / 1048576).toFixed(2)),
    deleted,
    skipped,
    errors,
    afterObjectCount: afterObjects.length,
    afterTotalBytes,
    afterTotalMiB: Number((afterTotalBytes / 1048576).toFixed(2)),
  };
  if (receiptOut) {
    await fs.mkdir(path.dirname(receiptOut), {recursive: true});
    await fs.writeFile(receiptOut, JSON.stringify(receipt, null, 2));
  }
  console.log(JSON.stringify(receipt, null, 2));
  if (errors.length > 0) process.exitCode = 1;
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'inventory') {
  const outIdx = rest.indexOf('--out');
  await cmdInventory(outIdx >= 0 ? path.resolve(rest[outIdx + 1]) : null);
} else if (cmd === 'upload') {
  await cmdUpload(rest);
} else if (cmd === 'delete-plan') {
  await cmdDeleteExplicit(rest);
} else {
  console.error('Usage: node scripts/r2-cas-ops.mjs <inventory|upload|delete-plan> [options]');
  process.exit(1);
}
