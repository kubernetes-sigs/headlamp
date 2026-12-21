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
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, TestContext } from 'node:test';
import {
  evaluateReleaseTag,
  getTagVerification,
  GitHubRelease,
  publishDraftRelease,
  requiredReleaseAssetNames,
  TagVerification,
} from '../utils/github.js';
import { checkUploadedManifest, verifyReleaseIntegrity } from '../utils/provenance.js';
import { selectRepository, upstream } from '../utils/repository.js';
import {
  publishQueuedDraft,
  publishRelease,
  releaseAssetFingerprint,
  releaseDraftError,
  shouldStopPublishing,
} from './publish.js';

function stops(verification: TagVerification | null, allowUnsigned: boolean): boolean {
  return shouldStopPublishing(
    verification,
    evaluateReleaseTag('1.0.0', verification, false),
    allowUnsigned
  );
}

describe('shouldStopPublishing', () => {
  it('continues with a verified tag', () => {
    assert.equal(stops({ verified: true, reason: 'valid' }, false), false);
  });

  it('stops when the signature is invalid', () => {
    for (const reason of ['invalid', 'malformed_signature', 'expired_key', 'not_signing_key']) {
      assert.equal(stops({ verified: false, reason }, false), true, reason);
    }
  });

  it('stops when the tag is unsigned', () => {
    assert.equal(stops({ verified: false, reason: 'unsigned' }, false), true);
    assert.equal(stops({ verified: false, reason: 'lightweight' }, false), true);
  });

  it('continues when GitHub only cannot attribute or check the signature', () => {
    for (const reason of ['unknown_key', 'no_user', 'gpgverify_unavailable', 'ocsp_pending']) {
      assert.equal(stops({ verified: false, reason }, false), false, reason);
    }
  });

  it('continues with an unsigned or invalid tag when --allow-unsigned is passed', () => {
    assert.equal(stops({ verified: false, reason: 'unsigned' }, true), false);
    assert.equal(stops({ verified: false, reason: 'invalid' }, true), false);
  });

  it('stops when the tag is not on GitHub, even with --allow-unsigned', () => {
    assert.equal(stops(null, false), true);
    assert.equal(stops(null, true), true);
  });
});

describe('uploaded checksum verification', () => {
  it('accepts reordered entries without a final newline and rejects changed, extra or omitted payloads', () => {
    const mac = 'a'.repeat(64);
    const linux = 'b'.repeat(64);
    const verified = new Map([
      ['app.dmg', mac],
      ['app.deb', linux],
    ]);
    const valid = `${linux}  app.deb\n${mac}  app.dmg`;
    checkUploadedManifest(Buffer.from(valid), verified);
    for (const manifest of [
      `${mac}  app.dmg`,
      valid.replace(mac, linux),
      `${valid}\n${mac}  extra.exe`,
      `${valid}\n${linux}  app.deb`,
    ]) {
      assert.throws(() => checkUploadedManifest(Buffer.from(manifest), verified), /checksums/);
    }
  });
});

describe('release draft validation', () => {
  const release = {
    draft: true,
    name: 'headlamp-0.47.0-rc.1',
    tag_name: 'v0.47.0-rc.1',
    prerelease: true,
  };

  it('accepts a complete, correctly classified prerelease draft', () => {
    assert.equal(releaseDraftError('0.47.0-rc.1', release, true), null);
    assert.equal(
      releaseDraftError(
        '0.47.0',
        { draft: true, name: '0.47.0', tag_name: 'v0.47.0', prerelease: false },
        true
      ),
      null
    );
  });

  it('never publishes a stable draft identified only by display name', () => {
    assert.match(
      releaseDraftError(
        '0.47.0',
        { draft: true, prerelease: false, tag_name: 'untagged-abc', name: '0.47.0' },
        true
      ) ?? '',
      /expected v0\.47\.0/
    );
  });

  describe('verified release publication', () => {
    const commit = 'a'.repeat(40);
    const otherCommit = 'b'.repeat(40);
    const digest = '1'.repeat(64);
    const secondDigest = '2'.repeat(64);

    /** Model a signed build statement covering one or more release payloads. */
    /**
     * @param source Build commit recorded in the attestation.
     * @param digests Subject digests covered by the statement.
     * @param repo Repository recorded in the source dependency.
     * @returns Serialized provenance for the draft fixture.
     */
    function bundle(source: string, digests: string[], repo = upstream) {
      const statement = {
        subject: digests.map(sha256 => ({ digest: { sha256 } })),
        predicate: {
          buildDefinition: {
            resolvedDependencies: [
              {
                uri: `git+https://github.com/${repo}@refs/heads/hl-rc-0.47.0`,
                digest: { gitCommit: source },
              },
            ],
          },
        },
      };
      return JSON.stringify({
        dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString('base64') },
      });
    }

    /**
     * Exercise Octokit downloads and publication without contacting GitHub.
     * @param t Test context that restores intercepted commands and HTTP requests.
     * @param version Release version without the tag prefix.
     * @param trustedBuild Whether the build signature check succeeds.
     * @param repo Repository expected by the REST and signing policies.
     * @param git Optional Git command handler for pre-push tests.
     * @returns Original and mutable release states, assets and recorded verification and publication calls.
     */
    function draftFixture(
      t: TestContext,
      version: string,
      trustedBuild = true,
      repo = upstream,
      git?: (args: string[]) => string
    ) {
      const previousToken = process.env.GITHUB_TOKEN;
      process.env.GITHUB_TOKEN = 'test';
      t.after(() => {
        if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
        else process.env.GITHUB_TOKEN = previousToken;
      });
      const names = [
        'checksums.txt',
        'checksums.txt.sigstore.json',
        `headlamp-${version}.intoto.jsonl`,
        ...requiredReleaseAssetNames(version).filter(
          name => !name.startsWith('checksums.') && !name.endsWith('.jsonl')
        ),
      ];
      const release: GitHubRelease = {
        id: 9,
        name: `headlamp-${version}`,
        tag_name: `v${version}`,
        draft: true,
        html_url: `https://github.com/${repo}/releases/tag/untagged-9`,
        prerelease: true,
        created_at: '',
        published_at: null,
        assets: names.map((name, id) => ({
          id,
          name,
          size: 100,
          state: 'uploaded',
          content_type: 'application/octet-stream',
          browser_download_url: '',
          digest: `sha256:${id === 3 ? digest : secondDigest}`,
        })),
      };
      const files = [
        names
          .slice(3)
          .map((name, i) => `${i === 0 ? digest : secondDigest}  ${name}\n`)
          .join(''),
        'signature',
        bundle(commit, [digest, secondDigest], repo),
      ];
      const current = structuredClone(release);
      const updates: unknown[] = [];
      t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        const endpoint = decodeURIComponent(new URL(url).pathname);
        assert.ok(endpoint.startsWith(`/repos/${repo}/`), `Wrong repository: ${endpoint}`);
        if (init.method === 'PATCH') assert.equal(init.redirect, 'error');
        if (endpoint.endsWith('/actions/workflows/publish-release.yml')) {
          return Response.json({ state: 'active', path: '.github/workflows/publish-release.yml' });
        }
        if (endpoint.endsWith('/contents/.github/workflows/publish-release.yml')) {
          assert.equal(new URL(url).searchParams.get('ref'), 'main');
          return Response.json({
            encoding: 'base64',
            content: Buffer.from('on: { workflow_dispatch: {} }').toString('base64'),
          });
        }
        if (endpoint.endsWith('/releases')) return Response.json([current]);
        if (endpoint.endsWith('/releases/9')) {
          if (init.method === 'PATCH') updates.push(JSON.parse(String(init.body)));
          return Response.json(current);
        }
        if (endpoint.endsWith(`/git/ref/tags/v${version}`)) {
          return Response.json({ object: { sha: otherCommit, type: 'tag' } });
        }
        if (endpoint.endsWith(`/git/tags/${otherCommit}`)) {
          return Response.json({ verification: { verified: true, reason: 'valid' } });
        }
        if (endpoint.endsWith(`/commits/refs/tags/v${version}`))
          return Response.json({ sha: commit });
        const asset = endpoint.match(/\/releases\/assets\/([012])$/);
        assert.ok(asset, `Unexpected request: ${endpoint}`);
        return new Response(files[Number(asset[1])], {
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      });
      const checks: string[] = [];
      const exec = t.mock.method(
        childProcess,
        'execFileSync',
        (program: string, args: string[]) => {
          if (program === 'git' && git) return git(args);
          assert.equal(program, 'cosign');
          checks.push(args[0]);
          const contents = readFileSync(args[args.indexOf('--bundle') + 1], 'utf8');
          if (args[0] === 'verify-blob') {
            assert.equal(readFileSync(args[1], 'utf8'), files[0]);
            assert.equal(
              args[args.indexOf('--certificate-identity') + 1],
              `https://github.com/${repo}/.github/workflows/push-release-assets.yml@refs/heads/main`
            );
            if (contents !== 'signature') throw new Error('Invalid checksum signature');
          } else {
            assert.equal(args[0], 'verify-blob-attestation');
            const identity = new RegExp(args[args.indexOf('--certificate-identity-regexp') + 1]);
            const builder = `https://github.com/${repo}/.github/workflows/app-artifacts-linux.yml@refs/heads/main`;
            assert.match(builder, identity);
            assert.doesNotMatch(builder.replace(repo, 'other/headlamp'), identity);
            if (repo.includes('.'))
              assert.doesNotMatch(builder.replace(repo, repo.replace('.', 'x')), identity);
            assert.ok(files[2].split('\n').includes(contents));
            assert.equal(args[args.indexOf('--digest') + 1], digest);
            if (!trustedBuild) throw new Error('Untrusted build signature');
          }
        }
      );
      if (git) {
        // Git helpers use named imports, whereas Cosign uses the default export.
        syncBuiltinESMExports();
        t.after(() => {
          exec.mock.restore();
          syncBuiltinESMExports();
        });
      }
      return { release, files, current, updates, checks };
    }

    for (const scenario of [
      'legacy workflow',
      'modified helper',
      'missing setup',
      'unreadable tree',
      'current',
      'fork',
    ]) {
      it(`checks the pinned tag before pushing with --force --allow-unsigned: ${scenario}`, async t => {
        const version = scenario === 'legacy workflow' ? '0.46.1' : '0.47.0-rc.1';
        const repo = scenario === 'fork' ? 'example/practice' : upstream;
        const original = process.env;
        process.env = { ...original, GITHUB_REPOSITORY: repo };
        selectRepository();
        t.after(() => {
          process.env.GITHUB_REPOSITORY = upstream;
          selectRepository();
          process.env = original;
        });
        const pushes: string[][] = [];
        const readGit = childProcess.execFileSync;
        const { current, checks } = draftFixture(t, version, true, repo, args => {
          if (args[0] === 'for-each-ref') return 'tag\0';
          if (args.at(-1) === `refs/tags/v${version}`) return otherCommit;
          if (args.at(-1) === `${otherCommit}^{commit}`) return commit;
          if (args.includes('ls-tree')) {
            assert.deepEqual(args.slice(0, 5), [
              '--no-replace-objects',
              'ls-tree',
              '--full-tree',
              commit,
              '--',
            ]);
            if (scenario === 'unreadable tree' || scenario === 'fork')
              throw new Error('Cannot read tag tree');
            // Use the real current inputs, but vary the tag independently of this checkout.
            const tree = readGit(
              'git',
              ['ls-tree', '--full-tree', 'HEAD', '--', ...args.slice(5)],
              { encoding: 'utf8' }
            );
            if (scenario === 'legacy workflow') {
              // d1941148f's workflow pushed "$BUILD_TAG,latest" on every tag.
              return tree.replace(
                /\w+(?=\t\.github\/workflows\/container-publish\.yml)/,
                '22477989fbfa8bbdedfe7c142bb01613523e59f3'
              );
            }
            if (scenario === 'modified helper')
              return tree.replace(/\w+(?=\t.*\/distribution\.ts)/, otherCommit);
            if (scenario === 'missing setup')
              return tree.replace(/^.*setup-releaser\/action\.yml$/m, '');
            return tree;
          }
          if (args[0] === 'remote') return `https://github.com/${repo}.git`;
          if (args[0] === 'push') pushes.push(args);
          throw new Error(`Stopped at git ${args[0]}`);
        });
        if (scenario === 'legacy workflow')
          Object.assign(current, { prerelease: false, name: version });
        t.mock.method(console, 'log', () => {});
        t.mock.method(console, 'warn', () => {});
        const errors = t.mock.method(console, 'error', () => {});
        t.mock.method(process, 'exit', () => {
          throw new Error('publish stopped');
        });
        await assert.rejects(
          publishRelease(version, { force: true, allowUnsigned: true }),
          /publish stopped/
        );
        const diagnostics = errors.mock.calls.map(call => call.arguments.join(' ')).join('\n');
        if (scenario === 'current' || scenario === 'fork') {
          assert.deepEqual(
            pushes,
            [['push', '--no-follow-tags', '--', 'origin', `${otherCommit}:refs/tags/v${version}`]],
            diagnostics
          );
          assert.deepEqual(checks, ['verify-blob', 'verify-blob-attestation']);
        } else {
          assert.deepEqual(pushes, []);
          assert.match(
            diagnostics,
            scenario === 'unreadable tree'
              ? /Cannot read tag tree/
              : /unsupported container automation/
          );
        }
      });
    }

    it('binds fork publication to its workflow, API, signature and build source even at the same SHA', async t => {
      const version = '0.47.0-rc.1';
      const repo = 'example/practice.app';
      const original = process.env;
      process.env = { ...original };
      const { release, files, updates } = draftFixture(t, version, true, repo);
      const directory = mkdtempSync(join(tmpdir(), 'practice-queue-'));
      t.after(() => {
        process.env.GITHUB_REPOSITORY = upstream;
        selectRepository();
        process.env = original;
        rmSync(directory, { recursive: true, force: true });
      });
      const workflow = '.github/workflows/publish-release.yml@refs/heads/main';
      Object.assign(process.env, {
        GITHUB_REPOSITORY: repo,
        GITHUB_WORKFLOW_REF: `${upstream}/${workflow}`,
        GITHUB_OUTPUT: join(directory, 'output'),
        RELEASE_NAME: version,
        RELEASE_ID: String(release.id),
        ASSET_FINGERPRINT: releaseAssetFingerprint(release),
        TAG_OBJECT: otherCommit,
        ALLOW_UNSIGNED: 'false',
      });
      selectRepository();
      await assert.rejects(publishQueuedDraft(), /main release workflow/);
      process.env.GITHUB_WORKFLOW_REF = `${repo}/${workflow}`;
      const forkBundle = files[2];
      files[2] = bundle(commit, [digest, secondDigest], upstream);
      await assert.rejects(publishQueuedDraft(), /Missing verified provenance/);
      assert.equal(updates.length, 0);
      files[2] = forkBundle;
      await publishQueuedDraft();
      assert.equal(updates.length, 1);
    });

    it('rechecks the pinned uploads and signed tag after acquiring the workflow queues', async t => {
      const version = '0.47.0-rc.1';
      const original = { ...process.env };
      const { release, current, updates, checks } = draftFixture(t, version);
      const directory = mkdtempSync(join(tmpdir(), 'release-queue-'));
      const output = join(directory, 'output');
      const inputs = {
        RELEASE_NAME: version,
        RELEASE_ID: String(release.id),
        ASSET_FINGERPRINT: releaseAssetFingerprint(release),
        TAG_OBJECT: otherCommit,
        GITHUB_OUTPUT: output,
        GITHUB_WORKFLOW_REF: '',
        ALLOW_UNSIGNED: 'false',
      };
      Object.assign(process.env, inputs);
      t.after(() => {
        for (const key of Object.keys(inputs)) {
          if (original[key] === undefined) delete process.env[key];
          else process.env[key] = original[key];
        }
        rmSync(directory, { recursive: true, force: true });
      });
      await assert.rejects(publishQueuedDraft(), /main release workflow/);
      process.env.GITHUB_WORKFLOW_REF =
        'kubernetes-sigs/headlamp/.github/workflows/publish-release.yml@refs/heads/main';
      current.assets[1].id = 99;
      await assert.rejects(publishQueuedDraft(), /changed while waiting/);
      assert.equal(updates.length, 0);
      current.assets[1].id = release.assets[1].id;
      current.assets.reverse();
      await publishQueuedDraft();
      assert.deepEqual(checks, ['verify-blob', 'verify-blob-attestation']);
      assert.equal(updates.length, 1);
      assert.equal(readFileSync(output, 'utf8'), 'latest=false\n');
    });

    it('confirms an ambiguous publication only by reading back the exact released assets and Latest', async t => {
      const token = process.env.GITHUB_TOKEN;
      process.env.GITHUB_TOKEN = 'test';
      t.after(() => {
        if (token === undefined) delete process.env.GITHUB_TOKEN;
        else process.env.GITHUB_TOKEN = token;
      });
      t.mock.method(console, 'warn', () => {});
      t.mock.method(console, 'error', () => {});
      const draft = {
        id: 42,
        name: '1.2.3',
        tag_name: 'v1.2.3',
        prerelease: false,
        draft: true,
        html_url: 'https://github.com/kubernetes-sigs/headlamp/releases/tag/untagged-42',
        created_at: '',
        published_at: null,
        assets: [
          {
            id: 7,
            name: 'app.dmg',
            digest: 'sha256:abc',
            size: 1,
            state: 'uploaded',
            content_type: '',
            browser_download_url: '',
          },
        ],
      };
      let outcome = 'confirmed';
      let writes = 0;
      t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/releases')) return Response.json([draft]);
        if (path.endsWith('/latest'))
          return Response.json({ id: outcome === 'not latest' ? 41 : 42 });
        assert.ok(path.endsWith('/releases/42'));
        if (init.method === 'PATCH') {
          writes++;
          return Response.json({ message: 'lost response' }, { status: 502 });
        }
        if (!writes || outcome === 'still draft') return Response.json(draft);
        return Response.json({
          ...draft,
          draft: false,
          assets: outcome === 'changed' ? [] : draft.assets,
        });
      });
      for (outcome of ['confirmed', 'still draft', 'changed', 'not latest']) {
        writes = 0;
        const publish = publishDraftRelease(draft, draft.name);
        if (outcome === 'confirmed') assert.equal(await publish, true);
        else await assert.rejects(publish, /lost response/);
        assert.equal(writes, 1);
      }
    });

    it('queues an overlapping maintenance publication until the newer release is visible', async t => {
      const workflow = readFileSync(
        new URL('../../../../.github/workflows/publish-release.yml', import.meta.url),
        'utf8'
      );
      const group = workflow.match(/^    concurrency:\n      group: (.+)$/m)?.[1] ?? '';
      assert.ok(group, 'publication must run in a shared job queue');
      const token = process.env.GITHUB_TOKEN;
      process.env.GITHUB_TOKEN = 'test';
      t.after(() => {
        if (token === undefined) delete process.env.GITHUB_TOKEN;
        else process.env.GITHUB_TOKEN = token;
      });
      /**
       * @param id Unique GitHub release ID.
       * @param version Stable SemVer to publish.
       * @returns Unpublished release for the overlapping publisher scenario.
       */
      const stable = (id: number, version: string) => ({
        id,
        tag_name: `v${version}`,
        name: version,
        prerelease: false,
        draft: true,
        html_url: `https://github.com/kubernetes-sigs/headlamp/releases/tag/untagged-${id}`,
        assets: [],
        created_at: '',
        published_at: null,
      });
      const drafts = [stable(1, '0.47.0'), stable(2, '0.46.1')];
      const events: string[] = [];
      let resume!: () => void;
      const paused = new Promise<void>(resolve => {
        resume = resolve;
      });
      let started!: () => void;
      const publishing = new Promise<void>(resolve => {
        started = resolve;
      });
      t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/releases')) {
          events.push('list');
          return Response.json(drafts);
        }
        const draft = drafts.find(item => path.endsWith(`/releases/${item.id}`));
        assert.ok(draft);
        if (init.method === 'PATCH') {
          if (draft.id === 1) {
            started();
            await paused;
          }
          draft.draft = false;
          events.push(`${draft.name}:${JSON.parse(String(init.body)).make_latest}`);
        }
        return Response.json(draft);
      });

      // Model Actions' per-group scheduling using the actual workflow's group key.
      const queues = new Map<string, Promise<boolean>>();
      /**
       * @param draft Candidate waiting on the workflow's shared publication lock.
       * @returns Whether that publication claimed GitHub Latest.
       */
      function enqueue(draft: GitHubRelease) {
        const version = draft.tag_name.slice(1);
        const key = group.replace('${{ inputs.release_name }}', version);
        const job = Promise.resolve(queues.get(key)).then(() =>
          publishDraftRelease(draft, version)
        );
        queues.set(key, job);
        return job;
      }
      const first = enqueue(drafts[0]);
      await publishing;
      const second = enqueue(drafts[1]);
      await new Promise(resolve => setImmediate(resolve));
      resume();
      assert.deepEqual(await Promise.all([first, second]), [true, false]);
      assert.deepEqual(events, ['list', '0.47.0:true', 'list', '0.46.1:false']);
    });

    for (const channel of ['alpha', 'beta', 'rc']) {
      it(`verifies the ${channel} payloads and restores the protected name at publication`, async t => {
        const version = `0.47.0-${channel}.1`;
        const { release, current, updates, checks } = draftFixture(t, version);
        await verifyReleaseIntegrity(release, commit);
        assert.deepEqual(checks, ['verify-blob', 'verify-blob-attestation']);
        current.name = version;
        current.prerelease = false;
        await publishDraftRelease(release, version);
        assert.deepEqual(updates, [
          {
            name: `headlamp-${version}`,
            tag_name: `v${version}`,
            draft: false,
            prerelease: true,
            make_latest: 'false',
          },
        ]);
      });
    }

    it('rejects a stale manifest or invalid signature after a partial replacement', async t => {
      const { release, files } = draftFixture(t, '0.47.0-rc.1');
      release.assets[3].digest = `sha256:${'3'.repeat(64)}`;
      await assert.rejects(
        verifyReleaseIntegrity(release, commit),
        /does not match signed checksums/
      );
      files[1] = 'invalid';
      await assert.rejects(verifyReleaseIntegrity(release, commit), /Invalid checksum signature/);
    });

    it('rejects missing or mixed-source provenance for the tagged commit', async t => {
      const { release, files } = draftFixture(t, '0.47.0-rc.1');
      await assert.rejects(
        verifyReleaseIntegrity(release, otherCommit),
        /Missing verified provenance/
      );
      files[2] = [bundle(commit, [digest]), bundle(otherCommit, [secondDigest])].join('\n');
      await assert.rejects(verifyReleaseIntegrity(release, commit), /Missing verified provenance/);
    });

    it('does not trust matching source and digest claims without a verified build signature', async t => {
      const { release } = draftFixture(t, '0.47.0-alpha.1', false);
      await assert.rejects(verifyReleaseIntegrity(release, commit), /Untrusted build signature/);
    });

    it('does not publish if the tag object or verified assets changed', async t => {
      const version = '0.47.0-beta.1';
      const { release, current, updates } = draftFixture(t, version);
      await assert.rejects(getTagVerification(version, commit), /differs from the tag/);
      current.assets[3].id = 42;
      await assert.rejects(publishDraftRelease(release, version), /changed during verification/);
      assert.deepEqual(updates, []);
    });
  });

  it('rejects prereleases without legacy-client protection', () => {
    assert.match(
      releaseDraftError('0.47.0-rc.1', { ...release, name: '0.47.0-rc.1' }, true) || '',
      /headlamp-0\.47\.0-rc\.1/
    );
  });

  it('rejects conflicting tags, classifications, and incomplete artifacts', () => {
    assert.match(
      releaseDraftError('0.47.0-rc.1', { ...release, tag_name: 'v0.47.0-beta.1' }, true) || '',
      /expected v0\.47\.0-rc\.1/
    );
    assert.match(
      releaseDraftError('0.47.0-rc.1', { ...release, prerelease: false }, true) || '',
      /expected prerelease=true/
    );
    assert.match(
      releaseDraftError('0.47.0-rc.1', release, false) || '',
      /missing required artifacts/
    );
  });

  it('rejects publication of a non-draft release', () => {
    assert.match(
      releaseDraftError('0.47.0-rc.1', { ...release, draft: false }, true) || '',
      /not a draft/
    );
  });
});
