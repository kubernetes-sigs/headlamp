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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, TestContext } from 'node:test';
import timers from 'node:timers/promises';
import { Command } from 'commander';
import inquirer from 'inquirer';
import { requiredReleaseAssetNames } from '../utils/github.js';
import { registerReleaseWorkflows } from './release-workflows.js';

/**
 * @param args CLI arguments without the Node executable or script path.
 * @returns The parsed program after its asynchronous action completes.
 */
function run(...args: string[]) {
  const program = new Command()
    .option('--repo <owner/name>')
    .exitOverride()
    .configureOutput({ writeErr: () => {} });
  registerReleaseWorkflows(program);
  return program.parseAsync(args, { from: 'user' });
}

/** @param t Context responsible for restoring the original token after the test. */
function mockToken(t: TestContext) {
  const token = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test';
  t.after(() => {
    if (token === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = token;
  });
}

/**
 * @param url GitHub request made before a release operation.
 * @returns Publisher metadata or the checked-in main definition, otherwise undefined.
 */
function publisherResponse(url: string) {
  const path = decodeURIComponent(new URL(url).pathname);
  if (path.endsWith('/actions/workflows/publish-release.yml')) {
    return Response.json({ state: 'active', path: '.github/workflows/publish-release.yml' });
  }
  if (path.endsWith('/contents/.github/workflows/publish-release.yml')) {
    assert.equal(new URL(url).searchParams.get('ref'), 'main');
    const file = new URL('../../../../.github/workflows/publish-release.yml', import.meta.url);
    return Response.json({ encoding: 'base64', content: readFileSync(file, 'base64') });
  }
}

test('draft and upload dispatch the main workflows with the requested version and tested IDs', async t => {
  mockToken(t);
  const log = t.mock.method(console, 'log', () => {});
  const requests: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const publisher = publisherResponse(url);
    if (publisher) return publisher;
    assert.equal(new Headers(init.headers).get('X-GitHub-Api-Version'), '2026-03-10');
    requests.push([init.method, new URL(url).pathname, JSON.parse(String(init.body))]);
    return Response.json({ workflow_run_id: 987 });
  });
  await run('draft', 'v0.47.0-rc.1', '--force');
  await run('upload', '0.47.0-rc.1', '--run-ids', '101, 202,303', '--force');
  const base = '/repos/kubernetes-sigs/headlamp/actions/workflows';
  assert.deepEqual(requests, [
    [
      'POST',
      `${base}/draft-release.yml/dispatches`,
      {
        ref: 'main',
        inputs: { releaseName: '0.47.0-rc.1' },
      },
    ],
    [
      'POST',
      `${base}/push-release-assets.yml/dispatches`,
      {
        ref: 'main',
        inputs: { release_name: '0.47.0-rc.1', run_ids: '101,202,303' },
      },
    ],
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

/**
 * @param workflow Workflow basename for the timing sample.
 * @param minutes Elapsed time from queueing to completion.
 * @returns A successful first attempt in GitHub's history format.
 */
function previousRun(workflow: string, minutes: number) {
  return {
    id: 50,
    path: `.github/workflows/${workflow}.yml`,
    conclusion: 'success',
    run_attempt: 1,
    created_at: new Date(0).toISOString(),
    updated_at: new Date(minutes * 60000).toISOString(),
  };
}

/**
 * @param t Context scoping request, logging and polling substitutes.
 * @param failedRun Run ID that should finish unsuccessfully.
 * @param finishAfter Poll count at which each run completes.
 * @param pushedCommit Optional lookup of the remote commit after push.
 * @returns Mutable draft, timing and dispatch state for assertions across upload batches.
 */
function mockPreparation(
  t: TestContext,
  failedRun?: number,
  finishAfter: Record<number, number> = {},
  pushedCommit?: () => string
) {
  mockToken(t);
  const log = t.mock.method(console, 'log', () => {});
  t.mock.method(timers, 'setTimeout', async () => {});
  const dispatched: string[] = [];
  const uploads: {
    /** Comma-separated build IDs in the submitted batch. */
    ids: string;
    /** Snapshot of runs already finished at dispatch time. */
    completed: Set<number>;
  }[] = [];
  const completed = new Set<number>();
  const polls = new Map<number, number>();
  const history = { requests: 0, status: 200, runs: new Array<ReturnType<typeof previousRun>>() };
  const version = '0.47.0-rc.1';
  const branch = `hl-rc-${version}`;
  const release = {
    id: 42,
    name: `headlamp-${version}`,
    tag_name: `v${version}`,
    draft: true,
    prerelease: true,
    html_url: 'https://github.com/kubernetes-sigs/headlamp/releases/tag/untagged-abc123',
    assets: requiredReleaseAssetNames(version).map(name => ({ name, state: 'uploaded', size: 1 })),
  };
  const initialDraft = { ...release, assets: [] };
  const verification = { verified: true, reason: 'valid' };
  let sha = 'tested';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path === '/repos/kubernetes-sigs/headlamp/actions/runs') {
      history.requests++;
      const query = new URL(url).searchParams;
      assert.equal(init.method, 'GET');
      assert.equal(query.get('event'), 'workflow_dispatch');
      assert.equal(query.get('status'), 'success');
      return Response.json({ workflow_runs: history.runs }, { status: history.status });
    }
    if (path.endsWith('/releases')) {
      if (completed.has(105)) return Response.json([release]);
      return Response.json(completed.has(104) ? [initialDraft] : []);
    }
    if (path.endsWith(`/commits/${branch}`))
      return Response.json({ sha, commit: { verification } });
    if (pushedCommit && path.endsWith(`/commits/refs/heads/${branch}`)) {
      sha = pushedCommit();
      return Response.json({ sha, commit: { verification } });
    }
    const publisher = publisherResponse(url);
    if (publisher) return publisher;
    if (path.includes('/contents/.github/workflows/')) {
      assert.equal(new URL(url).searchParams.get('ref'), sha);
      const file = new URL(
        `../../../../.github/workflows/${path.split('/').pop()}`,
        import.meta.url
      );
      return Response.json({
        type: 'file',
        encoding: 'base64',
        content: readFileSync(file, 'base64'),
      });
    }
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
        if (uploads.length)
          assert.ok(completed.has(104 + uploads.length), 'Uploads must not overlap');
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
      id,
      head_sha: sha,
      html_url: `https://example.org/${id}`,
      status: done ? 'completed' : 'in_progress',
      conclusion: done ? (id === failedRun ? 'failure' : 'success') : null,
    });
  });
  return {
    version,
    dispatched,
    completed,
    uploads,
    release,
    initialDraft,
    log,
    history,
    verification,
  };
}

test('only the first wait estimates parallel builds and queued upload batches from successful history', async t => {
  const { version, log, history } = mockPreparation(t, undefined, { 104: 3 });
  history.runs.push(
    previousRun('draft-release', 2),
    previousRun('app-artifacts-win', 10),
    previousRun('app-artifacts-mac', 11),
    previousRun('app-artifacts-linux', 12),
    previousRun('app-artifacts-linux', 13),
    previousRun('app-artifacts-linux', 90),
    previousRun('push-release-assets', 2),
    previousRun('push-release-assets', 4),
    { ...previousRun('app-artifacts-mac', 100), id: 102 },
    { ...previousRun('app-artifacts-mac', 100), conclusion: 'failure' },
    { ...previousRun('app-artifacts-mac', 100), run_attempt: 2 },
    { ...previousRun('app-artifacts-mac', 100), created_at: 'invalid' }
  );
  await run('prepare', version, '--force');
  const waits = log.mock.calls
    .map(call => String(call.arguments[0]))
    .filter(line => line.startsWith('Waiting for '));
  // Windows uploads at minute 10; Mac and Linux share the second upload at minute 13.
  assert.match(
    waits[0],
    /Windows, Mac, Linux, Create Release Draft\.\.\. Estimated total wait: about 16 min/
  );
  assert.ok(waits.length > 1);
  assert.ok(waits.slice(1).every(line => !line.includes('Estimated')));
  assert.equal(history.requests, 1);
});

test('a slower draft delays the first upload and lets all the builds share it', async t => {
  const { version, log, history } = mockPreparation(t, undefined, { 104: 3 });
  history.runs.push(
    previousRun('draft-release', 12),
    previousRun('push-release-assets', 3),
    ...['win', 'mac', 'linux'].map(platform => previousRun(`app-artifacts-${platform}`, 8))
  );
  await run('prepare', version, '--force');
  assert.ok(
    log.mock.calls.some(call =>
      String(call.arguments[0]).includes('Estimated total wait: about 15 min')
    )
  );
});

test('unavailable history does not retry the estimate or interrupt uploads', async t => {
  const { version, log, history, uploads } = mockPreparation(t);
  history.status = 503;
  t.mock.method(console, 'error', () => {});
  await run('prepare', version, '--force');
  assert.equal(history.requests, 1);
  assert.equal(
    log.mock.calls.filter(call => String(call.arguments[0]).includes('estimate unavailable'))
      .length,
    1
  );
  assert.deepEqual(
    uploads.map(batch => batch.ids),
    ['101,102,103']
  );
});

test('a new fork with only build history does not present build time as the total wait', async t => {
  const { version, log, history } = mockPreparation(t);
  history.runs.push(previousRun('app-artifacts-win', 8.3));
  await run('prepare', version, '--force');
  const first = log.mock.calls.find(call => String(call.arguments[0]).startsWith('Waiting for '));
  assert.match(
    String(first?.arguments[0]),
    /build wait .*upload time unknown.*about 9 min.*limited history/
  );
});

test('prepare batches builds that finish in the same poll and waits for upload', async t => {
  const { version, dispatched, completed, uploads, log } = mockPreparation(t);
  await run('prepare', version, '--force');
  assert.ok(
    log.mock.calls.some(call => String(call.arguments[0]).includes('no recent successful builds'))
  );
  assert.deepEqual(dispatched, [
    'app-artifacts-win.yml',
    'app-artifacts-mac.yml',
    'app-artifacts-linux.yml',
    'draft-release.yml',
    'push-release-assets.yml',
  ]);
  assert.deepEqual(
    uploads.map(batch => batch.ids),
    ['101,102,103']
  );
  assert.ok(completed.has(105));
});

test('prepare uploads each available platform without waiting for slower builds', async t => {
  const { version, uploads, completed, log } = mockPreparation(t, undefined, {
    101: 1,
    103: 3,
    102: 6,
    105: 1,
    106: 1,
  });
  await run('prepare', version, '--force');
  assert.deepEqual(
    uploads.map(batch => batch.ids),
    ['101', '103', '102']
  );
  assert.deepEqual(uploads[0].completed, new Set([101, 104]));
  assert.deepEqual(uploads[1].completed, new Set([101, 103, 104, 105]));
  assert.ok(completed.has(107));
  const messages = log.mock.calls.map(call => String(call.arguments[0]));
  const last = messages.findIndex(line => line.includes('Upload Mac assets succeeded:'));
  assert.ok(last >= 0 && messages.findIndex(line => line.includes('ready for testing')) > last);
});

test('prepare holds early builds for the draft and groups builds completed during an upload', async t => {
  const { version, uploads, completed } = mockPreparation(t, undefined, {
    101: 1,
    104: 2,
    102: 3,
    103: 4,
    105: 3,
  });
  await run('prepare', version, '--force');
  assert.deepEqual(
    uploads.map(batch => batch.ids),
    ['101', '102,103']
  );
  assert.deepEqual(uploads[0].completed, new Set([101, 104]));
  assert.deepEqual(uploads[1].completed, new Set([101, 102, 103, 104, 105]));
  assert.ok(completed.has(106));
});

test('prepare never submits another batch after a partial upload fails', async t => {
  const { version, uploads, log } = mockPreparation(t, 105, { 101: 1, 102: 2, 103: 4 });
  await assert.rejects(
    run('prepare', version, '--force'),
    /Upload Windows assets finished with failure: .*runs\/105/
  );
  assert.deepEqual(
    uploads.map(batch => batch.ids),
    ['101']
  );
  assert.ok(!log.mock.calls.some(call => String(call.arguments[0]).includes('ready for testing')));
});

test('prepare prints the draft URL after creation and again in the last message', async t => {
  const { version, release, log } = mockPreparation(t);
  await run('prepare', version, '--force');
  const messages = log.mock.calls.map(call => String(call.arguments[0]));
  const success = messages.findIndex(line => line.includes('Create Release Draft succeeded:'));
  assert.ok(success >= 0);
  assert.ok(messages[success + 1].includes(`Draft release: ${release.html_url}`));
  assert.equal(messages.filter(line => line.includes(release.html_url)).length, 2);
  assert.ok(messages.findIndex(line => line.includes('Windows succeeded:')) > success + 1);
  assert.ok(messages.at(-1)?.includes('ready for testing'));
  assert.ok(messages.at(-1)?.includes(`Draft release: ${release.html_url}`));
  assert.ok(
    messages.at(-1)?.includes(`releaser publish ${version} --repo kubernetes-sigs/headlamp`)
  );
  assert.match(messages.at(-1)!, /Do not publish in the GitHub UI/);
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
  const uploaded = messages.findIndex(line =>
    line.includes('Upload Windows, Mac, Linux assets succeeded:')
  );
  assert.ok(uploaded >= 0);
  assert.ok(messages.findIndex(line => line.includes(release.html_url)) > uploaded);
  assert.ok(messages.at(-1)?.includes(release.html_url));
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
  assert.deepEqual(
    uploads.map(batch => batch.ids),
    ['101', '103']
  );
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
      const response = Response.json({
        total_count: 1,
        jobs: [
          {
            id: 42,
            run_id: 102,
            run_attempt: 1,
            head_sha: 'tested',
            status: 'completed',
            conclusion: 'cancelled',
            runner_id: 0,
            runner_name: '',
            steps: [],
            check_run_url: 'https://api.github.com/repos/kubernetes-sigs/headlamp/check-runs/42',
          },
        ],
      });
      return Object.defineProperty(response, 'url', { value: url });
    }
    if (path.endsWith('/check-runs/42/annotations')) {
      return Response.json([
        {
          annotation_level: 'failure',
          message: 'The job was not acquired by Runner of type hosted even after multiple attempts',
        },
      ]);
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
        id: 102,
        head_sha: 'tested',
        html_url: url,
        run_attempt: reruns + 1,
        path: '.github/workflows/app-artifacts-mac.yml',
        event: 'workflow_dispatch',
        status: complete || !reruns ? 'completed' : 'queued',
        conclusion: complete ? 'success' : reruns ? null : 'failure',
      });
    }
    return standardRequest(url, init);
  });
  await run('prepare', version, '--force');
  assert.equal(reruns, 1);
  assert.equal(dispatched.filter(name => name === 'app-artifacts-mac.yml').length, 1);
  assert.deepEqual(
    uploads.map(batch => batch.ids),
    ['101', '103', '102']
  );
});

for (const [stage, id] of [
  ['draft', 104],
  ['upload', 105],
] as const) {
  test(`prepare stops on ${stage} failure`, async t => {
    const { version, dispatched } = mockPreparation(t, id);
    await assert.rejects(run('prepare', version, '--force'), /finished with failure/);
    assert.equal(dispatched.includes('push-release-assets.yml'), stage === 'upload');
  });
}

/**
 * @param t Context restoring the working directory and Git environment.
 * @param branch Initial local branch.
 * @returns Git runner, temporary directory and local bare remote used for real pushes.
 */
function localReleaseRepo(t: TestContext, branch: string) {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'prepare-remote-'));
  const keys = [
    'GITHUB_TOKEN',
    'GITHUB_ACTIONS',
    'SSH_AUTH_SOCK',
    'GIT_ALLOW_PROTOCOL',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_NOSYSTEM',
    'PATH',
    'REAL_PATH',
  ];
  const original = new Map(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    process.chdir(cwd);
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const work = join(dir, 'work');
  mkdirSync(work);
  process.chdir(work);
  delete process.env.SSH_AUTH_SOCK;
  Object.assign(process.env, {
    GITHUB_TOKEN: 'test',
    GITHUB_ACTIONS: 'false',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_COUNT: '0',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
  });
  /**
   * @param args Arguments to Git in the isolated checkout.
   * @returns Trimmed standard output.
   */
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const remote = join(dir, 'remote.git');
  git('init', '-q', '-b', branch);
  git('init', '-q', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.com');
  process.env.REAL_PATH = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${process.env.PATH}`;

  // Only URL validation is simulated. All pushes go to a real local bare repository.
  writeFileSync(
    join(dir, 'git'),
    `#!/bin/sh
export PATH="$REAL_PATH"
if [ "$1" = remote ] && [ "$2" = get-url ]; then
  echo https://github.com/kubernetes-sigs/headlamp.git
  exit 0
fi
if [ "$1" = push ] && git show-ref --verify --quiet refs/heads/next; then
  git update-ref HEAD refs/heads/next
fi
exec git "$@"
`,
    { mode: 0o755 }
  );
  /** @param config Optional conditional config file for the ephemeral signer. */
  function configureSigning(config?: string) {
    const key = join(dir, 'test-key');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
    const file = config ? ['--file', config] : [];
    git('config', ...file, 'gpg.format', 'ssh');
    git('config', ...file, 'user.signingkey', key);
    git('config', 'commit.gpgSign', 'false');
    writeFileSync(
      join(dir, 'allowed_signers'),
      `fixture@example.com ${readFileSync(`${key}.pub`, 'utf8')}`
    );
  }
  return { git, dir, remote, configureSigning };
}

/**
 * @param t Test owning the local release checkout and mock GitHub requests.
 * @returns A clean base with the version files and local tools needed by prepare.
 */
function versionBumpRepo(t: TestContext) {
  const repo = localReleaseRepo(t, 'main');
  const { git, dir, remote } = repo;
  const preparation = mockPreparation(t, undefined, {}, () =>
    git(`--git-dir=${remote}`, 'rev-parse', 'refs/heads/hl-rc-0.47.0-rc.1')
  );
  mkdirSync('app');
  mkdirSync('charts/headlamp/tests/expected_templates', { recursive: true });
  writeFileSync('app/package.json', '{"version":"0.46.0"}\n');
  writeFileSync('charts/headlamp/Chart.yaml', 'version: 0.46.0\nappVersion: 0.46.0\n');
  writeFileSync(
    join(dir, 'npm'),
    `#!/bin/sh
test "$1" = install && node -e 'const fs = require("fs"); const pkg = require("./package.json"); fs.writeFileSync("package-lock.json", JSON.stringify({version: pkg.version, lockfileVersion: 3, packages: {"": pkg}}));'
`,
    { mode: 0o755 }
  );
  writeFileSync(
    join(dir, 'make'),
    '#!/bin/sh\ntest "$1" = helm-update-template-version && cp charts/headlamp/Chart.yaml charts/headlamp/tests/expected_templates/chart.yaml\n',
    { mode: 0o755 }
  );
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('switch', '--detach', '-q', base);
  return { ...repo, ...preparation, base };
}

test('prepare honors the release branch signer and builds the signed, signed-off bump', async t => {
  const { git, dir, remote, configureSigning, version, uploads, base } = versionBumpRepo(t);
  const branch = `hl-rc-${version}`;
  const config = join(dir, 'release-signing');
  configureSigning(config);
  git('config', 'includeIf.onbranch:hl-rc-*.path', config);
  process.env.SSH_AUTH_SOCK = join(dir, 'fixture-agent');
  writeFileSync(join(dir, 'ssh-add'), '#!/bin/sh\necho "ssh-ed25519 fixture"\n', { mode: 0o755 });
  await run('prepare', version, '--repo', 'kubernetes-sigs/headlamp', '--force');
  assert.equal(git('branch', '--show-current'), branch);
  assert.equal(git('rev-parse', 'HEAD^'), base);
  git(
    `--git-dir=${remote}`,
    '-c',
    `gpg.ssh.allowedSignersFile=${join(dir, 'allowed_signers')}`,
    'verify-commit',
    `refs/heads/${branch}`
  );
  assert.match(git('log', '-1', '--format=%B'), /^Signed-off-by: Fixture <fixture@example.com>$/m);
  assert.equal(
    git('rev-parse', 'HEAD'),
    git(`--git-dir=${remote}`, 'rev-parse', `refs/heads/${branch}`)
  );
  for (const file of ['app/package.json', 'app/package-lock.json']) {
    assert.equal(JSON.parse(git('show', `HEAD:${file}`)).version, version);
  }
  for (const file of ['Chart.yaml', 'tests/expected_templates/chart.yaml']) {
    assert.equal(
      git('show', `HEAD:charts/headlamp/${file}`),
      `version: ${version}\nappVersion: ${version}`
    );
  }
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual(
    uploads.map(batch => batch.ids),
    ['101,102,103']
  );
});

test('prepare does not suggest committing an incomplete bump when npm omits the lockfile', async t => {
  const { git, dir, base, configureSigning, version, dispatched } = versionBumpRepo(t);
  configureSigning();
  // Simulate an install that did not generate the required app lockfile.
  writeFileSync(join(dir, 'npm'), '#!/bin/sh\nexit 0\n');
  const errors = t.mock.method(console, 'error', () => {});
  t.mock.method(process, 'exit', () => {
    throw new Error('start stopped');
  });
  await assert.rejects(run('prepare', version, '--remote', 'origin', '--force'), /start stopped/);
  const diagnostics = errors.mock.calls.map(call => call.arguments.join(' ')).join('\n');
  assert.match(diagnostics, /npm did not produce a regular app\/package-lock\.json/);
  assert.doesNotMatch(diagnostics, /git commit/);
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('ls-remote', '--heads', 'origin'), '');
  assert.deepEqual(dispatched, []);
});

test('prepare leaves a failed signature for explicit recovery without committing other work', async t => {
  const { git, dir, base, configureSigning, version, dispatched } = versionBumpRepo(t);
  configureSigning();
  git('config', 'gpg.ssh.program', join(dir, 'missing-signer'));
  const errors = t.mock.method(console, 'error', () => {});
  t.mock.method(process, 'exit', () => {
    throw new Error('start stopped');
  });
  const prepare = () => run('prepare', version, '--remote', 'origin', '--force');
  await assert.rejects(prepare(), /start stopped/);
  const diagnostics = errors.mock.calls.map(call => call.arguments.join(' ')).join('\n');
  assert.match(diagnostics, /git diff --cached/);
  assert.match(diagnostics, /git commit -S --signoff/);
  assert.match(diagnostics, /prepare/);
  git('config', '--unset', 'gpg.ssh.program');
  writeFileSync('unrelated', 'keep this local');
  git('add', 'unrelated');
  const staged = git('diff', '--cached', '--name-only');
  assert.match(staged, /app\/package.json/);
  await assert.rejects(prepare(), /no committed version bump/);
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('diff', '--cached', '--name-only'), staged);
  assert.equal(git('ls-remote', '--heads', 'origin'), '');
  assert.equal(dispatched.length, 0);
  git('restore', '--staged', 'unrelated');
  git('commit', '-S', '--signoff', '-qm', `releaser: bump version to ${version}`);
  await prepare();
  assert.equal(git('status', '--porcelain'), '?? unrelated');
  assert.equal(git('rev-parse', 'HEAD^'), base);
  assert.ok(dispatched.includes('draft-release.yml'));
});

test('prepare refuses an unverified release commit before dispatch even on resume with --force', async t => {
  const { version, verification, dispatched } = mockPreparation(t);
  verification.verified = false;
  verification.reason = 'unknown_key';
  await assert.rejects(
    run('prepare', version, '--force'),
    /not verified release commit tested \(unknown_key\)/
  );
  assert.deepEqual(dispatched, []);
});

test('prepare does not push a signed-off but unsigned version commit on resume', async t => {
  const { git } = localReleaseRepo(t, 'hl-rc-0.47.0-rc.1');
  mkdirSync('app');
  writeFileSync('app/package.json', '{"version":"0.47.0-rc.1"}\n');
  git('add', 'app/package.json');
  git(
    'commit',
    '--signoff',
    '--no-gpg-sign',
    '-qm',
    'bump\n\ngpgsig -----BEGIN SSH SIGNATURE-----'
  );
  const { version, dispatched } = mockPreparation(t);
  await assert.rejects(run('prepare', version, '--remote', 'origin', '--force'), /is unsigned/);
  assert.equal(git('ls-remote', '--heads', 'origin'), '');
  assert.deepEqual(dispatched, []);
});

test('prepare leaves a missing branch uncreated when the draft already exists', async t => {
  const { git } = localReleaseRepo(t, 'main');
  git('commit', '-qm', 'base', '--allow-empty');
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json([{ tag_name: 'v1.2.3', draft: true }])
  );
  await assert.rejects(run('prepare', '1.2.3', '--remote', 'origin', '--force'), /already exists/);
  assert.equal(git('branch', '--list', 'hl-rc-1.2.3'), '');
  assert.equal(git('branch', '--show-current'), 'main');
});

test('prepare does not create a competing branch when only the remote branch exists', async t => {
  const { git } = localReleaseRepo(t, 'main');
  git('commit', '-qm', 'base', '--allow-empty');
  git('push', '-q', 'origin', 'HEAD:refs/heads/hl-rc-1.2.3');
  t.mock.method(
    globalThis,
    'fetch',
    async (url: string) => publisherResponse(url) ?? Response.json([])
  );
  await assert.rejects(
    run('prepare', '1.2.3', '--remote', 'origin', '--force'),
    /origin\/hl-rc-1\.2\.3 already exists/
  );
  assert.equal(git('branch', '--list', 'hl-rc-1.2.3'), '');
});

test('prepare does not push an interrupted, uncommitted version bump', async t => {
  const { git } = localReleaseRepo(t, 'hl-rc-1.2.3');
  mkdirSync('app');
  writeFileSync('app/package.json', '{"version":"1.2.2"}\n');
  git('add', 'app/package.json');
  git('commit', '-qm', 'base');
  writeFileSync('app/package.json', '{"version":"1.2.3"}\n');
  t.mock.method(
    globalThis,
    'fetch',
    async (url: string) => publisherResponse(url) ?? Response.json([])
  );
  await assert.rejects(
    run('prepare', '1.2.3', '--remote', 'origin', '--force'),
    /no committed version bump/
  );
  assert.equal(git('ls-remote', '--heads', 'origin'), '');
});

test('prepare pushes the pinned commit and dispatches nothing if the remote advances', async t => {
  const branch = 'hl-rc-1.2.3';
  const ref = `refs/heads/${branch}`;
  const { git, remote, configureSigning } = localReleaseRepo(t, branch);
  configureSigning();
  mkdirSync('app');
  writeFileSync('app/package.json', '{"version":"1.2.3"}\n');
  git('add', 'app/package.json');
  git('commit', '-S', '-qm', 'A');
  const pinned = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'next');
  git('commit', '-qm', 'B', '--allow-empty');
  const advanced = git('rev-parse', 'HEAD');
  git('switch', '-q', branch);

  const methods: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const publisher = publisherResponse(url);
    if (publisher) return publisher;
    methods.push(String(init.method));
    const path = decodeURIComponent(new URL(url).pathname);
    if (path.endsWith('/releases')) return Response.json([]);
    assert.ok(path.endsWith(`/commits/${ref}`));
    assert.equal(git(`--git-dir=${remote}`, 'rev-parse', ref), pinned);
    git('push', '-q', 'origin', `${advanced}:${ref}`);
    return Response.json({ sha: git(`--git-dir=${remote}`, 'rev-parse', ref) });
  });
  await assert.rejects(
    run('prepare', '1.2.3', '--force', '--repo', 'kubernetes-sigs/headlamp'),
    new RegExp(`moved after push: GitHub reports ${advanced}, expected ${pinned}`)
  );
  assert.deepEqual(methods, ['GET', 'GET']);
});

test('prepare does not dispatch builds for an existing draft', async t => {
  mockToken(t);
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.ok(new URL(url).pathname.endsWith('/releases'));
    return Response.json([
      {
        tag_name: 'v0.47.0',
        draft: true,
        html_url: 'https://github.com/kubernetes-sigs/headlamp/releases/tag/untagged-abc',
      },
    ]);
  });
  await assert.rejects(
    run('prepare', '0.47.0', '--force'),
    /Draft release v0\.47\.0 already exists on kubernetes-sigs\/headlamp: .*untagged-abc/
  );
});

test('prepare rejects an owner/name passed as --remote before any GitHub calls', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected request'));
  await assert.rejects(
    run('prepare', '0.47.0', '--remote', 'example-org/headlamp', '--force'),
    /Use --repo owner\/name/
  );
  assert.equal(fetch.mock.callCount(), 0);
});
