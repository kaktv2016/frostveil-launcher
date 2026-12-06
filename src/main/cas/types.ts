export type CasEncoding = 'zstd' | 'identity';
export type CasOwnership = 'frostveil-managed';
export type CasDeletePolicy = 'owned-only' | 'retain';
export type CasChannel = 'stable' | 'beta' | 'predownload';

export const CAS_SCHEMA_VERSION = 1 as const;
export const CAS_SIGNING_DOMAIN = 'frostveil-cas-manifest-v1\n';
export const CAS_MAX_FILES = 50_000;
export const CAS_MAX_REMOVED_PATHS = 50_000;
export const CAS_MAX_FILE_SIZE = 2 * 1024 * 1024 * 1024; // 2 GiB uncompressed default
export const CAS_MAX_EXPANSION_RATIO = 100;
export const CAS_EXPANSION_FLOOR_BYTES = 16 * 1024; // Allow small highly-compressible files up to 16 KiB

export interface CasManifestFile {
  /** Canonical forward-slash relative path inside the target directory. */
  path: string;
  /** Lowercase 64-char hex SHA-256 of canonical UNCOMPRESSED bytes. */
  sha256: string;
  /** Exact uncompressed byte length. */
  size: number;
  /** Transport/storage encoding: 'zstd' (blobs/<sha256>.zst) or 'identity'. */
  encoding: CasEncoding;
  /** Lowercase 64-char hex SHA-256 of stored/transferred blob bytes. */
  transportSha256: string;
  /** Exact byte length of stored/transferred blob bytes. */
  transportSize: number;
  /** Explicit Frostveil management ownership tag. */
  ownership: CasOwnership;
  /** Deletion rule if later listed in removedPaths. */
  deletePolicy: CasDeletePolicy;
  /** Optional relative blob path inside CAS repository (defaults to blobs/<sha256>.zst or .bin). */
  blobPath?: string;
}

export interface CasManifestPayload {
  schemaVersion: 1;
  releaseId: string;
  version: string;
  channel: CasChannel;
  /** Strictly monotonic positive integer; compensating rollbacks use a higher sequence. */
  sequence: number;
  createdAt: string;
  expiresAt: string;
  minimumLauncherVersion: string;
  /** Optional earliest activation timestamp for staged pre-download releases. */
  activateAfter?: string;
  /** Optional explicit release eligibility flag for staged pre-download releases. */
  eligible?: boolean;
  files: CasManifestFile[];
  removedPaths: string[];
}

export interface SignedCasManifestEnvelope {
  schemaVersion: 1;
  keyId: string;
  algorithm: 'ed25519';
  payload: CasManifestPayload;
  signatureBase64: string;
}

export interface CasLatestPointer {
  schemaVersion: 1;
  channel: CasChannel;
  releaseId: string;
  version: string;
  sequence: number;
  manifestPath: string;
  manifestSha256: string;
  publishedAt: string;
}

export interface CasTrustKey {
  publicKeyPem: string;
  revoked?: boolean;
  expiresAt?: string;
}

export type CasTrustKeySet = Readonly<Record<string, CasTrustKey>>;

export interface CasManifestLedgerEntry {
  channel: CasChannel;
  sequence: number;
  releaseId: string;
  version: string;
  manifestSha256: string;
  updatedAt: string;
}

export interface CasManifestLedgerData {
  schemaVersion: 1;
  channels: Record<string, CasManifestLedgerEntry>;
}

export interface VerifiedCasManifest {
  envelope: SignedCasManifestEnvelope;
  payload: CasManifestPayload;
  manifestSha256: string;
  keyId: string;
}

export interface CasActiveOwnedFile {
  path: string;
  sha256: string;
  size: number;
  deletePolicy: CasDeletePolicy;
}

export interface CasActiveReleaseRecord {
  schemaVersion: 1;
  releaseId: string;
  version: string;
  channel: CasChannel;
  sequence: number;
  manifestSha256: string;
  appliedAt: string;
  files: CasActiveOwnedFile[];
}

export function defaultBlobRelativePath(sha256: string, encoding: CasEncoding): string {
  return encoding === 'zstd' ? `blobs/${sha256}.zst` : `blobs/${sha256}.bin`;
}

/**
 * Legacy Compatibility Contract:
 * Signed legacy ZIP / graphics-source fallback is ONLY permitted for availability or
 * compatibility reasons — NEVER for integrity, signature, expiry, or rollback failures.
 */
export type LegacyFallbackReason =
  | 'cas-disabled-by-policy'
  | 'cas-endpoint-unavailable'
  | 'cas-manifest-not-published'
  | 'cas-launcher-version-unsupported';

export const ALLOWED_LEGACY_FALLBACK_REASONS: ReadonlySet<LegacyFallbackReason> = new Set([
  'cas-disabled-by-policy',
  'cas-endpoint-unavailable',
  'cas-manifest-not-published',
  'cas-launcher-version-unsupported',
]);

export interface CasMigrationPolicy {
  schemaVersion: 1;
  /** Path prefixes owned exclusively by CAS when CAS is active. */
  exclusiveOwnedPrefixes: readonly string[];
  /** Legacy subsystems that MUST yield ownership for any path managed by CAS. */
  supersededLegacySystems: readonly ('legacy-zip-pack' | 'graphics-source-repair')[];
  /** Exhaustive list of reasons that permit signed legacy fallback. */
  allowedFallbackReasons: readonly LegacyFallbackReason[];
  /** Integrity, signature, expiry, or rollback failures MUST fail closed (never fall back). */
  allowFallbackOnIntegrityFailure: false;
}

export const DEFAULT_CAS_MIGRATION_POLICY: Readonly<CasMigrationPolicy> = Object.freeze({
  schemaVersion: 1,
  exclusiveOwnedPrefixes: Object.freeze([
    'Data/Frostveil/',
    'Data/Meshes/',
    'Data/Textures/',
    'Data/Interface/',
    'Data/Scripts/',
    'Data/Sound/',
    'Data/Music/',
  ] as const),
  supersededLegacySystems: Object.freeze(['legacy-zip-pack', 'graphics-source-repair'] as const),
  allowedFallbackReasons: Object.freeze([
    'cas-disabled-by-policy',
    'cas-endpoint-unavailable',
    'cas-manifest-not-published',
    'cas-launcher-version-unsupported',
  ] as const),
  allowFallbackOnIntegrityFailure: false,
});

export function canFallbackToLegacy(reason: string): reason is LegacyFallbackReason {
  return ALLOWED_LEGACY_FALLBACK_REASONS.has(reason as LegacyFallbackReason);
}

/**
 * Enforces exclusive path ownership between CAS manifests and legacy ZIP / graphics-source
 * pipelines so two subsystems never overwrite each other's files.
 */
export function assertExclusiveCasOwnership(
  casManagedPaths: readonly string[],
  legacyTargetPaths: readonly string[],
): void {
  const casLower = new Set(casManagedPaths.map((p) => p.toLowerCase()));
  const conflicts: string[] = [];
  for (const legacyPath of legacyTargetPaths) {
    if (casLower.has(legacyPath.toLowerCase())) {
      conflicts.push(legacyPath);
    }
  }
  if (conflicts.length > 0) {
    throw new Error(
      `Exclusive CAS path ownership conflict with legacy pipeline: ${conflicts.slice(0, 5).join(', ')}`,
    );
  }
}
