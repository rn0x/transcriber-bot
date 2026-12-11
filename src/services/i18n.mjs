import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import i18next from 'i18next';

const LOCALES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'locales');
const SUPPORTED = ['ar', 'en'];

function readLocale(language) {
  return JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, `${language}.json`), 'utf8'));
}

export async function createI18n({ logger } = {}) {
  const instance = i18next.createInstance();
  await instance.init({
    resources: {
      ar: { translation: readLocale('ar') },
      en: { translation: readLocale('en') },
    },
    lng: 'ar',
    fallbackLng: 'en',
    supportedLngs: SUPPORTED,
    preload: SUPPORTED,
    interpolation: { escapeValue: true },
    returnNull: false,
    initImmediate: false,
    missingKeyHandler: (languages, namespace, key) => {
      logger?.warn({ languages, namespace, key }, 'missing translation key');
    },
    saveMissing: false,
  });

  function normalize(language) {
    const code = String(language ?? '').toLowerCase();
    return SUPPORTED.includes(code) ? code : 'ar';
  }

  function t(language, key, params = {}) {
    const lng = normalize(language);
    const value = instance.t(key, { lng, ...params });
    if (value === key) {
      logger?.warn({ key, lng }, 'untranslated key used');
      return key;
    }
    return value;
  }

  function has(language, key) {
    return instance.exists(key, { lng: normalize(language) });
  }

  function languageName(language) {
    return t(language, `languages.${normalize(language)}`);
  }

  return { instance, t, has, normalize, languageName, supported: SUPPORTED };
}
