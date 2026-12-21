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
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, TestContext } from 'node:test';
import timers from 'node:timers/promises';
import inquirer from 'inquirer';
import {
  getTagVerification,
  GitHubRelease,
  publishDraftRelease,
  requiredReleaseAssetNames,
  shouldStopPublishing,
} from '../utils/github.js';
import { checkUploadedManifest, verifyReleaseIntegrity } from '../utils/provenance.js';
import { selectRepository, upstream } from '../utils/repository.js';
import {
  publishQueuedDraft,
  publishRelease,
  releaseAssetFingerprint,
  releaseDraftError,
} from './publish.js';

describe('shouldStopPublishing', () => {
  it('continues with a verified tag', () => {
    assert.equal(shouldStopPublishing({ verified: true, reason: 'valid' }, false), false);
  });

  it('requires GitHub verification upstream even with an unsigned override', () => {
    for (const allowUnsigned of [false, true]) {
      assert.equal(shouldStopPublishing(null, allowUnsigned), true);
      for (const reason of [
        'invalid',
        'malformed_signature',
        'expired_key',
        'not_signing_key',
        'unsigned',
        'lightweight',
        'unknown_key',
        'no_user',
        'gpgverify_unavailable',
        'ocsp_pending',
      ]) {
        assert.equal(
          shouldStopPublishing({ verified: false, reason }, allowUnsigned),
          true,
          reason
        );
      }
    }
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
    const pin = { object: otherCommit, commit, allowUnsigned: false };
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
      // Keep CLI stdout out of Node 22's serialized test event stream.
      const log = t.mock.method(console, 'log', () => {});
      const previousToken = process.env.GITHUB_TOKEN;
      const agent = process.env.SSH_AUTH_SOCK;
      delete process.env.SSH_AUTH_SOCK;
      process.env.GITHUB_TOKEN = 'test';
      t.after(() => {
        if (agent !== undefined) process.env.SSH_AUTH_SOCK = agent;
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
      const tag = {
        present: true,
        object: otherCommit,
        name: `v${version}`,
        commit,
        verification: { verified: true, reason: 'valid' },
      };
      const dispatches: unknown[] = [];
      const run = { status: 'completed', conclusion: 'success' };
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
          if (!tag.present) return Response.json({}, { status: 404 });
          return Response.json({ object: { sha: tag.object, type: 'tag' } });
        }
        if (endpoint.endsWith(`/git/tags/${otherCommit}`)) {
          return Response.json({
            tag: tag.name,
            object: { type: 'commit', sha: tag.commit },
            verification: tag.verification,
          });
        }
        if (endpoint.endsWith('/actions/workflows/publish-release.yml/dispatches')) {
          dispatches.push(JSON.parse(String(init.body)).inputs);
          return Response.json({ workflow_run_id: 27 });
        }
        if (endpoint.endsWith('/actions/runs/27')) {
          return Response.json(run);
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
      return { release, files, current, updates, checks, tag, dispatches, run, log };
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
          if (args.includes('for-each-ref')) {
            return [
              `refs/tags/v${version}`,
              otherCommit,
              `v${version}`,
              'commit',
              commit,
              scenario === 'fork' ? '' : 'signed',
            ].join('\0');
          }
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

    for (const [scenario, failure, expectedWrites, retries] of [
      ['verified', null, ['tag', 'push'], 0],
      ['practice', null, ['tag', 'push'], 0],
      ['workflow failure', /finished with failure/, ['tag', 'push'], 0],
      ['delayed ref', null, ['tag', 'push'], 1],
      ['temporary failure', null, ['tag', 'push'], 1],
      ['verification unavailable', /gpgverify_unavailable/, ['tag', 'push'], 2],
      ['moved ref', /differs from the tag/, ['tag', 'push'], 0],
      ['unknown key', /unknown_key/, ['tag', 'push'], 0],
      ['wrong source', /release commit/, ['tag', 'push'], 0],
      ['remote only', /already exists/, [], 0],
      ['bad provenance', /Untrusted build signature/, [], 0],
      ['signing failure', /Failed to create tag/, ['tag'], 0],
      ['cancelled', null, [], 0],
    ] as const) {
      it(`signs a missing tag only for verified assets and checks GitHub before dispatch: ${scenario}`, async t => {
        const version = '0.47.0-rc.1';
        const ref = `v${version}`;
        const branch = `hl-rc-${version}`;
        const repo = scenario === 'practice' ? 'example/practice' : upstream;
        const originalRepo = process.env.GITHUB_REPOSITORY;
        process.env.GITHUB_REPOSITORY = repo;
        selectRepository();
        t.after(() => {
          if (originalRepo === undefined) delete process.env.GITHUB_REPOSITORY;
          else process.env.GITHUB_REPOSITORY = originalRepo;
          selectRepository();
        });
        const readGit = childProcess.execFileSync;
        const writes: string[] = [];
        const { tag, checks, dispatches, release, run, log } = draftFixture(
          t,
          version,
          scenario !== 'bad provenance',
          repo,
          args => {
            if (args.includes('for-each-ref')) {
              return writes.includes('tag')
                ? [`refs/tags/${ref}`, otherCommit, ref, 'commit', commit, 'signed'].join('\0')
                : '';
            }
            if (args.includes('--abbrev-ref')) return branch;
            if (args.at(-1) === `refs/heads/${branch}^{commit}`) return commit;
            if (args.at(-1) === `${commit}:app/package.json`) return JSON.stringify({ version });
            if (args.includes('ls-tree')) {
              return readGit('git', ['ls-tree', '--full-tree', 'HEAD', '--', ...args.slice(5)], {
                encoding: 'utf8',
              });
            }
            if (args[0] === 'tag') {
              assert.deepEqual(checks, ['verify-blob', 'verify-blob-attestation']);
              assert.deepEqual(args, ['tag', '-s', '-m', `Release ${version}`, '--', ref, commit]);
              writes.push('tag');
              if (scenario === 'signing failure') throw new Error('Signing key unavailable');
            } else if (args[0] === 'remote') {
              return `https://github.com/${repo}.git`;
            } else if (args[0] === 'push') {
              assert.deepEqual(args, [
                'push',
                '--no-follow-tags',
                '--',
                'origin',
                `${otherCommit}:refs/tags/${ref}`,
              ]);
              writes.push('push');
              tag.present = scenario !== 'delayed ref';
            } else {
              assert.fail(`Unexpected git ${args.join(' ')}`);
            }
            return '';
          }
        );
        tag.present = scenario === 'remote only';
        if (scenario === 'workflow failure') run.conclusion = 'failure';
        if (scenario === 'unknown key')
          tag.verification = { verified: false, reason: 'unknown_key' };
        if (scenario === 'wrong source') tag.commit = otherCommit;
        if (scenario === 'moved ref') tag.object = commit;
        if (scenario === 'temporary failure' || scenario === 'verification unavailable')
          tag.verification = { verified: false, reason: 'gpgverify_unavailable' };
        const wait = t.mock.method(timers, 'setTimeout', async () => {
          assert.deepEqual(dispatches, []);
          if (scenario === 'delayed ref') tag.present = true;
          if (scenario === 'temporary failure')
            tag.verification = { verified: true, reason: 'valid' };
        });
        const prompt = t.mock.method(inquirer, 'prompt', async () => ({ confirmed: false }));
        const errors = t.mock.method(console, 'error', () => {});
        t.mock.method(process, 'exit', () => {
          throw new Error('publish stopped');
        });
        const publish = publishRelease(version, { force: scenario !== 'cancelled' });
        if (scenario === 'cancelled') {
          await publish;
          assert.equal(prompt.mock.callCount(), 1);
          assert.deepEqual(dispatches, []);
        } else if (!failure) {
          await publish;
          assert.deepEqual(dispatches, [
            {
              release_name: version,
              release_id: '9',
              tag_object: otherCommit,
              asset_fingerprint: releaseAssetFingerprint(release),
              allow_unsigned: 'false',
            },
          ]);
        } else {
          await assert.rejects(publish, /publish stopped/);
          const diagnostics = errors.mock.calls.map(call => call.arguments.join(' ')).join('\n');
          assert.match(diagnostics, failure);
          assert.equal(dispatches.length, scenario === 'workflow failure' ? 1 : 0);
        }
        const links = log.mock.calls
          .map(call => String(call.arguments[0]))
          .filter(line => line.includes('/releases/tag/'));
        assert.deepEqual(
          links,
          failure || scenario === 'cancelled'
            ? []
            : [`https://github.com/${repo}/releases/tag/${ref}`]
        );
        assert.equal(wait.mock.callCount(), retries);
        assert.deepEqual(writes, expectedWrites);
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
      assert.equal(shouldStopPublishing({ verified: false, reason: 'unsigned' }, true), false);
      assert.equal(shouldStopPublishing({ verified: false, reason: 'lightweight' }, true), true);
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

    /**
     * @param t Test context responsible for restoring the workflow environment.
     * @param release Draft and verified uploads waiting for publication.
     * @returns The output file that authorizes distribution after publication.
     */
    function queuePublication(t: TestContext, release: GitHubRelease) {
      const original = { ...process.env };
      const directory = mkdtempSync(join(tmpdir(), 'release-queue-'));
      const output = join(directory, 'output');
      const inputs = {
        RELEASE_NAME: release.tag_name.slice(1),
        RELEASE_ID: String(release.id),
        ASSET_FINGERPRINT: releaseAssetFingerprint(release),
        TAG_OBJECT: otherCommit,
        GITHUB_OUTPUT: output,
        GITHUB_WORKFLOW_REF: `${upstream}/.github/workflows/publish-release.yml@refs/heads/main`,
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
      return output;
    }

    it('rechecks the pinned uploads and signed tag after acquiring the workflow queues', async t => {
      const version = '0.47.0-rc.1';
      const { release, current, updates, checks, tag } = draftFixture(t, version);
      const output = queuePublication(t, release);
      process.env.GITHUB_WORKFLOW_REF = '';
      await assert.rejects(publishQueuedDraft(), /main release workflow/);
      process.env.GITHUB_WORKFLOW_REF =
        'kubernetes-sigs/headlamp/.github/workflows/publish-release.yml@refs/heads/main';
      current.assets[1].id = 99;
      await assert.rejects(publishQueuedDraft(), /changed while waiting/);
      assert.equal(updates.length, 0);
      current.assets[1].id = release.assets[1].id;
      current.assets.reverse();
      process.env.ALLOW_UNSIGNED = 'true';
      tag.verification = { verified: false, reason: 'unknown_key' };
      await assert.rejects(publishQueuedDraft(), /unknown_key/);
      tag.verification = { verified: true, reason: 'valid' };
      tag.name = 'v0.47.0-beta.1';
      await assert.rejects(publishQueuedDraft(), /expected tag name/);
      assert.equal(updates.length, 0);
      tag.name = release.tag_name;
      checks.length = 0;
      await publishQueuedDraft();
      assert.deepEqual(checks, ['verify-blob', 'verify-blob-attestation']);
      assert.equal(updates.length, 1);
      assert.equal(readFileSync(output, 'utf8'), 'latest=false\n');
    });

    for (const [version, moveAt] of [
      ['0.47.0-rc.2', 'draft refresh'],
      ['0.47.0', 'draft refresh'],
      ['0.47.0', 'release listing'],
      ['0.47.0-rc.2', 'annotation lookup'],
      ['0.47.0', 'publication'],
      ['0.47.0-rc.2', 'lost response'],
    ]) {
      it(`stops promotion if v${version} moves during ${moveAt}`, async t => {
        const { current, tag, updates } = draftFixture(t, version);
        if (version === '0.47.0') Object.assign(current, { name: version, prerelease: false });
        const output = queuePublication(t, current);
        const serve = globalThis.fetch;
        let draftReads = 0;
        t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
          const response = await serve(url, init);
          const path = new URL(url).pathname;
          if (
            (moveAt === 'draft refresh' && path.endsWith('/releases/9') && ++draftReads === 2) ||
            (moveAt === 'release listing' && path.endsWith('/releases')) ||
            (moveAt === 'annotation lookup' && path.endsWith(`/git/tags/${otherCommit}`))
          ) {
            tag.object = commit;
          }
          if (init.method === 'PATCH') {
            assert.equal(JSON.parse(String(init.body)).target_commitish, commit);
            current.draft = false;
            tag.object = commit;
            if (moveAt === 'lost response') {
              return Response.json({ message: 'lost response' }, { status: 502 });
            }
          }
          return response;
        });
        const written = moveAt === 'publication' || moveAt === 'lost response';
        await assert.rejects(
          publishQueuedDraft(),
          written
            ? /may already be public.*Distribution updates were not dispatched/
            : /differs from the tag|moved during verification/
        );
        assert.equal(updates.length, written ? 1 : 0);
        assert(!existsSync(output));
      });
    }

    /**
     * @param path Decoded path of the simulated API request.
     * @param version Release version whose annotated tag the fixture serves.
     * @returns A matching verified tag for tests focused on release writes.
     */
    function verifiedTagResponse(path: string, version: string) {
      if (path.endsWith(`/git/ref/tags/v${version}`)) {
        return Response.json({ object: { type: 'tag', sha: pin.object } });
      }
      if (path.endsWith(`/git/tags/${pin.object}`)) {
        return Response.json({
          tag: `v${version}`,
          object: { type: 'commit', sha: pin.commit },
          verification: { verified: true, reason: 'valid' },
        });
      }
    }

    it('confirms an ambiguous publication only by reading back the exact released assets and Latest', async t => {
      t.mock.method(console, 'log', () => {});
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
        const path = decodeURIComponent(new URL(url).pathname);
        const tag = verifiedTagResponse(path, draft.name);
        if (tag) return tag;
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
        const publish = publishDraftRelease(draft, draft.name, pin);
        if (outcome === 'confirmed') assert.equal(await publish, true);
        else await assert.rejects(publish, /lost response/);
        assert.equal(writes, 1);
      }
    });

    it('queues an overlapping maintenance publication until the newer release is visible', async t => {
      t.mock.method(console, 'log', () => {});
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
      let active = drafts[0];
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
        const path = decodeURIComponent(new URL(url).pathname);
        const tag = verifiedTagResponse(path, active.name);
        if (tag) return tag;
        if (path.endsWith('/releases')) {
          events.push('list');
          return Response.json(drafts);
        }
        const draft = drafts.find(item => path.endsWith(`/releases/${item.id}`));
        assert.ok(draft);
        active = draft;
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
          publishDraftRelease(draft, version, pin)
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
        await publishDraftRelease(release, version, pin);
        assert.deepEqual(updates, [
          {
            name: `headlamp-${version}`,
            tag_name: `v${version}`,
            draft: false,
            prerelease: true,
            make_latest: 'false',
            target_commitish: commit,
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
      await assert.rejects(
        publishDraftRelease(release, version, pin),
        /changed during verification/
      );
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
