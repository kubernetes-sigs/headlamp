// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { releaseRow, Workspace } from './workspace.js';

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

/**
 * @param w Workspace where the selection step reads Chart.yaml.
 * @param version Chart version as a YAML scalar.
 * @param appVersion Application version as a YAML scalar.
 */
function chart(w: Workspace, version: string, appVersion: string) {
  w.write(
    'charts/headlamp/Chart.yaml',
    `name: headlamp\nversion: ${version}\nappVersion: ${appVersion}\n`
  );
}

test('chart release waits for both image and app publication in either order', t => {
  const w = new Workspace(t);
  const tag = 'v0.47.0';
  const published = releaseRow(tag);
  const unpublished = JSON.stringify({ ...JSON.parse(published), published_at: null });
  chart(w, '0.47.1', '"0.47.0"');
  w.tool(
    'gh',
    `
    const args = process.argv.slice(2).join(' ');
    if (args.includes('branch=v0.47.0')) console.log(process.env.RUNS);
    else if (/--paginate.*headlamp\\/releases/.test(args)) console.log(process.env.RELEASES);
    else process.exit(1);
  `
  );
  outputs(
    w,
    'helm-chart-release',
    'Check chart image build',
    {
      RUNS: 'unknown',
      GITHUB_EVENT_NAME: 'push',
      RELEASES: published,
    },
    false
  );
  for (const [event, requested, runs, releases, expected] of [
    ['push', '', '1', '', ''],
    ['push', '', '1', releaseRow('v0.46.0'), ''],
    ['push', '', '1', unpublished, ''],
    ['workflow_run', tag, '1', releaseRow(tag, true), ''],
    ['workflow_run', tag, '1', releaseRow(tag, false, true), ''],
    ['workflow_run', tag, '1', releaseRow('v0.46.0'), ''],
    ['workflow_dispatch', tag, '1', published, 'ready=true'],
    ['workflow_dispatch', tag, '0', published, ''],
    ['workflow_run', tag, '0', published, 'ready=true'],
    ['workflow_run', 'v0.46.1', '1', published, ''],
    ['workflow_dispatch', 'v0.46.1', '1', published, ''],
    ['workflow_dispatch', '', '1', published, 'ready=true'],
  ]) {
    assert.equal(
      outputs(w, 'helm-chart-release', 'Check chart image build', {
        GITHUB_EVENT_NAME: event,
        TRIGGERED_TAG: requested,
        RUNS: runs,
        RELEASES: releases,
      }),
      expected
    );
  }
});

test('both chart and app versions must be stable, including quoted YAML scalars', t => {
  const w = new Workspace(t);
  for (const [version, appVersion, blocked] of [
    ['"0.47.0"', "'0.47.0'", 'false'],
    ['0.47.0-beta.1', '0.47.0', 'true'],
    ['0.47.0', '"0.47.0-rc.1"', 'true'],
    ['0.47.0', '"0.47.0 candidate"', 'true'],
    ['0.47.0', '', 'true'],
  ]) {
    chart(w, version, appVersion);
    assert.equal(
      outputs(w, 'helm-chart-release', 'Validate stable chart versions', {}),
      `has-unstable-version=${blocked}`
    );
  }
});
