// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { releaseRow, Workspace } from './workspace.js';

const image = 'ghcr.io/headlamp-k8s/headlamp';
const latestStep = 'Get headlamp latest tag';
const imageWorkflows = ['pr-to-update-chart', 'docker-extension-release'];
const packageWorkflows = ['pr-to-update-choco', 'trigger-flatpak-update'];

/**
 * @param t Context owning the build's Actions environment file.
 * @param tag Version tag requested by the event.
 * @param aliases Manual aliases; undefined selects a tag push rather than a dispatch.
 * @param success Whether the workflow should accept the request.
 * @returns Selected container tags, or undefined when rejected.
 */
function selectTags(t: TestContext, tag: string, aliases?: string, success = true) {
  const w = new Workspace(t);
  w.step(
    'container-publish',
    'Figure out the tag based on event trigger',
    {
      REGISTRY: 'ghcr.io',
      IMAGE_NAME: 'headlamp-k8s/headlamp',
      TRIGGER: aliases === undefined ? 'push' : 'workflow_dispatch',
      GITHUB_REF_NAME: tag,
      INPUT_BUILD_TAG: tag,
      INPUT_CONTAINER_TAGS: aliases ?? '',
      GITHUB_ENV: w.path('env'),
    },
    success
  );
  if (!success) {
    assert.ok(!existsSync(w.path('env')));
    return;
  }
  return w.read('env').match(/^CONTAINER_TAGS=(.*)$/m)?.[1];
}

test('manual prerelease builds cannot retag stable images', t => {
  for (const channel of ['alpha', 'beta', 'rc']) {
    const tag = `v0.47.0-${channel}.1`;
    assert.equal(selectTags(t, tag), `${image}:${tag}`);
    assert.equal(selectTags(t, tag, ''), '');
    for (const alias of [tag, 'v0.46.0', 'latest', 'test', `${tag}, v0.47.0`]) {
      selectTags(t, tag, alias, false);
    }
  }
});

test('container builds cannot write latest or another release tag', t => {
  const tag = 'v0.47.0';
  assert.equal(selectTags(t, tag), `${image}:${tag}`);
  assert.equal(selectTags(t, tag, ''), '');
  assert.equal(selectTags(t, tag, 'test'), `${image}:test`);
  for (const alias of [
    'latest',
    tag,
    'v0.47.0-rc.1',
    'v0.46.0',
    'test, latest',
    'bad tag',
    'test, v0.47.0',
    'test, v0.47.0-beta.1',
  ]) {
    selectTags(t, tag, alias, false);
  }
  for (const invalid of ['vtest', 'v0.47.0rc1', 'v0.47.0-rc.01']) {
    selectTags(t, invalid, undefined, false);
  }
});

/**
 * @param w Workspace for a new local repository.
 * @param tags Git tags to place on its initial commit.
 */
function tagCommit(w: Workspace, ...tags: string[]) {
  w.git('init', '-q', '-b', 'main');
  w.git('commit', '--no-gpg-sign', '--allow-empty', '-qm', 'release');
  for (const tag of tags) w.git('tag', '--no-sign', tag);
}

test('container checkout requires the pushed commit and its app version to match the tag', t => {
  const w = new Workspace(t);
  w.git('init', '-q', '-b', 'main');
  w.git('remote', 'add', 'origin', '.');
  w.write('app/package.json', '{"version":"0.46.0"}');
  w.git('add', 'app/package.json');
  w.git('commit', '--no-gpg-sign', '-qm', 'stable');
  const stable = w.git('rev-parse', 'HEAD');
  w.git('tag', '--no-sign', 'v0.46.0');
  w.git('tag', '--no-sign', 'v0.47.0-rc.1');
  w.write('app/package.json', '{"version":"0.47.0-rc.2"}');
  w.git('commit', '--no-gpg-sign', '-qam', 'candidate');
  const candidate = w.git('rev-parse', 'HEAD');
  w.git('tag', '--no-sign', 'v0.47.0-rc.2');
  /**
   * @param tag Release tag requested by the event.
   * @param sha Commit reported by the push event.
   * @param success Whether the commit and version agree with the fetched tag.
   * @returns Checkout diagnostics and status.
   */
  const checkout = (tag: string, sha: string, success: boolean) =>
    w.step(
      'container-publish',
      'checkout to build branch',
      {
        GITHUB_ENV: w.path('env'),
        GITHUB_SHA: sha,
        BUILD_TAG: tag,
        GITHUB_EVENT_NAME: 'push',
        GIT_ALLOW_PROTOCOL: 'file',
      },
      success
    );
  assert.match(checkout('v0.46.0', candidate, false).stdout, /release tag moved/);
  assert.match(checkout('v0.47.0-rc.1', stable, false).stdout, /v0\.47\.0-rc\.1.*0\.46\.0/);
  assert.ok(!existsSync(w.path('env')));
  checkout('v0.46.0', stable, true);
  checkout('v0.47.0-rc.2', candidate, true);
  assert.equal(
    w.read('env'),
    `HEADLAMP_SOURCE_COMMIT=${stable}\nHEADLAMP_SOURCE_COMMIT=${candidate}\n`
  );
});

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

test('a manual build-only checkout uses the requested tag rather than the dispatch SHA', t => {
  const w = new Workspace(t);
  const tag = 'v0.47.0-rc.1';
  tagCommit(w, tag);
  w.git('remote', 'add', 'origin', '.');
  const tagged = w.git('rev-parse', 'HEAD');
  w.git('commit', '--no-gpg-sign', '--allow-empty', '-qm', 'later main');
  const selection = outputs(w, 'container-publish', 'Figure out the tag based on event trigger', {
    TRIGGER: 'workflow_dispatch',
    INPUT_BUILD_TAG: tag,
    INPUT_CONTAINER_TAGS: '',
    GITHUB_REF_NAME: 'main',
  });
  const selected = Object.fromEntries(selection.split('\n').map(line => line.split('=')));
  assert.equal(selected.CONTAINER_TAGS, '');
  const checkout = outputs(w, 'container-publish', 'checkout to build branch', {
    ...selected,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_SHA: w.git('rev-parse', 'HEAD'),
  });
  assert.equal(checkout, `HEADLAMP_SOURCE_COMMIT=${tagged}`);
  assert.equal(w.git('rev-parse', 'HEAD'), tagged);
});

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

test('stable distributions reject malformed and prerelease tags even on stable events', t => {
  const w = new Workspace(t);
  w.tool('gh', `console.log('v0.47.0')`);
  for (const workflow of [...imageWorkflows, ...packageWorkflows]) {
    for (const tag of [
      '',
      'v0.47.0-alpha.1',
      'v0.47.0-beta.1',
      'v0.47.0-rc.1',
      'v0.47.0rc1',
      'vtest',
    ]) {
      outputs(
        w,
        workflow,
        latestStep,
        {
          GITHUB_EVENT_NAME: imageWorkflows.includes(workflow) ? 'workflow_run' : 'release',
          RELEASE_TAG: tag,
          TRIGGERED_TAG: tag,
        },
        false
      );
    }
  }
});

for (const workflow of imageWorkflows) {
  test(`${workflow} requires publication and a signed build in either order`, t => {
    const imageDigest = `sha256:${'a'.repeat(64)}`;
    /**
     * @param event Actions trigger for this selection attempt.
     * @param latest GitHub Latest tag at the start of verification.
     * @param runs Successful build count or an invalid API response.
     * @param overrides Changes to the signature, expected digest or tag during selection.
     * @returns Digest and tag outputs when eligible, otherwise an empty string.
     */
    function select(
      event: string,
      latest: string,
      runs: number | 'invalid',
      overrides: NodeJS.ProcessEnv = {}
    ) {
      const w = new Workspace(t);
      tagCommit(w, 'v0.46.1', 'v0.47.0', 'v0.48.0');
      w.tool(
        'gh',
        `
        const args = process.argv.slice(2).join(' ');
        const env = process.env;
        if (args.includes('releases/latest')) {
          console.log(require('node:fs').existsSync('verified') ? env.AFTER_VERIFY : env.LATEST);
        } else if (/container-publish\\.yml\\/runs.*branch=v0\\.47\\.0.*head_sha=.*status=success/.test(args)) {
          console.log(env.RUNS);
        } else if (args.includes('commits/refs/tags/v0.47.0')) {
          console.log(env.MOVED === 'true' ? 'changed' : env.COMMIT);
        } else process.exit(1);
      `
      );
      w.tool(
        'cosign',
        `
        const assert = require('node:assert/strict');
        const args = process.argv.slice(2);
        assert.deepEqual(args.slice(0, 2), ['verify', '${image}:v0.47.0']);
        assert.equal(args[args.indexOf('--certificate-github-workflow-sha') + 1], process.env.COMMIT);
        if (process.env.SIGNED === 'false') process.exit(1);
        require('node:fs').writeFileSync('verified', '');
        console.log(JSON.stringify([{critical: {image: {'docker-manifest-digest': process.env.DIGEST}}}]));
      `
      );
      const success =
        runs !== 'invalid' && !overrides.DIGEST && !overrides.SIGNED && !overrides.MOVED;
      const result = outputs(
        w,
        workflow,
        latestStep,
        {
          GITHUB_EVENT_NAME: event,
          TRIGGERED_TAG: 'v0.47.0',
          COMMIT: w.git('rev-parse', 'HEAD'),
          LATEST: latest,
          RUNS: String(runs),
          SIGNED: 'true',
          AFTER_VERIFY: latest,
          DIGEST: imageDigest,
          MOVED: 'false',
          ...overrides,
        },
        success
      );
      if (!result) return '';
      const [commit, ...rest] = result.split('\n');
      assert.match(commit, /^commit=[0-9a-f]{40}$/);
      return rest.join('\n');
    }
    const ready = `digest=${imageDigest}\ntag=v0.47.0`;
    assert.equal(select('workflow_run', 'v0.46.1', 1), '');
    assert.equal(select('workflow_dispatch', 'v0.47.0', 1), ready);
    assert.equal(select('workflow_dispatch', 'v0.47.0', 0), '');
    assert.equal(select('workflow_run', 'v0.47.0', 1), ready);
    assert.equal(select('workflow_run', 'v0.48.0', 1), '');
    assert.equal(select('workflow_run', 'v0.47.0', 1, { AFTER_VERIFY: 'v0.48.0' }), '');
    select('workflow_run', 'v0.47.0', 'invalid');
    select('workflow_run', 'v0.47.0', 1, { DIGEST: 'sha256:short' });
    select('workflow_run', 'v0.47.0', 1, { SIGNED: 'false' });
    select('workflow_run', 'v0.47.0', 1, { MOVED: 'true' });
  });
}

for (const workflow of packageWorkflows) {
  test(`${workflow} follows published Latest rather than newer unpublished tags`, t => {
    const w = new Workspace(t);
    w.tool('gh', `console.log(process.env.LATEST)`);
    outputs(
      w,
      workflow,
      latestStep,
      {
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        TRIGGERED_TAG: '',
        LATEST: 'v0.47.0-rc.1',
      },
      false
    );
    tagCommit(w, 'v0.46.1', 'v0.47.0');
    for (const [event, tag, latest, expected] of [
      ['release', 'v0.46.1', 'v0.47.0', ''],
      ['release', 'v0.47.0', 'v0.46.1', ''],
      ['release', 'v0.47.0', 'v0.47.0', 'tag=v0.47.0'],
      ['workflow_dispatch', '', 'v0.46.1', 'tag=v0.46.1'],
      ['workflow_dispatch', 'v0.46.1', 'v0.47.0', ''],
      ['workflow_dispatch', 'v0.47.0', 'v0.47.0', 'tag=v0.47.0'],
    ]) {
      assert.equal(
        outputs(w, workflow, latestStep, {
          GITHUB_EVENT_NAME: event,
          TRIGGERED_TAG: tag,
          LATEST: latest,
        }),
        expected
      );
    }
  });
}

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

test('chart updates skip newer chart or app versions on main', t => {
  const w = new Workspace(t);
  for (const [version, app] of [
    ['0.10.0', '0.9.0'],
    ['0.9.0', '0.10.0'],
  ]) {
    chart(w, `"${version}"`, app);
    const before = w.read('charts/headlamp/Chart.yaml');
    outputs(w, 'pr-to-update-chart', 'Update Headlamp version in charts', {
      LATEST_HEADLAMP_TAG: 'v0.9.0',
    });
    assert.equal(w.read('charts/headlamp/Chart.yaml'), before);
  }
});

test('chart updates reject invalid targets and unrelated prerelease charts', t => {
  const w = new Workspace(t);
  for (const tag of ['0.47.0', 'v0.47.0-rc.1', 'v0.48.0']) {
    chart(w, '0.47.0-rc.1', '0.47.0-rc.1');
    outputs(
      w,
      'pr-to-update-chart',
      'Update Headlamp version in charts',
      { LATEST_HEADLAMP_TAG: tag },
      false
    );
  }
});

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
