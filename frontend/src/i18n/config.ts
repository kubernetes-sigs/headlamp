/*
 * Copyright 2025 The Kubernetes Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import i18next from 'i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import { initReactI18next } from 'react-i18next';
import sharedConfig from './i18nextSharedConfig.mjs';

const en = {}; // To keep TS happy.
const localeLoaders = import.meta.glob<() => Promise<Record<string, unknown>>>(
  './locales/**/*.json',
  { import: 'default' }
);

export const supportedLanguages: {
  [langCode: string]: {
    label: string;
    dir: 'ltr' | 'rtl';
  };
} = {
  en: {
    label: 'English',
    dir: 'ltr',
  },
  es: {
    label: 'Español',
    dir: 'ltr',
  },
  fr: {
    label: 'Français',
    dir: 'ltr',
  },
  ru: {
    label: 'Русский',
    dir: 'ltr',
  },
  'pt-PT': {
    label: 'Português (Portugal)',
    dir: 'ltr',
  },
  'pt-BR': {
    label: 'Português (Brasil)',
    dir: 'ltr',
  },
  de: {
    label: 'Deutsch',
    dir: 'ltr',
  },
  it: {
    label: 'Italiano',
    dir: 'ltr',
  },
  'zh-TW': {
    label: '繁體中文',
    dir: 'ltr',
  },
  zh: {
    label: '简体中文',
    dir: 'ltr',
  },
  ko: {
    label: '한국어',
    dir: 'ltr',
  },
  ja: {
    label: '日本語',
    dir: 'ltr',
  },
  hi: {
    label: 'हिन्दी',
    dir: 'ltr',
  },
  bn: {
    label: 'বাংলা',
    dir: 'ltr',
  },
  ta: {
    label: 'தமிழ்',
    dir: 'ltr',
  },
  ar: {
    label: 'العربية',
    dir: 'rtl',
  },
  ur: {
    label: 'اردو',
    dir: 'rtl',
  },
  he: {
    label: 'עברית',
    dir: 'rtl',
  },
  cs: {
    label: 'Čeština',
    dir: 'ltr',
  },
  hu: {
    label: 'Magyar',
    dir: 'ltr',
  },
  id: {
    label: 'Bahasa Indonesia',
    dir: 'ltr',
  },
  nl: {
    label: 'Nederlands',
    dir: 'ltr',
  },
  pl: {
    label: 'Polski',
    dir: 'ltr',
  },
  sv: {
    label: 'Svenska',
    dir: 'ltr',
  },
  tr: {
    label: 'Türkçe',
    dir: 'ltr',
  },
};

export const isRTL = (lang: string) => supportedLanguages[lang]?.dir === 'rtl';

const supportedCodes = Object.keys(supportedLanguages);

/**
 * Maps a detected language code to the supported code that serves it, such as "de-CH" to "de".
 * i18next prefers an exact match anywhere in the list, so this keeps the browser's order.
 */
function toSupportedLanguage(code: string) {
  let locale: Intl.Locale;
  try {
    locale = new Intl.Locale(code);
  } catch {
    return code;
  }
  const { language, region } = locale;
  // Chinese ships by script, and maximize() infers it from the region, such as zh-HK to Hant.
  if (language === 'zh') {
    return locale.maximize().script === 'Hant' ? 'zh-TW' : 'zh';
  }
  const regional = region && `${language}-${region}`;
  if (regional && supportedCodes.includes(regional)) {
    return regional;
  }
  return supportedCodes.includes(language) ? language : code;
}

i18next
  // detect user language https://github.com/i18next/i18next-browser-languageDetector
  .use(LanguageDetector)
  .use(initReactI18next)
  // Use dynamic imports (webpack code splitting) to load javascript bundles.
  // @see https://www.i18next.com/misc/creating-own-plugins#backend
  // @see https://webpack.js.org/guides/code-splitting/
  .use({
    type: 'backend',
    read<Namespace extends keyof typeof en>(
      language: string | any,
      namespace: Namespace,
      callback: (errorValue: unknown, translations: null | (typeof en)[Namespace]) => void
    ) {
      const load = localeLoaders[`./locales/${language.toLowerCase()}/${namespace}.json`];
      if (!load) {
        callback(new Error(`Missing locale ${language}/${namespace}`), null);
        return;
      }
      load()
        .then(resources => {
          callback(null, resources as (typeof en)[Namespace]);
        })
        .catch(error => {
          callback(error, null);
        });
    },
  })
  // i18next options: https://www.i18next.com/overview/configuration-options
  .init({
    debug: import.meta.env.DEV && !import.meta.env.UNDER_TEST,
    ns: sharedConfig.namespaces,
    defaultNS: sharedConfig.defaultNamespace,
    // Keeps the previously stored region-less "pt" preference on Portuguese.
    fallbackLng: { pt: ['pt-PT', 'en'], default: ['en'] },
    contextSeparator: sharedConfig.contextSeparator,
    supportedLngs: supportedCodes,
    // nonExplicitSupportedLngs: true,
    detection: { convertDetectedLanguage: toSupportedLanguage },
    interpolation: {
      escapeValue: false, // not needed for react as it escapes by default
    },
    returnEmptyString: false,
    // https://react.i18next.com/latest/i18next-instance
    // https://www.i18next.com/overview/configuration-options
    react: {
      useSuspense: false, // not needed as we cannot use suspend due to issues with Storybook
    },
    nsSeparator: '|',
    keySeparator: false,
  });

i18next.services.formatter?.add('date', (value, lng) =>
  new Intl.DateTimeFormat(lng).format(value as Date | number)
);

export default i18next;
