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

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginNodePolyfill } from '@rsbuild/plugin-node-polyfill';
import { pluginReact } from '@rsbuild/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default {
  stories: [
    '../../../../../src/**/*.stories.mdx',
    '../../../../../src/**/*.stories.@(js|jsx|ts|tsx)',
  ],
  addons: ['@storybook/addon-links', '@storybook/addon-docs'],
  staticDirs: ['./public'],
  core: {
    disableTelemetry: true,
  },
  framework: {
    name: 'storybook-react-rsbuild',
    options: {},
  },
  typescript: {
    check: false,
  },

  rsbuildFinal: async config => {
    config.source ??= {};
    config.source.define = {
      ...config.source.define,
      'import.meta.env': JSON.stringify({
        NODE_ENV: process.env.NODE_ENV,
        UNDER_TEST: process.env.UNDER_TEST,
        DEV: process.env.DEV,
        STORYBOOK: process.env.STORYBOOK,
        FLATPAK_ID: process.env.FLATPAK_ID,
        REACT_APP_HEADLAMP_ENABLE_ROW_SELECTION:
          process.env.REACT_APP_HEADLAMP_ENABLE_ROW_SELECTION,
        REACT_APP_MULTI_HOME_ENABLED: process.env.REACT_APP_MULTI_HOME_ENABLED,
        REACT_APP_ENABLE_RECENT_CLUSTERS: process.env.REACT_APP_ENABLE_RECENT_CLUSTERS,
        REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER: process.env.REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER,
        REACT_APP_ENABLE_REACT_QUERY_DEVTOOLS: process.env.REACT_APP_ENABLE_REACT_QUERY_DEVTOOLS,
        REACT_APP_DEBUG_VERBOSE: process.env.REACT_APP_DEBUG_VERBOSE,
        REACT_APP_HEADLAMP_BACKEND_TOKEN: process.env.REACT_APP_HEADLAMP_BACKEND_TOKEN,
        PUBLIC_URL: process.env.PUBLIC_URL,
        REACT_APP_HEADLAMP_VERSION: process.env.REACT_APP_HEADLAMP_VERSION,
        REACT_APP_HEADLAMP_GIT_VERSION: process.env.REACT_APP_HEADLAMP_GIT_VERSION,
        REACT_APP_HEADLAMP_PRODUCT_NAME: process.env.REACT_APP_HEADLAMP_PRODUCT_NAME,
      }),
    };
    config.resolve ??= {};
    config.resolve.alias = {
      ...config.resolve.alias,
      '@kinvolk/headlamp-plugin/lib/k8s': path.resolve(
        __dirname,
        '../../../../../node_modules/@kinvolk/headlamp-plugin/lib/lib/k8s'
      ),
    };
    config.plugins = [
      ...(config.plugins || []),
      pluginReact(),
      pluginNodePolyfill({ include: ['process', 'path'] }),
    ];
    return config;
  },
};
