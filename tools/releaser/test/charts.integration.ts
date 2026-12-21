// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test, TestContext } from 'node:test';
import { releaseRow, root, Workspace } from './workspace.js';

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

test('the release checklist requires independent chart verification', t => {
  const w = new Workspace(t);
  const script = join(root, '.github/scripts/generate-release-issue-body.js');
  const { stdout } = w.run(process.execPath, [script, 'issue', '1.2.3', 'v1.2.2', 'tester']);
  assert(stdout.includes('Chart: Verify published signatures and provenance'));
  assert(stdout.includes('fresh directory'));
});
