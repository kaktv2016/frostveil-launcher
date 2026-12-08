import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const CAS_SIGNING_DOMAIN = 'frostveil-cas-manifest-v1\n';
export const CAS_POINTER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.json$/;
export const CAS_MANIFEST_REL_PATH_RE = /^manifests\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.manifest\.json$/;

/**
 * Hard compatibility & lifecycle bounds verified against installed Launcher v0.2.0:
 * - Runtime Policy (`src/main/runtime/policy.ts:29`) enforces <= 7 days.
 * - Server Pack (`src/main/modpack/schema.ts:56`) enforces <= 7 days.
 * - CAS Manifest (`src/main/cas/manifest.ts:198`) supports up to 90d (stable) / 30d (predownload).
 * - Launcher Update Manifest (`src/main/update-integrity.ts:131`) supports up to 90d.
 */
export const METADATA_POLICY_BOUNDS = Object.freeze({
  runtimeV1MaxDays: 7,
  packV1MaxDays: 7,
  casStableMaxDays: 90,
  casPredownloadMaxDays: 30,
  launcherUpdateMaxDays: 90,
  freshnessMaxDays: 14,
  defaultRuntimePackWarnHours: 96,
  defaultCasWarnHours: 336,
});

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function canonicalJson(value) {
  const sort = (v) => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new Error('Canonical JSON cannot serialize non-finite numbers');
      return v;
    }
    if (Array.isArray(v)) {
      return v.map((item) => {
        if (item === undefined) throw new Error('Canonical JSON cannot serialize undefined array elements');
        return sort(item);
      });
    }
    if (typeof v === 'object') {
      const out = {};
      for (const key of Object.keys(v).sort()) {
        if (v[key] !== undefined) out[key] = sort(v[key]);
      }
      return out;
    }
    throw new Error(`Canonical JSON unsupported type: ${typeof v}`);
  };
  return JSON.stringify(sort(value));
}

export function formatExpiryStatus(iso, { nowMs = Date.now(), warnHours = 48 } = {}) {
  const expMs = Date.parse(iso);
  if (!Number.isFinite(expMs)) {
    return { expiresAt: String(iso), hoursRemaining: null, daysRemaining: null, status: 'INVALID_EXPIRY' };
  }
  const hours = (expMs - nowMs) / 3_600_000;
  const days = hours / 24;
  return {
    expiresAt: iso,
    hoursRemaining: Number(hours.toFixed(1)),
    daysRemaining: Number(days.toFixed(2)),
    status: hours <= 0 ? 'EXPIRED' : hours <= warnHours ? 'EXPIRING_SOON' : 'OK',
  };
}

export function validateCasPointerName(name) {
  if (typeof name !== 'string' || !CAS_POINTER_NAME_RE.test(name) || name.includes('..')) {
    throw new Error(`Invalid CAS pointer filename: "${String(name)}"`);
  }
  return name;
}

export function resolveSafeCasManifestUrl(baseUrl, manifestPath) {
  if (typeof manifestPath !== 'string' || !CAS_MANIFEST_REL_PATH_RE.test(manifestPath) || manifestPath.includes('..')) {
    throw new Error(`Invalid CAS manifestPath: "${String(manifestPath)}"`);
  }
  const base = new URL(baseUrl);
  const resolved = new URL(manifestPath, base);
  const expectedPrefix = base.pathname.endsWith('/') ? `${base.pathname}manifests/` : `${base.pathname}/manifests/`;
  if (resolved.origin !== base.origin || !resolved.pathname.startsWith(expectedPrefix)) {
    throw new Error(`CAS manifest URL escaped expected origin/prefix: "${resolved.toString()}"`);
  }
  return resolved.toString();
}

export function validateRevocationPolicy(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid revocation policy: expected JSON object');
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(`Unsupported revocation policy schemaVersion: ${String(raw.schemaVersion)}`);
  }
  const strArray = (val, name) => {
    const resolvedVal = val === undefined ? [] : val;
    if (
      !Array.isArray(resolvedVal) ||
      resolvedVal.length > 4096 ||
      resolvedVal.some((x) => typeof x !== 'string' || !x || x !== x.trim() || x.length > 256)
    ) {
      throw new Error(`Invalid revocation policy field: ${name}`);
    }
    return Object.freeze([...new Set(resolvedVal)]);
  };
  const hexHashArray = (val, name) => {
    const resolvedVal = val === undefined ? [] : val;
    if (
      !Array.isArray(resolvedVal) ||
      resolvedVal.length > 4096 ||
      resolvedVal.some((x) => typeof x !== 'string' || !/^[a-f0-9]{64}$/.test(x))
    ) {
      throw new Error(`Invalid revocation policy hash field: ${name}`);
    }
    return Object.freeze([...new Set(resolvedVal)]);
  };
  const intArray = (val, name) => {
    const resolvedVal = val === undefined ? [] : val;
    if (
      !Array.isArray(resolvedVal) ||
      resolvedVal.length > 4096 ||
      resolvedVal.some((x) => !Number.isSafeInteger(x) || x < 1)
    ) {
      throw new Error(`Invalid revocation policy sequence field: ${name}`);
    }
    return Object.freeze([...new Set(resolvedVal)]);
  };
  return Object.freeze({
    schemaVersion: 1,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    revokedKeyIds: strArray(raw.revokedKeyIds, 'revokedKeyIds'),
    revokedReleaseIds: strArray(raw.revokedReleaseIds, 'revokedReleaseIds'),
    revokedPackVersions: strArray(raw.revokedPackVersions, 'revokedPackVersions'),
    revokedContentFingerprints: hexHashArray(raw.revokedContentFingerprints, 'revokedContentFingerprints'),
    revokedManifestHashes: hexHashArray(raw.revokedManifestHashes, 'revokedManifestHashes'),
    revokedSequences: intArray(raw.revokedSequences, 'revokedSequences'),
  });
}

export async function loadRevocationPolicy(filePath, extra = {}) {
  let base = {
    schemaVersion: 1,
    updatedAt: '',
    revokedKeyIds: [],
    revokedReleaseIds: [],
    revokedPackVersions: [],
    revokedContentFingerprints: [],
    revokedManifestHashes: [],
    revokedSequences: [],
  };
  if (filePath) {
    const st = await fs.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Unsafe revocation policy path: ${filePath}`);
    }
    base = JSON.parse(await fs.readFile(filePath, 'utf8'));
  }
  const parsed = validateRevocationPolicy(base);
  return validateRevocationPolicy({
    schemaVersion: 1,
    updatedAt: parsed.updatedAt,
    revokedKeyIds: [...parsed.revokedKeyIds, ...(extra.revokedKeyIds ?? [])],
    revokedReleaseIds: [...parsed.revokedReleaseIds, ...(extra.revokedReleaseIds ?? [])],
    revokedPackVersions: [...parsed.revokedPackVersions, ...(extra.revokedPackVersions ?? [])],
    revokedContentFingerprints: [...parsed.revokedContentFingerprints, ...(extra.revokedContentFingerprints ?? [])],
    revokedManifestHashes: [...parsed.revokedManifestHashes, ...(extra.revokedManifestHashes ?? [])],
    revokedSequences: [...parsed.revokedSequences, ...(extra.revokedSequences ?? [])],
  });
}

export function assertAuthorizedForRenewal({
  keyId,
  releaseId,
  packVersion,
  version,
  sequence,
  contentFingerprint,
  manifestHash,
  revocations,
  trustKeys,
  nowMs = Date.now(),
}) {
  if (typeof keyId !== 'string' || !keyId || keyId !== keyId.trim()) {
    throw new Error('Renewal refused: invalid or untrimmed signing keyId');
  }
  if (revocations?.revokedKeyIds?.includes(keyId)) {
    throw new Error(`Renewal refused: signing key "${keyId}" is revoked in revocation policy`);
  }
  if (trustKeys) {
    const pin = Object.hasOwn(trustKeys, keyId) ? trustKeys[keyId] : undefined;
    if (!pin) {
      throw new Error(`Renewal refused: untrusted signing key "${keyId}"`);
    }
    if (pin.revoked) {
      throw new Error(`Renewal refused: pinned signing key "${keyId}" is marked revoked`);
    }
    if (pin.expiresAt !== undefined) {
      const exp = Date.parse(pin.expiresAt);
      if (!Number.isFinite(exp) || exp <= nowMs) {
        throw new Error(`Renewal refused: signing key "${keyId}" expired at ${pin.expiresAt}`);
      }
    }
  }
  if (releaseId && revocations?.revokedReleaseIds?.includes(releaseId)) {
    throw new Error(`Renewal refused: release "${releaseId}" is revoked and cannot be extended`);
  }
  const effectiveVersion = packVersion ?? version;
  if (effectiveVersion && revocations?.revokedPackVersions?.includes(effectiveVersion)) {
    throw new Error(`Renewal refused: version "${effectiveVersion}" is revoked and cannot be extended`);
  }
  if (sequence !== undefined && revocations?.revokedSequences?.includes(sequence)) {
    throw new Error(`Renewal refused: sequence ${String(sequence)} is revoked and cannot be extended`);
  }
  if (contentFingerprint && revocations?.revokedContentFingerprints?.includes(contentFingerprint)) {
    throw new Error(
      `Renewal refused: content fingerprint "${contentFingerprint}" is revoked (revocation bypass via releaseId/version/sequence rename blocked)`,
    );
  }
  if (manifestHash && revocations?.revokedManifestHashes?.includes(manifestHash)) {
    throw new Error(`Renewal refused: manifest hash "${manifestHash}" is revoked and cannot be extended`);
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Acquires an exclusive atomic renewal lockfile to prevent concurrent renewal races.
 * - Refuses symlinked lock targets.
 * - Uses unique owner token verified before release().
 * - Stale-lock recovery claims the stale file via atomic rename before unlink so two
 *   contenders can never delete each other's freshly created live lock.
 */
export async function acquireRenewalLock(
  lockPath,
  { mode = 'renew', staleAfterMs = 15 * 60_000, nowMs = Date.now(), pidCheck = isProcessAlive } = {},
) {
  const resolved = path.resolve(lockPath);
  const parentDir = path.dirname(resolved);
  await fs.mkdir(parentDir, { recursive: true });
  const parentStat = await fs.lstat(parentDir);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`Unsafe renewal lock parent directory: ${parentDir}`);
  }

  const ownerToken = crypto.randomUUID();
  const payload = JSON.stringify({
    token: ownerToken,
    pid: process.pid,
    host: os.hostname(),
    mode,
    acquiredAt: new Date(nowMs).toISOString(),
    acquiredAtMs: nowMs,
  });

  const tryCreate = async () => {
    const handle = await fs.open(resolved, 'wx', 0o600);
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  };

  try {
    await tryCreate();
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    const st = await fs.lstat(resolved);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Unsafe renewal lockfile (symlink or non-file): ${resolved}`);
    }
    let existing = null;
    try {
      const rawText = await fs.readFile(resolved, 'utf8');
      existing = JSON.parse(rawText);
    } catch {
      throw new Error(`Concurrent or unreadable renewal lock present at ${resolved}`);
    }
    const ageMs = typeof existing?.acquiredAtMs === 'number' ? nowMs - existing.acquiredAtMs : 0;
    const alive = typeof existing?.pid === 'number' ? pidCheck(existing.pid) : true;
    if (alive || ageMs < staleAfterMs) {
      throw new Error(
        `Concurrent metadata renewal already in progress (pid=${String(existing?.pid ?? 'unknown')}, mode=${String(existing?.mode ?? 'unknown')}, lock=${resolved})`,
      );
    }

    // Atomically claim the stale lock via unique sibling rename so another contender's fresh lock cannot be unlinked.
    const staleClaim = `${resolved}.stale-${crypto.randomUUID()}`;
    try {
      await fs.rename(resolved, staleClaim);
    } catch (renameErr) {
      throw new Error(`Concurrent stale-lock recovery race at ${resolved}: ${renameErr?.message ?? String(renameErr)}`);
    }
    try {
      const claimed = JSON.parse(await fs.readFile(staleClaim, 'utf8'));
      const stillStale =
        (typeof claimed?.pid === 'number' ? !pidCheck(claimed.pid) : false) &&
        typeof claimed?.acquiredAtMs === 'number' &&
        nowMs - claimed.acquiredAtMs >= staleAfterMs;
      if (!stillStale) {
        // Restore only if destination is still vacant; never overwrite a live lock.
        await fs.rename(staleClaim, resolved).catch(() => {});
        throw new Error(`Concurrent metadata renewal detected during stale recovery at ${resolved}`);
      }
      await fs.unlink(staleClaim).catch(() => {});
    } catch (claimErr) {
      await fs.unlink(staleClaim).catch(() => {});
      throw claimErr;
    }

    await tryCreate();
  }

  let released = false;
  return {
    lockPath: resolved,
    ownerToken,
    async release() {
      if (released) return;
      released = true;
      try {
        const st = await fs.lstat(resolved);
        if (st.isSymbolicLink() || !st.isFile()) return;
        const current = JSON.parse(await fs.readFile(resolved, 'utf8'));
        if (current?.token === ownerToken) {
          await fs.unlink(resolved);
        }
      } catch {
        // Already removed or unreadable; never unlink an unowned lock.
      }
    },
  };
}

export async function durableWriteJson(filePath, bytes) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  await fs.mkdir(dir, { recursive: true });
  const temp = path.join(dir, `.fv-meta-${crypto.randomUUID()}.tmp`);
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(temp, resolved);
  } catch (err) {
    await fs.unlink(temp).catch(() => {});
    throw err;
  }
}

export function bumpPatchSemver(ver) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(ver ?? ''));
  if (!match) {
    throw new Error(`Cannot bump non-standard semver version: "${String(ver)}"`);
  }
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

export function nextCasReleaseId(oldReleaseId, nextVersion, nextSequence) {
  const base = String(oldReleaseId ?? '')
    .replace(/-\d+\.\d+\.\d+(?:-r\d+)?$/, '')
    .replace(/-r\d+$/, '')
    .trim();
  const prefix = base || 'frostveil-modpack';
  return `${prefix}-${nextVersion}-r${nextSequence}`;
}

export function runtimeContentFingerprint(body) {
  return sha256Hex(
    Buffer.from(
      canonicalJson({
        schemaVersion: body.schemaVersion,
        kind: body.kind,
        runtime: body.runtime,
        appId: body.appId,
        language: body.language,
        depots: body.depots,
        files: body.files,
        creations: body.creations,
        managedFiles: body.managedFiles,
        pluginOrder: body.pluginOrder,
        configuration: body.configuration,
        helper: body.helper,
        acquisition: body.acquisition,
      }),
      'utf8',
    ),
  );
}

export function packContentFingerprint(manifest, server) {
  const files = Array.isArray(manifest?.files)
    ? [...manifest.files]
        .map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 }))
        .sort((a, b) => a.path.localeCompare(b.path))
    : [];
  return sha256Hex(
    Buffer.from(
      canonicalJson({
        files,
        plugins: server?.plugins ?? [],
        archives: server?.archives ?? [],
        runtime: server?.runtime ?? '',
        skseVersion: server?.skseVersion ?? '',
      }),
      'utf8',
    ),
  );
}

/**
 * Cryptographically verifies an existing Runtime Policy envelope's structure, canonical base64,
 * and Ed25519 signature against `trustKeys` WITHOUT trusting unsigned bytes.
 * Permits lapsed `expiresAt` only for recovery when explicitly invoked by renewal/check helpers.
 */
export function verifyRuntimeEnvelopeSignature(rawEnv, trustKeys, { nowMs = Date.now() } = {}) {
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) {
    throw new Error('Invalid runtime envelope: expected object');
  }
  if (Object.keys(rawEnv).sort().join(',') !== 'keyId,payloadBase64,signatureBase64') {
    throw new Error('Invalid runtime envelope fields');
  }
  if (
    typeof rawEnv.keyId !== 'string' ||
    typeof rawEnv.payloadBase64 !== 'string' ||
    typeof rawEnv.signatureBase64 !== 'string' ||
    rawEnv.payloadBase64.length === 0 ||
    rawEnv.payloadBase64.length > 4 * 1024 * 1024
  ) {
    throw new Error('Invalid runtime envelope encoding');
  }
  const pin = trustKeys && Object.hasOwn(trustKeys, rawEnv.keyId) ? trustKeys[rawEnv.keyId] : undefined;
  if (!pin) {
    throw new Error(`Untrusted runtime signing key: "${rawEnv.keyId}"`);
  }
  if (pin.revoked) {
    throw new Error(`Revoked runtime signing key: "${rawEnv.keyId}"`);
  }
  if (pin.expiresAt !== undefined) {
    const keyExp = Date.parse(pin.expiresAt);
    if (!Number.isFinite(keyExp) || keyExp <= nowMs) {
      throw new Error(`Expired runtime signing key: "${rawEnv.keyId}"`);
    }
  }
  const bytes = Buffer.from(rawEnv.payloadBase64, 'base64');
  const sig = Buffer.from(rawEnv.signatureBase64, 'base64');
  if (bytes.toString('base64') !== rawEnv.payloadBase64 || sig.toString('base64') !== rawEnv.signatureBase64 || sig.length !== 64) {
    throw new Error('Malformed runtime envelope base64 or signature length');
  }
  const pubKey = crypto.createPublicKey(pin.publicKey ?? pin.publicKeyPem);
  if (pubKey.asymmetricKeyType !== 'ed25519' || !crypto.verify(null, bytes, pubKey, sig)) {
    throw new Error('Source runtime Ed25519 signature verification failed (tampered or wrong key)');
  }
  return JSON.parse(bytes.toString('utf8'));
}

/**
 * Renews a Runtime Policy envelope while enforcing:
 * 1. Installed v0.2.0 <= 7d hard compatibility cap.
 * 2. Source Ed25519 signature verification against `trustKeys` (prevents signing-oracle tamper).
 * 3. Revocation policy & signing key expiry boundary (`nextExpiresMs <= keyExpMs`).
 * 4. Byte-identical content fingerprint preservation and full production validator verification.
 */
export function buildRenewedRuntimeEnvelope(
  oldEnv,
  { privateKey, renewDays = 7, nowMs = Date.now(), revocations, trustKeys, validateRuntime },
) {
  if (!Number.isInteger(renewDays) || renewDays < 1 || renewDays > METADATA_POLICY_BOUNDS.runtimeV1MaxDays) {
    throw new Error(
      `Runtime v1 renewal days (${String(renewDays)}) exceeds installed v0.2.0 hard limit (1..${METADATA_POLICY_BOUNDS.runtimeV1MaxDays} days)`,
    );
  }
  assertAuthorizedForRenewal({ keyId: oldEnv?.keyId, revocations, trustKeys, nowMs });

  // Cryptographically verify source envelope signature BEFORE trusting or re-signing any payload.
  const oldBody = verifyRuntimeEnvelopeSignature(oldEnv, trustKeys, { nowMs });

  const keyObj = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error('Ed25519 private key required for runtime renewal');
  }
  const pinnedKey = trustKeys?.[oldEnv.keyId];
  if (pinnedKey) {
    const derivedPem = crypto.createPublicKey(keyObj).export({ type: 'spki', format: 'pem' }).toString().trim();
    const expectedPem = String(pinnedKey.publicKey ?? pinnedKey.publicKeyPem ?? '').trim();
    if (derivedPem !== expectedPem) {
      throw new Error(`Signing private key does not match pinned public key for "${oldEnv.keyId}"`);
    }
  }

  const beforeFingerprint = runtimeContentFingerprint(oldBody);
  const sourceManifestHash = sha256Hex(Buffer.from(oldEnv.payloadBase64, 'base64'));
  assertAuthorizedForRenewal({
    keyId: oldEnv.keyId,
    contentFingerprint: beforeFingerprint,
    manifestHash: sourceManifestHash,
    revocations,
    trustKeys,
    nowMs,
  });
  const nextBody = structuredClone(oldBody);
  const prevCreated = Date.parse(oldBody.createdAt);
  const nextCreated = Math.max(nowMs, Number.isFinite(prevCreated) ? prevCreated + 1000 : nowMs);
  const nextExpiresMs = nextCreated + renewDays * 86_400_000;

  if (pinnedKey?.expiresAt) {
    const keyExpMs = Date.parse(pinnedKey.expiresAt);
    if (Number.isFinite(keyExpMs) && nextExpiresMs > keyExpMs) {
      throw new Error(
        `Renewed runtime expiresAt (${new Date(nextExpiresMs).toISOString()}) exceeds signing key expiry (${pinnedKey.expiresAt})`,
      );
    }
  }

  nextBody.createdAt = new Date(nextCreated).toISOString();
  nextBody.expiresAt = new Date(nextExpiresMs).toISOString();

  const afterFingerprint = runtimeContentFingerprint(nextBody);
  assert.equal(afterFingerprint, beforeFingerprint, 'Runtime renewal unexpectedly altered content fingerprint');

  const payloadBytes = Buffer.from(JSON.stringify(nextBody), 'utf8');
  const signature = crypto.sign(null, payloadBytes, keyObj);
  const nextEnv = {
    keyId: oldEnv.keyId,
    payloadBase64: payloadBytes.toString('base64'),
    signatureBase64: signature.toString('base64'),
  };

  const verified = validateRuntime ? validateRuntime(nextEnv) : nextBody;
  const outBytes = Buffer.from(JSON.stringify(nextEnv, null, 2) + '\n', 'utf8');
  return {
    envelope: nextEnv,
    bytes: outBytes,
    sha256: sha256Hex(outBytes),
    contentFingerprint: afterFingerprint,
    createdAt: verified.createdAt,
    expiresAt: verified.expiresAt,
  };
}

export function casContentFingerprint(payload) {
  const files = Array.isArray(payload?.files)
    ? [...payload.files]
        .map((f) => ({
          path: f.path,
          sha256: f.sha256,
          size: f.size,
          encoding: f.encoding,
          transportSha256: f.transportSha256,
          transportSize: f.transportSize,
          ownership: f.ownership,
          deletePolicy: f.deletePolicy,
          blobPath: f.blobPath,
        }))
        .sort((a, b) => a.path.localeCompare(b.path))
    : [];
  const removedPaths = Array.isArray(payload?.removedPaths) ? [...payload.removedPaths].sort() : [];
  return sha256Hex(
    Buffer.from(
      canonicalJson({
        files,
        removedPaths,
        minimumLauncherVersion: payload?.minimumLauncherVersion ?? '',
      }),
      'utf8',
    ),
  );
}

/**
 * Renews a signed Per-File CAS Manifest metadata expiry WITHOUT touching or re-uploading
 * any CAS blobs. Increments sequence and bumps patch semver + releaseId to preserve strict
 * anti-rollback and prevent same-version/same-sequence ledger conflicts.
 */
export function buildRenewedCasManifest(
  oldEnvelope,
  { privateKey, renewDays, nowMs = Date.now(), revocations, trustKeys, validateCas },
) {
  if (!oldEnvelope || typeof oldEnvelope !== 'object' || !oldEnvelope.payload) {
    throw new Error('Invalid existing CAS manifest envelope');
  }
  const oldPayload = oldEnvelope.payload;
  const channel = oldPayload.channel;
  const maxDays =
    channel === 'predownload'
      ? METADATA_POLICY_BOUNDS.casPredownloadMaxDays
      : METADATA_POLICY_BOUNDS.casStableMaxDays;
  const effectiveDays = renewDays ?? maxDays;
  if (!Number.isInteger(effectiveDays) || effectiveDays < 1 || effectiveDays > maxDays) {
    throw new Error(
      `CAS renewal days (${String(effectiveDays)}) out of policy range for channel "${String(channel)}" (1..${maxDays} days)`,
    );
  }

  const beforeFingerprint = casContentFingerprint(oldPayload);
  const sourceManifestHash = sha256Hex(Buffer.from(canonicalJson(oldPayload), 'utf8'));
  assertAuthorizedForRenewal({
    keyId: oldEnvelope.keyId,
    releaseId: oldPayload.releaseId,
    version: oldPayload.version,
    sequence: oldPayload.sequence,
    contentFingerprint: beforeFingerprint,
    manifestHash: sourceManifestHash,
    revocations,
    trustKeys,
    nowMs,
  });

  if (validateCas) {
    // Source manifest must still be cryptographically authentic (ignoring only expiry if already lapsed).
    const sourceVerifyNow = Math.min(nowMs, Date.parse(oldPayload.expiresAt) - 1000);
    validateCas(oldEnvelope, { nowMs: sourceVerifyNow });
  }

  const nextSequence = oldPayload.sequence + 1;
  const nextVersion = bumpPatchSemver(oldPayload.version);
  const nextReleaseId = nextCasReleaseId(oldPayload.releaseId, nextVersion, nextSequence);

  assertAuthorizedForRenewal({
    keyId: oldEnvelope.keyId,
    releaseId: nextReleaseId,
    version: nextVersion,
    sequence: nextSequence,
    contentFingerprint: beforeFingerprint,
    revocations,
    trustKeys,
    nowMs,
  });

  const prevCreated = Date.parse(oldPayload.createdAt);
  const nextCreatedMs = Math.max(nowMs, Number.isFinite(prevCreated) ? prevCreated + 1000 : nowMs);
  const nextExpiresMs = nextCreatedMs + effectiveDays * 86_400_000;

  const keyEntry = trustKeys?.[oldEnvelope.keyId];
  if (keyEntry?.expiresAt) {
    const keyExpMs = Date.parse(keyEntry.expiresAt);
    if (Number.isFinite(keyExpMs) && nextExpiresMs > keyExpMs) {
      throw new Error(
        `Renewed CAS expiresAt (${new Date(nextExpiresMs).toISOString()}) exceeds signing key expiry (${keyEntry.expiresAt})`,
      );
    }
  }

  const nextPayload = {
    ...structuredClone(oldPayload),
    releaseId: nextReleaseId,
    version: nextVersion,
    sequence: nextSequence,
    createdAt: new Date(nextCreatedMs).toISOString(),
    expiresAt: new Date(nextExpiresMs).toISOString(),
  };

  const afterFingerprint = casContentFingerprint(nextPayload);
  assert.equal(afterFingerprint, beforeFingerprint, 'CAS metadata renewal unexpectedly altered file/blob inventory');

  const keyObj = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error('Ed25519 private key required for CAS renewal');
  }
  const signedInput = Buffer.concat([
    Buffer.from(CAS_SIGNING_DOMAIN, 'utf8'),
    Buffer.from(canonicalJson(nextPayload), 'utf8'),
  ]);
  const signature = crypto.sign(null, signedInput, keyObj);

  const nextEnvelope = {
    schemaVersion: 1,
    keyId: oldEnvelope.keyId,
    algorithm: 'ed25519',
    payload: nextPayload,
    signatureBase64: signature.toString('base64'),
  };

  const verified = validateCas ? validateCas(nextEnvelope, { nowMs: nextCreatedMs }) : null;
  const manifestBytes = Buffer.from(JSON.stringify(nextEnvelope, null, 2) + '\n', 'utf8');
  const manifestFileSha256 = sha256Hex(manifestBytes);
  const manifestPayloadSha256 =
    verified?.manifestSha256 ?? sha256Hex(Buffer.from(canonicalJson(nextPayload), 'utf8'));

  const manifestRelPath = `manifests/${nextReleaseId}.manifest.json`;
  const pointer = {
    schemaVersion: 1,
    channel,
    releaseId: nextReleaseId,
    version: nextVersion,
    sequence: nextSequence,
    manifestPath: manifestRelPath,
    manifestSha256: manifestPayloadSha256,
    updatedAt: nextPayload.createdAt,
  };
  const pointerBytes = Buffer.from(JSON.stringify(pointer, null, 2) + '\n', 'utf8');

  return {
    previousReleaseId: oldPayload.releaseId,
    previousSequence: oldPayload.sequence,
    releaseId: nextReleaseId,
    version: nextVersion,
    sequence: nextSequence,
    channel,
    createdAt: nextPayload.createdAt,
    expiresAt: nextPayload.expiresAt,
    contentFingerprint: afterFingerprint,
    fileCount: nextPayload.files.length,
    blobsReuploaded: 0,
    envelope: nextEnvelope,
    manifestRelPath,
    manifestBytes,
    manifestFileSha256,
    manifestPayloadSha256,
    pointer,
    pointerBytes,
    pointerSha256: sha256Hex(pointerBytes),
  };
}

export function verifyPublishedReadback({ expectedSha256, actualBytes, parseAndValidate, label = 'artifact' }) {
  const actualSha = sha256Hex(actualBytes);
  if (actualSha !== expectedSha256) {
    throw new Error(`Readback SHA-256 mismatch for ${label}: expected ${expectedSha256}, got ${actualSha}`);
  }
  const parsed = JSON.parse(actualBytes.toString('utf8'));
  const validated = parseAndValidate ? parseAndValidate(parsed) : parsed;
  return { sha256: actualSha, validated };
}

export const REMOTE_LOCK_KEY = 'ops/metadata-renewal.lock.json';

function isPreconditionError(err) {
  const code = String(err?.name ?? err?.Code ?? err?.code ?? '');
  const status = err?.$metadata?.httpStatusCode ?? err?.statusCode ?? err?.status;
  return (
    status === 412 ||
    status === 409 ||
    code === 'PreconditionFailed' ||
    code === 'ConditionalRequestConflict' ||
    code === 'EntityAlreadyExists'
  );
}

/**
 * Cross-runner distributed concurrency lease backed by R2/S3 conditional writes
 * (`IfNoneMatch: '*'` on initial claim, `IfMatch: existingETag` on stale-lease takeover).
 * Prevents Local Owner CLI and GitHub Actions runners from publishing simultaneously.
 */
export async function acquireRemoteRenewalLease({
  store,
  key = REMOTE_LOCK_KEY,
  runnerId = `${process.env.GITHUB_ACTIONS === 'true' ? 'github-actions' : 'local'}:${os.hostname()}:${process.pid}`,
  mode = 'renew',
  leaseTtlMs = 15 * 60_000,
  nowMs = Date.now(),
  nowFn = () => Date.now(),
}) {
  if (!store || typeof store.get !== 'function' || typeof store.put !== 'function' || typeof store.del !== 'function') {
    throw new Error('Remote renewal lease requires a valid object store adapter { get, put, del }');
  }
  const ownerToken = crypto.randomUUID();
  const makeRecord = () =>
    Buffer.from(
      JSON.stringify(
        {
          schemaVersion: 1,
          token: ownerToken,
          runnerId,
          mode,
          acquiredAt: new Date(nowMs).toISOString(),
          acquiredAtMs: nowMs,
          expiresAt: new Date(nowMs + leaseTtlMs).toISOString(),
          expiresAtMs: nowMs + leaseTtlMs,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

  const leaseBody = makeRecord();
  let acquiredEtag = null;

  try {
    const res = await store.put(key, leaseBody, {
      ifNoneMatch: '*',
      contentType: 'application/json',
      cacheControl: 'no-store',
    });
    acquiredEtag = res?.etag ?? null;
  } catch (err) {
    if (!isPreconditionError(err)) throw err;
    const existing = await store.get(key);
    if (!existing) {
      throw new Error(`Cross-runner lease race at ${key}: lock disappeared during contention; retry safely`);
    }
    let parsed = null;
    try {
      parsed = JSON.parse(existing.body.toString('utf8'));
    } catch {
      throw new Error(`Cross-runner lease at ${key} is unreadable/corrupt; manual inspection required`);
    }
    if (typeof parsed?.expiresAtMs !== 'number' || !Number.isFinite(parsed.expiresAtMs)) {
      throw new Error(`Cross-runner lease at ${key} has invalid expiresAtMs; refusing takeover`);
    }
    if (parsed.expiresAtMs > nowMs) {
      throw new Error(
        `Cross-runner metadata renewal lease already held by runner="${String(parsed.runnerId ?? 'unknown')}" mode="${String(parsed.mode ?? 'unknown')}" until ${String(parsed.expiresAt ?? 'unknown')}`,
      );
    }
    if (!existing.etag) {
      throw new Error(`Cross-runner stale lease at ${key} missing ETag for safe CAS takeover`);
    }
    // Atomic CAS takeover using IfMatch on the observed stale ETag so two contenders cannot both win.
    try {
      const takeover = await store.put(key, leaseBody, {
        ifMatch: existing.etag,
        contentType: 'application/json',
        cacheControl: 'no-store',
      });
      acquiredEtag = takeover?.etag ?? null;
    } catch (takeoverErr) {
      if (isPreconditionError(takeoverErr)) {
        throw new Error(`Cross-runner stale-lease takeover lost CAS race at ${key}; another runner acquired the lease`);
      }
      throw takeoverErr;
    }
  }

  let released = false;
  return {
    key,
    ownerToken,
    runnerId,
    etag: acquiredEtag,
    async assertHeld() {
      if (released) {
        throw new Error(`LEASE_LOST: remote renewal lease at ${key} was already released`);
      }
      const current = await store.get(key);
      if (!current) {
        throw new Error(`LEASE_LOST: remote renewal lease at ${key} no longer exists`);
      }
      let parsed;
      try {
        parsed = JSON.parse(current.body.toString('utf8'));
      } catch {
        throw new Error(`LEASE_LOST: remote renewal lease at ${key} is unreadable`);
      }
      if (parsed?.token !== ownerToken) {
        throw new Error(
          `LEASE_LOST: remote renewal lease at ${key} is now owned by runner="${String(parsed?.runnerId ?? 'unknown')}"`,
        );
      }
      if (typeof parsed?.expiresAtMs !== 'number' || parsed.expiresAtMs <= nowFn()) {
        throw new Error(`LEASE_LOST: remote renewal lease at ${key} expired at ${String(parsed?.expiresAt ?? 'unknown')}`);
      }
      return true;
    },
    async release() {
      if (released) return;
      released = true;
      try {
        const current = await store.get(key);
        if (!current) return;
        const parsed = JSON.parse(current.body.toString('utf8'));
        // Never delete a lease we no longer own or that has already expired (prevents TOCTOU deletion of a successor's takeover).
        if (
          parsed?.token === ownerToken &&
          typeof parsed?.expiresAtMs === 'number' &&
          parsed.expiresAtMs > nowFn()
        ) {
          await store.del(key, current.etag ? { ifMatch: current.etag } : undefined);
        }
      } catch {
        // Never delete a lease we cannot prove we still actively own.
      }
    },
  };
}

/**
 * Classifies all 5 Frostveil metadata classes cleanly, separating NOT_ACTIVE (healthy when
 * intentionally inactive, e.g. no active pre-download or pre-public-release launcher updater)
 * from FAILED (tampered, revoked, pointer mismatch, or 5xx/network error).
 */
export function summarizeFiveClassHealth(surfaces, { remoteOnly = false } = {}) {
  const normalize = (surface, { optional = false } = {}) => {
    if (!surface) return optional ? 'NOT_ACTIVE' : 'FAILED';
    const st = surface.status;
    if (st === 'NOT_ACTIVE') return 'NOT_ACTIVE';
    if (st === 'OK' || st === 'EXPIRING_SOON' || st === 'EXPIRED' || st === 'REVOKED') return st;
    return 'FAILED';
  };

  const r2RuntimeState = normalize(surfaces.r2Runtime);
  const localRuntimeState = remoteOnly ? r2RuntimeState : normalize(surfaces.localRuntime);
  let runtimeClassState = r2RuntimeState;
  if ([localRuntimeState, r2RuntimeState].includes('FAILED')) runtimeClassState = 'FAILED';
  else if ([localRuntimeState, r2RuntimeState].includes('REVOKED')) runtimeClassState = 'REVOKED';
  else if ([localRuntimeState, r2RuntimeState].includes('EXPIRED')) runtimeClassState = 'EXPIRED';
  else if ([localRuntimeState, r2RuntimeState].includes('EXPIRING_SOON')) runtimeClassState = 'EXPIRING_SOON';
  else if (!remoteOnly && surfaces.r2Runtime?.matchesLocal === false) runtimeClassState = 'EXPIRING_SOON';

  const classes = {
    runtimePolicy: runtimeClassState,
    serverPack: normalize(surfaces.distributionPack),
    casManifest: normalize(surfaces.r2CasManifest),
    predownloadManifest: normalize(surfaces.r2PredownloadManifest, { optional: true }),
    launcherUpdateMetadata: normalize(surfaces.launcherUpdate, { optional: true }),
  };

  const hardFailure = Object.values(classes).some((s) => s === 'FAILED' || s === 'REVOKED');
  const needsRenewal = {
    runtime:
      classes.runtimePolicy === 'EXPIRING_SOON' ||
      classes.runtimePolicy === 'EXPIRED' ||
      (!remoteOnly && surfaces.r2Runtime?.matchesLocal === false),
    pack: classes.serverPack === 'EXPIRING_SOON' || classes.serverPack === 'EXPIRED',
    cas: classes.casManifest === 'EXPIRING_SOON' || classes.casManifest === 'EXPIRED',
    predownload: classes.predownloadManifest === 'EXPIRING_SOON' || classes.predownloadManifest === 'EXPIRED',
    launcherUpdate:
      classes.launcherUpdateMetadata === 'EXPIRING_SOON' || classes.launcherUpdateMetadata === 'EXPIRED',
  };

  const exitCode = hardFailure
    ? 1
    : needsRenewal.runtime ||
        needsRenewal.pack ||
        needsRenewal.cas ||
        needsRenewal.predownload ||
        needsRenewal.launcherUpdate
      ? 2
      : 0;

  return { classes, needsRenewal, hardFailure, exitCode };
}

/**
 * Reconciles GitHub releases before Pack renewal publication:
 * - Cleans up orphaned DRAFT releases matching `nextTag` left behind by an interrupted prior run.
 * - Fails closed with `REMOTE_STATE_DRIFT` if a PUBLISHED release for `nextTag` already exists.
 */
export async function reconcilePackDraftReleases({ recentReleases, nextTag, deleteDraft }) {
  const cleanedDraftIds = [];
  for (const existing of recentReleases ?? []) {
    if (existing?.tag_name === nextTag) {
      if (existing.draft) {
        await deleteDraft(existing.id);
        cleanedDraftIds.push(existing.id);
      } else {
        throw new Error(`REMOTE_STATE_DRIFT: published GitHub release ${nextTag} already exists`);
      }
    }
  }
  return { cleanedDraftIds };
}

/**
 * Idempotent Runtime Policy renewal workflow with:
 * - Pre-publish remote state verification (ALREADY_FRESH skip / REMOTE_STATE_DRIFT abort)
 * - Dry-run zero-mutation guarantee
 * - R2 publish + HTTPS readback verification BEFORE atomic local write
 */
export async function executeRuntimeRenewalWorkflow({
  localBytes,
  fetchRemoteBytes,
  putRemoteObject,
  writeLocalBytes,
  assertLeaseHeld,
  privateKey,
  renewDays = 7,
  warnHours = METADATA_POLICY_BOUNDS.defaultRuntimePackWarnHours,
  force = false,
  dryRun = false,
  skipR2 = false,
  nowMs = Date.now(),
  revocations,
  trustKeys,
  validateRuntime,
}) {
  const oldLocalEnv = JSON.parse(localBytes.toString('utf8'));
  const oldLocalSha = sha256Hex(localBytes);

  // Inspect live remote state BEFORE signing/publishing to prevent double-publish or silent drift
  let sourceEnv = oldLocalEnv;
  let observedRemoteSha = null;
  if (!skipR2 && fetchRemoteBytes) {
    const remoteBytes = await fetchRemoteBytes();
    if (remoteBytes) {
      observedRemoteSha = sha256Hex(remoteBytes);
      const remoteEnv = JSON.parse(remoteBytes.toString('utf8'));
      const remoteBody = verifyRuntimeEnvelopeSignature(remoteEnv, trustKeys, { nowMs });
      const remoteExpiry = formatExpiryStatus(remoteBody.expiresAt, { nowMs, warnHours });
      if (!force && remoteExpiry.status === 'OK') {
        const localMatches = observedRemoteSha === oldLocalSha;
        // If remote was already renewed by another runner and local is behind, converge local cleanly on live run
        if (!dryRun && !localMatches && writeLocalBytes) {
          if (validateRuntime) validateRuntime(remoteEnv);
          await writeLocalBytes(remoteBytes);
        }
        return {
          status: 'ALREADY_FRESH',
          dryRun,
          skippedPublish: true,
          putRequests: { total: 0, keys: [] },
          localSyncedFromRemote: !dryRun && !localMatches && Boolean(writeLocalBytes),
          sha256: observedRemoteSha,
          expiresAt: remoteBody.expiresAt,
          hoursRemaining: remoteExpiry.hoursRemaining,
        };
      }
      sourceEnv = remoteEnv;
    }
  }

  const renewed = buildRenewedRuntimeEnvelope(sourceEnv, {
    privateKey,
    renewDays,
    nowMs,
    revocations,
    trustKeys,
    validateRuntime,
  });

  if (dryRun) {
    return {
      status: 'DRY_RUN_READY',
      dryRun: true,
      putRequests: { total: 0, keys: [] },
      createdAt: renewed.createdAt,
      expiresAt: renewed.expiresAt,
      sha256: renewed.sha256,
      inventoryHashBefore: renewed.contentFingerprint,
      inventoryHashAfter: renewed.contentFingerprint,
    };
  }

  const putKeys = [];
  if (!skipR2) {
    if (assertLeaseHeld) await assertLeaseHeld();
    // Re-check remote state right before publish to detect concurrent drift
    if (fetchRemoteBytes && observedRemoteSha !== null) {
      const latestBeforePut = await fetchRemoteBytes();
      const latestSha = latestBeforePut ? sha256Hex(latestBeforePut) : null;
      if (latestSha !== observedRemoteSha) {
        throw new Error(
          `REMOTE_STATE_DRIFT: remote runtime/steam-1170.json changed before publish (expected ${observedRemoteSha}, observed ${String(latestSha)})`,
        );
      }
    }
    if (assertLeaseHeld) await assertLeaseHeld();
    await putRemoteObject('runtime/steam-1170.json', renewed.bytes, {
      contentType: 'application/json',
      cacheControl: 'no-cache',
    });
    putKeys.push('runtime/steam-1170.json');

    const readbackBytes = await fetchRemoteBytes();
    assert.ok(readbackBytes, 'R2 runtime readback returned empty/404');
    verifyPublishedReadback({
      expectedSha256: renewed.sha256,
      actualBytes: readbackBytes,
      parseAndValidate: (parsed) => (validateRuntime ? validateRuntime(parsed) : parsed),
      label: 'R2 runtime/steam-1170.json',
    });
  }

  if (writeLocalBytes) {
    await writeLocalBytes(renewed.bytes);
  }

  return {
    status: 'RUNTIME_RENEWED_AND_VERIFIED',
    dryRun: false,
    putRequests: { total: putKeys.length, keys: putKeys },
    createdAt: renewed.createdAt,
    expiresAt: renewed.expiresAt,
    sha256: renewed.sha256,
    inventoryHashBefore: renewed.contentFingerprint,
    inventoryHashAfter: renewed.contentFingerprint,
  };
}

/**
 * Idempotent CAS Manifest expiry renewal workflow with:
 * - Pre-publish remote pointer & manifest verification (ALREADY_FRESH skip / REMOTE_STATE_DRIFT abort)
 * - Hard guard prohibiting ANY `cas/blobs/` PUT (zero blob re-uploads)
 * - Exact PUT request accounting (manifest PUT #1 -> readback -> conditional pointer PUT #2 -> readback)
 * - Explicit inventoryHashBefore === inventoryHashAfter proof
 */
export async function executeCasRenewalWorkflow({
  casPointerName = 'latest.json',
  fetchCurrentCas,
  putRemoteObject,
  fetchReadbackBytes,
  assertLeaseHeld,
  privateKey,
  renewDays,
  warnHours = METADATA_POLICY_BOUNDS.defaultCasWarnHours,
  force = false,
  dryRun = false,
  nowMs = Date.now(),
  revocations,
  trustKeys,
  revokedReleaseIds = [],
  validateCas,
}) {
  validateCasPointerName(casPointerName);
  const current = await fetchCurrentCas();
  assert.ok(current?.ok, `Failed to load current CAS manifest: ${JSON.stringify(current)}`);

  const rawExp = current.envelope?.payload?.expiresAt;
  const sourceVerifyNow = Math.min(nowMs, Date.parse(rawExp) - 1000);
  const verifiedSource = validateCas
    ? validateCas(current.envelope, {
        nowMs: sourceVerifyNow,
        expectedChannel: current.pointer.channel ?? 'stable',
      })
    : null;

  if (verifiedSource) {
    assert.equal(
      verifiedSource.manifestSha256,
      current.pointer.manifestSha256,
      'Current CAS pointer manifestSha256 disagrees with verified manifest payload',
    );
    assert.equal(
      verifiedSource.envelope.payload.releaseId,
      current.pointer.releaseId,
      'Current CAS pointer releaseId disagrees with manifest',
    );
    assert.equal(
      verifiedSource.envelope.payload.sequence,
      current.pointer.sequence,
      'Current CAS pointer sequence disagrees with manifest',
    );
  }

  const inventoryHashBefore = casContentFingerprint(current.envelope.payload);
  const currentExpiry = formatExpiryStatus(rawExp, { nowMs, warnHours });
  if (!force && currentExpiry.status === 'OK') {
    return {
      status: 'ALREADY_FRESH',
      dryRun,
      skippedPublish: true,
      releaseId: current.pointer.releaseId,
      sequence: current.pointer.sequence,
      expiresAt: rawExp,
      hoursRemaining: currentExpiry.hoursRemaining,
      inventoryHashBefore,
      inventoryHashAfter: inventoryHashBefore,
      blobsReuploaded: 0,
      putRequests: { total: 0, manifestPuts: 0, pointerPuts: 0, blobPuts: 0, keys: [] },
    };
  }

  const renewed = buildRenewedCasManifest(current.envelope, {
    privateKey,
    renewDays,
    nowMs,
    revocations: {
      ...(revocations ?? {}),
      revokedReleaseIds: [...(revocations?.revokedReleaseIds ?? []), ...revokedReleaseIds],
    },
    trustKeys,
    validateCas,
  });

  assert.equal(
    renewed.contentFingerprint,
    inventoryHashBefore,
    'CAS inventory hash drifted during metadata-only renewal',
  );

  if (dryRun) {
    return {
      status: 'DRY_RUN_READY',
      dryRun: true,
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
      inventoryHashBefore,
      inventoryHashAfter: renewed.contentFingerprint,
      manifestPayloadSha256: renewed.manifestPayloadSha256,
      putRequests: { total: 0, manifestPuts: 0, pointerPuts: 0, blobPuts: 0, keys: [] },
    };
  }

  // Re-verify live remote pointer BEFORE writing to catch concurrent publication drift
  const beforePutCheck = await fetchCurrentCas();
  if (
    !beforePutCheck?.ok ||
    beforePutCheck.pointer.releaseId !== current.pointer.releaseId ||
    beforePutCheck.pointer.sequence !== current.pointer.sequence ||
    beforePutCheck.pointer.manifestSha256 !== current.pointer.manifestSha256
  ) {
    throw new Error(
      `REMOTE_STATE_DRIFT: CAS pointer changed before publish (expected seq=${current.pointer.sequence} ${current.pointer.releaseId}, observed seq=${String(beforePutCheck?.pointer?.sequence)} ${String(beforePutCheck?.pointer?.releaseId)})`,
    );
  }

  const manifestKey = `cas/${renewed.manifestRelPath}`;
  const pointerKey = `cas/${casPointerName}`;
  const putKeys = [];
  const safePut = async (key, bytes, opts) => {
    if (key.startsWith('cas/blobs/') || key.includes('/blobs/')) {
      throw new Error(`POLICY_VIOLATION: CAS metadata renewal attempted forbidden blob upload: ${key}`);
    }
    if (assertLeaseHeld) await assertLeaseHeld();
    await putRemoteObject(key, bytes, opts);
    putKeys.push(key);
  };

  // Step 1: Upload immutable manifest ONLY (if this or readback fails, live pointer stays 100% untouched)
  await safePut(manifestKey, renewed.manifestBytes, {
    contentType: 'application/json',
    cacheControl: 'public, max-age=300',
  });

  // Step 2: Verify immutable manifest readback BEFORE promoting pointer
  const manReadbackBytes = await fetchReadbackBytes(manifestKey, renewed.manifestRelPath);
  verifyPublishedReadback({
    expectedSha256: renewed.manifestFileSha256,
    actualBytes: manReadbackBytes,
    parseAndValidate: (parsed) =>
      validateCas ? validateCas(parsed, { nowMs: Date.parse(renewed.createdAt), expectedChannel: renewed.channel }) : parsed,
    label: manifestKey,
  });

  // Step 3: Atomically promote pointer (using conditional IfMatch if pointer ETag was observed)
  await safePut(pointerKey, renewed.pointerBytes, {
    contentType: 'application/json',
    cacheControl: 'no-cache',
    ...(current.pointerEtag ? { ifMatch: current.pointerEtag } : {}),
  });

  // Step 4: Verify live pointer readback
  const ptrReadbackBytes = await fetchReadbackBytes(pointerKey, casPointerName);
  verifyPublishedReadback({
    expectedSha256: renewed.pointerSha256,
    actualBytes: ptrReadbackBytes,
    parseAndValidate: (p) => {
      assert.equal(p.releaseId, renewed.releaseId);
      assert.equal(p.sequence, renewed.sequence);
      assert.equal(p.manifestSha256, renewed.manifestPayloadSha256);
      return p;
    },
    label: pointerKey,
  });

  return {
    status: 'CAS_RENEWED_AND_VERIFIED',
    dryRun: false,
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
    inventoryHashBefore,
    inventoryHashAfter: renewed.contentFingerprint,
    manifestSha256: renewed.manifestPayloadSha256,
    putRequests: {
      total: putKeys.length,
      manifestPuts: 1,
      pointerPuts: 1,
      blobPuts: 0,
      keys: putKeys,
    },
  };
}
