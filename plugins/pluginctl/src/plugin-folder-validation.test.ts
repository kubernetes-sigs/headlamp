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

import type { hasCorePluginFiles as hasCorePluginFilesType } from './plugin-management';

export {};

const fs = require('fs');
const os = require('os');
const path = require('path');
const { hasCorePluginFiles }: { hasCorePluginFiles: typeof hasCorePluginFilesType } = require('../dist/src/plugin-management');

let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-core-files-'));
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

function createBundle(name: string, packageJsonContent?: string, includeMain = true): string {
  const bundleDir = path.join(directory, name);
  fs.mkdirSync(bundleDir, { recursive: true });
  if (includeMain) {
    fs.writeFileSync(path.join(bundleDir, 'main.js'), '// plugin');
  }
  if (packageJsonContent !== undefined) {
    fs.writeFileSync(path.join(bundleDir, 'package.json'), packageJsonContent);
  }
  return bundleDir;
}

test('hasCorePluginFiles accepts a bundle with main.js and an object package.json', () => {
  const bundleDir = createBundle('valid', JSON.stringify({ name: 'test-plugin' }));
  expect(hasCorePluginFiles(bundleDir)).toBe(true);
});

test('hasCorePluginFiles rejects null, array, malformed JSON, or missing core files', () => {
  expect(hasCorePluginFiles(createBundle('null-json', 'null'))).toBe(false);
  expect(hasCorePluginFiles(createBundle('array-json', '[]'))).toBe(false);
  expect(hasCorePluginFiles(createBundle('broken-json', '{broken'))).toBe(false);
  expect(hasCorePluginFiles(createBundle('missing-main', '{}', false))).toBe(false);
  expect(hasCorePluginFiles(createBundle('missing-pkg', undefined, true))).toBe(false);
});
