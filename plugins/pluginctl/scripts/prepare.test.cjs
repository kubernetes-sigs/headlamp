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

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { prepare } = require('./prepare.cjs');

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-prepare-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test('skips prepare when pluginctl has no local compiler', t => {
  const parent = fixture(t);
  const cwd = path.join(parent, 'pluginctl');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(parent, 'node_modules/typescript/bin'), { recursive: true });
  fs.writeFileSync(path.join(parent, 'node_modules/typescript/bin/tsc'), 'ancestor');
  let invoked = false;

  assert.equal(
    prepare(cwd, () => {
      invoked = true;
    }),
    false
  );
  assert.equal(invoked, false);
});

test('package includes the prepare script needed after packing', () => {
  const packageJson = require('../package.json');
  assert.ok(packageJson.files.includes('scripts/prepare.cjs'));
});

test('uses the package-local compiler instead of an ancestor', t => {
  const parent = fixture(t);
  const cwd = path.join(parent, 'pluginctl');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(cwd, 'node_modules/typescript/bin'), { recursive: true });
  fs.mkdirSync(path.join(parent, 'node_modules/typescript/bin'), { recursive: true });
  fs.writeFileSync(path.join(parent, 'node_modules/typescript/bin/tsc'), 'ancestor');
  const compiler = path.join(cwd, 'node_modules/typescript/bin/tsc');
  fs.writeFileSync(compiler, 'local');
  fs.writeFileSync(path.join(cwd, 'tsconfig.build.json'), '{}');
  let invocation;

  assert.equal(
    prepare(cwd, (command, args, options) => {
      invocation = { command, args, options };
    }),
    true
  );
  assert.equal(invocation.command, process.execPath);
  assert.deepEqual(invocation.args, [compiler, '-p', 'tsconfig.build.json']);
  assert.equal(invocation.options.cwd, cwd);
});

test('removes dist and propagates compiler failures', t => {
  const cwd = fixture(t);
  fs.mkdirSync(path.join(cwd, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'dist/old.js'), 'old');
  fs.mkdirSync(path.join(cwd, 'node_modules/typescript/bin'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'node_modules/typescript/bin/tsc'), 'local');
  fs.writeFileSync(path.join(cwd, 'tsconfig.build.json'), '{}');

  assert.throws(
    () =>
      prepare(cwd, () => {
        throw new Error('compiler failed');
      }),
    /compiler failed/
  );
  assert.equal(fs.existsSync(path.join(cwd, 'dist')), false);
});
