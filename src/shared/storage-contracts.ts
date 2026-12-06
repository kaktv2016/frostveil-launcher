export type CleanableStorageCategoryId =
  | 'r2-cache'
  | 'graphics-source-downloads'
  | 'graphics-repair-staging'
  | 'runtime-tools'
  | 'cas-cache';

export type ProtectedStorageCategoryId =
  | 'runtime-backups'
  | 'runtime-staging'
  | 'cas-predownload'
  | 'cas-protected'
  | 'protected-metadata';

export type StorageCategoryId = CleanableStorageCategoryId | ProtectedStorageCategoryId;

export interface StorageCategory {
  id: StorageCategoryId;
  label: string;
  description: string;
  bytes: number;
  files: number;
  cleanable: boolean;
}

export interface StorageCleanupResult {
  cleanedAt: string;
  freedBytes: number;
  removedFiles: number;
  categories: CleanableStorageCategoryId[];
}

export interface StorageSummary {
  storageDirectory: string;
  totalBytes: number;
  reclaimableBytes: number;
  protectedBytes: number;
  freeDiskBytes: number;
  categories: StorageCategory[];
  scannedAt: string;
  lastCleanup?: StorageCleanupResult;
}
