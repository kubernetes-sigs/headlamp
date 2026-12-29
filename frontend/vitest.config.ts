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

/// <reference types="vitest" />
import { defineConfig, mergeConfig } from 'vitest/config';
import { coverageConfigDefaults } from 'vitest/config';
import { svgTestTransform } from '../plugins/headlamp-plugin/config/vitest-svg-transform.mjs';

export default mergeConfig(
  defineConfig({
    define: {
      global: 'globalThis',
      'import.meta.env.UNDER_TEST': JSON.stringify(true),
    },
    plugins: [svgTestTransform()],
  }),
  defineConfig({
    test: {
      globals: true,
      environment: 'jsdom',
      alias: [
        {
          find: /^history$/,
          replacement: __dirname + '/src/lib/router/history.ts',
        },
        {
          find: /^react-router$/,
          replacement: __dirname + '/node_modules/react-router/esm/react-router.js',
        },
        {
          find: /^react-router-dom$/,
          replacement: __dirname + '/node_modules/react-router-dom/esm/react-router-dom.js',
        },
        {
          find: /^monaco-editor$/,
          replacement: __dirname + '/node_modules/monaco-editor/esm/vs/editor/editor.api',
        },
      ],
      server: {
        deps: {
          inline: ['history', 'react-router', 'react-router-dom'],
        },
      },
      fakeTimers: {
        toFake: ['Date', 'setTimeout', 'clearTimeout'],
      },
      coverage: {
        provider: 'istanbul',
        reporter: [['text', { maxCols: 200 }], ['html']],
        exclude: [
          ...coverageConfigDefaults.exclude,
          'node_modules/**',
          'build/**',
          'src/**/*.stories*.{js,jsx,ts,tsx}',
        ],
        include: ['src/**/*.{js,jsx,ts,tsx}'],
        thresholds: {
          statements: 63,
          branches: 56,
          functions: 59,
          lines: 64,
        },
      },
      restoreMocks: false,
      setupFiles: ['./src/setupTests.ts'],
    },
  })
);
