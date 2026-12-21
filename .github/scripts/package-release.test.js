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

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  PACKAGES,
  WORKFLOW_PATH,
  assertExpectedSource,
  releaseInfo,
  stageRelease,
  publishRelease,
} = require('./package-release');

const SOURCE = 'a'.repeat(40);
const REPOSITORY = 'kubernetes-sigs/headlamp';

async function createFixture(t, pkgKey = 'headlamp-plugin', version = '0.15.0-alpha.3') {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'headlamp-pkg-release-test-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const spec = PACKAGES[pkgKey];
  const pkgDir = path.join(root, spec.directory);
  await fsp.mkdir(pkgDir, { recursive: true });
  const manifest = {
    name: spec.packageName,
    version,
    repository: {
      type: 'git',
      url: 'https://github.com/kubernetes-sigs/headlamp.git',
      directory: spec.directory,
    },
  };
  await fsp.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify(manifest));
  await fsp.writeFile(
    path.join(pkgDir, 'package-lock.json'),
    JSON.stringify({ packages: { '': { name: manifest.name, version: manifest.version } } })
  );

  const directory = path.join(root, 'artifacts');
  await fsp.mkdir(directory);
  const info = await releaseInfo(root, pkgKey);
  const payload = Buffer.from(`tarball-bytes-${pkgKey}-${version}`);
  await fsp.writeFile(path.join(directory, info.archive), payload);
  const integrity = 'sha512-' + crypto.createHash('sha512').update(payload).digest('base64');
  const packJsonPath = path.join(root, 'pack.json');
  await fsp.writeFile(
    packJsonPath,
    JSON.stringify([
      {
        name: info.packageName,
        version: info.version,
        filename: info.archive,
        integrity,
        files: info.requiredFiles.map(file => ({ path: file })),
      },
    ])
  );
  await stageRelease(root, pkgKey, SOURCE, packJsonPath, directory);
  await fsp.writeFile(path.join(directory, `${info.archive}.intoto.jsonl`), 'provenance');

  const tagSha = 'c'.repeat(40);
  const state = {
    releases: [],
    refs: [{ ref: `refs/tags/${info.tag}`, object: { type: 'tag', sha: tagSha } }],
    tags: {
      [tagSha]: {
        tag: info.tag,
        object: { type: 'commit', sha: SOURCE },
        verification: { verified: true, reason: 'valid' },
      },
    },
    assets: [],
    nextId: 1,
    calls: [],
    verifySignatureFailure: false,
    verifyProvenanceFailure: false,
    countDownloads: false,
    intercept: () => undefined,
  };
  const json = data => Buffer.from(JSON.stringify(data));
  const run = (program, args) => {
    state.calls.push({ program, args });
    const intercepted = state.intercept(program, args);
    if (intercepted !== undefined) return intercepted;
    if (program === 'cosign') {
      if (args[0] === 'sign-blob') {
        fs.writeFileSync(args[args.indexOf('--bundle') + 1], 'signature');
      } else {
        assert.equal(args[0], 'verify-blob');
        assert.equal(
          args[args.indexOf('--certificate-identity') + 1],
          `https://github.com/${REPOSITORY}/${WORKFLOW_PATH}@refs/heads/main`
        );
        assert.equal(
          args[args.indexOf('--certificate-oidc-issuer') + 1],
          'https://token.actions.githubusercontent.com'
        );
        if (state.verifySignatureFailure) throw new Error('Signature verification failed');
      }
      return Buffer.from('Verified');
    }
    assert.equal(program, 'gh');
    if (args[0] === 'attestation') {
      assert.equal(args[1], 'verify');
      assert.equal(args[args.indexOf('--source-digest') + 1], SOURCE);
      assert.equal(args[args.indexOf('--source-ref') + 1], 'refs/heads/main');
      assert.equal(
        args[args.indexOf('--cert-identity') + 1],
        `https://github.com/${REPOSITORY}/${WORKFLOW_PATH}@refs/heads/main`
      );
      if (state.verifyProvenanceFailure) throw new Error('Provenance verification failed');
      return Buffer.from('Verified');
    }
    if (args[0] === 'release') {
      assert.equal(args[1], 'upload');
      assert.equal(args[2], info.tag);
      assert.ok(!args.includes('--clobber'));
      const name = path.basename(args[3]);
      assert.ok(!state.assets.some(asset => asset.name === name));
      const contents = fs.readFileSync(args[3]);
      state.assets.push({
        id: state.nextId++,
        name,
        state: 'uploaded',
        size: contents.length,
        contents,
      });
      return Buffer.from('');
    }
    assert.equal(args[0], 'api');
    const endpoint = args.find(arg => arg.startsWith('repos/'));
    assert.ok(endpoint.startsWith(`repos/${REPOSITORY}/`));
    if (endpoint.includes('/git/matching-refs/')) return json(state.refs);
    if (endpoint.includes('/git/tags/')) {
      const sha = endpoint.split('/').at(-1);
      const tagObject = state.tags[sha];
      if (!tagObject) throw new Error(`Unknown tag object ${sha}`);
      return json(tagObject);
    }
    if (endpoint.endsWith('/releases?per_page=100')) return json([state.releases]);
    if (endpoint.endsWith('/releases') && args.includes('POST')) {
      assert.ok(args.includes('draft=true'));
      assert.ok(args.includes('make_latest=false'));
      const prerelease = args.includes('prerelease=true');
      const release = { id: 123, tag_name: info.tag, draft: true, prerelease };
      state.releases.push(release);
      return json(release);
    }
    if (endpoint.endsWith('/releases/123')) return json(state.releases[0]);
    if (endpoint.endsWith('/releases/123/assets?per_page=100')) return json([state.assets]);
    if (endpoint.includes('/releases/assets/')) {
      const id = Number(endpoint.split('/').at(-1));
      if (args.includes('DELETE')) {
        state.assets = state.assets.filter(asset => asset.id !== id);
        return Buffer.from('');
      }
      const asset = state.assets.find(a => a.id === id);
      if (state.countDownloads) asset.download_count = (asset.download_count ?? 0) + 1;
      return asset.contents;
    }
    throw new Error(`Unexpected command ${JSON.stringify(args)}`);
  };

  const publish = (options = {}) =>
    publishRelease(
      { root, directory, pkgKey, repository: REPOSITORY, source: SOURCE, ...options },
      run
    );
  const writes = () =>
    state.calls.filter(call => call.args.includes('POST') || call.args[0] === 'release');
  return {
    root,
    pkgKey,
    pkgDir,
    manifest,
    info,
    directory,
    packJsonPath,
    state,
    run,
    publish,
    writes,
  };
}

test('creates a prerelease draft for headlamp-plugin and attaches tarball, signature, and provenance', async t => {
  const f = await createFixture(t, 'headlamp-plugin', '0.15.0-alpha.3');
  const result = await f.publish();
  assert.equal(result.tag, 'headlamp-plugin-0.15.0-alpha.3');
  assert.equal(result.archive, 'kinvolk-headlamp-plugin-0.15.0-alpha.3.tgz');
  assert.equal(f.state.releases[0].draft, true);
  assert.equal(f.state.releases[0].prerelease, true);
  assert.equal(f.state.assets.length, 3);
  assert.deepEqual(
    f.state.assets.map(a => a.name),
    [
      'kinvolk-headlamp-plugin-0.15.0-alpha.3.tgz',
      'kinvolk-headlamp-plugin-0.15.0-alpha.3.tgz.sigstore.json',
      'kinvolk-headlamp-plugin-0.15.0-alpha.3.tgz.intoto.jsonl',
    ]
  );
});

test('a display-only pluginctl title migration restores the legacy desktop release selection', async t => {
  const f = await createFixture(t, 'pluginctl', '0.2.0');
  const info = await releaseInfo(f.root, 'pluginctl');
  const published = { name: 'pluginctl 0.2.0', tag: info.tag, archive: info.archive };
  const stable = { name: '0.46.0' };
  const feed = [
    { name: 'headlamp-0.47.0-rc.1' },
    published,
    { name: 'headlamp-helm-0.46.0' },
    stable,
  ];
  // v0.46.0 clients use the first title without the headlamp- prefix.
  assert.equal(
    feed.find(release => !release.name.startsWith('headlamp-')),
    published
  );
  published.name = info.releaseTitle;
  assert.equal(
    feed.find(release => !release.name.startsWith('headlamp-')),
    stable
  );
  assert.equal(published.tag, 'pluginctl-0.2.0');
  assert.equal(published.archive, 'headlamp-k8s-pluginctl-0.2.0.tgz');
});

test('creates a stable draft for pluginctl with prerelease=false', async t => {
  const f = await createFixture(t, 'pluginctl', '0.3.0');
  const result = await f.publish();
  assert.equal(result.tag, 'pluginctl-0.3.0');
  assert.ok(f.state.calls.some(call => call.args.includes('name=headlamp-pluginctl 0.3.0')));
  assert.equal(result.archive, 'headlamp-k8s-pluginctl-0.3.0.tgz');
  assert.equal(f.state.releases[0].draft, true);
  assert.equal(f.state.releases[0].prerelease, false);
  assert.equal(f.state.assets.length, 3);
});

test('rerunning a complete draft verifies it without changing assets or re-signing', async t => {
  const f = await createFixture(t);
  await f.publish();
  const before = f.state.assets.map(asset => ({ ...asset }));
  f.state.calls.length = 0;
  await f.publish();
  assert.deepEqual(f.state.assets, before);
  assert.equal(f.writes().length, 0);
  assert.equal(f.state.calls.filter(call => call.args[0] === 'sign-blob').length, 0);
});

test('partial upload recovery preserves existing archive and signature', async t => {
  const f = await createFixture(t);
  f.state.intercept = (_program, args) => {
    if (args[0] === 'release' && args[3].endsWith('.intoto.jsonl'))
      throw new Error('Upload failed');
  };
  await assert.rejects(f.publish(), /Upload failed/);
  assert.equal(f.state.assets.length, 2);
  const ids = f.state.assets.map(asset => asset.id);
  f.state.intercept = () => undefined;
  await f.publish();
  assert.deepEqual(
    f.state.assets.slice(0, 2).map(asset => asset.id),
    ids
  );
  assert.equal(f.state.assets.length, 3);
});

for (const suffix of ['', '.sigstore.json', '.intoto.jsonl']) {
  test(`recovers zero-byte starter ${suffix || 'archive'} left by a failed upload`, async t => {
    const f = await createFixture(t);
    let failed = false;
    f.state.intercept = (_program, args) => {
      if (!failed && args[0] === 'release' && args[3].endsWith(`${f.info.archive}${suffix}`)) {
        failed = true;
        f.state.assets.push({
          id: f.state.nextId++,
          name: `${f.info.archive}${suffix}`,
          state: 'starter',
          size: 0,
          contents: Buffer.alloc(0),
        });
        throw new Error('502 after asset creation');
      }
    };
    await assert.rejects(f.publish(), /502/);
    f.state.intercept = () => undefined;
    await f.publish();
    assert.equal(f.state.assets.length, 3);
    assert.ok(f.state.assets.every(asset => asset.state === 'uploaded'));
  });
}

for (const scenario of ['nonempty', 'deletion-failure', 'published', 'changed-starter']) {
  test(`starter recovery fails closed for ${scenario}`, async t => {
    const f = await createFixture(t);
    await f.publish();
    const starter = f.state.assets.find(asset => asset.name.endsWith('.intoto.jsonl'));
    starter.state = 'starter';
    starter.size = scenario === 'nonempty' ? 1 : 0;
    starter.contents = Buffer.alloc(starter.size);
    f.state.calls.length = 0;
    f.state.intercept = (_program, args) => {
      const endpoint = args.find(arg => arg.startsWith('repos/'));
      if (scenario === 'deletion-failure' && args.includes('DELETE'))
        throw new Error('Delete failed');
      if (scenario === 'published' && endpoint?.endsWith('/releases/123')) {
        f.state.releases[0].draft = false;
      }
      if (scenario === 'changed-starter' && endpoint?.endsWith('/releases/123')) {
        starter.state = 'uploaded';
      }
    };
    await assert.rejects(f.publish(), /Incomplete upload|Delete failed|changed during recovery/);
    assert.ok(!f.state.calls.some(call => call.args[0] === 'release'));
  });
}

test('verification downloads increment download_count without blocking reruns', async t => {
  const f = await createFixture(t);
  await f.publish();
  f.state.countDownloads = true;
  for (const asset of f.state.assets) asset.download_count = 0;
  await f.publish();
  assert.equal(f.state.assets.length, 3);
  for (const asset of f.state.assets) assert.equal(asset.download_count, 2);
});

test('missing release tag is rejected with signed tag instructions', async t => {
  const f = await createFixture(t);
  f.state.refs.length = 0;
  await assert.rejects(f.publish(), /does not exist.*git tag -s/);
  assert.equal(f.writes().length, 0);
});

test('lightweight release tag is rejected', async t => {
  const f = await createFixture(t);
  f.state.refs[0].object = { type: 'commit', sha: SOURCE };
  await assert.rejects(f.publish(), /must be a signed annotated tag/);
  assert.equal(f.writes().length, 0);
});

for (const reason of ['unsigned', 'unknown_key']) {
  test(`unverified annotated tag (${reason}) is rejected`, async t => {
    const f = await createFixture(t);
    const tagSha = f.state.refs[0].object.sha;
    f.state.tags[tagSha].verification = { verified: false, reason };
    await assert.rejects(f.publish(), new RegExp(`not verified by GitHub.*${reason}`));
    assert.equal(f.writes().length, 0);
  });
}

test('tag pointing to different commit, non-commit, or mismatched tag name is rejected', async t => {
  const f = await createFixture(t);
  const tagSha = f.state.refs[0].object.sha;
  f.state.tags[tagSha].object.sha = 'b'.repeat(40);
  await assert.rejects(f.publish(), /different source commit/);
  f.state.tags[tagSha].object.sha = SOURCE;
  f.state.tags[tagSha].object.type = 'tag';
  await assert.rejects(f.publish(), /different source commit/);
  f.state.tags[tagSha].object.type = 'commit';
  f.state.tags[tagSha].tag = 'wrong-tag';
  await assert.rejects(f.publish(), /does not match/);
  assert.equal(f.writes().length, 0);
});

test('tag replaced mid-preparation is rejected', async t => {
  const f = await createFixture(t);
  const replacementSha = 'd'.repeat(40);
  f.state.tags[replacementSha] = {
    tag: f.info.tag,
    object: { type: 'commit', sha: SOURCE },
    verification: { verified: true, reason: 'valid' },
  };
  f.state.intercept = (_program, args) => {
    if (args[0] === 'release') f.state.refs[0].object.sha = replacementSha;
  };
  await assert.rejects(f.publish(), /Release tag changed during preparation/);
});

test('published release, multiple releases, unexpected assets, and corrupt uploads fail closed', async t => {
  const f1 = await createFixture(t);
  f1.state.releases.push({ id: 123, tag_name: f1.info.tag, draft: false });
  await assert.rejects(f1.publish(), /published release/);

  const f2 = await createFixture(t);
  f2.state.releases.push(
    { id: 123, tag_name: f2.info.tag, draft: true },
    { id: 124, tag_name: f2.info.tag, draft: true }
  );
  await assert.rejects(f2.publish(), /Multiple releases/);

  const f3 = await createFixture(t);
  f3.state.releases.push({ id: 123, tag_name: f3.info.tag, draft: true, prerelease: true });
  f3.state.assets.push({
    id: 1,
    name: 'unexpected.tgz',
    state: 'uploaded',
    contents: Buffer.from('x'),
  });
  await assert.rejects(f3.publish(), /unexpected or duplicate/);

  const f4 = await createFixture(t);
  f4.state.intercept = (_program, args) => {
    if (args.find(arg => arg.startsWith('repos/'))?.includes('/releases/assets/1')) {
      return Buffer.from('corrupt');
    }
  };
  await assert.rejects(f4.publish(), /Uploaded archive differs/);
});

test('provenance, signature, and metadata tampering fail before release writes', async t => {
  const f1 = await createFixture(t);
  f1.state.verifyProvenanceFailure = true;
  await assert.rejects(f1.publish(), /Provenance verification failed/);
  assert.equal(f1.writes().length, 0);

  const f2 = await createFixture(t);
  f2.state.verifySignatureFailure = true;
  await assert.rejects(f2.publish(), /Signature verification failed/);
  assert.equal(f2.state.assets.length, 0);

  const f3 = await createFixture(t);
  const metaPath = path.join(f3.directory, 'release.json');
  const meta = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
  meta.sha256 = '0'.repeat(64);
  await fsp.writeFile(metaPath, JSON.stringify(meta));
  await assert.rejects(f3.publish(), /metadata does not match/);
  assert.equal(f3.state.calls.length, 0);
});

test('releaseInfo validates allowlist, symlinks, versions, repo metadata, and lockfile sync', async t => {
  const f = await createFixture(t, 'pluginctl', '0.2.0');
  await assert.rejects(releaseInfo(f.root, '../pluginctl'), /Unsupported package/);
  await assert.rejects(releaseInfo(f.root, 'other'), /Unsupported package/);

  for (const badVersion of ['01.2.3', '1.2.3+build', '1.2.3-alpha.01', '$(id)', '']) {
    await fsp.writeFile(
      path.join(f.pkgDir, 'package.json'),
      JSON.stringify({ ...f.manifest, version: badVersion })
    );
    await assert.rejects(releaseInfo(f.root, 'pluginctl'), /Invalid release version/);
  }
  await fsp.writeFile(
    path.join(f.pkgDir, 'package.json'),
    JSON.stringify({
      ...f.manifest,
      repository: { type: 'git', url: 'https://example.com/a.git', directory: 'plugins/pluginctl' },
    })
  );
  await assert.rejects(releaseInfo(f.root, 'pluginctl'), /repository metadata/);

  await fsp.writeFile(path.join(f.pkgDir, 'package.json'), JSON.stringify(f.manifest));
  await fsp.writeFile(path.join(f.pkgDir, 'package-lock.json'), '{"packages":{}}');
  await assert.rejects(releaseInfo(f.root, 'pluginctl'), /disagree/);

  const symRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'headlamp-pkg-symlink-'));
  t.after(() => fsp.rm(symRoot, { recursive: true, force: true }));
  await fsp.mkdir(path.join(symRoot, 'plugins'));
  await fsp.symlink(f.pkgDir, path.join(symRoot, 'plugins', 'pluginctl'));
  await assert.rejects(releaseInfo(symRoot, 'pluginctl'), /symlink/);
});

test('stageRelease validates real npm pack output and rejects missing files or tampered bytes', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'headlamp-pkg-npm-pack-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const pkgDir = path.join(dir, 'plugins/pluginctl');
  await fsp.mkdir(path.join(pkgDir, 'dist/bin'), { recursive: true });
  const manifest = {
    name: '@headlamp-k8s/pluginctl',
    version: '0.2.0',
    repository: {
      type: 'git',
      url: 'https://github.com/kubernetes-sigs/headlamp.git',
      directory: 'plugins/pluginctl',
    },
    files: ['dist', 'package.json'],
  };
  await fsp.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify(manifest));
  await fsp.writeFile(
    path.join(pkgDir, 'package-lock.json'),
    JSON.stringify({ packages: { '': { name: manifest.name, version: manifest.version } } })
  );
  await fsp.writeFile(path.join(pkgDir, 'dist/index.js'), 'module.exports = {};\n');
  await fsp.writeFile(path.join(pkgDir, 'dist/index.d.ts'), 'export {};\n');
  await fsp.writeFile(path.join(pkgDir, 'dist/bin/pluginctl.js'), 'console.log("ok");\n');

  const outDir = path.join(dir, 'out');
  await fsp.mkdir(outDir);
  const packed = spawnSync(
    'npm',
    ['pack', '--json', '--ignore-scripts', '--pack-destination', outDir],
    {
      cwd: pkgDir,
      encoding: 'utf8',
    }
  );
  if (packed.error) throw packed.error;
  assert.equal(packed.status, 0, packed.stdout + packed.stderr);
  const packJson = path.join(dir, 'pack.json');
  await fsp.writeFile(packJson, packed.stdout);

  const meta = await stageRelease(dir, 'pluginctl', SOURCE, packJson, outDir);
  assert.equal(meta.archive, 'headlamp-k8s-pluginctl-0.2.0.tgz');
  assert.match(meta.sha256, /^[a-f0-9]{64}$/);
  assert.match(meta.integrity, /^sha512-/);

  // Tamper archive after packing: stageRelease must reject integrity mismatch
  await fsp.rm(path.join(outDir, 'release.json'));
  await fsp.appendFile(path.join(outDir, meta.archive), 'tampered');
  await assert.rejects(stageRelease(dir, 'pluginctl', SOURCE, packJson, outDir), /integrity/);
});

test('assertExpectedSource allows empty or matching SHA and rejects malformed or mismatched SHA', () => {
  assertExpectedSource(SOURCE, '');
  assertExpectedSource(SOURCE, SOURCE);
  assert.throws(() => assertExpectedSource(SOURCE, 'not-a-sha'), /40-character lowercase hex/);
  assert.throws(() => assertExpectedSource(SOURCE, 'A'.repeat(40)), /40-character lowercase hex/);
  assert.throws(() => assertExpectedSource(SOURCE, 'b'.repeat(40)), /does not match/);
});

test('publishRelease enforces expected_source and requires a pre-existing draft when set', async t => {
  const f1 = await createFixture(t, 'pluginctl', '0.3.0');
  await assert.rejects(f1.publish({ expectedSource: 'b'.repeat(40) }), /does not match/);
  assert.equal(f1.state.calls.length, 0);

  const f2 = await createFixture(t, 'pluginctl', '0.3.0');
  await assert.rejects(f2.publish({ expectedSource: SOURCE }), /Expected pre-existing draft/);
  assert.equal(f2.writes().length, 0);

  const f3 = await createFixture(t, 'pluginctl', '0.3.0');
  f3.state.releases.push({ id: 123, tag_name: f3.info.tag, draft: true, prerelease: false });
  const result = await f3.publish({ expectedSource: SOURCE });
  assert.equal(result.tag, 'pluginctl-0.3.0');
  assert.equal(f3.state.assets.length, 3);
  assert.equal(f3.state.calls.filter(call => call.args.includes('POST')).length, 0);

  const f4 = await createFixture(t, 'headlamp-plugin', '0.15.0-alpha.3');
  f4.state.releases.push({ id: 123, tag_name: f4.info.tag, draft: true, prerelease: false });
  await assert.rejects(f4.publish({ expectedSource: SOURCE }), /Unexpected release response/);
  assert.equal(f4.state.assets.length, 0);
});

test('workflow enforces main-only builds, minimal privileges, no run interpolation, and docs alignment', async () => {
  const workflowPath = path.join(__dirname, '../workflows/prepare-package-release.yml');
  const workflow = await fsp.readFile(workflowPath, 'utf8');
  assert.match(workflow, /if: github\.ref != 'refs\/heads\/main'/);
  assert.match(workflow, /expected_source:/);
  assert.match(workflow, /EXPECTED_SOURCE: \$\{\{ inputs\.expected_source \}\}/);
  assert.match(workflow, /test "\$\(git rev-parse HEAD\)" = "\$GITHUB_SHA"/);
  assert.match(workflow, /group: package-release-\$\{\{ inputs\.package \}\}/);
  assert.match(workflow, /cancel-in-progress: false/);
  const buildSection = workflow.split('  build:')[1].split('  publish:')[0];
  assert.ok(
    !buildSection.includes('contents: write'),
    'build job must not request contents: write'
  );
  assert.match(workflow, /publish:\n\s+needs: build/);
  assert.match(workflow, /cosign-release: 'v3\.0\.6'/);

  // Ensure zero ${{ ... }} interpolation inside any run: block
  const lines = workflow.split('\n');
  let inRun = false;
  let runIndent = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^(\s*(?:-\s+)?)run:\s*(.*)$/);
    if (m) {
      runIndent = m[1].replace('-', ' ').length;
      const rest = m[2].trim();
      if (['|', '|-', '|+', '>', '>-', '>+'].includes(rest)) {
        inRun = true;
      } else {
        inRun = false;
        assert.ok(!/\$\{\{[^}]+\}\}/.test(rest), `Interpolation in run: at line ${i + 1}`);
      }
      continue;
    }
    if (inRun) {
      if (line.trim() === '') continue;
      if (line.length - line.trimStart().length <= runIndent) {
        inRun = false;
      } else {
        assert.ok(!/\$\{\{[^}]+\}\}/.test(line), `Interpolation in run: at line ${i + 1}`);
      }
    }
  }

  const docs = await fsp.readFile(
    path.join(__dirname, '../../docs/installation/verify-releases.md'),
    'utf8'
  );
  assert.match(docs, /prepare-package-release\.yml@refs\/heads\/main/);
  assert.match(docs, /cosign v3\.0\.6/i);

  const repoRoot = path.resolve(__dirname, '../..');
  for (const key of Object.keys(PACKAGES)) {
    const info = await releaseInfo(repoRoot, key);
    assert.equal(info.pkg, key);
  }
});
