#!/usr/bin/env node

/*
 * Copyright 2026 The Kubernetes Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Resolves and runs the TypeScript compiler installed in pluginctl itself.
 *
 * @param cwd - pluginctl package directory.
 * @param run - Injected command runner, primarily for tests.
 * @returns `true` when the build ran and `false` when the compiler is absent.
 */
function prepare(cwd = process.cwd(), run = execFileSync) {
  const compiler = path.join(cwd, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!fs.existsSync(compiler)) {
    return false;
  }

  fs.rmSync(path.join(cwd, 'dist'), { recursive: true, force: true });
  run(process.execPath, [compiler, '-p', 'tsconfig.build.json'], {
    cwd,
    stdio: 'inherit',
  });
  return true;
}

if (require.main === module) {
  prepare();
}

module.exports = { prepare };
