/*
 * Copyright 2026 The Kubernetes Authors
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

// Temporary: the published SDK's Storybook still minifies its page, which needs
// html-minifier-terser. Delete this folder once this example uses a newer SDK.
import base from '@kinvolk/headlamp-plugin/config/.storybook/main.mjs';

export default {
  ...base,
  stories: ['../src/**/*.stories.@(js|jsx|ts|tsx)'],
  staticDirs: ['../node_modules/@kinvolk/headlamp-plugin/config/.storybook/public'],
  webpackFinal: async config => {
    const result = await base.webpackFinal(config);
    result.plugins = result.plugins.map(plugin =>
      plugin?.constructor?.name === 'HtmlWebpackPlugin'
        ? new plugin.constructor({ ...plugin.userOptions, minify: false })
        : plugin
    );
    return result;
  },
};
