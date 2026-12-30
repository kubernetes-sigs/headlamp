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

import i18next from './config';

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
});

describe('browser language detection', () => {
  const pageLang = document.documentElement.lang;

  beforeEach(() => {
    localStorage.clear();
    window.history.replaceState({}, '', '/');
    // Like the lang attribute of index.html, which the detector reads last.
    document.documentElement.lang = 'en';
  });

  afterEach(() => {
    testRunner.restoreAllMocks();
  });

  afterAll(async () => {
    // changeLanguage saves the language again, so it comes before the clear.
    await i18next.changeLanguage('en');
    localStorage.clear();
    document.documentElement.lang = pageLang;
  });

  async function detect(browserLanguages: string[]) {
    testRunner.spyOn(window.navigator, 'languages', 'get').mockReturnValue(browserLanguages);
    testRunner.spyOn(window.navigator, 'language', 'get').mockReturnValue(browserLanguages[0]);
    // Runs the detector again on the shared instance.
    await i18next.changeLanguage();
    return i18next.language;
  }

  it.each([
    [['en-CH', 'de'], 'en'],
    [['en-GB', 'fr'], 'en'],
    [['de-CH'], 'de'],
    [['es-ES'], 'es'],
    [['zh-CN', 'en'], 'zh'],
    [['zh-HK'], 'zh-TW'],
    [['zh-Hans-HK'], 'zh'],
    [['pt-BR-u-nu-latn'], 'pt-BR'],
    [['iw'], 'he'],
    [['pt', 'pt-BR'], 'pt-BR'],
    [['pt-BR', 'pt'], 'pt-BR'],
    [['de-DE'], 'de'],
    [['fr-FR', 'en-US'], 'fr'],
    [['xx', 'yy-ZZ'], 'en'],
  ])('follows the first browser language for %j', async (browserLanguages, expected) => {
    expect(await detect(browserLanguages)).toBe(expected);
    expect(localStorage.getItem('i18nextLng')).toBe(expected);
  });

  it('keeps a language already saved', async () => {
    localStorage.setItem('i18nextLng', 'fr');

    expect(await detect(['de-CH'])).toBe('fr');
  });

  it('maps the lng query parameter', async () => {
    window.history.replaceState({}, '', '/?lng=de-CH');

    expect(await detect(['en'])).toBe('de');
  });

  it('keeps cimode', async () => {
    expect(await detect(['cimode'])).toBe('cimode');
  });
});
