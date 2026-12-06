import type {Language} from '../lifecycle';
import {th, type I18nKey} from './th';
import {en} from './en';

export type {I18nKey};

const DICTS: Record<Language, Record<I18nKey, string>> = {th, en};

export function t(lang: Language, key: I18nKey | string, params?: Record<string, string | number>): string {
  const dict = DICTS[lang] ?? th;
  let template = (dict as Record<string, string>)[key] ?? (th as Record<string, string>)[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      template = template.replaceAll(`{${k}}`, String(v));
    }
  }
  return template;
}

export function getDictionaryKeys(lang: Language): string[] {
  return Object.keys(DICTS[lang] ?? th).sort();
}

const UPDATE_MESSAGE_MAP: ReadonlyArray<[RegExp, I18nKey]> = [
  [/version downgrade blocked/i, 'update.msg.downgradeBlocked'],
  [/network unavailable/i, 'update.msg.networkUnavailable'],
  [/rate limit/i, 'update.msg.rateLimit'],
  [/no public launcher release/i, 'update.msg.noRelease'],
  [/unsigned update metadata/i, 'update.msg.unsignedMetadata'],
  [/integrity\/signature verification failed/i, 'update.msg.signatureFailed'],
  [/publisher key rejected/i, 'update.msg.publisherUntrusted'],
  [/older than minimum supported version/i, 'update.msg.minimumVersion'],
  [/checked recently/i, 'update.throttled'],
  [/no newer compatible stable release/i, 'update.msg.upToDate'],
  [/checking stable public github releases/i, 'update.msg.checking'],
  [/ready to check stable releases/i, 'update.msg.readyToCheck'],
  [/update failed; retry/i, 'update.msg.genericFailed'],
];

export function localizeUpdateMessage(lang: Language, raw?: string): string {
  if (!raw) return '';
  const aheadMatch = raw.match(/local build is newer than.*?\(v([0-9]+\.[0-9]+\.[0-9]+[^)]*)\)/i);
  if (aheadMatch?.[1]) {
    return t(lang, 'update.msg.devBuildAhead', {version: aheadMatch[1]});
  }
  if (/wait briefly before checking again/i.test(raw)) {
    return t(lang, 'update.throttledRetry');
  }
  for (const [pattern, key] of UPDATE_MESSAGE_MAP) {
    if (pattern.test(raw)) return t(lang, key);
  }
  return raw;
}
