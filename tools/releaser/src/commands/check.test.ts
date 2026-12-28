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

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPrereleaseContainerImage } from './check.js';

test('verifies the versioned container image for a published prerelease', async t => {
  const checkedVersions: string[] = [];
  const warnings = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});

  const available = await checkPrereleaseContainerImage('0.47.0-rc.1', async version => {
    checkedVersions.push(version);
    return true;
  });

  assert.equal(available, true);
  assert.deepEqual(checkedVersions, ['0.47.0-rc.1']);
  assert.equal(warnings.mock.callCount(), 0);
});

test('warns when a published prerelease container image is unavailable', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});

  const available = await checkPrereleaseContainerImage('0.47.0-beta.1', async () => false);

  assert.equal(available, false);
  assert.equal(warnings.mock.callCount(), 1);
  assert.match(warnings.mock.calls[0].arguments.join(' '), /Container image v0\.47\.0-beta\.1/);
  assert.match(warnings.mock.calls[0].arguments.join(' '), /may have failed/);
});
