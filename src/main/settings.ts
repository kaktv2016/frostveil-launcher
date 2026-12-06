import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {Settings} from '../shared/contracts';
import {DEFAULT_USER_PREFERENCES} from '../shared/lifecycle';
import {validateSettings} from './authorization';
import {noLinks} from './files';

export interface SettingsLoadResult {
  settings: Settings;
  migrated: boolean;
  recoveredFromCorrupt: boolean;
  backupPath?: string;
}

/**
 * Atomic, durable JSON write using same-directory temp file + fsync + rename.
 * Rejects symlink/reparse targets via noLinks().
 */
export async function durableWriteJson(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, {recursive: true});
  try {
    await noLinks(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const tmp = path.join(dir, `${path.basename(filePath)}.${randomUUID().slice(0, 8)}.tmp`);
  const payload = JSON.stringify(data, null, 2);
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(tmp, 'wx');
    await fh.writeFile(payload, 'utf8');
    await fh.sync();
    await fh.close();
    fh = undefined;
    await fs.rename(tmp, filePath);
  } catch (error) {
    if (fh) {
      try {
        await fh.close();
      } catch {
        /* ignore close failure on error path */
      }
    }
    try {
      await fs.rm(tmp, {force: true});
    } catch {
      /* ignore cleanup error */
    }
    throw error;
  }
}

export function defaultSettings(directory = ''): Settings {
  return {
    ...DEFAULT_USER_PREFERENCES,
    directory,
    channel: 'stable',
  };
}

/**
 * Load settings.json with lossless migration from v0.1.35 ({ directory, channel })
 * and non-destructive recovery if the file is corrupt.
 */
export async function loadSettingsWithMigration(
  settingsPath: string,
  fallbackDirectory = ''
): Promise<SettingsLoadResult> {
  let rawText: string;
  try {
    await noLinks(settingsPath);
    rawText = await fs.readFile(settingsPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {settings: defaultSettings(fallbackDirectory), migrated: false, recoveredFromCorrupt: false};
    }
    throw error;
  }

  try {
    const parsed = JSON.parse(rawText.replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const wasV1 = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.schemaVersion === undefined;
    const validated = validateSettings(parsed);
    const merged: Settings = {
      ...DEFAULT_USER_PREFERENCES,
      ...validated,
      schemaVersion: 2,
    };
    if (wasV1) {
      await durableWriteJson(settingsPath, merged);
    }
    return {settings: merged, migrated: wasV1, recoveredFromCorrupt: false};
  } catch {
    // Preserve corrupt file for user/support diagnosis instead of silent deletion
    const backupPath = `${settingsPath}.corrupt.${Date.now()}.bak`;
    try {
      await fs.copyFile(settingsPath, backupPath);
    } catch {
      /* best effort backup */
    }
    const fresh = defaultSettings(fallbackDirectory);
    try {
      await durableWriteJson(settingsPath, fresh);
    } catch {
      /* ignore if directory unwritable */
    }
    return {settings: fresh, migrated: false, recoveredFromCorrupt: true, backupPath};
  }
}
