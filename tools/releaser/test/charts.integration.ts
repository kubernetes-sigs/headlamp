// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test, TestContext } from 'node:test';
import { digest, releaseRow, root, Workspace } from './workspace.js';

const repo = 'kubernetes-sigs/headlamp';
const workflow = 'helm-chart-release';
const chart = 'charts/headlamp/Chart.yaml';
const pkg = 'headlamp-1.2.3.tgz';
const tag = 'headlamp-helm-1.2.3';
/**
 * @param version Matching chart and application version.
 * @returns Chart metadata used in a temporary Git checkout.
 */
const metadata = (version: string) =>
  `name: headlamp\nversion: ${version}\nappVersion: ${version}\n`;
const source = {
  GITHUB_REPOSITORY: repo,
  GITHUB_SHA: 'current',
  CHANGED_CHARTS: 'charts/headlamp',
};

test('image completion packages unpublished charts even when main has advanced', t => {
  const w = new Workspace(t);
  w.write(chart, metadata('1.2.3'));
  w.git('init', '-q', '-b', 'main');
  w.git('add', 'charts');
  w.git('commit', '--no-gpg-sign', '-qm', 'bump');
  w.git('tag', '--no-sign', 'v1.2.3');
  w.git('commit', '--no-gpg-sign', '--allow-empty', '-qm', 'unrelated');
  assert.equal(w.git('diff', '--name-only', 'v1.2.3', '--', 'charts'), '');
  w.tool('gh', `console.log(process.env.PUBLISHED)`);
  w.tool(
    'helm',
    `
    const args = process.argv.slice(2);
    require('node:assert/strict').deepEqual(args.slice(0,2), ['package','charts/headlamp']);
    for (const suffix of ['.tgz','.tgz.prov']) {
      require('node:fs').writeFileSync(args[args.indexOf('--destination')+1] + '/headlamp-1.2.3'+suffix,
        process.env.EMPTY === suffix ? '' : 'new');
    }
  `
  );
  /**
   * @param success Expected result of the package step.
   * @param app Application release row supplied to the readiness check.
   * @param published Whether the chart already has a public release.
   * @param empty Suffix of an output file to truncate.
   * @returns Pending chart outputs or the rejection diagnostic.
   */
  function prepare(success: boolean, app = releaseRow('v1.2.3'), published = false, empty = '') {
    w.write('output', '');
    const result = w.step(
      workflow,
      'Package unpublished charts',
      {
        ...source,
        GITHUB_SHA: w.git('rev-parse', 'HEAD'),
        GITHUB_OUTPUT: w.path('output'),
        PUBLISHED: published ? `${app}\n${releaseRow(tag)}` : app,
        EMPTY: empty,
        CR_KEY: 'test',
        CR_KEYRING: 'fixture',
        CR_PASSPHRASE_FILE: 'passphrase',
      },
      success
    );
    if (!success) assert.equal(w.read('output'), '');
    return success ? w.read('output').trimEnd() : result.stdout;
  }
  const archive = `.cr-release-packages/${pkg}`;
  for (const app of [
    releaseRow('v1.2.2'),
    releaseRow('v1.2.3', true),
    releaseRow('v1.2.3', false, true),
  ]) {
    assert.match(prepare(false, app), /not a published stable app release/);
    assert(!existsSync(w.path(archive)));
  }
  for (const suffix of ['.tgz', '.tgz.prov']) {
    assert.match(prepare(false, undefined, false, suffix), /Empty chart artifact/);
  }
  assert.equal(prepare(true), 'pending=charts/headlamp\nverify=charts/headlamp');
  assert.equal(w.read(archive), 'new');
  unlinkSync(w.path(archive));
  w.git('tag', '--no-sign', tag);
  assert.equal(prepare(true, undefined, true), 'pending=\nverify=charts/headlamp');
  assert(!existsSync(w.path(archive)));
  w.git('commit', '--no-gpg-sign', '--allow-empty', '-qm', 'later');
  assert.equal(prepare(true, undefined, true), 'pending=\nverify=');
  assert.match(prepare(false), /points to another commit/);
  assert(!existsSync(w.path(archive)));
});

/**
 * @param t Context owning the checkout and bare remote.
 * @param failure Optional simulated PR creation error after a successful push.
 * @returns Workspace, command result and branch for verifying recovery guidance.
 */
function chartUpdate(t: TestContext, failure = '') {
  const w = new Workspace(t);
  w.write(chart, metadata('1.2.2'));
  w.tool(
    'make',
    `
    require('node:assert/strict').equal(process.argv[2], 'helm-update-template-version');
    require('node:fs').writeFileSync('charts/headlamp/generated', 'regenerated');
  `
  );
  w.tool(
    'gh',
    `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const args = process.argv.slice(2);
    assert.equal(args[args.indexOf('--base')+1], 'main');
    assert.equal(args[args.indexOf('--head')+1], 'hl-ci-update_chart_headlamp_v1.2.3');
    if (args[1] === 'list') {
      if (fs.existsSync('existing-pr')) console.log('42');
    } else {
      assert.equal(args[1], 'create');
      if (process.env.PR_ERROR === 'silent') process.exit(2);
      if (process.env.PR_ERROR) {console.error(process.env.PR_ERROR); process.exit(1);}
      fs.writeFileSync('pr-created', args[args.indexOf('--title')+1], {flag:'wx'});
    }
  `
  );
  w.git('init', '-q', '-b', 'main');
  w.git('init', '--bare', '-q', 'origin.git');
  w.git('remote', 'add', 'origin', w.path('origin.git'));
  w.git('add', 'charts');
  w.git('commit', '--no-gpg-sign', '-qm', 'initial');
  /**
   * @param success Whether the PR operation should exit normally.
   * @returns Workflow diagnostics and status.
   */
  const run = (success: boolean) =>
    w.step(
      'pr-to-update-chart',
      'Update Headlamp version in charts',
      {
        ...source,
        LATEST_HEADLAMP_TAG: 'v1.2.3',
        PR_ERROR: failure,
        GITHUB_STEP_SUMMARY: w.path('summary'),
      },
      success
    );
  w.write('existing-pr', '');
  run(true);
  assert(!existsSync(w.path('pr-created')));
  unlinkSync(w.path('existing-pr'));
  const result = run(!failure || failure.includes('not permitted'));
  if (failure) assert(!existsSync(w.path('pr-created')));
  else {
    assert.match(w.read('pr-created'), /v1\.2\.3/);
    run(true);
  }
  const branch = 'hl-ci-update_chart_headlamp_v1.2.3';
  assert.equal(
    w.git('--git-dir=origin.git', 'show', `${branch}:${chart}`),
    metadata('1.2.3').trimEnd()
  );
  assert.equal(
    w.git('--git-dir=origin.git', 'show', `${branch}:charts/headlamp/generated`),
    'regenerated'
  );
  return { w, result, branch };
}

test('chart update pushes both versions and opens just one PR', t => {
  chartUpdate(t);
});

test('Actions PR policy denial preserves a reviewable chart branch and reports its compare URL', t => {
  const { w, result, branch } = chartUpdate(
    t,
    'GraphQL: GitHub Actions is not permitted to create or approve pull requests'
  );
  const compare = `https://github.com/${repo}/compare/main...${branch}`;
  assert(w.read('summary').includes(compare));
  assert(
    result.stdout.split('\n').some(line => line.startsWith('::warning::') && line.includes(compare))
  );
});

for (const error of ['GraphQL: Resource not accessible by integration', 'silent']) {
  test(`chart PR failures are fatal: ${error}`, t => {
    const { w, result } = chartUpdate(t, error);
    assert(result.stdout.includes(error === 'silent' ? 'exit code 2' : error));
    assert(!existsSync(w.path('summary')));
  });
}

test('chart retries verify the existing tag rather than signing and pushing twice', t => {
  const w = new Workspace(t);
  w.write(chart, 'name: headlamp\nversion: 1.2.4\nappVersion: 1.2.3\n');
  w.tool(
    'git',
    `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const args = process.argv.slice(2);
    if (args[0] === 'rev-parse') {
      assert.equal(args.at(-1), 'refs/tags/v1.2.3^{commit}');
      console.log('source');
    } else if (args[1] === '--list') {
      if (fs.existsSync('pushed')) console.log('headlamp-helm-1.2.4');
    } else if (args[0] === '-c') {
      assert(args.includes('user.signingkey=ABC123'));
      assert.deepEqual(args.slice(-5,-2), ['tag','-s','headlamp-helm-1.2.4']);
      fs.writeFileSync('signed','yes',{flag:'wx'});
    } else if (args[1] === '-v') {
      assert(fs.existsSync('signed'));
      fs.appendFileSync('verified','yes ');
    } else {
      assert.deepEqual(args, ['push','origin','refs/tags/headlamp-helm-1.2.4']);
      assert(fs.existsSync('verified'));
      fs.writeFileSync('pushed','yes',{flag:'wx'});
    }
  `
  );
  w.tool(
    'gpg',
    `
    if (process.argv.includes('--list-secret-keys') && process.env.GPG_SIGNING_KEY_NAME === 'fixture') {
      console.log('fpr:::::::::ABC123:');
    }
  `
  );
  w.tool(
    'cosign',
    `
    const assert = require('node:assert/strict');
    assert.deepEqual(process.argv.slice(2,4), ['verify','ghcr.io/headlamp-k8s/headlamp:v1.2.3']);
    assert.equal(process.argv[process.argv.indexOf('--certificate-github-workflow-sha')+1], 'source');
  `
  );
  const env = {
    ...source,
    PENDING: 'charts/headlamp',
    GITHUB_OUTPUT: w.path('output'),
    CR_KEYRING: 'fixture',
    GNUPGHOME: w.path('existing-home'),
    GPG_SIGNING_KEY_NAME: 'fixture',
  };
  const sign = 'Create signed chart tags';
  const failure = w.step(workflow, sign, { ...env, GPG_SIGNING_KEY_NAME: 'missing' }, false);
  assert.match(failure.stdout, /Failed to resolve GPG signing key/);
  assert(!existsSync(w.path('pushed')));
  unlinkSync(w.path('output'));
  for (const name of ['Verify chart image revisions', sign, sign]) w.step(workflow, name, env);
  assert.equal(w.read('verified'), 'yes yes ');
  assert.equal(w.read('output'), 'created_tags=headlamp-helm-1.2.4\ncreated_tags=\n');
});

test('Pages and OCI retries use original release bytes and refuse to replace a conflicting digest', t => {
  const w = new Workspace(t);
  w.write(chart, metadata('1.2.3'));
  w.tool(
    'gh',
    `
    const args = process.argv.slice(2);
    if (args[0] === 'api') {
      if (args.some(arg => arg.includes('/commits/'))) {
        console.log(process.env.GITHUB_SHA);
        process.exit(0);
      }
      const entries = process.env.INDEX ? [{version:'1.2.3',digest:process.env.INDEX}] : [];
      console.log(JSON.stringify({entries:{headlamp:entries}}));
    } else {
      const assert = require('node:assert/strict');
      assert.deepEqual(args.slice(0,3), ['release','download','${tag}']);
      for (const name of ['${pkg}', '${pkg}.prov']) {
        assert(args.includes(name));
        require('node:fs').writeFileSync(args.at(-1)+'/'+name, 'released:'+name);
      }
    }
  `
  );
  w.tool(
    'docker',
    `
    const {OCI,PROV} = process.env;
    if (OCI === 'missing' || OCI === 'error') {
      console.error(OCI === 'missing' ? 'manifest unknown' : 'unauthorized'); process.exit(1);
    }
    console.log(JSON.stringify({layers:[
      {mediaType:'application/vnd.cncf.helm.chart.content.v1.tar+gzip',digest:'sha256:'+OCI},
      {mediaType:'application/vnd.cncf.helm.chart.provenance.v1.prov',digest:'sha256:'+PROV}
    ]}));
  `
  );
  for (const name of ['helm', 'cr'])
    w.tool(
      name,
      `
    for (const file of ['${pkg}', '${pkg}.prov']) {
      require('node:assert/strict').equal(require('node:fs').readFileSync('.cr-delivery/'+file,'utf8'), 'released:'+file);
    }
    console.log(process.argv[2]);
  `
    );
  const sha = digest(`released:${pkg}`);
  for (const [index, oci, expected] of [
    ['', 'missing', ['verify', 'index', 'push']],
    [sha, 'missing', ['verify', 'push']],
    ['', sha, ['verify', 'index']],
    [sha, sha, ['verify']],
    [sha, 'error', null],
    [sha, 'different', null],
    ['different', sha, null],
  ] as const) {
    const { stdout } = w.step(
      workflow,
      'Deliver released charts to Pages and GHCR',
      {
        ...source,
        VERIFIED_CHART_DIGESTS: JSON.stringify({ [pkg]: sha }),
        INDEX: index,
        OCI: oci,
        PROV: digest(`released:${pkg}.prov`),
        CR_KEYRING: 'fixture',
      },
      expected !== null
    );
    const events = stdout.trim().split('\n');
    if (expected) assert.deepEqual(events, expected);
    else assert(!events.includes('push'));
  }
});

/**
 * @param t Context owning the downloaded package fixture.
 * @returns Workspace and a runner for checking identity, digest and lookup failures.
 */
function verifier(t: TestContext) {
  const w = new Workspace(t);
  w.write(chart, metadata('1.2.3'));
  w.tool(
    'gh',
    `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    if (args[0] === 'api') {
      if (process.env.FAIL_API) { console.error('API request failed'); process.exit(1); }
      if (args.includes('--paginate')) {
        console.log('${releaseRow('v1.2.3')}');
        console.log('${releaseRow(tag)}');
        process.exit(0);
      }
      if (args.some(arg => arg.includes('/contents/index.yaml'))) {
        console.log('{"entries":{}}');
        process.exit(0);
      }
      console.log(process.env.COMMIT || 'current');
    } else {
      for (const [index, arg] of args.entries()) {
        if (arg !== '--pattern') continue;
        const name = args[index+1];
        fs.appendFileSync('downloads',name+'\\n');
        if (name === process.env.MISSING) { console.error('Asset unavailable: '+name); process.exit(1); }
        const field = name.endsWith('.jsonl') ? 'PROVENANCE' : name.endsWith('.json') ? 'SIGNATURE' : 'PACKAGE';
        fs.writeFileSync(args[args.indexOf('--dir')+1]+'/'+name, process.env[field] || 'published-chart');
      }
    }
  `
  );
  w.tool(
    'cosign',
    `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const args = process.argv.slice(2);
    const option = name => args[args.indexOf(name)+1];
    assert.equal(option('--certificate-identity'), process.env.IDENTITY ||
      'https://github.com/kubernetes-sigs/headlamp/.github/workflows/helm-chart-release.yml@refs/heads/main');
    assert.equal(option('--certificate-oidc-issuer'), 'https://token.actions.githubusercontent.com');
    assert.deepEqual(fs.readFileSync(args[1]),fs.readFileSync(option('--bundle')));
    if (args[0] === 'verify-blob-attestation') assert.equal(option('--type'),'https://slsa.dev/provenance/v1');
    else assert.equal(args[0],'verify-blob');
    fs.appendFileSync('verified',args[0]+'\\n');
  `
  );
  /**
   * @param env Override individual attachment, commit or identity values.
   * @param success Expected verification outcome.
   * @returns Combined verification diagnostics.
   */
  function verify(env: NodeJS.ProcessEnv = {}, success = true) {
    const result = w.step(
      workflow,
      'Verify published chart signatures and provenance',
      { ...source, GITHUB_ENV: w.path('env'), ...env },
      success
    );
    return result.stdout + result.stderr;
  }
  return { w, verify };
}

test('published charts are downloaded and both workflow identities verified', t => {
  const { w, verify } = verifier(t);
  verify();
  assert.equal(w.read('verified'), 'verify-blob\nverify-blob-attestation\n');
  assert.equal(w.read('downloads'), `${pkg}\n${pkg}.sigstore.json\n${pkg}.intoto.jsonl\n`);
});

test('missing chart signatures or attestations fail verification', t => {
  const { verify } = verifier(t);
  for (const suffix of ['.sigstore.json', '.intoto.jsonl']) {
    assert.match(verify({ MISSING: pkg + suffix }, false), /Asset unavailable/);
  }
});

test('modified chart, signature, provenance or unexpected identity fails verification', t => {
  const { verify } = verifier(t);
  for (const key of ['PACKAGE', 'SIGNATURE', 'PROVENANCE', 'IDENTITY'])
    verify({ [key]: 'changed' }, false);
});

test('a failed chart tag lookup stops before download', t => {
  const { w, verify } = verifier(t);
  assert.match(verify({ FAIL_API: 'yes' }, false), /API request failed/);
  assert(!existsSync(w.path('downloads')));
});

test('a tag moved after chart selection cannot authorize either delivery destination', t => {
  const { w, verify } = verifier(t);
  w.git('init', '-q', '-b', 'main');
  w.git('add', 'charts');
  w.git('commit', '--no-gpg-sign', '-qm', 'published chart');
  w.git('tag', '--no-sign', tag);
  const env = {
    ...source,
    GITHUB_SHA: w.git('rev-parse', 'HEAD'),
    GITHUB_OUTPUT: w.path('selection'),
  };
  w.step(workflow, 'Package unpublished charts', env);
  assert.equal(w.read('selection'), 'pending=\nverify=charts/headlamp\n');
  w.git('commit', '--no-gpg-sign', '--allow-empty', '-qm', 'later release');
  w.git('tag', '--no-sign', '-f', tag);
  const moved = { ...env, COMMIT: w.git('rev-parse', tag) };
  assert.match(verify(moved, false), /moved before verification/);
  assert(!existsSync(w.path('downloads')) && !existsSync(w.path('verified')));
  assert(!existsSync(w.path('env')));
  for (const tool of ['helm', 'cr', 'docker']) {
    w.tool(tool, `require('node:fs').appendFileSync('actions',process.argv[2]+'\\n')`);
  }
  w.step(workflow, 'Deliver released charts to Pages and GHCR', moved, false);
  assert(!existsSync(w.path('actions')));
  assert(!existsSync(w.path('downloads')));
});

test('delivery rejects changed tags and bytes between verification and distribution', t => {
  const { w, verify } = verifier(t);
  verify();
  const verified = Object.fromEntries(
    w
      .read('env')
      .trim()
      .split('\n')
      .map(line => line.split('=', 2))
  );
  w.tool('docker', `console.error('manifest unknown'); process.exit(1)`);
  for (const tool of ['helm', 'cr']) {
    w.tool(tool, `require('node:fs').appendFileSync('actions',process.argv[2]+'\\n')`);
  }
  /**
   * @param extra Tag or asset changes since verification.
   * @param success Whether both destinations may receive the archive.
   * @returns The actual delivery step's diagnostics and status.
   */
  const deliver = (extra: NodeJS.ProcessEnv, success: boolean) =>
    w.step(
      workflow,
      'Deliver released charts to Pages and GHCR',
      { ...source, CR_KEYRING: 'fixture', ...verified, ...extra },
      success
    );
  assert.match(deliver({ COMMIT: 'moved' }, false).stdout, /moved before delivery/);
  assert.match(
    deliver({ PACKAGE: 'other signed archive' }, false).stdout,
    /changed after verification/
  );
  assert(!existsSync(w.path('actions')));
  deliver({}, true);
  assert.equal(w.read('actions'), 'verify\nindex\npush\n');
});

test('the release checklist requires independent chart verification', t => {
  const w = new Workspace(t);
  const script = join(root, '.github/scripts/generate-release-issue-body.js');
  const { stdout } = w.run(process.execPath, [script, 'issue', '1.2.3', 'v1.2.2', 'tester']);
  assert(stdout.includes('Chart: Verify published signatures and provenance'));
  assert(stdout.includes('fresh directory'));
});
