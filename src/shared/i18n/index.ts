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
