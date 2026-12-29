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

import { defineConfig } from '@rstest/core';
import { pluginReact } from '@rsbuild/plugin-react';
import { pluginSvgr } from '@rsbuild/plugin-svgr';
import { fileURLToPath } from 'node:url';

const fromHere = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  plugins: [
    pluginReact({ swcReactOptions: { throwIfNamespace: false } }),
    pluginSvgr({
      svgrOptions: {
        prettier: false,
        svgo: false,
        titleProp: true,
        ref: true,
      },
    }),
  ],
  globals: true,
  testEnvironment: 'jsdom',
  setupFiles: ['./src/setupTests.ts'],
  restoreMocks: false,
  source: {
    define: {
      global: 'globalThis',
      'import.meta.env.DEV': 'true',
      'import.meta.env.NODE_ENV': '"test"',
      'import.meta.env.UNDER_TEST': 'true',
    },
  },
  resolve: {
    dedupe: ['react', 'react-dom', 'react-redux'],
    alias: {
      history: fromHere('./src/lib/router/history.ts'),
      'react-router': fromHere('./node_modules/react-router/esm/react-router.js'),
      'react-router-dom': fromHere('./node_modules/react-router-dom/esm/react-router-dom.js'),
      'monaco-editor': fromHere('./node_modules/monaco-editor/esm/vs/editor/editor.api.js'),
    },
  },
  coverage: {
    provider: 'istanbul',
    reporters: [['text', { maxCols: 200 }], 'html'],
    exclude: ['node_modules/**', 'build/**', 'src/**/*.stories*.{js,jsx,ts,tsx}'],
    include: ['src/**/*.{js,jsx,ts,tsx}'],
    thresholds: {
      statements: 63,
      branches: 56,
      functions: 59,
      lines: 64,
    },
  },
});
