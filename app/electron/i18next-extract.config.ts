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

import * as path from 'path';
import sharedConfig from '../../frontend/src/i18n/i18nextSharedConfig.mjs';
import { createDefaultValuePlugin } from '../../plugins/headlamp-plugin/config/extraction-defaults.cjs';
import { CURRENT_LOCALES, LOCALES_DIR } from './i18n-helper';

export default {
  locales: CURRENT_LOCALES.length > 0 ? CURRENT_LOCALES : ['en'],
  plugins: [createDefaultValuePlugin()],
  extract: {
    input: ['electron/**/*.{ts,tsx}'],
    ignore: ['electron/**/*.test.{ts,tsx}'],
    nsSeparator: '|',
    keySeparator: false,
    defaultNS: 'app',
    primaryLanguage: 'en',
    // The frontend's catalogs are in the same folders, so without this their keys
    // would be removed as unused. i18next-parser left *_old files behind.
    ignoreNamespaces: [...sharedConfig.namespaces.filter(ns => ns !== 'app'), '*_old'],
    removeUnusedKeys: true,
    // Code-unit order. `true` depends on the machine's locale, which would fail --ci.
    sort: 'locize',
    contextSeparator: sharedConfig.contextSeparator,
    output: path.join(LOCALES_DIR, '{{language}}/{{namespace}}.json'),
    defaultValue: (key: string, _namespace: string, locale: string, value: string) =>
      locale === 'en' ? value ?? key : '',
  },
};
