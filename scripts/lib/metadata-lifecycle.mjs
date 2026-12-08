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
    status: hours <= 0 ? 'EXPIRED' : hours < warnHours ? 'EXPIRING_SOON' : 'OK',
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
  return Object.freeze({
    schemaVersion: 1,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    revokedKeyIds: strArray(raw.revokedKeyIds, 'revokedKeyIds'),
    revokedReleaseIds: strArray(raw.revokedReleaseIds, 'revokedReleaseIds'),
    revokedPackVersions: strArray(raw.revokedPackVersions, 'revokedPackVersions'),
  });
}

export async function loadRevocationPolicy(filePath, extra = {}) {
  let base = { schemaVersion: 1, updatedAt: '', revokedKeyIds: [], revokedReleaseIds: [], revokedPackVersions: [] };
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
  });
}

export function assertAuthorizedForRenewal({
  keyId,
  releaseId,
  packVersion,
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
  if (packVersion && revocations?.revokedPackVersions?.includes(packVersion)) {
    throw new Error(`Renewal refused: pack version "${packVersion}" is revoked and cannot be extended`);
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

function runtimeContentFingerprint(body) {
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

function casContentFingerprint(payload) {
  return sha256Hex(
    Buffer.from(
      canonicalJson({
        files: payload.files,
        removedPaths: payload.removedPaths,
        minimumLauncherVersion: payload.minimumLauncherVersion,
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

  assertAuthorizedForRenewal({
    keyId: oldEnvelope.keyId,
    releaseId: oldPayload.releaseId,
    revocations,
    trustKeys,
    nowMs,
  });

  if (validateCas) {
    // Source manifest must still be cryptographically authentic (ignoring only expiry if already lapsed).
    const sourceVerifyNow = Math.min(nowMs, Date.parse(oldPayload.expiresAt) - 1000);
    validateCas(oldEnvelope, { nowMs: sourceVerifyNow });
  }

  const beforeFingerprint = casContentFingerprint(oldPayload);
  const nextSequence = oldPayload.sequence + 1;
  const nextVersion = bumpPatchSemver(oldPayload.version);
  const nextReleaseId = nextCasReleaseId(oldPayload.releaseId, nextVersion, nextSequence);

  assertAuthorizedForRenewal({
    keyId: oldEnvelope.keyId,
    releaseId: nextReleaseId,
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
