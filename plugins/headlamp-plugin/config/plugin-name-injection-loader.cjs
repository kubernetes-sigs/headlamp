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

'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Inject a plugin package name into bare translation hook calls.
 *
 * @param {string} source - Source module text.
 * @returns {string} Source with namespaced translation calls when a package name is found.
 */
module.exports = function injectPluginName(source) {
  if (!source.includes('useTranslation')) return source;

  let currentDirectory = this.resourcePath ? path.dirname(this.resourcePath) : process.cwd();
  let pluginName;
  while (currentDirectory !== path.dirname(currentDirectory)) {
    const packagePath = path.join(currentDirectory, 'package.json');
    try {
      const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
      if (packageJson.name) {
        pluginName = packageJson.name;
        break;
      }
    } catch {
      // Keep looking for the nearest valid package.json.
    }
    currentDirectory = path.dirname(currentDirectory);
  }

  if (!pluginName) return source;
  return source.replaceAll(
    /\buseTranslation\(\s*\)/g,
    `useTranslation(${JSON.stringify(pluginName)})`
  );
};
