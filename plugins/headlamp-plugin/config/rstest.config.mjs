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

export default defineConfig({
  plugins: [
    pluginReact({ swcReactOptions: { throwIfNamespace: false } }),
    pluginSvgr({
      svgrOptions: {
        exportType: 'default',
        prettier: false,
        svgo: false,
        titleProp: true,
        ref: true,
      },
    }),
  ],
  globals: true,
  testEnvironment: 'jsdom',
  setupFiles: [fileURLToPath(new URL('./setupTests.js', import.meta.url))],
  source: {
    define: {
      global: 'globalThis',
    },
  },
  resolve: {
    aliasStrategy: 'prefer-alias',
    alias: {
      '@kinvolk/headlamp-plugin/lib/k8s': fileURLToPath(new URL('../lib/lib/k8s', import.meta.url)),
      '@kinvolk/headlamp-plugin/lib/K8s': fileURLToPath(new URL('../lib/lib/k8s', import.meta.url)),
    },
  },
});
