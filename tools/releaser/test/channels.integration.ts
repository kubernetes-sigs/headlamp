// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { Workspace } from './workspace.js';

/**
 * @param w Workspace containing Git refs and local command fixtures.
 * @param workflow Workflow basename.
 * @param step Display name of the selection step.
 * @param env Event-specific values passed by Actions.
 * @param success Whether to expect a successful selection rather than an error annotation.
 * @returns Step outputs and environment updates in write order.
 */
function outputs(
  w: Workspace,
  workflow: string,
  step: string,
  env: NodeJS.ProcessEnv,
  success = true
) {
  w.write('output', '');
  const result = w.step(
    workflow,
    step,
    {
      GITHUB_ENV: w.path('output'),
      GITHUB_OUTPUT: w.path('output'),
      GITHUB_REPOSITORY: 'kubernetes-sigs/headlamp',
      ...env,
    },
    success
  );
  if (!success) assert.match(result.stdout, /::error::/);
  return w.read('output').trim();
}

test('draft display names prefix only valid prereleases for older desktop clients', t => {
  const w = new Workspace(t);
  /**
   * @param version Release-name input.
   * @param success Whether the input is a valid release version.
   * @returns The display name output emitted by the draft workflow.
   */
  const display = (version: string, success = true) =>
    outputs(
      w,
      'draft-release',
      'Select release display name',
      { RELEASE_NAME: version },
      success
    ).split('\n')[0];
  for (const suffix of ['', '-alpha.1', '-beta.1', '-rc.0', '-rc.1']) {
    const version = `0.47.0${suffix}`;
    assert.equal(display(version), `name=${suffix ? 'headlamp-' : ''}${version}`);
  }
  for (const invalid of ['', 'v0.47.0', '0.47.0rc1', '0.47.0-rc.01', '0.47.0-01', '0.47.0+build']) {
    display(invalid, false);
  }
});
