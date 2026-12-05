import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {inspectStorage, cleanStorageCache, validateCleanableCategories, resolveStorageDirectory} from '../src/main/storage';

async function put(root: string, rel: string, size: number, fill = 0x41) {
  const file = path.join(root, ...rel.split('/'));
  await fs.mkdir(path.dirname(file), {recursive: true});
  await fs.writeFile(file, Buffer.alloc(size, fill));
  return file;
}

async function storageFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-storage-'));
  // Cleanable caches
  await put(root, 'r2-cache/frostveil-graphics-pack-v1.0.0.zip', 4096);
  await put(root, 'r2-cache/download.part', 512); // in-flight download must be retained
  await put(root, 'graphics-source-downloads/abc123.zip', 2048);
  await put(root, 'graphics-source-repair/tx-done/complete.json', 64);
  await put(root, 'graphics-source-repair/tx-done/before/0', 300);
  await put(root, 'graphics-source-repair/tx-done/stage/0', 1024);
  await put(root, 'graphics-source-repair/tx-done/member-0', 768);
  await put(root, 'runtime-tools/depot-3.4.0/DepotDownloader.exe', 1500);
  // Protected Restore backups, runtime staging, metadata & user data
  await put(root, 'managed-installations/inst1/metadata/runtime-preparation/journal.json', 256);
  await put(root, 'managed-installations/inst1/metadata/runtime-preparation/hash-cache.json', 512);
  await put(root, 'managed-installations/inst1/packages/runtime-backups/deadbeef', 8192);
  await put(root, 'managed-installations/inst1/packages/runtime-staging/cafebabe', 6144);
  await put(root, 'user-data/Preferences', 128);
  await put(root, 'settings.json', 32);
  return root;
}

test('inspectStorage accurately separates reclaimable caches from Restore-protected data', async () => {
  const root = await storageFixture();
  try {
    const summary = await inspectStorage(root);
    const byId = Object.fromEntries(summary.categories.map(c => [c.id, c]));
    assert.equal(byId['r2-cache']!.bytes, 4096 + 512);
    assert.equal(byId['r2-cache']!.cleanable, true);
    assert.equal(byId['graphics-source-downloads']!.bytes, 2048);
    assert.equal(byId['graphics-repair-staging']!.bytes, 1024 + 768);
    assert.equal(byId['runtime-tools']!.bytes, 1500);
    assert.equal(byId['runtime-backups']!.bytes, 8192);
    assert.equal(byId['runtime-backups']!.cleanable, false);
    assert.equal(byId['runtime-staging']!.bytes, 6144);
    assert.equal(byId['runtime-staging']!.cleanable, false);
    assert.equal(byId['protected-metadata']!.bytes, 64 + 300 + 256 + 512 + 128 + 32);
    assert.equal(byId['protected-metadata']!.cleanable, false);
    assert.equal(summary.reclaimableBytes, 4096 + 512 + 2048 + 1024 + 768 + 1500);
    assert.equal(summary.protectedBytes, 8192 + 6144 + 64 + 300 + 256 + 512 + 128 + 32);
    assert.equal(summary.totalBytes, summary.reclaimableBytes + summary.protectedBytes);
  } finally {
    await fs.rm(root, {recursive: true, force: true});
  }
});

test('cleanStorageCache removes only safe caches while preserving Restore backups, journals, before/, and .part files', async () => {
  const root = await storageFixture();
  try {
    const after = await cleanStorageCache(root, async () => false);
    assert.equal(after.lastCleanup?.freedBytes, 4096 + 2048 + 1024 + 768 + 1500);
    assert.equal(after.lastCleanup?.removedFiles, 5);

    // Cleanable completed files are gone
    await assert.rejects(fs.access(path.join(root, 'r2-cache/frostveil-graphics-pack-v1.0.0.zip')));
    await assert.rejects(fs.access(path.join(root, 'graphics-source-downloads/abc123.zip')));
    await assert.rejects(fs.access(path.join(root, 'graphics-source-repair/tx-done/stage/0')));
    await assert.rejects(fs.access(path.join(root, 'graphics-source-repair/tx-done/member-0')));
    await assert.rejects(fs.access(path.join(root, 'runtime-tools/depot-3.4.0/DepotDownloader.exe')));

    // Protected & in-flight files MUST remain intact
    for (const preserved of [
      'r2-cache/download.part',
      'graphics-source-repair/tx-done/complete.json',
      'graphics-source-repair/tx-done/before/0',
      'managed-installations/inst1/metadata/runtime-preparation/journal.json',
      'managed-installations/inst1/metadata/runtime-preparation/hash-cache.json',
      'managed-installations/inst1/packages/runtime-backups/deadbeef',
      'managed-installations/inst1/packages/runtime-staging/cafebabe',
      'user-data/Preferences',
      'settings.json',
    ]) {
      await fs.access(path.join(root, ...preserved.split('/')));
    }
    assert.equal(after.protectedBytes, 8192 + 6144 + 64 + 300 + 256 + 512 + 128 + 32);
    assert.equal(after.reclaimableBytes, 512); // only the retained .part file
  } finally {
    await fs.rm(root, {recursive: true, force: true});
  }
});

test('cleanStorageCache refuses running game, protected categories, active repairs, and symlinks', async () => {
  const root = await storageFixture();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-storage-outside-'));
  try {
    // 1. Running game blocks cleanup
    await assert.rejects(cleanStorageCache(root, async () => true), /running/i);
    await fs.access(path.join(root, 'r2-cache/frostveil-graphics-pack-v1.0.0.zip'));

    // 2. Protected or invalid categories rejected before touching disk
    for (const bad of [['runtime-backups'], ['runtime-staging'], ['protected-metadata'], ['../outside'], []]) {
      assert.throws(() => validateCleanableCategories(bad));
      await assert.rejects(cleanStorageCache(root, async () => false, bad));
    }

    // 3. Active repair blocks graphics-repair-staging & graphics-source-downloads
    await put(root, 'graphics-source-repair/active.json', 32);
    const duringRepair = await inspectStorage(root);
    const stagingCat = duringRepair.categories.find(c => c.id === 'graphics-repair-staging')!;
    assert.equal(stagingCat.bytes, 0);
    await assert.rejects(cleanStorageCache(root, async () => false, ['graphics-repair-staging']), /active/i);
    await assert.rejects(cleanStorageCache(root, async () => false, ['graphics-source-downloads']), /active/i);
    await fs.unlink(path.join(root, 'graphics-source-repair/active.json'));

    // 4. Symlink / junction inside r2-cache is refused without touching external target
    await put(outside, 'secret.txt', 16);
    try {
      await fs.symlink(outside, path.join(root, 'r2-cache/linked'), 'junction');
      await assert.rejects(cleanStorageCache(root, async () => false, ['r2-cache']), /redirected/i);
      await fs.access(path.join(outside, 'secret.txt'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
    }
  } finally {
    await fs.rm(root, {recursive: true, force: true});
    await fs.rm(outside, {recursive: true, force: true});
  }
});

test('resolveStorageDirectory co-locates packaged Launcher data on the same drive and falls back safely in dev/Skyrim dirs', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-storage-resolve-'));
  const installDir = path.join(root, 'Skyrim RP Launcher');
  const localAppData = path.join(root, 'local-app-data');
  try {
    await fs.mkdir(installDir, {recursive: true});
    const exePath = path.join(installDir, 'Skyrim RP Launcher.exe');
    // Packaged install uses co-located `<installDir> Data` on the same drive
    const packaged = resolveStorageDirectory({isPackaged: true, exePath, localAppData, fallbackUserData: localAppData});
    assert.equal(packaged, installDir + ' Data');
    // Dev run keeps `%LOCALAPPDATA%/SkyrimRPLauncher` so the git repo is never polluted
    const dev = resolveStorageDirectory({isPackaged: false, exePath, localAppData, fallbackUserData: localAppData});
    assert.equal(dev, path.join(localAppData, 'SkyrimRPLauncher'));
    // If someone dropped the Launcher inside a Skyrim folder, refuse co-locating next to SkyrimSE.exe
    await fs.writeFile(path.join(installDir, 'SkyrimSE.exe'), 'fake');
    const insideSkyrim = resolveStorageDirectory({isPackaged: true, exePath, localAppData, fallbackUserData: localAppData});
    assert.equal(insideSkyrim, path.join(localAppData, 'SkyrimRPLauncher'));
  } finally {
    await fs.rm(root, {recursive: true, force: true});
  }
});
