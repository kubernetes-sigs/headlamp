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

import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import { svgTestTransform } from './vitest-svg-transform.mjs';

export default defineConfig({
  plugins: [svgTestTransform({ componentByDefault: true })],
  define: {
    global: 'globalThis',
  },
  resolve: {
    alias: [
      {
        find: /^@kinvolk\/headlamp-plugin\/lib\/[Kk]8s(\/.+)?$/,
        replacement: fileURLToPath(new URL('../lib/lib/k8s', import.meta.url)) + '$1',
      },
    ],
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: import.meta.dirname + '/setupTests.js',
  },
});
