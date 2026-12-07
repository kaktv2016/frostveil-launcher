#!/usr/bin/env node
/**
 * Frostveil Per-File CAS Publisher CLI (W05 / FL-018)
 *
 * Deterministic inventory, rights-clearance guard, deduplicated zstd blob generation,
 * Ed25519 canonical JSON manifest signing, pre-pointer blob verification, and atomic `latest.json`.
 */
import { createHash, createPrivateKey, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

const CAS_SIGNING_DOMAIN = 'frostveil-cas-manifest-v1\n';
const RESTRICTED_BASENAMES = new Set([
  'skyrimse.exe',
  'skyrimselauncher.exe',
  'skyrimvr.exe',
  'tesv.exe',
  'creationkit.exe',
  'bink2w64.dll',
  'binkw64.dll',
  'steam_api64.dll',
  'steam_api.dll',
  'd3dx9_42.dll',
  'amd_ags_x64.dll',
  'gfsdk_godrayslib.x64.dll',
  'gfsdk_shadowlib.x64.dll',
  'skyrim.esm',
  'update.esm',
  'dawnguard.esm',
  'hearthfires.esm',
  'dragonborn.esm',
  '_resourcepack.esl',
  '_resourcepack.bsa',
  'skyrim.ccc',
  'skyrimreservedaddonindexes.txt',
  'skyrim_default.ini',
  'installscript.vdf',
]);
const RESTRICTED_ROOT_FILES = new Set(['high.ini', 'low.ini', 'medium.ini', 'ultra.ini']);

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function assertSafeRelativePath(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 512 ||
    /[\\:<>"|?*\x00-\x1f]/.test(value) ||
    path.posix.isAbsolute(value)
  ) {
    throw new Error(`Unsafe relative path: ${String(value)}`);
  }
  const parts = value.split('/');
  if (
    parts.some(
      (p) =>
        !p ||
        p === '.' ||
        p === '..' ||
        /[. ]$/.test(p) ||
        /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p),
    )
  ) {
    throw new Error(`Unsafe path segment: ${value}`);
  }
  const lower = value.toLowerCase();
  const basename = parts[parts.length - 1].toLowerCase();
  if (
    RESTRICTED_BASENAMES.has(basename) ||
    (parts.length === 1 && RESTRICTED_ROOT_FILES.has(basename)) ||
    /^skyrim\s*-\s*.+\.bsa$/i.test(basename) ||
    (parts.length === 2 &&
      parts[0].toLowerCase() === 'data' &&
      /^cc[a-z0-9_-]+(?:\s*-\s*[a-z0-9 _-]+)?\.(?:esm|esp|esl|bsa)$/i.test(basename))
  ) {
    throw new Error(
      `Rights-clearance refusal: restricted Steam/Bethesda core file "${value}" cannot be distributed via CAS`,
    );
  }
  return { rel: value, lower };
}

function canonicalJson(value) {
  const sort = (v) => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new Error('Non-finite number in canonical JSON');
      return v;
    }
    if (Array.isArray(v)) return v.map(sort);
    if (typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) {
        if (v[k] !== undefined) out[k] = sort(v[k]);
      }
      return out;
    }
    throw new Error(`Unsupported value in canonical JSON: ${typeof v}`);
  };
  return JSON.stringify(sort(value));
}

async function durableWrite(filePath, bytes) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temp = path.join(path.dirname(filePath), `.cas-cli-${randomUUID()}.tmp`);
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(temp, filePath);
  } catch (err) {
    await fs.unlink(temp).catch(() => {});
    throw err;
  }
}

async function walkSource(sourceDir) {
  const root = path.resolve(sourceDir);
  const rootStat = await fs.lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Source must be a real directory: ${root}`);
  }
  const files = [];
  const seenLower = new Map();

  async function visit(dirAbs, relPrefix) {
    const entries = await fs.readdir(dirAbs, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const childAbs = path.join(dirAbs, entry.name);
      const st = await fs.lstat(childAbs);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink rejected during CAS publish: ${childAbs}`);
      }
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (st.isDirectory()) {
        const lower = rel.toLowerCase();
        const prev = seenLower.get(lower);
        if (prev && prev !== rel) {
          throw new Error(`Case-insensitive collision: "${prev}" vs "${rel}"`);
        }
        seenLower.set(lower, rel);
        await visit(childAbs, rel);
        continue;
      }
      if (!st.isFile()) {
        throw new Error(`Non-regular file rejected: ${rel}`);
      }
      const checked = assertSafeRelativePath(rel);
      const prev = seenLower.get(checked.lower);
      if (prev) {
        throw new Error(`Case-insensitive path collision: "${prev}" vs "${checked.rel}"`);
      }
      seenLower.set(checked.lower, checked.rel);
      const bytes = await fs.readFile(childAbs);
      files.push({
        relativePath: checked.rel,
        absolutePath: childAbs,
        size: bytes.length,
        sha256: sha256(bytes),
      });
    }
  }

  await visit(root, '');
  files.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
  return files;
}

async function walkAllowlist(sourceDir, allowlistPath, excludePaths) {
  const root = path.resolve(sourceDir);
  const rootStat = await fs.lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Source must be a real directory: ${root}`);
  }
  const rawJson = JSON.parse(await fs.readFile(path.resolve(allowlistPath), 'utf8'));
  const decoded =
    typeof rawJson.payloadBase64 === 'string'
      ? JSON.parse(Buffer.from(rawJson.payloadBase64, 'base64').toString('utf8'))
      : rawJson.payload ?? rawJson;
  const entries = Array.isArray(decoded.managedFiles)
    ? decoded.managedFiles
    : Array.isArray(decoded.files)
      ? decoded.files
      : null;
  if (!entries) {
    throw new Error(`Allowlist file has no managedFiles or files array: ${allowlistPath}`);
  }

  const excludedLower = new Set(excludePaths.map((p) => p.replace(/\\/g, '/').toLowerCase()));
  const files = [];
  const seenLower = new Map();

  for (const entry of entries) {
    const relRaw = String(entry.path || '').replace(/\\/g, '/');
    if (!relRaw) continue;
    if (excludedLower.has(relRaw.toLowerCase())) {
      continue;
    }
    const checked = assertSafeRelativePath(relRaw);
    const prev = seenLower.get(checked.lower);
    if (prev) {
      throw new Error(`Case-insensitive path collision: "${prev}" vs "${checked.rel}"`);
    }
    seenLower.set(checked.lower, checked.rel);
    const segments = checked.rel.split('/');
    let cur = root;
    for (let i = 0; i < segments.length - 1; i++) {
      cur = path.join(cur, segments[i]);
      const dirStat = await fs.lstat(cur);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new Error(`Allowlist ancestor is symlink or non-directory: ${checked.rel}`);
      }
    }
    const childAbs = path.join(root, ...segments);
    const st = await fs.lstat(childAbs);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Allowlist entry missing or not a regular file: ${checked.rel}`);
    }
    const bytes = await fs.readFile(childAbs);
    const digest = sha256(bytes);
    if (typeof entry.sha256 === 'string' && entry.sha256.toLowerCase() !== digest) {
      throw new Error(
        `Allowlist SHA-256 mismatch for "${checked.rel}": expected ${entry.sha256}, got ${digest}`,
      );
    }
    files.push({
      relativePath: checked.rel,
      absolutePath: childAbs,
      size: bytes.length,
      sha256: digest,
    });
  }

  files.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
  return files;
}

function parseArgs(argv) {
  const opts = {
    channel: 'stable',
    minLauncherVersion: '0.1.0',
    expiresInDays: 30,
    encoding: 'zstd',
    pointerName: 'latest.json',
    removed: [],
    exclude: [],
    dryRun: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--source') {
      opts.source = argv[++i];
    } else if (arg === '--out') {
      opts.out = argv[++i];
    } else if (arg === '--release-id') {
      opts.releaseId = argv[++i];
    } else if (arg === '--version') {
      opts.version = argv[++i];
    } else if (arg === '--channel') {
      opts.channel = argv[++i];
    } else if (arg === '--sequence') {
      opts.sequence = Number(argv[++i]);
    } else if (arg === '--key-id') {
      opts.keyId = argv[++i];
    } else if (arg === '--private-key') {
      opts.privateKeyPath = argv[++i];
    } else if (arg === '--min-launcher-version') {
      opts.minLauncherVersion = argv[++i];
    } else if (arg === '--expires-in-days') {
      opts.expiresInDays = Number(argv[++i]);
    } else if (arg === '--encoding') {
      opts.encoding = argv[++i];
    } else if (arg === '--pointer-name') {
      opts.pointerName = argv[++i];
    } else if (arg === '--runtime-allowlist') {
      opts.runtimeAllowlist = argv[++i];
    } else if (arg === '--exclude') {
      opts.exclude.push(argv[++i]);
    } else if (arg === '--removed') {
      opts.removed.push(argv[++i]);
    } else if (arg === '--activate-after') {
      opts.activateAfter = argv[++i];
    } else if (arg === '--eligible') {
      opts.eligible = argv[++i] === 'true';
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.source || !opts.out || !opts.releaseId || !opts.version || !Number.isSafeInteger(opts.sequence) || opts.sequence < 1) {
    throw new Error(
      'Usage: node scripts/cas-publish.mjs --source <dir> --out <dir> --release-id <id> --version <semver> --sequence <int> [--key-id <id> --private-key <pem>] [--dry-run]',
    );
  }
  if (!['stable', 'beta', 'predownload'].includes(opts.channel)) {
    throw new Error(`Invalid channel: ${opts.channel}`);
  }
  if (!['zstd', 'identity'].includes(opts.encoding)) {
    throw new Error(`Invalid encoding: ${opts.encoding}`);
  }

  const files = opts.runtimeAllowlist
    ? await walkAllowlist(opts.source, opts.runtimeAllowlist, opts.exclude)
    : await walkSource(opts.source);
  const activeLower = new Set(files.map((f) => f.relativePath.toLowerCase()));
  const removedPaths = [];
  for (const r of opts.removed) {
    const checked = assertSafeRelativePath(r);
    if (activeLower.has(checked.lower)) {
      throw new Error(`removed path collides with active file: ${checked.rel}`);
    }
    removedPaths.push(checked.rel);
  }
  removedPaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const outDir = path.resolve(opts.out);
  const blobMetaByHash = new Map();
  let blobsWritten = 0;
  let blobsReused = 0;
  let identityFallbackCount = 0;
  const manifestFiles = [];

  for (const item of files) {
    let meta = blobMetaByHash.get(item.sha256);
    if (!meta) {
      let reused = false;

      if (!opts.dryRun) {
        const candidates = opts.encoding === 'zstd' ? ['zstd', 'identity'] : ['identity'];
        for (const enc of candidates) {
          const ext = enc === 'zstd' ? 'zst' : 'bin';
          const blobRel = `blobs/${item.sha256}.${ext}`;
          const blobAbs = path.join(outDir, ...blobRel.split('/'));
          try {
            const existing = await fs.readFile(blobAbs);
            if (enc === 'zstd' && item.size > Math.max(16384, existing.length * 90)) {
              continue;
            }
            const decomp = enc === 'zstd' ? zstdDecompressSync(existing) : existing;
            if (decomp.length === item.size && sha256(decomp) === item.sha256) {
              meta = {
                encoding: enc,
                transportSha256: sha256(existing),
                transportSize: existing.length,
                blobPath: blobRel,
              };
              blobsReused += 1;
              reused = true;
              break;
            }
          } catch {
            /* try next candidate or write fresh */
          }
        }
      }

      if (!reused) {
        const raw = await fs.readFile(item.absolutePath);
        let enc = opts.encoding;
        let transport = enc === 'zstd' ? zstdCompressSync(raw) : raw;
        // Preserve CAS_MAX_EXPANSION_RATIO (100) by falling back to identity when ratio > 90
        if (enc === 'zstd' && raw.length > Math.max(16384, transport.length * 90)) {
          enc = 'identity';
          transport = raw;
          identityFallbackCount += 1;
        }
        const ext = enc === 'zstd' ? 'zst' : 'bin';
        const blobRel = `blobs/${item.sha256}.${ext}`;
        const blobAbs = path.join(outDir, ...blobRel.split('/'));
        meta = {
          encoding: enc,
          transportSha256: sha256(transport),
          transportSize: transport.length,
          blobPath: blobRel,
        };
        if (!opts.dryRun) {
          await durableWrite(blobAbs, transport);
          blobsWritten += 1;
        }
      }
      blobMetaByHash.set(item.sha256, meta);
    }

    manifestFiles.push({
      path: item.relativePath,
      sha256: item.sha256,
      size: item.size,
      encoding: meta.encoding,
      transportSha256: meta.transportSha256,
      transportSize: meta.transportSize,
      ownership: 'frostveil-managed',
      deletePolicy: 'owned-only',
      blobPath: meta.blobPath,
    });
  }

  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.parse(createdAt) + opts.expiresInDays * 86_400_000).toISOString();
  const payload = {
    schemaVersion: 1,
    releaseId: opts.releaseId,
    version: opts.version,
    channel: opts.channel,
    sequence: opts.sequence,
    createdAt,
    expiresAt,
    minimumLauncherVersion: opts.minLauncherVersion,
    ...(opts.activateAfter ? { activateAfter: opts.activateAfter } : {}),
    ...(opts.eligible !== undefined ? { eligible: opts.eligible } : {}),
    files: manifestFiles,
    removedPaths,
  };

  if (opts.dryRun) {
    const report = {
      dryRun: true,
      releaseId: payload.releaseId,
      version: payload.version,
      totalFiles: files.length,
      uniqueBlobs: blobMetaByHash.size,
      deduplicatedFiles: files.length - blobMetaByHash.size,
    };
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (!opts.keyId || !opts.privateKeyPath) {
    throw new Error('--key-id and --private-key are required when not in --dry-run mode');
  }
  const pem = await fs.readFile(opts.privateKeyPath, 'utf8');
  const keyObj = createPrivateKey(pem);
  const sigInput = Buffer.concat([
    Buffer.from(CAS_SIGNING_DOMAIN, 'utf8'),
    Buffer.from(canonicalJson(payload), 'utf8'),
  ]);
  const signatureBase64 = sign(null, sigInput, keyObj).toString('base64');
  const envelope = {
    schemaVersion: 1,
    keyId: opts.keyId,
    algorithm: 'ed25519',
    payload,
    signatureBase64,
  };

  const manifestRel = `manifests/${opts.releaseId}.manifest.json`;
  const manifestAbs = path.join(outDir, ...manifestRel.split('/'));
  await durableWrite(manifestAbs, Buffer.from(JSON.stringify(envelope, null, 2), 'utf8'));

  // Verify EVERY unique blob on disk before writing latest.json
  const verified = new Set();
  for (const f of manifestFiles) {
    if (verified.has(f.sha256)) continue;
    const blobAbs = path.join(outDir, ...f.blobPath.split('/'));
    const raw = await fs.readFile(blobAbs);
    if (raw.length !== f.transportSize || sha256(raw) !== f.transportSha256) {
      throw new Error(`Verification failed for blob ${f.blobPath}`);
    }
    const decomp = f.encoding === 'zstd' ? zstdDecompressSync(raw) : raw;
    if (decomp.length !== f.size || sha256(decomp) !== f.sha256) {
      throw new Error(`Decompressed verification failed for blob ${f.blobPath}`);
    }
    verified.add(f.sha256);
  }

  const pointer = {
    schemaVersion: 1,
    channel: payload.channel,
    releaseId: payload.releaseId,
    version: payload.version,
    sequence: payload.sequence,
    manifestPath: manifestRel,
    manifestSha256: sha256(Buffer.from(canonicalJson(payload), 'utf8')),
    publishedAt: new Date().toISOString(),
  };
  const safePointer = assertSafeRelativePath(opts.pointerName);
  if (safePointer.rel.includes('/')) {
    throw new Error(`--pointer-name must be a root-level filename: ${opts.pointerName}`);
  }
  await durableWrite(path.join(outDir, safePointer.rel), Buffer.from(JSON.stringify(pointer, null, 2), 'utf8'));

  const summary = {
    dryRun: false,
    releaseId: payload.releaseId,
    version: payload.version,
    sequence: payload.sequence,
    totalFiles: files.length,
    uniqueBlobs: blobMetaByHash.size,
    blobsWritten,
    blobsReused,
    identityFallbackCount,
    verifiedBlobs: verified.size,
    manifestPath: manifestRel,
    pointerPath: opts.pointerName,
  };
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
