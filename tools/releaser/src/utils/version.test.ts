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
import { isPrereleaseVersion, isValidVersion, sanitizeVersion } from './version.js';

test('accepts alpha, beta, and release candidate versions', () => {
  for (const version of [
    '0.47.0-alpha.1',
    '0.47.0-beta.1',
    '0.47.0-rc.1',
  ]) {
    assert.equal(isValidVersion(version), true, version);
  }
});

test('rejects malformed and unsupported prerelease forms', () => {
  for (const version of [
    '0.47.0alpha1',
    '0.47.0beta1',
    '0.47.0rc1',
    '0.47.0+rc.1',
    ' v0.47.0-rc.1',
  ]) {
    assert.equal(isValidVersion(version), false, version);
  }
});

test('sanitizes an optional tag prefix before validation', t => {
  t.mock.method(console, 'log', () => {});

  for (const version of [
    'v0.47.0-alpha.1',
    'v0.47.0-beta.1',
    'v0.47.0-rc.1',
  ]) {
    assert.equal(isValidVersion(sanitizeVersion(version)), true, version);
  }
});

test('classifies prerelease and stable versions', () => {
  assert.equal(isPrereleaseVersion('0.47.0-alpha.1'), true);
  assert.equal(isPrereleaseVersion('0.47.0-beta.1'), true);
  assert.equal(isPrereleaseVersion('0.47.0-rc.1'), true);
  assert.equal(isPrereleaseVersion('0.47.0'), false);
});
