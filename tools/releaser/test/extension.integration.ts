// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test, TestContext } from 'node:test';
import { root, Workspace } from './workspace.js';

const publish = 'Publish signed Docker extension';
const latest = 'headlamp-docker-extension:latest';
const files = ['docker-extension/Dockerfile', 'docker-extension/docker-compose.yml'];

test('the local docker-ext target ignores newer preview tags and honors an explicit release', t => {
  const w = new Workspace(t);
  w.git('init', '-q', '-b', 'main');
  w.git('commit', '--allow-empty', '--no-gpg-sign', '-qm', 'release');
  for (const tag of ['v1.8.0', 'v1.10.0', 'v2.0.0-rc.1']) w.git('tag', '--no-sign', tag);
  const args = ['-n', '-f', join(root, 'Makefile'), 'docker-ext'];
  const selected = w.run('make', args, { LATEST_TAG: undefined }).stdout;
  assert.match(selected, /headlamp-docker-extension:1\.10\.0/);
  assert.doesNotMatch(selected, /2\.0\.0-rc/);
  assert.match(
    w.run('make', [...args, 'LATEST_TAG=1.8.0']).stdout,
    /headlamp-docker-extension:1\.8\.0/
  );
});

/**
 * @param t Context owning the main and tagged source checkouts.
 * @returns Workspace, verified app coordinates and a runner sharing the same registry state.
 */
function fixture(t: TestContext) {
  const w = new Workspace(t);
  for (const file of files) {
    const contents = readFileSync(join(root, file));
    w.write(file, contents);
    w.write(`source/${file}`, contents);
  }
  for (const path of ['.', 'source']) {
    w.git('-C', path, 'init', '-q', '-b', 'main');
    w.git('-C', path, 'add', 'docker-extension');
    w.git('-C', path, 'commit', '--no-gpg-sign', '-qm', 'original');
  }
  const inputs = {
    GITHUB_REPOSITORY: 'kubernetes-sigs/headlamp',
    TAG: 'v1.2.3',
    SOURCE_COMMIT: w.git('-C', 'source', 'rev-parse', 'HEAD'),
    DIGEST: `sha256:${'a'.repeat(64)}`,
    EXT: `sha256:${'b'.repeat(64)}`,
  };
  w.tool(
    'gh',
    `
    const args = process.argv.slice(2);
    const assert = require('node:assert/strict');
    if (args[0] === 'api') {
      assert(args[3].endsWith('/releases/latest'));
      console.log(process.env.LATEST || 'v1.2.3');
    } else if (args[1] === 'create') {
      assert(!args.includes('--assignee'));
      require('node:fs').writeFileSync('pr', args[args.indexOf('--head') + 1], {flag: 'wx'});
    } else assert.deepEqual(args.slice(0, 2), ['pr', 'list']);
  `
  );
  // Files model immutable tags. A second build or a redundant promotion fails with EEXIST.
  w.tool(
    'docker',
    `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const args = process.argv.slice(2);
    const { DIGEST, EXT, REGISTRY_ERROR } = process.env;
    assert.equal(args[0], 'buildx');
    if (args[1] === 'create') process.exit(0);
    if (args[1] === 'build') {
      assert(args[args.indexOf('--output')+1].includes('push-by-digest=true'));
      assert.equal(args.at(-1), 'source/docker-extension');
      for (const path of ${JSON.stringify(files)}) {
        assert(fs.readFileSync('source/' + path, 'utf8').includes('v1.2.3@' + DIGEST));
      }
      fs.writeFileSync('built', EXT, {flag: 'wx'});
      fs.writeFileSync(args[args.indexOf('--metadata-file')+1], JSON.stringify({'containerimage.digest': EXT}));
    } else if (args[2] === 'inspect') {
      const ref = args[3].split('/').pop();
      if (REGISTRY_ERROR || !fs.existsSync(ref)) {
        console.error(REGISTRY_ERROR || ref + ': not found');
        process.exit(1);
      }
      console.log(JSON.stringify({digest: fs.readFileSync(ref, 'utf8')}));
    } else {
      assert.deepEqual(args.slice(1, 4), ['imagetools','create','--tag']);
      const [image, sha] = args[5].split('@');
      assert(args[4].startsWith(image + ':'));
      if (image.startsWith('docker.io')) {
        assert(fs.existsSync('verified'));
        assert.equal(sha, EXT);
      }
      fs.writeFileSync(args[4].split('/').pop(), sha, {flag: 'wx'});
    }
  `
  );
  w.tool(
    'cosign',
    `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const claims = args.filter((_, i) => args[i-1] === '-a');
    assert(args.at(-1).endsWith('@' + process.env.EXT));
    assert(claims.includes('headlamp-digest=' + process.env.DIGEST));
    assert(claims.includes('headlamp-commit=' + process.env.SOURCE_COMMIT));
    assert(claims.includes('headlamp-tag=' + process.env.TAG));
    if (args[0] === 'sign') fs.writeFileSync('signed', JSON.stringify(claims), {flag:'wx'});
    else {
      assert.equal(args[0], 'verify');
      const policy = new RegExp(args[args.indexOf('--certificate-identity-regexp') + 1]);
      const identity = 'https://github.com/kubernetes-sigs/headlamp/.github/workflows/docker-extension-release.yml@refs/';
      assert(policy.test(identity + 'heads/main') && policy.test(identity + 'tags/v1.2.3'));
      assert(!policy.test(identity + 'heads/other') && !policy.test(identity + 'tags/v1.2.4'));
      assert.deepEqual(claims, JSON.parse(fs.readFileSync('signed')), 'Signature source mismatch');
      fs.writeFileSync('verified', 'yes');
    }
  `
  );
  /**
   * @param title Docker extension workflow step.
   * @param changes Event or registry overrides for one invocation.
   * @param success Whether the step should finish normally.
   * @returns Combined workflow diagnostics.
   */
  function step(title: string, changes: NodeJS.ProcessEnv = {}, success = true) {
    const result = w.step('docker-extension-release', title, { ...inputs, ...changes }, success);
    return result.stdout + result.stderr;
  }
  return { w, inputs, step };
}

test('both stable events reuse one signed extension and repair a missed latest promotion', t => {
  const { w, inputs, step } = fixture(t);
  for (const event of ['workflow_run', 'workflow_dispatch']) {
    step('Promote the signed digest', { GITHUB_EVENT_NAME: event });
    step(publish, { GITHUB_EVENT_NAME: event });
  }
  assert.equal(w.read('headlamp:latest'), inputs.DIGEST);
  assert.equal(w.read('headlamp-docker-extension:1.2.3'), inputs.EXT);
  assert.equal(w.read(latest), inputs.EXT);
  unlinkSync(w.path(latest));
  step(publish);
  assert.equal(w.read(latest), inputs.EXT);
  assert.match(
    step(publish, { DIGEST: `sha256:${'c'.repeat(64)}` }, false),
    /Signature source mismatch/
  );
});

test('registry errors, stale sources and invalid releases cannot start an extension build', t => {
  const { w, step } = fixture(t);
  for (const [change, reason] of [
    [{ REGISTRY_ERROR: 'unauthorized' }, /unauthorized/],
    [{ LATEST: 'v1.2.4' }, /no longer/],
    [{ SOURCE_COMMIT: 'moved' }, /checkout/],
    [{ DIGEST: 'bad' }, /invalid image/],
    [{ GITHUB_REPOSITORY: 'example/headlamp' }, /Not an upstream stable/],
    [{ TAG: 'v1.2.3-rc.1' }, /Not an upstream stable/],
  ] as const)
    assert.match(step(publish, change, false), reason);
  w.write('source/docker-extension/Dockerfile', 'FROM scratch');
  assert.match(step(publish, {}, false), /Missing Headlamp/);
  assert(!existsSync(w.path('built')));
});

test('the Docker extension update pushes both pins once to a real local remote', t => {
  const { w, inputs, step } = fixture(t);
  w.git('init', '--bare', '-q', 'origin.git');
  w.git('remote', 'add', 'origin', w.path('origin.git'));
  for (let i = 0; i < 2; i++) step('Bump Headlamp version and open a PR');
  const branch = w.read('pr');
  assert.equal(branch, 'hl-ci-update_docker_extension_headlamp_v1.2.3');
  for (const file of files) {
    assert(
      w.git('--git-dir=origin.git', 'show', `${branch}:${file}`).includes(`v1.2.3@${inputs.DIGEST}`)
    );
  }
});
