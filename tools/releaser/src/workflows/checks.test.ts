// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkNotarization } from './checks.js';

test('two successful notarizations of one architecture cannot replace the other', () => {
  const x86 = 'verify-notarization (x86)';
  const arm = 'verify-notarization (arm64)';
  checkNotarization('123', [arm, 'build-mac', x86]);
  for (const jobs of [
    [x86, x86],
    [arm, arm],
    [x86, 'verify-notarization (arm64) skipped'],
  ]) {
    assert.throws(() => checkNotarization('123', jobs), /Mac run 123/);
  }
});
