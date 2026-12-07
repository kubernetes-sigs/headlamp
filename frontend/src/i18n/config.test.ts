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

import i18next, { resolveSupportedLanguage } from './config';

describe('i18n configuration', () => {
  // "pt" is the region-less preference stored by earlier versions.
  it.each([
    ['pt-PT', 'pt-PT'],
    ['pt-BR', 'pt-BR'],
    ['pt', 'pt-PT'],
  ])('loads translations for %s', async (locale, expectedResolved) => {
    await i18next.changeLanguage(locale);

    expect(i18next.t('Close')).toBe('Fechar');
    // Components localize Material UI, tables and plugins off the resolved variant.
    expect(i18next.resolvedLanguage).toBe(expectedResolved);
  });

  it.each([
    ['de-DE', 'de'],
    ['es-ES', 'es'],
    ['zh-HK', 'zh'],
    ['zh-TW', 'zh-TW'],
    ['pt-BR', 'pt-BR'],
    ['pt-PT', 'pt-PT'],
    ['pt', 'pt-PT'],
    ['en-US', 'en'],
  ])('normalizes detected regional locale %s to %s', (detected, expected) => {
    expect(resolveSupportedLanguage(detected)).toBe(expected);
  });

  it('prefers regional browser language over later English fallback during detection', async () => {
    const detector = i18next.services.languageDetector;
    const originalLanguages = navigator.languages;
    const originalLanguage = navigator.language;
    localStorage.removeItem('i18nextLng');
    document.documentElement.lang = 'en';

    Object.defineProperty(navigator, 'languages', {
      configurable: true,
      value: ['de-DE', 'en'],
    });
    Object.defineProperty(navigator, 'language', {
      configurable: true,
      value: 'de-DE',
    });

    try {
      const detected = detector.detect();
      expect(detected[0]).toBe('de');

      await i18next.changeLanguage(detected[0]);
      expect(i18next.resolvedLanguage).toBe('de');
      expect(i18next.t('Close')).toBe('Schließen');
    } finally {
      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        value: originalLanguages,
      });
      Object.defineProperty(navigator, 'language', {
        configurable: true,
        value: originalLanguage,
      });
    }
  });
});
