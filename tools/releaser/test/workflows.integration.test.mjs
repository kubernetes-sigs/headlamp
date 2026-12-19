// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Node collects coverage from the compiled steps spawned by the workflow harness.
test('release workflow integration', () => {
  const suite = fileURLToPath(new URL('./test-release-provenance.py', import.meta.url));
  execFileSync('python3', [suite], { stdio: 'inherit' });
});
