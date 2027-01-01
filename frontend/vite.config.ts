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

import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import svgr from 'vite-plugin-svgr';

const lazyDatePickersPath = resolve(
  process.cwd(),
  'src/components/common/Table/lazyDatePickers.tsx'
);

// Use environment variable for backend port, defaulting to 4466
const backendPort = process.env.HEADLAMP_PORT || '4466';
const backendTarget = `http://localhost:${backendPort}`;
const underTest = process.env.UNDER_TEST === 'true' || process.env.VITEST === 'true';
const serverBase = process.env.PUBLIC_URL?.startsWith('/')
  ? process.env.PUBLIC_URL.replace(/\/+$/, '')
  : '';
const encodedClusterPrefix = `${serverBase}/encoded-clusters/`.replace(
  /[.*+?^${}()|[\]\\]/g,
  '\\$&'
);

export default defineConfig({
  define: {
    global: 'globalThis',
    'import.meta.env.UNDER_TEST': JSON.stringify(underTest),
  },
  envPrefix: 'REACT_APP_',
  base: process.env.PUBLIC_URL,
  resolve: {
    alias: [
      {
        find: /^history$/,
        replacement: resolve(process.cwd(), 'src/lib/router/history.ts'),
      },
      {
        find: /^@mui\/x-date-pickers\/(DatePicker|DateTimePicker|TimePicker)$/,
        replacement: lazyDatePickersPath,
      },
    ],
  },
  server: {
    port: 3000,
    proxy: {
      '/api': {
        target: backendTarget,
        changeOrigin: true,
      },
      '/clusters': {
        target: backendTarget,
        changeOrigin: true,
      },
      [`^${encodedClusterPrefix}[^/]+/(?:oidc-logout(?:/redirect)?|clear-token)(?:\\?|$)`]: {
        target: backendTarget,
        changeOrigin: true,
      },
      '/plugins': {
        target: backendTarget,
        changeOrigin: true,
      },
      '/config': {
        target: backendTarget,
        changeOrigin: true,
      },
      '/auth/': {
        target: backendTarget,
        changeOrigin: true,
      },
      '/oidc': {
        target: backendTarget,
        changeOrigin: true,
      },
      '/oidc-callback': {
        target: backendTarget,
        changeOrigin: true,
      },
      '/wsMultiplexer': {
        target: backendTarget,
        changeOrigin: true,
        ws: true,
      },
      '/externalproxy': {
        target: backendTarget,
        changeOrigin: true,
      },
      '/drain-node': {
        target: backendTarget,
        changeOrigin: true,
      },
      '/drain-node-status': {
        target: backendTarget,
        changeOrigin: true,
      },
      '/parseKubeConfig': {
        target: backendTarget,
        changeOrigin: true,
      },
      '/cluster': {
        target: backendTarget,
        changeOrigin: true,
      },
      '/metrics': {
        target: backendTarget,
        changeOrigin: true,
      },
    },
    cors: true,
  },
  optimizeDeps: {
    esbuildOptions: {
      // Inject process into dependencies without assigning it to globalThis.
      inject: [fileURLToPath(new URL('./scripts/browserProcessShim.js', import.meta.url))],
    },
  },
  plugins: [
    svgr({
      svgrOptions: {
        prettier: false,
        svgo: false,
        svgoConfig: {
          plugins: [{ removeViewBox: false }],
        },
        titleProp: true,
        ref: true,
      },
    }),
    react(),
    nodePolyfills({
      include: ['process', 'buffer', 'stream'],
      // Go's WASM runtime needs to initialize its own browser-global process.
      // Keep Rollup's module-local injection for production builds.
      globals: { process: 'build' },
    }),
    // Make sure we copy the minified monaco-editor source into the static folder
    // since it's loaded dynamically and not bundled via ESM. We do it this way
    // to support setting the localization language
    viteStaticCopy({
      targets: [
        {
          src: 'node_modules/monaco-editor/min/vs',
          dest: 'assets', // copies to assets/vs
        },
      ],
    }),
  ],
  build: {
    outDir: 'build',
    commonjsOptions: {
      transformMixedEsModules: true,
    },
    rollupOptions: {
      // Exclude @axe-core from production bundle
      external: ['@axe-core/react'],
      output: {
        manualChunks(id: string) {
          // Build smaller chunks for @mui, lodash, recharts
          if (id.includes('node_modules')) {
            if (id.includes('lodash')) {
              return 'vendor-lodash';
            }

            if (id.includes('@mui/material')) {
              return 'vendor-mui';
            }

            if (id.includes('recharts')) {
              return 'vendor-recharts';
            }
          }
        },
      },
    },
  },
});
