import crypto from 'node:crypto';
import { lt, valid as validSemver } from 'semver';
import { canonicalJson, METADATA_POLICY_BOUNDS } from './metadata-lifecycle.mjs';

export const FRESHNESS_SIGNING_DOMAIN = 'frostveil-freshness-v1\n';
const SHA256_RE = /^[a-f0-9]{64}$/;
const KEY_ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const RELEASE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const verifiedFreshnessBrand = new WeakSet();

function assertCanonicalSemver(v, fieldName) {
  if (typeof v !== 'string' || v.length > 100 || validSemver(v) !== v) {
    throw new Error(`Invalid canonical semver for ${fieldName}: "${String(v)}"`);
  }
}

/**
 * Phase B Design Contract (M0):
 * Separates long-lived immutable content manifests (Runtime 365d, Pack 90d, CAS 90d)
 * from a compact, short-lived (<= 14d) Ed25519-signed Freshness & Revocation envelope.
 *
 * Installed v0.2.0 clients remain completely untouched and continue using <= 7d Phase A
 * endpoints; future v0.2.x clients can opt into this envelope to enforce rapid revocation
 * without forcing 7-day re-signing of large immutable runtime inventories.
 */
export function validateFreshnessPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid freshness payload');
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(`Unsupported freshness schemaVersion: ${String(raw.schemaVersion)}`);
  }
  if (!Number.isSafeInteger(raw.sequence) || raw.sequence < 1) {
    throw new Error('Invalid freshness sequence');
  }
  const issuedMs = Date.parse(raw.issuedAt);
  const expiresMs = Date.parse(raw.expiresAt);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs) {
    throw new Error('Invalid freshness timestamps');
  }
  const maxLifetimeMs = METADATA_POLICY_BOUNDS.freshnessMaxDays * 86_400_000;
  if (expiresMs - issuedMs > maxLifetimeMs) {
    throw new Error(
      `Freshness envelope lifetime exceeds ${METADATA_POLICY_BOUNDS.freshnessMaxDays} days`,
    );
  }
  assertCanonicalSemver(raw.minimumSupportedLauncherVersion, 'minimumSupportedLauncherVersion');
  const validateIdList = (arr, re, name) => {
    const resolvedArr = arr === undefined ? [] : arr;
    if (!Array.isArray(resolvedArr) || resolvedArr.length > 4096 || resolvedArr.some((x) => typeof x !== 'string' || !re.test(x))) {
      throw new Error(`Invalid freshness ${name}`);
    }
    return [...new Set(resolvedArr)];
  };
  const revokedKeyIds = validateIdList(raw.revokedKeyIds, KEY_ID_RE, 'revokedKeyIds');
  const revokedReleaseIds = validateIdList(raw.revokedReleaseIds, RELEASE_ID_RE, 'revokedReleaseIds');
  const revokedRuntimeSha256 = validateIdList(raw.revokedRuntimeSha256, SHA256_RE, 'revokedRuntimeSha256');

  if (!raw.activeReleases || typeof raw.activeReleases !== 'object' || Array.isArray(raw.activeReleases)) {
    throw new Error('Invalid freshness activeReleases');
  }
  const ar = raw.activeReleases;
  const allowedActiveKeys = new Set(['runtimeSha256', 'casReleaseId', 'casSequence', 'packVersion', 'launcherVersion']);
  for (const k of Object.keys(ar)) {
    if (!allowedActiveKeys.has(k)) {
      throw new Error(`Unknown activeReleases field: "${k}"`);
    }
  }
  if (ar.runtimeSha256 !== undefined && (typeof ar.runtimeSha256 !== 'string' || !SHA256_RE.test(ar.runtimeSha256))) {
    throw new Error('Invalid activeReleases.runtimeSha256');
  }
  if (ar.casReleaseId !== undefined && (typeof ar.casReleaseId !== 'string' || !RELEASE_ID_RE.test(ar.casReleaseId))) {
    throw new Error('Invalid activeReleases.casReleaseId');
  }
  if (ar.casSequence !== undefined && (!Number.isSafeInteger(ar.casSequence) || ar.casSequence < 1)) {
    throw new Error('Invalid activeReleases.casSequence');
  }
  if (ar.packVersion !== undefined) {
    assertCanonicalSemver(ar.packVersion, 'activeReleases.packVersion');
  }
  if (ar.launcherVersion !== undefined) {
    assertCanonicalSemver(ar.launcherVersion, 'activeReleases.launcherVersion');
  }

  return {
    schemaVersion: 1,
    sequence: raw.sequence,
    issuedAt: raw.issuedAt,
    expiresAt: raw.expiresAt,
    minimumSupportedLauncherVersion: raw.minimumSupportedLauncherVersion,
    revokedKeyIds,
    revokedReleaseIds,
    revokedRuntimeSha256,
    activeReleases: {
      ...(ar.runtimeSha256 !== undefined ? { runtimeSha256: ar.runtimeSha256 } : {}),
      ...(ar.casReleaseId !== undefined ? { casReleaseId: ar.casReleaseId } : {}),
      ...(ar.casSequence !== undefined ? { casSequence: ar.casSequence } : {}),
      ...(ar.packVersion !== undefined ? { packVersion: ar.packVersion } : {}),
      ...(ar.launcherVersion !== undefined ? { launcherVersion: ar.launcherVersion } : {}),
    },
  };
}

export function signFreshnessEnvelope(payload, keyId, privateKey) {
  if (typeof keyId !== 'string' || !KEY_ID_RE.test(keyId)) {
    throw new Error(`Invalid freshness signing keyId: ${String(keyId)}`);
  }
  const validated = validateFreshnessPayload(payload);
  const keyObj = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error('Ed25519 private key required');
  }
  const signedBytes = Buffer.concat([
    Buffer.from(FRESHNESS_SIGNING_DOMAIN, 'utf8'),
    Buffer.from(canonicalJson(validated), 'utf8'),
  ]);
  return {
    schemaVersion: 1,
    keyId,
    algorithm: 'ed25519',
    payload: validated,
    signatureBase64: crypto.sign(null, signedBytes, keyObj).toString('base64'),
  };
}

export function verifyFreshnessEnvelope(
  envelope,
  { trustKeys, nowMs = Date.now(), maxClockSkewMs = 5 * 60_000, minSequence = 0 } = {},
) {
  if (!envelope || typeof envelope !== 'object' || envelope.schemaVersion !== 1 || envelope.algorithm !== 'ed25519') {
    throw new Error('Invalid freshness envelope');
  }
  if (typeof envelope.keyId !== 'string' || !KEY_ID_RE.test(envelope.keyId)) {
    throw new Error('Invalid freshness keyId');
  }
  const pin = trustKeys && Object.hasOwn(trustKeys, envelope.keyId) ? trustKeys[envelope.keyId] : undefined;
  if (!pin || pin.revoked) {
    throw new Error(`Untrusted or revoked freshness signing key: ${envelope.keyId}`);
  }
  if (pin.expiresAt !== undefined && (!Number.isFinite(Date.parse(pin.expiresAt)) || Date.parse(pin.expiresAt) <= nowMs)) {
    throw new Error(`Expired freshness signing key: ${envelope.keyId}`);
  }
  const sig = Buffer.from(String(envelope.signatureBase64 ?? ''), 'base64');
  if (sig.length !== 64 || sig.toString('base64') !== envelope.signatureBase64) {
    throw new Error('Malformed freshness Ed25519 signature');
  }
  const pubKey = crypto.createPublicKey(pin.publicKeyPem ?? pin.publicKey);
  const signedBytes = Buffer.concat([
    Buffer.from(FRESHNESS_SIGNING_DOMAIN, 'utf8'),
    Buffer.from(canonicalJson(envelope.payload), 'utf8'),
  ]);
  if (!crypto.verify(null, signedBytes, pubKey, sig)) {
    throw new Error('Freshness Ed25519 signature verification failed');
  }
  const payload = validateFreshnessPayload(envelope.payload);
  if (Date.parse(payload.issuedAt) > nowMs + maxClockSkewMs) {
    throw new Error('Freshness envelope issuedAt is in the future');
  }
  if (Date.parse(payload.expiresAt) <= nowMs) {
    throw new Error(`Freshness envelope expired at ${payload.expiresAt}`);
  }
  if (payload.sequence < minSequence) {
    throw new Error(`Freshness rollback rejected: sequence ${payload.sequence} < ${minSequence}`);
  }
  if (payload.revokedKeyIds.includes(envelope.keyId)) {
    throw new Error(`Freshness signing key "${envelope.keyId}" is self-revoked`);
  }
  const frozen = Object.freeze({
    ...payload,
    revokedKeyIds: Object.freeze([...payload.revokedKeyIds]),
    revokedReleaseIds: Object.freeze([...payload.revokedReleaseIds]),
    revokedRuntimeSha256: Object.freeze([...payload.revokedRuntimeSha256]),
    activeReleases: Object.freeze({ ...payload.activeReleases }),
  });
  verifiedFreshnessBrand.add(frozen);
  return frozen;
}

/**
 * Evaluates a long-lived content artifact (CAS release, Runtime policy, or Pack) against
 * a cryptographically verified, non-expired short-lived freshness envelope.
 * Fails closed on unverified freshness object, freshness expiry, revocation, pin mismatch,
 * sequence rollback, or Launcher minimum version.
 */
export function evaluateContentAgainstFreshness(
  content,
  freshness,
  { currentLauncherVersion, nowMs = Date.now() } = {},
) {
  if (!freshness || !verifiedFreshnessBrand.has(freshness)) {
    throw new Error('Unverified freshness payload rejected (must pass verifyFreshnessEnvelope)');
  }
  if (Date.parse(freshness.expiresAt) <= nowMs) {
    throw new Error(`Cached freshness envelope expired at ${freshness.expiresAt}`);
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw new Error('Invalid content descriptor for freshness evaluation');
  }
  const hasIdentity =
    content.releaseId !== undefined ||
    content.runtimeSha256 !== undefined ||
    content.packVersion !== undefined ||
    content.launcherVersion !== undefined;
  if (!hasIdentity) {
    throw new Error('Content descriptor must identify at least one release/runtime/pack/launcher artifact');
  }

  if (currentLauncherVersion !== undefined) {
    assertCanonicalSemver(currentLauncherVersion, 'currentLauncherVersion');
    if (lt(currentLauncherVersion, freshness.minimumSupportedLauncherVersion)) {
      throw new Error(
        `Launcher version ${currentLauncherVersion} is below minimum supported ${freshness.minimumSupportedLauncherVersion}`,
      );
    }
  }
  if (content.keyId && freshness.revokedKeyIds.includes(content.keyId)) {
    throw new Error(`Content signing key "${content.keyId}" has been revoked`);
  }
  if (content.releaseId && freshness.revokedReleaseIds.includes(content.releaseId)) {
    throw new Error(`Content release "${content.releaseId}" has been revoked`);
  }
  if (content.runtimeSha256 && freshness.revokedRuntimeSha256.includes(content.runtimeSha256)) {
    throw new Error(`Runtime policy "${content.runtimeSha256}" has been revoked`);
  }

  // Enforce exact activeReleases pins when declared
  if (
    content.runtimeSha256 !== undefined &&
    freshness.activeReleases.runtimeSha256 !== undefined &&
    content.runtimeSha256 !== freshness.activeReleases.runtimeSha256
  ) {
    throw new Error(
      `Runtime policy hash "${content.runtimeSha256}" does not match active pinned runtime "${freshness.activeReleases.runtimeSha256}"`,
    );
  }
  if (content.releaseId !== undefined) {
    if (
      freshness.activeReleases.casReleaseId !== undefined &&
      content.releaseId !== freshness.activeReleases.casReleaseId
    ) {
      throw new Error(
        `CAS release "${content.releaseId}" does not match active pinned release "${freshness.activeReleases.casReleaseId}"`,
      );
    }
    if (freshness.activeReleases.casSequence !== undefined) {
      if (typeof content.casSequence !== 'number' || !Number.isSafeInteger(content.casSequence)) {
        throw new Error('CAS evaluation requires integer casSequence when activeReleases.casSequence is pinned');
      }
      if (content.casSequence < freshness.activeReleases.casSequence) {
        throw new Error(
          `Stale CAS sequence ${content.casSequence} rejected (active minimum ${freshness.activeReleases.casSequence})`,
        );
      }
    }
  }
  if (
    content.packVersion !== undefined &&
    freshness.activeReleases.packVersion !== undefined &&
    lt(content.packVersion, freshness.activeReleases.packVersion)
  ) {
    throw new Error(
      `Stale pack version ${content.packVersion} rejected (active minimum ${freshness.activeReleases.packVersion})`,
    );
  }

  return { allowed: true };
}
