// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { test } from 'node:test';
import { Workspace } from './workspace.js';

const workflow = 'helm-chart-release';
const repo = 'kubernetes-sigs/headlamp';
const cleanup = 'Clean up orphaned chart tags on failure';
const tag = 'headlamp-helm-1.2.3';
const pkg = 'headlamp-1.2.3.tgz';
const sign = 'Sign chart packages with cosign (keyless)';
const verify = 'Verify published chart signatures and provenance';
const upload = 'Publish verified chart releases';

/** @param w Temporary checkout that will push only to a local bare repository. */
function initRemote(w: Workspace) {
  w.git('init', '-q', '-b', 'main');
  w.git('init', '-q', '--bare', 'origin.git');
  w.git('remote', 'add', 'origin', w.path('origin.git'));
}

test('cleanup keeps tags attached to drafts and refuses to delete a moved tag', t => {
  const w = new Workspace(t);
  initRemote(w);
  w.tool('gh', `console.log('${tag}')`);
  const orphan = 'headlamp-helm-1.2.4';
  const moved = 'headlamp-helm-1.2.5';
  const tags = [tag, orphan, moved];
  w.git('commit', '--allow-empty', '--no-gpg-sign', '-qm', 'chart');
  for (const name of tags) w.git('tag', '--no-sign', name);
  w.git('push', '-q', 'origin', ...tags);
  w.git('commit', '--allow-empty', '--no-gpg-sign', '-qm', 'another release');
  w.git('push', '-q', 'origin', `HEAD:refs/tags/${moved}`, '--force');
  w.step(workflow, cleanup, { GITHUB_REPOSITORY: repo, CREATED_CHART_TAGS: tags.join(' ') }, false);
  const refs = w.git('ls-remote', 'origin');
  assert(!refs.includes(orphan));
  assert(refs.includes(tag) && refs.includes(moved));
});

/** @param w Workspace where GitHub CLI reads and downloads share the HTTP fixture's files. */
function github(w: Workspace) {
  w.tool(
    'gh',
    `
    const args = process.argv.slice(2);
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const draft = () => JSON.parse(fs.readFileSync('chart-draft.json'));
    if (args[0] === 'api' && args.includes('--paginate')) {
      if (args.at(-1) === '.[].tag_name') console.log(draft().tag_name);
      else console.log(JSON.stringify({tag_name:'v1.2.3',draft:false,prerelease:false,published_at:'today'}));
    } else if (args[0] === 'api') {
      const tag = args[args.indexOf('--jq')-1].split('/').pop();
      console.log(process.env.MOVED || require('node:child_process').execFileSync(
        'git', ['rev-parse', tag+'^{commit}'], {encoding:'utf8'}).trim());
    } else if (args[1] === 'view') {
      for (const asset of draft().assets) console.log(asset.name);
    } else if (args[1] === 'download') {
      const dir = args[args.indexOf('--dir')+1];
      for (const [i, arg] of args.entries()) {
        if (arg === '--pattern') fs.copyFileSync('remote/'+args[i+1], dir+'/'+args[i+1]);
      }
    } else {
      assert.equal(args[1], 'upload');
      assert.equal(args.length, 4);
      assert(args[3].endsWith('.sigstore.json'));
      fs.copyFileSync(args[3], 'remote/'+require('node:path').basename(args[3]));
    }
  `
  );
}

/**
 * Replace GitHub OIDC with a temporary key. Cosign still signs and verifies the actual package.
 * @param w Isolated key and signing configuration directory.
 * @param env Local signing environment for the ephemeral test key.
 * @returns Original executable path for creating the attestation directly.
 */
function localCosign(w: Workspace, env: NodeJS.ProcessEnv): string {
  const executable = w.run('which', ['cosign']).stdout.trim();
  w.run(executable, ['generate-key-pair'], env);
  w.run(executable, ['signing-config', 'create', '--out', 'local.json'], env);
  w.tool(
    'cosign',
    `
    const args = process.argv.slice(2);
    if (args[0] === 'sign-blob') {
      args.push('--key', 'cosign.key', '--signing-config', 'local.json');
    } else {
      require('node:assert/strict')(args.includes('--certificate-identity'));
      args.splice(args.indexOf('--certificate-identity'));
      args.push('--key', 'cosign.pub', '--rekor-threshold=0');
    }
    require('node:child_process').execFileSync(${JSON.stringify(
      executable
    )}, args, {stdio:'inherit'});
  `
  );
  return executable;
}

/**
 * @param w Workspace hosting the simulated Actions runner.
 * @param path Environment or output file containing single-line assignments.
 * @returns Values to pass into subsequent steps.
 */
function outputs(w: Workspace, path: string) {
  return Object.fromEntries(
    w
      .read(path)
      .trimEnd()
      .split('\n')
      .map(line => {
        const separator = line.indexOf('=');
        assert(separator > 0);
        return [line.slice(0, separator), line.slice(separator + 1)];
      })
  );
}

/** Mutable snapshot persisted by the local HTTP release service between attempts. */
export interface Draft {
  /** Stable release ID, retained even if a transfer fails. */
  id: number;
  /** False only after the complete asset set is published. */
  draft: boolean;
  /** Monotonic asset ID allocator, including deleted uploads. */
  sequence: number;
  /** Files currently attached to this release. */
  assets: {
    /** Download filename, including the version. */
    name: string;
    /** Immutable ID of this upload. */
    id: number;
    /** Digest calculated by the server from the bytes it received. */
    digest: string;
  }[];
}

test('an interrupted Helm release stays private until all four signed files verify over HTTP', t => {
  const w = new Workspace(t);
  initRemote(w);
  w.write(
    'charts/headlamp/Chart.yaml',
    'apiVersion: v2\nname: headlamp\nversion: 1.2.3\nappVersion: 1.2.3\n'
  );
  mkdirSync(w.path('gpg'), { mode: 0o700 });
  mkdirSync(w.path('remote'));
  const env: NodeJS.ProcessEnv = {
    GNUPGHOME: w.path('gpg'),
    RUNNER_TEMP: w.dir,
    GITHUB_REPOSITORY: repo,
    GITHUB_ENV: w.path('env'),
    GITHUB_OUTPUT: w.path('output'),
    GPG_SIGNING_KEY_NAME: 'Chart Fixture',
    GPG_PASSPHRASE: 'test-only',
    CR_KEY: 'Chart Fixture',
    COSIGN_PASSWORD: '',
    GITHUB_TOKEN: 'fixture',
    GH_TOKEN: 'fixture',
  };
  /**
   * @param name Chart workflow step title.
   * @param extra Per-attempt overrides, including the loopback transport.
   * @param success Whether the transfer or verification should succeed.
   * @returns Combined diagnostics from the step.
   */
  const run = (name: string, extra: NodeJS.ProcessEnv = {}, success = true) => {
    const result = w.step(workflow, name, { ...env, ...extra }, success);
    return result.stdout + result.stderr;
  };
  const gpg = ['--batch', '--pinentry-mode', 'loopback', '--passphrase', 'test-only'];
  w.run(
    'gpg',
    [...gpg, '--quick-generate-key', 'Chart Fixture <fixture@example.org>', 'rsa2048', 'sign', '0'],
    env
  );
  w.run('gpg', [...gpg, '--output', 'fixture.gpg', '--export-secret-keys'], env);
  run('Configure chart signing', {
    GPG_KEYRING_BASE64: readFileSync(w.path('fixture.gpg')).toString('base64'),
  });
  const config = outputs(w, 'env');
  Object.assign(env, config);
  w.git('add', 'charts');
  w.git('commit', '--no-gpg-sign', '-qm', 'chart');
  env.GITHUB_SHA = w.git('rev-parse', 'HEAD');
  github(w);
  const cosign = localCosign(w, env);
  run('Package unpublished charts');
  const packages = outputs(w, 'output');
  env.PENDING = packages.pending;
  env.CHANGED_CHARTS = packages.verify;
  run('Create signed chart tags');
  w.run('git', ['tag', '-v', tag], env);
  assert(w.git('ls-remote', 'origin').includes(tag));
  run(sign);
  w.write('predicate.json', '{}');
  w.run(
    cosign,
    [
      'attest-blob',
      '--yes',
      '--key',
      'cosign.key',
      '--signing-config',
      'local.json',
      '--bundle',
      'attestation.json',
      '--type',
      'https://slsa.dev/provenance/v1',
      '--predicate',
      'predicate.json',
      `.cr-release-attest/${pkg}`,
    ],
    env
  );
  env.BUNDLE_PATH = 'attestation.json';
  const fixture = new URL('./fixtures/chart-api.js', import.meta.url);
  const transport = { NODE_OPTIONS: `--import=${fixture.href}` };
  /** @returns A fresh release snapshot after the last HTTP request. */
  const state = (): Draft => JSON.parse(w.read('chart-draft.json'));
  assert.match(
    run(upload, { ...transport, INTERRUPT: `${pkg}.prov` }, false),
    /Transfer interrupted/
  );
  const draft = state();
  assert(draft.draft);
  assert.deepEqual(
    draft.assets.map(asset => asset.name),
    [pkg]
  );
  run(cleanup, { CREATED_CHART_TAGS: tag });
  assert(w.git('ls-remote', 'origin').includes(tag));
  run('Create signed chart tags');
  assert.match(
    run(upload, { ...transport, CORRUPT: `${pkg}.prov` }, false),
    /Incomplete or changed chart draft/
  );
  assert(state().draft);
  assert.match(run(upload, { ...transport, MOVED: 'moved' }, false), /moved before publication/);
  assert(state().draft);
  run(upload, transport);
  const published = state();
  assert.equal(published.draft, false);
  assert.equal(published.id, draft.id);
  assert.deepEqual(published.assets[0], draft.assets[0]);
  assert.equal(published.assets.length, 4);
  w.run('helm', ['verify', `remote/${pkg}`, '--keyring', config.CR_KEYRING], env);
  run(verify);
  assert.match(run(upload, transport, false), /Refusing to modify/);

  for (const dir of ['.cr-release-packages', '.cr-release-attest'])
    rmSync(w.path(dir), { recursive: true });
  env.PENDING = '';
  run(sign);
  run(upload, transport);
  assert.deepEqual(state(), published);
  // A historical public chart may lack a Cosign bundle. Only that file should be uploaded.
  const signature = `${pkg}.sigstore.json`;
  unlinkSync(w.path('remote', signature));
  published.assets = published.assets.filter(asset => asset.name !== signature);
  w.write('chart-draft.json', JSON.stringify(published));
  run(sign);
  run(upload, transport);
  run(verify);
  w.write(`remote/${pkg}`, 'changed');
  run(verify, {}, false);
});
