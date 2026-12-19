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
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, TestContext } from 'node:test';
import timers from 'node:timers/promises';
import { Command } from 'commander';
import inquirer from 'inquirer';
import { requiredReleaseAssetNames } from '../utils/github.js';
import { registerReleaseWorkflows } from './release-workflows.js';

function run(...args: string[]) {
  const program = new Command().option('--repo <owner/name>').exitOverride().configureOutput({ writeErr: () => {} });
  registerReleaseWorkflows(program);
  return program.parseAsync(args, { from: 'user' });
}

function mockToken(t: TestContext) {
  const token = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test';
  t.after(() => {
    if (token === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = token;
  });
}

test('draft and upload dispatch the main workflows with the requested version and tested IDs', async t => {
  mockToken(t);
  const log = t.mock.method(console, 'log', () => {});
  const requests: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push([init.method, new URL(url).pathname, JSON.parse(String(init.body))]);
    return Response.json({ workflow_run_id: 987 });
  });
  await run('draft', 'v0.47.0-rc.1', '--force');
  await run('upload', '0.47.0-rc.1', '--run-ids', '101, 202,303', '--force');
  const base = '/repos/kubernetes-sigs/headlamp/actions/workflows';
  assert.deepEqual(requests, [
    ['POST', `${base}/draft-release.yml/dispatches`, {
      ref: 'main', inputs: { releaseName: '0.47.0-rc.1' }, return_run_details: true
    }],
    ['POST', `${base}/push-release-assets.yml/dispatches`, {
      ref: 'main', inputs: { release_name: '0.47.0-rc.1', run_ids: '101,202,303' }, return_run_details: true
    }]
  ]);
  assert.ok(log.mock.calls.some(call => String(call.arguments[0]).includes('/actions/runs/987')));
});

test('invalid inputs and declined confirmations never dispatch a release workflow', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected request'));
  t.mock.method(inquirer, 'prompt', async () => ({ confirmed: false }));
  await assert.rejects(run('draft', '0.47.0rc1'), /Invalid release version/);
  await assert.rejects(run('upload', '0.47.0'), /required option/);
  for (const ids of ['0', '12,12', '12,', '12,mac', '1,2,3,4']) {
    await assert.rejects(run('upload', '0.47.0', '--run-ids', ids), /distinct positive/);
  }
  await run('draft', '0.47.0');
  await run('prepare', '0.47.0');
  await run('upload', '0.47.0', '--run-ids', '101');
  assert.equal(fetch.mock.callCount(), 0);
});

function mockPreparation(t: TestContext, failedRun?: number, finishAfter: Record<number, number> = {}) {
  mockToken(t);
  const log = t.mock.method(console, 'log', () => {});
  t.mock.method(timers, 'setTimeout', async () => {});
  const dispatched: string[] = [];
  const uploads: { ids: string; completed: Set<number> }[] = [];
  const completed = new Set<number>();
  const polls = new Map<number, number>();
  const version = '0.47.0-rc.1';
  const branch = `hl-rc-${version}`;
  const release = {
    id: 42, name: `headlamp-${version}`, tag_name: `v${version}`, draft: true, prerelease: true,
    html_url: 'https://github.com/kubernetes-sigs/headlamp/releases/tag/untagged-abc123',
    assets: requiredReleaseAssetNames(version).map(name => ({ name, state: 'uploaded', size: 1 }))
  };
  const initialDraft = { ...release, assets: [] };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/releases')) {
      if (completed.has(105)) return Response.json([release]);
      return Response.json(completed.has(104) ? [initialDraft] : []);
    }
    if (path.endsWith(`/commits/${branch}`)) return Response.json({ sha: 'tested' });
    if (path.endsWith('/dispatches')) {
      const { ref, inputs } = JSON.parse(String(init.body));
      const workflow = path.split('/').at(-2)!;
      dispatched.push(workflow);
      if (workflow.startsWith('app-artifacts-')) {
        assert.equal(ref, branch);
        assert.equal(inputs.buildBranch, branch);
      } else if (workflow === 'draft-release.yml') {
        assert.equal(ref, 'main');
        assert.deepEqual(inputs, { releaseName: version });
      } else {
        assert.equal(workflow, 'push-release-assets.yml');
        assert.equal(ref, 'main');
        assert.equal(inputs.release_name, version);
        assert.ok(completed.has(104), 'Cannot upload before the draft succeeds');
        if (uploads.length) assert.ok(completed.has(104 + uploads.length), 'Uploads must not overlap');
        uploads.push({ ids: inputs.run_ids, completed: new Set(completed) });
      }
      return Response.json({ workflow_run_id: 100 + dispatched.length });
    }
    assert.match(path, /\/actions\/runs\/10[1-7]$/);
    const id = Number(path.split('/').pop());
    const count = (polls.get(id) ?? 0) + 1;
    polls.set(id, count);
    // Builds have an additional source-commit lookup immediately after dispatch.
    const poll = id <= 103 ? count - 1 : count;
    const done = poll >= (finishAfter[id] ?? (id === 104 ? 1 : 2));
    if (done) completed.add(id);
    return Response.json({
      id, head_sha: 'tested', html_url: `https://example.org/${id}`,
      status: done ? 'completed' : 'in_progress',
      conclusion: done ? (id === failedRun ? 'failure' : 'success') : null
    });
  });
  return { version, dispatched, completed, uploads, release, initialDraft, log };
}

test('prepare batches builds that finish in the same poll and waits for upload', async t => {
  const { version, dispatched, completed, uploads } = mockPreparation(t);
  await run('prepare', version, '--force');
  assert.deepEqual(dispatched, [
    'app-artifacts-win.yml', 'app-artifacts-mac.yml', 'app-artifacts-linux.yml',
    'draft-release.yml', 'push-release-assets.yml'
  ]);
  assert.deepEqual(uploads.map(batch => batch.ids), ['101,102,103']);
  assert.ok(completed.has(105));
});

test('prepare uploads each available platform without waiting for slower builds', async t => {
  const { version, uploads, completed, log } = mockPreparation(t, undefined, {
    101: 1, 103: 3, 102: 6, 105: 1, 106: 1
  });
  await run('prepare', version, '--force');
  assert.deepEqual(uploads.map(batch => batch.ids), ['101', '103', '102']);
  assert.deepEqual(uploads[0].completed, new Set([101, 104]));
  assert.deepEqual(uploads[1].completed, new Set([101, 103, 104, 105]));
  assert.ok(completed.has(107));
  const messages = log.mock.calls.map(call => String(call.arguments[0]));
  const last = messages.findIndex(line => line.includes('Upload Mac assets succeeded:'));
  assert.ok(last >= 0 && messages.findIndex(line => line.includes('ready for testing')) > last);
});

test('prepare holds early builds for the draft and groups builds completed during an upload', async t => {
  const { version, uploads, completed } = mockPreparation(t, undefined, {
    101: 1, 104: 2, 102: 3, 103: 4, 105: 3
  });
  await run('prepare', version, '--force');
  assert.deepEqual(uploads.map(batch => batch.ids), ['101', '102,103']);
  assert.deepEqual(uploads[0].completed, new Set([101, 104]));
  assert.deepEqual(uploads[1].completed, new Set([101, 102, 103, 104, 105]));
  assert.ok(completed.has(106));
});

test('prepare never submits another batch after a partial upload fails', async t => {
  const { version, uploads, log } = mockPreparation(t, 105, { 101: 1, 102: 2, 103: 4 });
  await assert.rejects(run('prepare', version, '--force'), /Upload Windows assets finished with failure: .*runs\/105/);
  assert.deepEqual(uploads.map(batch => batch.ids), ['101']);
  assert.ok(!log.mock.calls.some(call => String(call.arguments[0]).includes('ready for testing')));
});

test('prepare prints the GitHub draft URL immediately after draft success while builds are running', async t => {
  const { version, release, log } = mockPreparation(t);
  await run('prepare', version, '--force');
  const messages = log.mock.calls.map(call => String(call.arguments[0]));
  const success = messages.findIndex(line => line.includes('Create Release Draft succeeded:'));
  assert.ok(success >= 0);
  assert.ok(messages[success + 1].includes(`Draft release: ${release.html_url}`));
  assert.equal(messages.filter(line => line.includes(release.html_url)).length, 1);
  assert.ok(messages.findIndex(line => line.includes('Windows succeeded:')) > success + 1);
});

test('prepare waits for the verified link if the initial lookup only matches by name', async t => {
  const { version, release, initialDraft, log } = mockPreparation(t);
  initialDraft.name = version;
  initialDraft.tag_name = 'v0.46.0';
  initialDraft.html_url = 'https://github.com/kubernetes-sigs/headlamp/releases/tag/untagged-other';
  const warn = t.mock.method(console, 'warn', () => {});
  await run('prepare', version, '--force');
  const messages = log.mock.calls.map(call => String(call.arguments[0]));
  assert.ok(warn.mock.callCount() > 0);
  assert.ok(!messages.some(line => line.includes(initialDraft.html_url)));
  const uploaded = messages.findIndex(line => line.includes('Upload Windows, Mac, Linux assets succeeded:'));
  assert.ok(uploaded >= 0);
  assert.ok(messages.findIndex(line => line.includes(release.html_url)) > uploaded);
});

test('prepare rejects an incomplete draft even after all workflows succeed', async t => {
  const { version, completed, release } = mockPreparation(t);
  const missing = `Headlamp-${version}-linux-arm64.tar.gz`;
  release.assets = release.assets.filter(asset => asset.name !== missing);
  const errors = t.mock.method(console, 'error', () => {});
  await assert.rejects(run('prepare', version, '--force'), /missing required artifacts/);
  assert.ok(completed.has(105));
  assert.ok(errors.mock.calls.some(call => String(call.arguments[0]).includes(missing)));
});

test('prepare rejects a release published during upload', async t => {
  const { version, release } = mockPreparation(t);
  release.draft = false;
  await assert.rejects(run('prepare', version, '--force'), /not a draft/);
});

test('a failed Mac build does not block earlier Windows or later Linux uploads, but the draft is incomplete', async t => {
  const { version, uploads, completed, log } = mockPreparation(t, 102, { 101: 1, 102: 2, 103: 4 });
  await assert.rejects(run('prepare', version, '--force'), /Mac finished with failure: .*102/);
  assert.deepEqual(uploads.map(batch => batch.ids), ['101', '103']);
  assert.ok(completed.has(106));
  assert.ok(!log.mock.calls.some(call => String(call.arguments[0]).includes('ready for testing')));
});

test('prepare uploads Windows and Linux while the original Mac run waits for a hosted runner', async t => {
  const { version, uploads, dispatched } = mockPreparation(t, 102, { 101: 1, 102: 1, 103: 2 });
  const standardRequest = globalThis.fetch;
  let reruns = 0;
  let macPolls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/actions/runs/102/attempts/1/jobs')) {
      const response = Response.json({ total_count: 1, jobs: [{
        id: 42, run_id: 102, run_attempt: 1, head_sha: 'tested', status: 'completed',
        conclusion: 'cancelled', runner_id: 0, runner_name: '', steps: [],
        check_run_url: 'https://api.github.com/repos/kubernetes-sigs/headlamp/check-runs/42'
      }] });
      return Object.defineProperty(response, 'url', { value: url });
    }
    if (path.endsWith('/check-runs/42/annotations')) {
      return Response.json([{
        annotation_level: 'failure',
        message: 'The job was not acquired by Runner of type hosted even after multiple attempts'
      }]);
    }
    if (path.endsWith('/actions/jobs/42/rerun')) {
      assert.equal(init.method, 'POST');
      reruns++;
      return Response.json({}, { status: 201 });
    }
    if (path.endsWith('/actions/runs/102')) {
      macPolls++;
      const complete = macPolls >= 6;
      return Response.json({
        id: 102, head_sha: 'tested', html_url: url, run_attempt: reruns + 1,
        path: '.github/workflows/app-artifacts-mac.yml', event: 'workflow_dispatch',
        status: complete || !reruns ? 'completed' : 'queued',
        conclusion: complete ? 'success' : reruns ? null : 'failure'
      });
    }
    return standardRequest(url, init);
  });
  await run('prepare', version, '--force');
  assert.equal(reruns, 1);
  assert.equal(dispatched.filter(name => name === 'app-artifacts-mac.yml').length, 1);
  assert.deepEqual(uploads.map(batch => batch.ids), ['101', '103', '102']);
});

for (const [stage, id] of [['draft', 104], ['upload', 105]] as const) {
  test(`prepare stops on ${stage} failure`, async t => {
    const { version, dispatched } = mockPreparation(t, id);
    await assert.rejects(run('prepare', version, '--force'), /finished with failure/);
    assert.equal(dispatched.includes('push-release-assets.yml'), stage === 'upload');
  });
}

test('prepare pushes the pinned commit and dispatches nothing if the remote advances', async t => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'prepare-remote-'));
  const keys = ['GITHUB_TOKEN', 'GIT_ALLOW_PROTOCOL', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'PATH', 'REAL_PATH'];
  const original = new Map(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    process.chdir(cwd);
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  Object.assign(process.env, {
    GITHUB_TOKEN: 'test', GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1'
  });
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const branch = 'hl-rc-1.2.3';
  const ref = `refs/heads/${branch}`;
  git('init', '-q', '-b', branch);
  git('init', '-q', '--bare', 'remote.git');
  git('remote', 'add', 'origin', join(dir, 'remote.git'));
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.com');
  git('commit', '-qm', 'A', '--allow-empty');
  const pinned = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'next');
  git('commit', '-qm', 'B', '--allow-empty');
  const advanced = git('rev-parse', 'HEAD');
  git('switch', '-q', branch);

  // Only URL validation is simulated. Both pushes go to a real local bare repository.
  writeFileSync(join(dir, 'git'), `#!/bin/sh
export PATH="$REAL_PATH"
if [ "$1" = remote ] && [ "$2" = get-url ]; then
  echo https://github.com/kubernetes-sigs/headlamp.git
  exit 0
fi
if [ "$1" = push ]; then git update-ref ${ref} ${advanced}; fi
exec git "$@"
`, { mode: 0o755 });
  process.env.REAL_PATH = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${process.env.PATH}`;
  const methods: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    methods.push(String(init.method));
    const path = decodeURIComponent(new URL(url).pathname);
    if (path.endsWith('/releases')) return Response.json([]);
    assert.ok(path.endsWith(`/commits/${ref}`));
    assert.equal(git('--git-dir=remote.git', 'rev-parse', ref), pinned);
    git('push', '-q', 'origin', `${advanced}:${ref}`);
    return Response.json({ sha: git('--git-dir=remote.git', 'rev-parse', ref) });
  });
  await assert.rejects(run('prepare', '1.2.3', '--force', '--repo', 'kubernetes-sigs/headlamp'),
    new RegExp(`moved after push: GitHub reports ${advanced}, expected ${pinned}`));
  assert.deepEqual(methods, ['GET', 'GET']);
});

test('prepare does not dispatch builds for an existing draft', async t => {
  mockToken(t);
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.ok(new URL(url).pathname.endsWith('/releases'));
    return Response.json([{ tag_name: 'v0.47.0', draft: true, html_url: 'https://github.com/kubernetes-sigs/headlamp/releases/tag/untagged-abc' }]);
  });
  await assert.rejects(run('prepare', '0.47.0', '--force'), /Draft release v0\.47\.0 already exists on kubernetes-sigs\/headlamp: .*untagged-abc/);
});

test('prepare rejects an owner/name passed as --remote before any GitHub calls', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected request'));
  await assert.rejects(run('prepare', '0.47.0', '--remote', 'example-org/headlamp', '--force'), /Use --repo owner\/name/);
  assert.equal(fetch.mock.callCount(), 0);
});
