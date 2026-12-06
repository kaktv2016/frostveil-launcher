import fs from 'node:fs/promises';
import {accessSync, constants as fsConstants, lstatSync, mkdirSync} from 'node:fs';
import path from 'node:path';
import {contained, noLinks, checkExistingAncestors} from './files';
import {gcCasCache} from './cas/client';
import type {
  CleanableStorageCategoryId,
  StorageCategory,
  StorageCleanupResult,
  StorageSummary,
} from '../shared/storage-contracts';

export interface StorageResolutionOptions {
  isPackaged: boolean;
  exePath: string;
  fixture?: string;
  localAppData?: string;
  fallbackUserData: string;
  isUpdateTest?: boolean;
}

/** Resolve Launcher storage: co-located sibling `<installDir> Data` for packaged installs
 * (same drive as the Launcher, safe across NSIS upgrades, removed on full uninstall),
 * falling back to `%LOCALAPPDATA%/SkyrimRPLauncher` for read-only roots (e.g. Program Files) or dev runs. */
export function resolveStorageDirectory(options: StorageResolutionOptions): string {
  if (options.fixture) return path.join(options.fixture, 'app-data');
  const legacy = path.join(options.localAppData ?? options.fallbackUserData, 'SkyrimRPLauncher');
  if (!options.isPackaged || options.isUpdateTest) return legacy;
  const installDir = path.resolve(path.dirname(options.exePath));
  const coLocated = installDir + ' Data';
  try {
    try {
      if (lstatSync(path.join(installDir, 'SkyrimSE.exe')).isFile()) return legacy;
    } catch { /* expected: Launcher is not inside Skyrim */ }
    checkExistingAncestors(coLocated);
    mkdirSync(coLocated, {recursive: true});
    accessSync(coLocated, fsConstants.W_OK | fsConstants.R_OK);
    if (lstatSync(coLocated).isSymbolicLink()) return legacy;
    return coLocated;
  } catch {
    return legacy;
  }
}

export const CLEANABLE_CATEGORIES: readonly CleanableStorageCategoryId[] = [
  'r2-cache',
  'graphics-source-downloads',
  'graphics-repair-staging',
  'runtime-tools',
  'cas-cache',
];

const CLEANABLE_SET = new Set<string>(CLEANABLE_CATEGORIES);
const MAX_WALK_ENTRIES = 60000;

interface Tally {
  bytes: number;
  files: number;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

async function measureTree(root: string, target: string, counter: {count: number}): Promise<Tally> {
  const tally: Tally = {bytes: 0, files: 0};
  if (!contained(root, target)) throw Error('Storage path escapes root');
  let st;
  try {
    st = await fs.lstat(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return tally;
    throw e;
  }
  if (st.isSymbolicLink()) return tally;
  if (st.isFile()) return {bytes: st.size, files: 1};
  if (!st.isDirectory()) return tally;

  const stack = [target];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(dir, {withFileTypes: true});
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw e;
    }
    for (const entry of entries) {
      if (++counter.count > MAX_WALK_ENTRIES) return tally;
      if (entry.isSymbolicLink()) continue;
      const child = path.join(dir, entry.name);
      if (!contained(root, child)) continue;
      let childStat;
      try {
        childStat = await fs.lstat(child);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw e;
      }
      if (childStat.isSymbolicLink()) continue;
      if (childStat.isDirectory()) stack.push(child);
      else if (childStat.isFile()) {
        tally.bytes += childStat.size;
        tally.files += 1;
      }
    }
  }
  return tally;
}

function addTally(dest: Tally, src: Tally) {
  dest.bytes += src.bytes;
  dest.files += src.files;
}

async function isCompletedRepairTx(repairRoot: string, txDir: string): Promise<boolean> {
  if (!contained(repairRoot, txDir)) return false;
  if (await exists(path.join(repairRoot, 'active.json'))) return false;
  if (await exists(path.join(repairRoot, 'operation.lock'))) return false;
  return (
    (await exists(path.join(txDir, 'complete.json'))) ||
    (await exists(path.join(txDir, 'rolled-back.json')))
  );
}

async function listRepairTransactions(repairRoot: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(repairRoot, {withFileTypes: true});
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const result: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const txDir = path.join(repairRoot, entry.name);
    if (contained(repairRoot, txDir)) result.push(txDir);
  }
  return result;
}

/** Read-only storage audit separating safely reclaimable caches from Restore-protected data. */
export async function inspectStorage(
  storage: string,
  lastCleanup?: StorageCleanupResult,
): Promise<StorageSummary> {
  const root = path.resolve(storage);
  await noLinks(root);
  const counter = {count: 0};

  const r2Cache = await measureTree(root, path.join(root, 'r2-cache'), counter);
  const sourceDownloads = await measureTree(root, path.join(root, 'graphics-source-downloads'), counter);
  const runtimeTools = await measureTree(root, path.join(root, 'runtime-tools'), counter);

  // Separate completed repair scratch (stage/ + member-*) from protected before/ backups & active repairs
  const repairRoot = path.join(root, 'graphics-source-repair');
  const repairStaging: Tally = {bytes: 0, files: 0};
  const protectedOther: Tally = {bytes: 0, files: 0};
  const repairActive =
    (await exists(path.join(repairRoot, 'active.json'))) ||
    (await exists(path.join(repairRoot, 'operation.lock')));

  if (await exists(repairRoot)) {
    const topRepair = await fs.readdir(repairRoot, {withFileTypes: true});
    for (const entry of topRepair) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(repairRoot, entry.name);
      if (!contained(root, full)) continue;
      if (entry.isFile()) {
        addTally(protectedOther, await measureTree(root, full, counter));
        continue;
      }
      if (!entry.isDirectory()) continue;
      const completed = !repairActive && (await isCompletedRepairTx(repairRoot, full));
      const txItems = await fs.readdir(full, {withFileTypes: true});
      for (const item of txItems) {
        if (item.isSymbolicLink()) continue;
        const itemPath = path.join(full, item.name);
        const isScratch = item.name === 'stage' || item.name.startsWith('member-');
        const measured = await measureTree(root, itemPath, counter);
        if (completed && isScratch) addTally(repairStaging, measured);
        else addTally(protectedOther, measured);
      }
    }
  }

  // Separate managed-installations into runtime-backups, runtime-staging, and metadata (all PROTECTED)
  const runtimeBackups: Tally = {bytes: 0, files: 0};
  const runtimeStaging: Tally = {bytes: 0, files: 0};
  const managedRoot = path.join(root, 'managed-installations');
  if (await exists(managedRoot)) {
    for (const inst of await fs.readdir(managedRoot, {withFileTypes: true})) {
      if (inst.isSymbolicLink() || !inst.isDirectory()) continue;
      const instDir = path.join(managedRoot, inst.name);
      for (const child of await fs.readdir(instDir, {withFileTypes: true})) {
        if (child.isSymbolicLink()) continue;
        const childPath = path.join(instDir, child.name);
        if (child.isDirectory() && child.name === 'packages') {
          for (const pkg of await fs.readdir(childPath, {withFileTypes: true})) {
            if (pkg.isSymbolicLink()) continue;
            const pkgPath = path.join(childPath, pkg.name);
            const measured = await measureTree(root, pkgPath, counter);
            if (pkg.name === 'runtime-backups') addTally(runtimeBackups, measured);
            else if (pkg.name === 'runtime-staging') addTally(runtimeStaging, measured);
            else addTally(protectedOther, measured);
          }
        } else {
          addTally(protectedOther, await measureTree(root, childPath, counter));
        }
      }
    }
  }

  // CAS cache accounting (separating GC-reclaimable unreferenced blobs from active/rollback/pre-download protected data)
  const casRoot = path.join(root, 'cache', 'cas');
  const casPreDownloadRoot = path.join(root, 'cache', 'cas-predownload');
  const casCleanable: Tally = {bytes: 0, files: 0};
  const casProtected: Tally = {bytes: 0, files: 0};
  const casPreDownload: Tally = await measureTree(root, casPreDownloadRoot, counter);
  if (await exists(casRoot)) {
    const casTotal = await measureTree(root, casRoot, counter);
    try {
      const gcPreview = await gcCasCache({
        cacheDir: casRoot,
        preDownloadDir: casPreDownloadRoot,
        dryRun: true,
      });
      casCleanable.bytes = gcPreview.bytesReclaimed;
      casCleanable.files = gcPreview.reclaimableBlobs.length;
      casProtected.bytes = Math.max(0, casTotal.bytes - casCleanable.bytes);
      casProtected.files = Math.max(0, casTotal.files - casCleanable.files);
    } catch {
      addTally(casProtected, casTotal);
    }
  }
  const cacheDir = path.join(root, 'cache');
  if (await exists(cacheDir)) {
    for (const entry of await fs.readdir(cacheDir, {withFileTypes: true})) {
      if (entry.isSymbolicLink() || entry.name === 'cas' || entry.name === 'cas-predownload') continue;
      addTally(protectedOther, await measureTree(root, path.join(cacheDir, entry.name), counter));
    }
  }

  // Remaining protected top-level entries (user-data, recipes, settings, history, backups, etc.)
  const accountedTop = new Set([
    'r2-cache',
    'graphics-source-downloads',
    'graphics-source-repair',
    'runtime-tools',
    'managed-installations',
    'cache',
  ]);
  for (const entry of await fs.readdir(root, {withFileTypes: true})) {
    if (entry.isSymbolicLink() || accountedTop.has(entry.name)) continue;
    addTally(protectedOther, await measureTree(root, path.join(root, entry.name), counter));
  }

  const categories: StorageCategory[] = [
    {
      id: 'r2-cache',
      label: 'แคชแพ็กกราฟิก/โลก (R2 ZIP)',
      description: 'ไฟล์บีบอัดที่แตกติดตั้งลงเกมแล้ว ลบได้ปลอดภัยและโหลดใหม่จาก R2 ได้เมื่อจำเป็น',
      bytes: r2Cache.bytes,
      files: r2Cache.files,
      cleanable: true,
    },
    {
      id: 'graphics-repair-staging',
      label: 'ไฟล์ชั่วคราวหลังซ่อมไฟล์เสร็จแล้ว',
      description: 'โฟลเดอร์ stage/member ของรอบซ่อมที่ปิดงานแล้ว (ยังคงไฟล์สำรอง before/ ไว้ครบ)',
      bytes: repairStaging.bytes,
      files: repairStaging.files,
      cleanable: true,
    },
    {
      id: 'graphics-source-downloads',
      label: 'แคชไฟล์ซ่อมแซมที่ดาวน์โหลดไว้',
      description: 'ไฟล์แพ็กซ่อมแซมที่แคชไว้จาก R2 ลบได้ปลอดภัยและโหลดใหม่ได้อัตโนมัติ',
      bytes: sourceDownloads.bytes,
      files: sourceDownloads.files,
      cleanable: true,
    },
    {
      id: 'runtime-tools',
      label: 'แคชเครื่องมือเตรียม Steam Runtime',
      description: 'DepotDownloader สำหรับปรับเวอร์ชันเกม โหลดใหม่ได้อัตโนมัติหากต้องใช้ซ้ำ',
      bytes: runtimeTools.bytes,
      files: runtimeTools.files,
      cleanable: true,
    },
    ...(casCleanable.bytes > 0 || casProtected.bytes > 0 || casPreDownload.bytes > 0
      ? [
          {
            id: 'cas-cache' as const,
            label: 'แคชเนื้อหา CAS ที่ล้างได้',
            description: 'บล็อก CAS ที่ไม่ได้ใช้งานแล้ว ระบบจะปกป้องบล็อกที่กำลังใช้งานและบล็อกสำหรับ Rollback เสมอ',
            bytes: casCleanable.bytes,
            files: casCleanable.files,
            cleanable: true,
          },
          {
            id: 'cas-predownload' as const,
            label: 'พื้นที่เตรียมดาวน์โหลดล่วงหน้า (Pre-Download)',
            description: 'ไฟล์แพตช์อนาคตที่พักไว้แยกต่างหากโดยไม่แตะตัวเกมปัจจุบัน',
            bytes: casPreDownload.bytes,
            files: casPreDownload.files,
            cleanable: false,
          },
          {
            id: 'cas-protected' as const,
            label: 'บล็อก CAS ที่ปกป้องสำหรับ Rollback/ใช้งานอยู่',
            description: 'บล็อกและบัญชีลายเซ็น CAS ที่จำเป็นต่อการคืนค่าและป้องกันการลดเวอร์ชัน',
            bytes: casProtected.bytes,
            files: casProtected.files,
            cleanable: false,
          },
        ]
      : []),
    {
      id: 'runtime-backups',
      label: 'ไฟล์สำรองต้นฉบับ (Restore Backups)',
      description: 'ปกป้องไว้สำหรับคืนค่าเกมเดิมแบบออฟไลน์ ห้ามลบ',
      bytes: runtimeBackups.bytes,
      files: runtimeBackups.files,
      cleanable: false,
    },
    {
      id: 'runtime-staging',
      label: 'ชุด Steam Runtime 1.6.1170 ที่ตรวจแล้ว',
      description: 'ปกป้องไว้สำหรับเตรียมเกมซ้ำ/กู้คืนโดยไม่ต้องดาวน์โหลดจาก Steam ใหม่',
      bytes: runtimeStaging.bytes,
      files: runtimeStaging.files,
      cleanable: false,
    },
    {
      id: 'protected-metadata',
      label: 'บันทึก HMAC Journals · ตั้งค่า · ข้อมูลแอป',
      description: 'ปกป้องไว้รวมถึง journal.json, hash-cache.json, before/ backups และข้อมูล Launcher',
      bytes: protectedOther.bytes,
      files: protectedOther.files,
      cleanable: false,
    },
  ];

  const reclaimableBytes = categories.filter(c => c.cleanable).reduce((n, c) => n + c.bytes, 0);
  const protectedBytes = categories.filter(c => !c.cleanable).reduce((n, c) => n + c.bytes, 0);
  let freeDiskBytes = 0;
  try {
    const stat = await fs.statfs(root);
    freeDiskBytes = Number(stat.bavail) * Number(stat.bsize);
  } catch {
    /* best-effort free space reporting */
  }

  return {
    storageDirectory: root,
    totalBytes: reclaimableBytes + protectedBytes,
    reclaimableBytes,
    protectedBytes,
    freeDiskBytes,
    categories,
    scannedAt: new Date().toISOString(),
    ...(lastCleanup ? {lastCleanup} : {}),
  };
}

async function safeUnlinkTree(
  root: string,
  target: string,
  keepFile: (name: string) => boolean = () => false,
): Promise<Tally> {
  const removed: Tally = {bytes: 0, files: 0};
  if (!contained(root, target)) throw Error('Cleanup target escapes storage root');
  let st;
  try {
    st = await fs.lstat(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return removed;
    throw e;
  }
  if (st.isSymbolicLink()) throw Error('Refusing to follow redirected storage entry');
  if (st.isFile()) {
    const base = path.basename(target);
    if (keepFile(base)) return removed;
    if (st.nlink !== 1) throw Error('Refusing to unlink hard-linked cache file');
    await fs.unlink(target);
    return {bytes: st.size, files: 1};
  }
  if (!st.isDirectory()) return removed;

  const entries = await fs.readdir(target, {withFileTypes: true});
  for (const entry of entries) {
    const child = path.join(target, entry.name);
    if (!contained(root, child)) throw Error('Cleanup child escapes storage root');
    const childStat = await fs.lstat(child);
    if (childStat.isSymbolicLink()) throw Error('Refusing to follow redirected storage entry');
    if (childStat.isDirectory()) {
      addTally(removed, await safeUnlinkTree(root, child, keepFile));
      const remaining = await fs.readdir(child);
      if (remaining.length === 0) await fs.rmdir(child);
    } else if (childStat.isFile()) {
      if (keepFile(entry.name)) continue;
      if (childStat.nlink !== 1) throw Error('Refusing to unlink hard-linked cache file');
      await fs.unlink(child);
      removed.bytes += childStat.size;
      removed.files += 1;
    }
  }
  return removed;
}

export function validateCleanableCategories(input: unknown): CleanableStorageCategoryId[] {
  if (input === undefined) return [...CLEANABLE_CATEGORIES];
  if (!Array.isArray(input) || input.length === 0 || input.length > CLEANABLE_CATEGORIES.length) {
    throw Error('Invalid storage cleanup category selection');
  }
  const unique = new Set<CleanableStorageCategoryId>();
  for (const item of input) {
    if (typeof item !== 'string' || !CLEANABLE_SET.has(item)) {
      throw Error('Protected or unknown storage category cannot be deleted');
    }
    unique.add(item as CleanableStorageCategoryId);
  }
  return [...unique];
}

/** Delete ONLY reviewed, re-downloadable cache files or completed repair scratch.
 * Never touches Restore backups, runtime-staging, HMAC journals, or user settings. */
export async function cleanStorageCache(
  storage: string,
  running: () => Promise<boolean>,
  requested?: unknown,
): Promise<StorageSummary> {
  const categories = validateCleanableCategories(requested);
  if (await running()) throw Error('Skyrim/SKSE is running; close the game before cleaning caches');
  const root = path.resolve(storage);
  await noLinks(root);

  const repairRoot = path.join(root, 'graphics-source-repair');
  const repairLocked =
    (await exists(path.join(repairRoot, 'operation.lock'))) ||
    (await exists(path.join(repairRoot, 'active.json')));

  const skipInFlight = (name: string) => name.endsWith('.part') || name.endsWith('.lock') || name.endsWith('.tmp');
  const freed: Tally = {bytes: 0, files: 0};
  const cleaned: CleanableStorageCategoryId[] = [];

  for (const category of categories) {
    if (await running()) throw Error('Skyrim/SKSE started during cache cleanup; stopped safely');
    if (category === 'r2-cache') {
      const dir = path.join(root, 'r2-cache');
      if (await exists(dir)) {
        await noLinks(dir);
        addTally(freed, await safeUnlinkTree(root, dir, skipInFlight));
      }
      cleaned.push(category);
    } else if (category === 'graphics-source-downloads') {
      if (repairLocked) throw Error('Graphics repair is currently active; wait for it to finish before cleaning downloads');
      const dir = path.join(root, 'graphics-source-downloads');
      if (await exists(dir)) {
        await noLinks(dir);
        addTally(freed, await safeUnlinkTree(root, dir, skipInFlight));
      }
      cleaned.push(category);
    } else if (category === 'graphics-repair-staging') {
      if (repairLocked) throw Error('Graphics repair is currently active; wait for it to finish before cleaning staging');
      if (await exists(repairRoot)) {
        await noLinks(repairRoot);
        for (const txDir of await listRepairTransactions(repairRoot)) {
          if (!(await isCompletedRepairTx(repairRoot, txDir))) continue;
          const stageDir = path.join(txDir, 'stage');
          if (await exists(stageDir)) {
            addTally(freed, await safeUnlinkTree(root, stageDir));
            const left = await fs.readdir(stageDir).catch(() => ['keep']);
            if (left.length === 0) await fs.rmdir(stageDir);
          }
          for (const entry of await fs.readdir(txDir, {withFileTypes: true})) {
            if (!entry.name.startsWith('member-')) continue;
            addTally(freed, await safeUnlinkTree(root, path.join(txDir, entry.name)));
          }
        }
      }
      cleaned.push(category);
    } else if (category === 'runtime-tools') {
      const dir = path.join(root, 'runtime-tools');
      if (await exists(dir)) {
        await noLinks(dir);
        addTally(freed, await safeUnlinkTree(root, dir, skipInFlight));
      }
      cleaned.push(category);
    } else if (category === 'cas-cache') {
      const casDir = path.join(root, 'cache', 'cas');
      if (await exists(casDir)) {
        await noLinks(casDir);
        const gc = await gcCasCache({
          cacheDir: casDir,
          preDownloadDir: path.join(root, 'cache', 'cas-predownload'),
          dryRun: false,
        });
        freed.bytes += gc.bytesReclaimed;
        freed.files += gc.deletedBlobs.length;
      }
      cleaned.push(category);
    }
  }

  return inspectStorage(root, {
    cleanedAt: new Date().toISOString(),
    freedBytes: freed.bytes,
    removedFiles: freed.files,
    categories: cleaned,
  });
}
