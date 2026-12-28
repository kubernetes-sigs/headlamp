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

'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { createInstrumenter } = require('istanbul-lib-instrument');

function collectJsFiles(directory, results) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(fullPath, results);
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.js') &&
      !entry.name.endsWith('.test.js') &&
      !entry.name.endsWith('.e2e.js')
    ) {
      results.push(fs.realpathSync(fullPath));
    }
  }
}

function listCoverageTargets(root) {
  const targets = [];
  const indexEntry = path.join(root, 'dist', 'index.js');
  if (fs.existsSync(indexEntry)) {
    targets.push(fs.realpathSync(indexEntry));
  }
  collectJsFiles(path.join(root, 'dist', 'bin'), targets);
  collectJsFiles(path.join(root, 'dist', 'src'), targets);
  return targets.sort();
}

const coverageDirectory = process.env.PLUGINCTL_COVERAGE_DIRECTORY;
if (coverageDirectory) {
  const root = path.resolve(__dirname, '..');
  const allowed = new Set(listCoverageTargets(root));
  const instrumenter = createInstrumenter({ compact: false });
  const original = Module._extensions['.js'];
  const snapshotPath = path.join(coverageDirectory, `${process.pid}-${randomUUID()}.json`);

  const flushCoverage = () => {
    const data = globalThis.__coverage__;
    if (!data || Object.keys(data).length === 0) return;
    fs.mkdirSync(coverageDirectory, { recursive: true });
    fs.writeFileSync(snapshotPath, JSON.stringify(data));
  };

  Module._extensions['.js'] = function instrumentJs(module, filename) {
    let canonical = filename;
    try {
      canonical = fs.realpathSync(filename);
    } catch {
      // Fall back to the provided filename if realpath fails.
    }
    if (!allowed.has(canonical)) {
      return original(module, filename);
    }
    const source = fs.readFileSync(canonical, 'utf8');
    const instrumented = instrumenter.instrumentSync(source, canonical);
    module._compile(instrumented, filename);
  };

  globalThis.__pluginctlFlushCoverage = flushCoverage;
  process.once('exit', flushCoverage);
}

module.exports = { listCoverageTargets };
