/*
 * Copyright 2025 The Kubernetes Authors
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
import childProcess from 'node:child_process';
import { readFileSync } from 'node:fs';
import timers from 'node:timers/promises';
import { describe, it, TestContext } from 'node:test';
import {
  compareAsset,
  dispatchWorkflow,
  evaluateReleaseTag,
  expectedReleaseName,
  getRelease,
  checkArtifactsForRelease,
  triggerBuildWorkflows,
  waitForWorkflows,
  optionalReleaseAssetNames,
  checkContainerImage,
  releaseWorkflowConfigs,
  releaseAssetIsReady,
  releasePublicationFields,
  releaseVersionFromRelease,
  requiredReleaseAssetNames,
} from './github.js';

/**
 * @param platform Workflow suffix used to read a real release build definition.
 * @param transform Optional change simulating a missing backport on a maintenance branch.
 * @returns A GitHub contents API response for the pinned workflow.
 */
function desktopWorkflow(platform: string, transform = (text: string) => text) {
  const file = new URL(
    `../../../../.github/workflows/app-artifacts-${platform}.yml`,
    import.meta.url
  );
  const content = Buffer.from(transform(readFileSync(file, 'utf8'))).toString('base64');
  return Response.json({ type: 'file', encoding: 'base64', content });
}

it('verifies a pinned release by ID without falling back to a different release', async t => {
  const token = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test';
  t.after(() => {
    if (token === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = token;
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.ok(new URL(url).pathname.endsWith('/releases/42'));
    return Response.json({ id: 42, tag_name: 'v1.2.3-rc.1' });
  });
  assert.equal((await getRelease('1.2.3-rc.1', '42'))?.id, 42);
  assert.equal(await getRelease('1.2.3-rc.2', '42'), null);
});

it('refuses ambiguous tags even if one release has the expected display name', async t => {
  const token = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test';
  t.after(() => {
    if (token === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = token;
  });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json([
      { id: 40, name: '1.2.3', tag_name: 'v1.2.3', draft: true },
      { id: 41, name: 'other', tag_name: 'v1.2.3', draft: true },
    ])
  );
  await assert.rejects(getRelease('1.2.3'), /Multiple releases.*v1\.2\.3/);
});

describe('evaluateReleaseTag', () => {
  it('accepts a verified tag', () => {
    const result = evaluateReleaseTag('1.0.0', { verified: true, reason: 'valid' }, false);
    assert.equal(result.level, 'ok');
  });

  it('only reports a missing tag on a draft release', () => {
    assert.equal(evaluateReleaseTag('1.0.0', null, true).level, 'info');
  });

  it('rejects a missing tag on a published release', () => {
    assert.equal(evaluateReleaseTag('1.0.0', null, false).level, 'error');
  });

  it('rejects unsigned and lightweight tags', () => {
    for (const reason of ['unsigned', 'lightweight']) {
      const result = evaluateReleaseTag('1.0.0', { verified: false, reason }, false);
      assert.equal(result.level, 'error', reason);
    }
  });

  it('rejects tags whose signature is invalid, cannot be parsed, or comes from an unusable key', () => {
    const reasons = [
      'invalid',
      'malformed_signature',
      'unknown_signature_type',
      'bad_cert',
      'ocsp_revoked',
      'expired_key',
      'not_signing_key',
      'unknown',
    ];
    for (const reason of reasons) {
      const result = evaluateReleaseTag('1.0.0', { verified: false, reason }, false);
      assert.equal(result.level, 'error', reason);
      assert.match(result.message, new RegExp(reason));
    }
  });

  it('rejects signed tags that GitHub cannot attribute to the tagger', () => {
    for (const reason of ['unknown_key', 'no_user', 'unverified_email', 'bad_email']) {
      const result = evaluateReleaseTag('1.0.0', { verified: false, reason }, false);
      assert.equal(result.level, 'error', reason);
      assert.match(result.message, new RegExp(reason));
    }
  });

  it('does not treat a temporary verification failure as a verified tag', () => {
    for (const reason of [
      'gpgverify_error',
      'gpgverify_unavailable',
      'ocsp_pending',
      'ocsp_error',
    ]) {
      const result = evaluateReleaseTag('1.0.0', { verified: false, reason }, false);
      assert.equal(result.level, 'error', reason);
      assert.match(result.message, /again later/);
    }
  });
});

describe('compareAsset', () => {
  it('accepts an attached copy that matches the local file', () => {
    assert.equal(compareAsset(Buffer.from('signature'), Buffer.from('signature')), 'ok');
  });

  it('rejects a file that is not attached', () => {
    assert.equal(compareAsset(Buffer.from('signature'), null), 'missing');
  });

  it('rejects an attached copy that differs from the local file', () => {
    assert.equal(compareAsset(Buffer.from('signature'), Buffer.from('tampered')), 'mismatch');
  });
});

describe('prerelease assets', () => {
  for (const version of ['0.47.0-alpha.1', '0.47.0-beta.1', '0.47.0-rc.1']) {
    it(`keeps ${version} in required desktop, signature, and provenance assets`, () => {
      assert.deepEqual(requiredReleaseAssetNames(version), [
        `Headlamp-${version}-mac-x64.dmg`,
        `Headlamp-${version}-mac-arm64.dmg`,
        `Headlamp-${version}-linux-arm64.AppImage`,
        `Headlamp-${version}-linux-armv7l.AppImage`,
        `Headlamp-${version}-linux-x64.AppImage`,
        `Headlamp-${version}-linux-arm64.tar.gz`,
        `Headlamp-${version}-linux-armv7l.tar.gz`,
        `Headlamp-${version}-linux-x64.tar.gz`,
        `Headlamp-${version}-win-x64.exe`,
        `Headlamp-${version}-win-arm64.exe`,
        `headlamp_${version}-1_amd64.deb`,
        'checksums.txt',
        'checksums.txt.sigstore.json',
        `headlamp-${version}.intoto.jsonl`,
      ]);
      assert.deepEqual(optionalReleaseAssetNames(version), []);
    });
  }
});

describe('container image tags', () => {
  it('requires a signature for the canonical tag and its commit, not just a registry alias', async t => {
    const version = '0.47.0-rc.1';
    const token = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'test';
    t.after(() => {
      if (token === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = token;
    });
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      assert.ok(decodeURIComponent(url).endsWith(`/commits/refs/tags/v${version}`));
      return Response.json({ sha: 'release-commit' });
    });
    let signedCommit = 'older-build';
    t.mock.method(childProcess, 'spawnSync', (cmd: string, args: string[]) => {
      assert.equal(cmd, 'cosign');
      assert.deepEqual(args.slice(0, 2), ['verify', `ghcr.io/headlamp-k8s/headlamp:v${version}`]);
      assert.ok(
        args[args.indexOf('--certificate-identity') + 1].endsWith(
          `/container-publish.yml@refs/tags/v${version}`
        )
      );
      return {
        status:
          args[args.indexOf('--certificate-github-workflow-sha') + 1] === signedCommit ? 0 : 1,
      };
    });
    assert.equal(await checkContainerImage(version), false);
    signedCommit = 'release-commit';
    assert.equal(await checkContainerImage(version), true);
  });
});

describe('release asset readiness', () => {
  it('rejects an otherwise complete prerelease with a retained MSI', async t => {
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', () => {});
    const version = '0.47.0-rc.1';
    const release = {
      id: 1,
      tag_name: `v${version}`,
      name: `headlamp-${version}`,
      draft: true,
      html_url: 'https://github.com/kubernetes-sigs/headlamp/releases/tag/untagged-1',
      prerelease: true,
      created_at: '',
      published_at: null,
      assets: [...requiredReleaseAssetNames(version), `Headlamp-${version}-win-x64.msi`].map(
        (name, id) => ({
          id,
          name,
          size: 1,
          state: 'uploaded',
          browser_download_url: '',
          content_type: '',
        })
      ),
    };
    assert.equal(await checkArtifactsForRelease(release), false);
    release.assets.pop();
    assert.equal(await checkArtifactsForRelease(release), true);
  });

  it('requires an uploaded, nonempty payload', () => {
    const asset = {
      id: 1,
      name: 'Headlamp-0.47.0-rc.1-linux-x64.AppImage',
      size: 10,
      browser_download_url: 'https://example.com',
      state: 'uploaded',
      content_type: 'application/octet-stream',
    };
    assert.equal(releaseAssetIsReady(asset), true);
    assert.equal(releaseAssetIsReady({ ...asset, state: 'starter' }), false);
    assert.equal(releaseAssetIsReady({ ...asset, size: 0 }), false);
  });

  it('normalizes a prefixed prerelease display name', () => {
    assert.equal(
      releaseVersionFromRelease({
        id: 1,
        name: 'headlamp-0.47.0-rc.1',
        tag_name: '',
        html_url: 'https://github.com/kubernetes-sigs/headlamp/releases/tag/untagged-2',
        draft: true,
        prerelease: true,
        created_at: '',
        published_at: null,
        assets: [],
      }),
      '0.47.0-rc.1'
    );
  });

  it('uses a legacy-client-safe display name for prereleases', () => {
    assert.equal(expectedReleaseName('0.47.0-alpha.1'), 'headlamp-0.47.0-alpha.1');
    assert.equal(expectedReleaseName('0.47.0-beta.1'), 'headlamp-0.47.0-beta.1');
    assert.equal(expectedReleaseName('0.47.0-rc.1'), 'headlamp-0.47.0-rc.1');
    assert.equal(expectedReleaseName('0.47.0'), '0.47.0');
  });
});

describe('release publication fields', () => {
  it('atomically retains prerelease classification and does not mark it latest', () => {
    assert.deepEqual(releasePublicationFields('0.47.0-rc.1', []), {
      name: 'headlamp-0.47.0-rc.1',
      tag_name: 'v0.47.0-rc.1',
      draft: false,
      prerelease: true,
      make_latest: 'false',
    });
    assert.deepEqual(releasePublicationFields('0.47.0', []), {
      name: '0.47.0',
      tag_name: 'v0.47.0',
      draft: false,
      prerelease: false,
      make_latest: 'true',
    });
  });

  it('keeps a newer published app latest when releasing an older maintenance line', () => {
    const releases = [
      { tag_name: 'v0.10.0', draft: false, prerelease: false },
      { tag_name: 'v0.11.0', draft: true, prerelease: false },
      { tag_name: 'v0.12.0-beta.1', draft: false, prerelease: true },
      { tag_name: 'headlamp-helm-1.0.0', draft: false, prerelease: false },
    ];
    assert.equal(releasePublicationFields('0.9.1', releases).make_latest, 'false');
    assert.equal(releasePublicationFields('0.10.1', releases).make_latest, 'true');
  });
});

describe('desktop build runner recovery', () => {
  const build = {
    name: 'Mac',
    runId: 27,
    url: 'https://github.com/example/app/actions/runs/27',
    build: { sha: 'tested', workflowId: 'app-artifacts-mac.yml' },
  };
  const capacity = {
    annotation_level: 'failure',
    message: 'The job was not acquired by Runner of type hosted even after multiple attempts',
  };
  const notice = {
    annotation_level: 'notice',
    message: 'Due to capacity constraints, jobs may experience longer queue times.',
  };

  /**
   * @param t Context restoring HTTP and timer behavior.
   * @param attempts Sequence of run attempts returned during polling.
   * @returns Recorded reads, rerun requests and mutable job diagnostics.
   */
  function monitor(t: TestContext, attempts: number[] = []) {
    const token = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'test';
    t.after(() => {
      if (token === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = token;
    });
    t.mock.method(timers, 'setTimeout', async () => {});
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'error', () => {});
    const posts: string[] = [];
    const state = {
      conclusion: 'failure',
      job: {},
      annotations: [capacity, notice],
      annotationStatus: 200,
      rerunStatus: 201,
      secondFailure: false,
      successAttempt: 0,
    };
    const reads: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname.replace('/repos/kubernetes-sigs/headlamp/', '');
      if (init.method === 'POST') {
        posts.push(path);
        assert.equal(init.redirect, 'error');
        return Response.json({}, { status: state.rerunStatus });
      }
      reads.push(path);
      if (path === 'actions/runs/27') {
        const attempt = attempts.shift() ?? 1;
        return Response.json({
          id: 27,
          run_attempt: attempt,
          status: 'completed',
          head_sha: 'tested',
          conclusion: attempt === state.successAttempt ? 'success' : state.conclusion,
          event: 'workflow_dispatch',
          path: '.github/workflows/app-artifacts-mac.yml',
        });
      }
      const jobs = path.match(/^actions\/runs\/27\/attempts\/(\d+)\/jobs$/);
      if (jobs) {
        const attempt = Number(jobs[1]);
        const job = {
          id: 100 + attempt,
          run_attempt: attempt,
          run_id: 27,
          head_sha: 'tested',
          status: 'completed',
          conclusion: 'cancelled',
          runner_name: '',
          steps: [],
          check_run_url: `https://api.github.com/repos/kubernetes-sigs/headlamp/check-runs/${
            200 + attempt
          }`,
          ...state.job,
        };
        const sibling = state.secondFailure
          ? {
              ...job,
              id: 301,
              check_run_url: 'https://api.github.com/repos/kubernetes-sigs/headlamp/check-runs/401',
            }
          : { conclusion: 'skipped' };
        const response = Response.json({ total_count: 2, jobs: [job, sibling] });
        return Object.defineProperty(response, 'url', { value: url });
      }
      assert.match(path, /^check-runs\/\d+\/annotations$/);
      return Response.json(state.annotations, { status: state.annotationStatus });
    });
    return { posts, reads, state };
  }

  it('reruns the unassigned job once, ignores stale status and keeps the original build ID', async t => {
    const { posts, reads, state } = monitor(t, [1, 1, 1, 2]);
    state.successAttempt = 2;
    const ready: number[] = [];
    await waitForWorkflows([build], async succeeded => {
      ready.push(...succeeded);
      return undefined;
    });
    assert.deepEqual(posts, ['actions/jobs/101/rerun']);
    assert.deepEqual(
      reads.filter(path => path.startsWith('check-runs')),
      ['check-runs/201/annotations']
    );
    assert.deepEqual(ready, [27]);
  });

  it('stops after two retries and inspects the new attempt, not the old job', async t => {
    const { posts } = monitor(t, [1, 1, 2, 2, 3]);
    await assert.rejects(waitForWorkflows([build]), /Mac finished with failure/);
    assert.deepEqual(posts, ['actions/jobs/101/rerun', 'actions/jobs/102/rerun']);
  });

  it('does not rerun a newer attempt that started while reading runner diagnostics', async t => {
    const { posts, state } = monitor(t, [1, 2, 2]);
    state.secondFailure = true;
    state.successAttempt = 2;
    await waitForWorkflows([build]);
    assert.deepEqual(posts, []);
  });

  it('does not retry general failures, cancellations, mixed diagnostics or non-build workflows', async t => {
    const { posts, state } = monitor(t);
    await assert.rejects(
      waitForWorkflows([{ ...build, build: undefined }]),
      /finished with failure/
    );
    state.conclusion = 'cancelled';
    await assert.rejects(waitForWorkflows([build]), /finished with cancelled/);
    state.conclusion = 'failure';
    for (const job of [
      { steps: [{ name: 'Compile' }] },
      { runner_name: 'assigned' },
      { head_sha: 'other' },
    ]) {
      state.job = job;
      await assert.rejects(waitForWorkflows([build]), /finished with failure/);
    }
    state.job = {};
    for (const annotations of [[notice], [capacity, { ...capacity, message: 'Signing failed' }]]) {
      state.annotations = annotations;
      await assert.rejects(waitForWorkflows([build]), /finished with failure/);
    }
    state.annotationStatus = 403;
    await assert.rejects(waitForWorkflows([build]), /Could not confirm a safe retry/);
    assert.deepEqual(posts, []);
  });

  it('never replays a rerun request after a lost response or an unconfirmed new attempt', async t => {
    const { posts, state } = monitor(t);
    state.rerunStatus = 502;
    await assert.rejects(waitForWorkflows([build]), /Check Actions before retrying/);
    assert.deepEqual(posts, ['actions/jobs/101/rerun']);
    state.rerunStatus = 201;
    state.secondFailure = true;
    await assert.rejects(waitForWorkflows([build]), /Could not confirm a new Mac attempt/);
    assert.deepEqual(posts, ['actions/jobs/101/rerun', 'actions/runs/27/rerun-failed-jobs']);
  });
});

describe('workflow dispatch correlation', () => {
  it('honors short server delays on release reads but never retries ambiguous dispatches', async t => {
    const token = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'test';
    t.after(() => {
      if (token === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = token;
    });
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'error', () => {});
    const delay = t.mock.method(timers, 'setTimeout', async () => {});
    const calls: string[] = [];
    const signals = new Set<AbortSignal>();
    const responses = [
      Response.json({}, { status: 429, headers: { 'Retry-After': '4' } }),
      Response.json({ id: 42, tag_name: 'v1.2.3' }),
      Response.json({}, { status: 403, headers: { 'Retry-After': '3600' } }),
      Response.json({}, { status: 502 }),
    ];
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      calls.push(String(init.method));
      assert.ok(init.signal);
      signals.add(init.signal);
      if (init.method === 'POST') assert.equal(init.redirect, 'error');
      return responses.shift();
    });
    assert.equal((await getRelease('1.2.3', '42'))?.id, 42);
    await assert.rejects(getRelease('1.2.3', '42'), { status: 403 });
    await assert.rejects(
      dispatchWorkflow(
        {
          name: 'Draft',
          workflowId: 'draft-release.yml',
          inputs: { releaseName: '1.2.3' },
        },
        'main'
      ),
      /may already have started/
    );
    assert.deepEqual(
      delay.mock.calls.map(call => call.arguments[0]),
      [4000]
    );
    assert.deepEqual(calls, ['GET', 'GET', 'GET', 'POST']);
    assert.equal(signals.size, calls.length);
  });

  it('checks every selected producer at the pinned SHA before dispatching even the first build', async t => {
    const token = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'test';
    t.after(() => {
      if (token === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = token;
    });
    let posts = 0;
    let broken = '';
    let removed = '';
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (init.method !== 'GET') {
        posts++;
        assert.fail('Unexpected dispatch');
      }
      if (url.includes('/commits/')) return Response.json({ sha: 'pinned' });
      assert.equal(new URL(url).searchParams.get('ref'), 'pinned');
      const platform = /app-artifacts-(mac|win|linux)\.yml/.exec(url)?.[1];
      assert.ok(platform);
      return desktopWorkflow(platform, text =>
        platform === broken ? text.replace(removed, 'absent') : text
      );
    });
    for (broken of ['linux', 'mac', 'win']) {
      for (removed of [
        'actions/attest-build-provenance@',
        'steps.attest.outputs.bundle-path',
        'path: ./provenance/headlamp-',
      ]) {
        await assert.rejects(
          triggerBuildWorkflows('hl-rc-0.46.1', 'all', 'pinned'),
          new RegExp(`app-artifacts-${broken}\\.yml.*provenance`)
        );
        assert.equal(posts, 0);
      }
    }
  });

  it('prints the accepted ID before retrying status GETs without replaying the POST', async t => {
    const token = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'test';
    t.after(() => {
      if (token === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = token;
    });
    const log = t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'error', () => {});
    const delay = t.mock.method(timers, 'setTimeout', async () => {});
    let posts = 0;
    const statuses = [404, 200, 502, 200, 403, 503, 503, 503, 503];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url.includes('/commits/')) return Response.json({ sha: 'tested' });
      if (url.includes('/contents/')) return desktopWorkflow('linux');
      if (init.method === 'POST') {
        posts++;
        return Response.json({ workflow_run_id: 27 });
      }
      assert.ok(url.endsWith('/actions/runs/27'));
      assert.ok(log.mock.calls.some(call => String(call.arguments[0]).includes('/runs/27')));
      return Response.json(
        {
          id: 27,
          head_sha: 'tested',
          html_url: url,
          status: 'completed',
          conclusion: 'success',
        },
        { status: statuses.shift() }
      );
    });
    const runs = await triggerBuildWorkflows('hl-rc-1.2.3', 'linux');
    await waitForWorkflows(runs);
    await assert.rejects(waitForWorkflows(runs), /runs\/27/);
    assert.equal(delay.mock.callCount(), 2);
    await assert.rejects(waitForWorkflows(runs), /may still be active/);
    assert.equal(delay.mock.callCount(), 5);
    assert.deepEqual(statuses, []);
    assert.equal(posts, 1);
  });

  it('uses only the dispatched run ID and rejects missing details or a moved ref', async t => {
    const token = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'test';
    t.after(() => {
      if (token === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = token;
    });
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', () => {});
    let head = 'requested';
    let returnDetails = true;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.includes('/commits/')) return Response.json({ sha: 'requested' });
      if (path.includes('/contents/')) return desktopWorkflow('linux');
      if (path.endsWith('/dispatches')) {
        assert.equal(new Headers(init.headers).get('X-GitHub-Api-Version'), '2026-03-10');
        assert.deepEqual(JSON.parse(String(init.body)), {
          ref: 'hl-rc-1.2.3',
          inputs: { buildBranch: 'hl-rc-1.2.3' },
        });
        return returnDetails
          ? Response.json({ workflow_run_id: 27 })
          : new Response(null, { status: 204 });
      }
      assert.ok(path.endsWith('/actions/runs/27'));
      return Response.json({ id: 27, head_sha: head, html_url: 'run-url' });
    });
    /** @returns The Linux run correlated with the dispatch response. */
    const dispatch = () => triggerBuildWorkflows('hl-rc-1.2.3', 'linux');
    assert.deepEqual(await dispatch(), [
      {
        name: 'Linux',
        runId: 27,
        url: 'run-url',
        build: { sha: 'requested', workflowId: 'app-artifacts-linux.yml' },
      },
    ]);
    head = 'different';
    await assert.rejects(dispatch(), /expected requested/);
    returnDetails = false;
    await assert.rejects(dispatch(), /did not return the Linux run ID/);
  });

  it('uses the supported signing policy for release builds', () => {
    const workflows = releaseWorkflowConfigs('hl-rc-0.47.0-rc.1', 'all');
    assert.equal(
      workflows.find(workflow => workflow.name === 'Windows')?.inputs.signBinaries,
      'false'
    );
    assert.equal(workflows.find(workflow => workflow.name === 'Mac')?.inputs.signBinaries, 'true');
  });
});
