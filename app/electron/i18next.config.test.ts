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

import { describe, expect, it } from 'vitest';
import i18n from './i18next.config';

describe('electron i18n', () => {
  it.each(['pt-PT', 'pt-BR'])('loads the %s catalog instead of falling back', async locale => {
    await i18n.changeLanguage(locale);

    expect(i18n.t('File')).not.toBe('File');
  });

  it('formats dates with the locale', () => {
    const date = new Date(Date.UTC(2024, 0, 2));

    expect(i18n.t('{{date, date}}', { date, lng: 'de' })).toBe(
      new Intl.DateTimeFormat('de').format(date)
    );
  });
});
