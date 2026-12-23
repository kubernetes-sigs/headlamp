// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { type Asset, installAssetTools } from './fixtures/asset-tools.js';
import { Workspace, digest, root } from './workspace.js';

const workflow = 'push-release-assets';
const upstream = 'kubernetes-sigs/headlamp';
const fork = 'example-org/headlamp';
const provenance = 'headlamp-1.2.3.intoto.jsonl';
const signature = 'checksums.txt.sigstore.json';
const listing = `repos/${upstream}/releases/123/assets`;
const builds = [
  { platform: 'mac', name: 'Headlamp-1.2.3-mac-arm64.dmg' },
  { platform: 'win', name: 'Headlamp-1.2.3-win-x64.exe' },
  { platform: 'linux', name: 'Headlamp-1.2.3-linux-x64.tar.gz' },
];

/**
 * @param platform Desktop workflow suffix identifying the producer.
 * @returns A successful dispatch at the fixture's release commit.
 */
function buildRun(platform: string) {
  return {
    conclusion: 'success',
    event: 'workflow_dispatch',
    path: `.github/workflows/app-artifacts-${platform}.yml`,
    head_branch: 'hl-rc-1.2.3',
    head_sha: 'source-a',
  };
}

/** @param w Workspace in which only the tested release branch resolves on origin. */
function releaseBranch(w: Workspace) {
  w.tool(
    'git',
    String.raw`
    if (process.argv[2] !== 'ls-remote') throw new Error('Unexpected git command');
    if (process.argv.includes('refs/heads/hl-rc-1.2.3')) {
      console.log('source-a\trefs/heads/hl-rc-1.2.3');
    }
  `
  );
}

/**
 * @param contents Payload whose digest is recorded as an attestation subject.
 * @param options Trust decision, source commit and repository claimed by the fixture.
 * @returns A newline-delimited provenance record for merging across batches.
 */
function bundle(
  contents: string,
  { trusted = true, source = 'source-a', repository = upstream } = {}
) {
  const statement = {
    subject: [{ digest: { sha256: digest(contents) } }],
    predicate: {
      buildDefinition: {
        resolvedDependencies: [
          {
            uri: `git+https://github.com/${repository}@refs/heads/main`,
            digest: { gitCommit: source },
          },
        ],
      },
    },
  };
  const payload = Buffer.from(JSON.stringify(statement)).toString('base64');
  return JSON.stringify({ trusted, dsseEnvelope: { payload } }) + '\n';
}

/** Shared draft state for the runner, upload CLI and asset verification subprocesses. */
class Draft extends Workspace {
  /** Attachments visible at the beginning of a run. */
  assets: Asset[] = [];
  /** Release inputs and the file used to share outputs between steps. */
  readonly env = {
    GITHUB_REPOSITORY: upstream,
    GITHUB_ENV: this.path('env'),
    RELEASE_NAME: '1.2.3',
    FORCE: 'false',
  };

  /** @param t Context owning the draft and its initial signed metadata. */
  constructor(t: TestContext) {
    super(t);
    installAssetTools(this);
    this.addAsset('checksums.txt', '');
    this.addAsset(provenance, '');
    this.addAsset(signature, 'signature');
    this.write('flattened-artifacts/new.exe', 'new');
    this.write('provenance/new.intoto.jsonl', bundle('new'));
  }

  /**
   * @param name Release attachment basename.
   * @param contents Bytes served for this asset ID, encoded as UTF-8.
   */
  addAsset(name: string, contents: string) {
    const id = this.assets.length + 1;
    this.assets.push({ id, name });
    this.write(`remote/${id}`, contents);
  }

  /**
   * Add a previously uploaded Mac installer with independent integrity controls.
   * @param options Manifest presence, statement trust, served bytes and source commit.
   */
  retainedAsset({
    manifest = true,
    trusted = true,
    contents = 'retained',
    source = 'source-a',
  } = {}) {
    this.addAsset('retained.dmg', contents);
    if (manifest) this.write('remote/1', `${digest('retained')}  retained.dmg\n`);
    this.write('remote/2', bundle('retained', { trusted, source }));
  }

  /**
   * @param failure Step expected to reject the draft, if any.
   * @param version Version whose release and metadata should be checked.
   * @returns Combined output of the last executed step.
   */
  checks(failure?: 'collect' | 'verify', version = '1.2.3') {
    this.write('assets.json', JSON.stringify(this.assets));
    const env = { ...this.env, RELEASE_NAME: version, EXPECTED_SOURCE_SHA: 'source-a' };
    let result = this.step(workflow, 'Collect build provenance', env, failure !== 'collect');
    if (failure !== 'collect') {
      result = this.step(workflow, 'Verify build provenance', env, failure !== 'verify');
    }
    return result.stdout + result.stderr;
  }
}

const uploadSteps = [
  'Validate source build runs',
  'Download artifacts from workflow runs',
  'Prepare artifacts for upload',
  'Collect build provenance',
  'Verify build provenance',
  'Upload assets to release',
  'Download checksums.txt',
  'Sign checksums.txt with cosign (keyless)',
  'Upload signature and provenance to release',
  'Verify signature and provenance were attached',
];

/**
 * Run the actual upload and verification CLIs and check all retained bytes after every batch.
 * @param t Context for temporary artifacts.
 * @param repository Repository expected in requests and signing identities.
 * @param batches Comma-separated build run IDs for each upload.
 * @param interrupted Simulate a second transfer that stopped before manifest replacement.
 * @param replaceMac Start with an older Mac asset and a CRLF checksum entry.
 */
function signedDraft(
  t: TestContext,
  repository: string,
  batches = ['1,2,3'],
  interrupted = false,
  replaceMac = false
) {
  const w = new Draft(t);
  const uploader = join(root, 'app/scripts/push-release-assets');
  assert.ok(
    existsSync(join(uploader, 'node_modules/octokit')),
    'Install uploader dependencies first'
  );
  mkdirSync(w.path('app/scripts'), { recursive: true });
  symlinkSync(uploader, w.path('app/scripts/push-release-assets'), 'dir');
  rmSync(w.path('flattened-artifacts/new.exe'));
  rmSync(w.path('provenance/new.intoto.jsonl'));
  if (repository === fork) w.assets = [];
  if (replaceMac) {
    // Replace a previous Mac download recorded by a Windows-generated manifest.
    const { name } = builds[0];
    w.addAsset(name, 'previous');
    w.write('remote/1', `${digest('previous')}  ${name}\r\n`);
  }
  w.write('assets.json', JSON.stringify(w.assets));
  releaseBranch(w);
  for (const [index, { platform, name }] of builds.entries()) {
    const id = index + 1;
    const folder = `run-${id}/bundle`;
    w.write(`${id}.json`, JSON.stringify(buildRun(platform)));
    w.write(`${folder}/${name}`, platform);
    w.write(`${folder}/${name}.blockmap`, 'not a release asset');
    w.write(`${folder}/${platform}.intoto.jsonl`, bundle(platform, { repository }));
  }

  const preload = new URL('./fixtures/release-api.js', import.meta.url);
  const baseEnv = {
    ...w.env,
    GITHUB_REPOSITORY: repository,
    EXPECTED_REPOSITORY: repository,
    GITHUB_ACTIONS: 'true',
    GITHUB_TOKEN: 'test',
    NODE_OPTIONS: `--import=${preload.href}`,
  };
  if (repository === upstream) {
    w.write('successful-jobs', 'verify-notarization (x86)\n');
    const result = w.step(workflow, uploadSteps[0], { ...baseEnv, RUN_IDS: batches[0] }, false);
    assert.match(result.stdout + result.stderr, /notarization/);
    assert.ok(!existsSync(w.env.GITHUB_ENV));
    w.write('successful-jobs', 'verify-notarization (x86)\nverify-notarization (arm64)\n');
  }

  const uploaded = new Map<string, string>();
  for (const [index, ids] of batches.entries()) {
    const batch = ids.split(',').map(id => builds[Number(id) - 1]);
    if (index) {
      // A new runner sees the previous draft, but none of its local build files.
      for (const folder of ['artifacts', 'flattened-artifacts', 'provenance', 'temp-checksums']) {
        renameSync(w.path(folder), w.path(`previous-${index}-${folder}`));
      }
      rmSync(w.env.GITHUB_ENV);
      if (interrupted) {
        // The old uploader died after transferring both payloads but before updating checksums.
        const previous: Asset[] = JSON.parse(w.read('assets.json'));
        const assets = previous.filter(asset => asset.name !== signature);
        for (const { name, platform } of batch) {
          const id = Math.max(...assets.map(asset => asset.id)) + 1;
          w.write(`remote/${id}`, platform);
          assets.push({ id, name, state: 'uploaded' });
        }
        w.write('assets.json', JSON.stringify(assets));
      }
    }
    const env: NodeJS.ProcessEnv = { ...baseEnv, RUN_IDS: ids };
    for (const step of uploadSteps) {
      const result = w.step(workflow, step, env);
      for (const line of w.read('env').trimEnd().split('\n')) {
        const separator = line.indexOf('=');
        env[line.slice(0, separator)] = line.slice(separator + 1);
      }
      if (step === 'Upload assets to release') {
        assert.match(
          result.stdout + result.stderr,
          /Confirmed upload of checksums\.txt by SHA-256/
        );
        w.write('delay-manifest', '');
      }
    }
    for (const { name, platform } of batch) uploaded.set(name, platform);
    const assets: Asset[] = JSON.parse(w.read('assets.json'));
    const attached = Object.fromEntries(
      assets.map(({ name, id }) => [name, w.read(`remote/${id}`)])
    );
    assert.deepEqual(
      Object.keys(attached).sort(),
      [...uploaded.keys(), 'checksums.txt', signature, provenance].sort()
    );
    const expected = [...uploaded].map(([name, contents]) => `${digest(contents)}  ${name}`);
    assert.deepEqual(attached['checksums.txt'].trimEnd().split('\n').sort(), expected.sort());
    assert.equal(attached[signature], digest(attached['checksums.txt']));
    assert.equal(attached[provenance].trimEnd().split('\n').length, uploaded.size);
  }

  const changes = w.read('changes').trimEnd().split('\n');
  /**
   * @param name Asset basename.
   * @returns Number of writes across all batches, including retries.
   */
  const uploads = (name: string) => changes.filter(change => change === `upload ${name}`).length;
  assert.equal(uploads('checksums.txt'), batches.length);
  if (w.assets.length) assert.equal(changes[0], `delete ${signature}`);
  if (replaceMac) assert(changes.includes(`delete ${builds[0].name}`));
  for (const { name, platform } of builds) {
    assert.equal(uploads(name), 1);
    if (platform === 'win') assert.ok(!changes.includes(`delete ${name}`));
    else if (interrupted) assert.ok(changes.includes(`delete ${name}`));
  }
  assert.deepEqual(changes.slice(-2), [`upload ${provenance}`, `upload ${signature}`]);
}

test('builds to signed draft round trip', t => signedDraft(t, upstream));

test('a CRLF replacement signs exactly one new checksum for the replaced download', t =>
  signedDraft(t, upstream, ['1,2,3'], false, true));

test('fork uploads Windows first and preserves it when Mac and Linux finish', t => {
  signedDraft(t, fork, ['2', '1,3']);
});

test('retry after the second batch transferred files without updating checksums', t => {
  signedDraft(t, fork, ['2', '1,3'], true);
});

test('ambiguous manifest is not signed', t => {
  const w = new Draft(t);
  w.addAsset('checksums.txt', 'another manifest');
  w.write('assets.json', JSON.stringify(w.assets));
  const env = { ...w.env, RELEASE_ID: '123' };
  const result = w.step(workflow, 'Download checksums.txt', env, false);
  assert.match(result.stdout, /Expected one uploaded checksum manifest/);
  assert.ok(!existsSync(w.path('temp-checksums/checksums.txt')));
});

test('annotated tag takes precedence over a moved or deleted branch', t => {
  const w = new Draft(t);
  const branch = 'hl-rc-0.47.0-rc.1';
  w.git('init', '-q', '-b', branch);
  w.git('remote', 'add', 'origin', '.');
  w.git('commit', '-q', '--allow-empty', '-m', 'tested');
  const tested = w.git('rev-parse', 'HEAD');

  /**
   * @param sha Source commit reported by the build run.
   * @param options Repair mode, expected outcome and selected run IDs.
   */
  function validate(sha: string, { force = false, success = true, runs = '27' } = {}) {
    rmSync(w.env.GITHUB_ENV, { force: true });
    const build = { ...buildRun('linux'), head_branch: branch, head_sha: sha };
    for (const id of runs.split(',')) w.write(`${id}.json`, JSON.stringify(build));
    const env = { ...w.env, RELEASE_NAME: '0.47.0-rc.1', RUN_IDS: runs, FORCE: String(force) };
    w.step(workflow, 'Validate source build runs', env, success);
    if (success) assert.ok(w.read('env').includes(`EXPECTED_SOURCE_SHA=${tested}`));
    else assert.ok(!existsSync(w.env.GITHUB_ENV));
  }

  validate(tested);
  validate(tested, { runs: '27,28', success: false });
  validate(tested, { force: true, success: false });
  w.git('tag', '-a', 'v0.47.0-rc.1', '-m', 'release');
  w.git('commit', '-q', '--allow-empty', '-m', 'later');
  validate(w.git('rev-parse', 'HEAD'), { force: true, success: false });
  validate(tested, { force: true });
  w.git('branch', '-m', 'unrelated');
  validate(tested, { force: true });
});

for (const [ids, changes, error] of [
  ['1,2,3,4', {}, 'numeric workflow run IDs'],
  ['1,unknown', {}, 'numeric workflow run IDs'],
  ['1', { event: 'push' }, 'successful workflow dispatch'],
  ['1', { conclusion: 'failure' }, 'successful workflow dispatch'],
  ['1', { path: '.github/workflows/app.yml' }, 'Unexpected workflow'],
  ['1', { head_branch: 'main' }, 'same release ref'],
  ['1', { head_branch: 'v1.2.3' }, 'matching remote release ref'],
  [
    '1,2',
    { head_branch: 'rc-1.2.3', path: '.github/workflows/app-artifacts-win.yml' },
    'same release ref',
  ],
] as const) {
  test(`rejected runs ${ids} ${JSON.stringify(changes)} never export download IDs`, t => {
    const w = new Draft(t);
    releaseBranch(w);
    const build = buildRun('linux');
    w.write('1.json', JSON.stringify(build));
    w.write(`${ids.split(',').pop()}.json`, JSON.stringify({ ...build, ...changes }));
    const result = w.step(
      workflow,
      'Validate source build runs',
      { ...w.env, RUN_IDS: ids },
      false
    );
    assert.ok(result.stdout.includes(error), result.stdout);
    assert.ok(!existsSync(w.env.GITHUB_ENV));
  });
}

test('prerelease staging excludes MSIs and hidden files and requires a payload', t => {
  const w = new Workspace(t);
  for (const name of ['installer.MSI', '.metadata', '.hidden/extra.exe']) {
    w.write(`artifacts/win/${name}`, '');
  }
  const installer = 'Headlamp-1.2.3-rc.1-win-x64.exe';
  for (const hasExe of [false, true]) {
    if (hasExe) w.write(`artifacts/win/${installer}`, '');
    w.step(workflow, 'Prepare artifacts for upload', { RELEASE_NAME: '1.2.3-rc.1' }, hasExe);
    assert.deepEqual(readdirSync(w.path('flattened-artifacts')), hasExe ? [installer] : []);
  }
});

for (const name of [
  'Headlamp-1.2.2-linux-x64.AppImage',
  'headlamp_1.2.3-1_amd64.deb',
  'checksums.txt',
]) {
  test(`staging refuses wrong release or reserved metadata: ${name}`, t => {
    const w = new Workspace(t);
    w.write(`artifacts/linux/${name}`, '');
    const env = { RELEASE_NAME: '1.2.3-rc.1' };
    const result = w.step(workflow, 'Prepare artifacts for upload', env, false);
    assert.ok(result.stdout.includes(`Unexpected desktop artifact for v1.2.3-rc.1: ${name}`));
    assert.ok(!existsSync(w.path('flattened-artifacts', name)));
  });
}

for (const [platform, name] of [
  ['linux', 'Headlamp-1.2.3-mac-arm64.dmg'],
  ['win', 'headlamp_1.2.3-1_amd64.deb'],
  ['mac', 'Headlamp-1.2.3-win-x64.msi'],
]) {
  test(`${platform} cannot replace another platform's payload: ${name}`, t => {
    const w = new Workspace(t);
    w.write(`artifacts/${platform}/bundle/${name}`, 'wrong platform');
    const result = w.step(
      workflow,
      'Prepare artifacts for upload',
      { RELEASE_NAME: '1.2.3' },
      false
    );
    assert.ok(result.stdout.includes(`Unexpected ${platform} build payload: ${name}`));
    assert.ok(!existsSync(w.path('flattened-artifacts', name)));
  });
}

test('duplicate artifact names are not overwritten', t => {
  const w = new Workspace(t);
  const name = 'Headlamp-1.2.3-win-x64.exe';
  for (const run of ['a', 'b']) w.write(`artifacts/win/${run}/${name}`, run);
  const result = w.step(workflow, 'Prepare artifacts for upload', { RELEASE_NAME: '1.2.3' }, false);
  assert.ok(result.stdout.includes(`Duplicate artifact filename: ${name}`));
});

test('retained MSI blocks prerelease repair', t => {
  const w = new Draft(t);
  w.write('api-failure.json', JSON.stringify({ releases: [{ id: 123, tag_name: 'v1.2.3-rc.1' }] }));
  w.assets[1].name = 'headlamp-1.2.3-rc.1.intoto.jsonl';
  w.addAsset('old.MSI', 'old');
  assert.match(w.checks('verify', '1.2.3-rc.1'), /Remove prerelease MSI/);
});

test('first upload to an empty draft', t => {
  const w = new Draft(t);
  w.assets = [];
  w.checks();
  assert.equal(w.read('env').trim(), 'RELEASE_ID=123');
});

test('first upload ignores release metadata', t => {
  new Draft(t).checks();
});

for (const count of [0, 2]) {
  test(`${count} matching release tags stop the upload`, t => {
    const w = new Draft(t);
    const releases = Array.from({ length: count }, (_, i) => ({ id: i + 1, tag_name: 'v1.2.3' }));
    w.write('api-failure.json', JSON.stringify({ releases }));
    assert.match(w.checks('collect'), /exactly one release/);
    assert.ok(!existsSync(w.env.GITHUB_ENV));
  });
}

test('partial upload preserves retained provenance', t => {
  const w = new Draft(t);
  w.retainedAsset();
  w.checks();
  assert.equal(w.read(`temp-checksums/${provenance}`).trimEnd().split('\n').length, 2);
});

test('retained asset without manifest is rejected', t => {
  const w = new Draft(t);
  w.retainedAsset({ manifest: false });
  assert.match(w.checks('verify'), /Retained asset retained\.dmg/);
});

test('interrupted replacement requires the missing payload', t => {
  const w = new Draft(t);
  w.retainedAsset();
  w.assets = w.assets.filter(asset => !['retained.dmg', signature].includes(asset.name));
  for (const ending of ['\n', '']) {
    w.write('remote/1', `${digest('retained')}  retained.dmg${ending}`);
    assert.match(w.checks('verify'), /retained\.dmg listed in checksums\.txt is missing/);
  }
  w.write('flattened-artifacts/retained.dmg', 'retained');
  w.checks();
});

test('incomplete manifest is rejected', t => {
  const w = new Draft(t);
  w.retainedAsset();
  w.addAsset('unlisted.msi', 'unlisted');
  assert.match(w.checks('verify'), /Retained asset unlisted\.msi/);
});

test('retained asset with wrong digest is rejected', t => {
  const w = new Draft(t);
  w.retainedAsset({ contents: 'changed' });
  assert.match(w.checks('verify'), /different digest/);
});

test('replacing an unlisted asset repairs the manifest', t => {
  const w = new Draft(t);
  w.retainedAsset({ manifest: false });
  w.write('flattened-artifacts/retained.dmg', 'retained');
  w.checks();
});

test('untrusted retained provenance is rejected', t => {
  const w = new Draft(t);
  w.retainedAsset({ trusted: false });
  assert.match(w.checks('verify'), /No verified build provenance/);
});

test('trusted retained provenance from another source commit is rejected', t => {
  const w = new Draft(t);
  w.retainedAsset({ source: 'source-b' });
  assert.match(w.checks('verify'), /does not identify source source-a/);
});

test('missing new provenance is rejected', t => {
  const w = new Draft(t);
  w.write('provenance/new.intoto.jsonl', '');
  assert.match(w.checks('verify'), /No verified build provenance/);
});

test('retained download failure is rejected', t => {
  const w = new Draft(t);
  w.retainedAsset();
  rmSync(w.path('remote/4'));
  w.checks('verify');
});

for (const [status, failures, delays] of [
  [503, 1, '1'],
  [502, 5, '124'],
  [403, 1, ''],
] as const) {
  test(`page retries discard partial output and respect the retry limit for HTTP ${status}`, t => {
    const w = new Draft(t);
    w.tool('sleep', `import('node:fs').then(fs => fs.appendFileSync('delays', process.argv[2]));`);
    w.write('delays', '');
    w.write('api-failure.json', JSON.stringify({ endpoint: listing, status, failures }));
    const diagnostics = w.checks(status === 503 ? undefined : 'collect');
    if (status !== 503) assert.ok(diagnostics.includes(`HTTP ${status}`));
    assert.equal(Number(w.read('reads')), delays.length + 1);
    assert.equal(w.read('delays'), delays);
  });
}

test('unavailable GitHub CLI is not an empty release listing', t => {
  const w = new Draft(t);
  const tools = w.path('node-only');
  mkdirSync(tools);
  symlinkSync(process.execPath, join(tools, 'node'));
  const result = w.step(workflow, 'Collect build provenance', { ...w.env, PATH: tools }, false);
  assert.match(result.stdout, /ENOENT/);
  assert.ok(!existsSync(w.env.GITHUB_ENV));
});

for (const count of [0, 3]) {
  test(`failed ${count ? 'partial' : 'empty'} asset listing stops collection`, t => {
    const w = new Draft(t);
    if (count) w.retainedAsset();
    w.write('api-failure.json', JSON.stringify({ endpoint: listing, asset_count: count }));
    assert.match(w.checks('collect'), /API request failed/);
    assert.ok(!existsSync(w.path('temp-checksums', provenance)));
  });
}

test('failed download with matching digest is rejected', t => {
  const w = new Draft(t);
  w.retainedAsset();
  w.write('api-failure.json', JSON.stringify({ endpoint: `repos/${upstream}/releases/assets/4` }));
  assert.match(w.checks('verify'), /API request failed/);
});
