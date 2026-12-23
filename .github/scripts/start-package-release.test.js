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
const test = require('node:test');
const { PACKAGES } = require('./package-release');
const {
  WORKFLOW_FILE,
  parseGitHubRepository,
  startPackageRelease,
} = require('./start-package-release');

const SOURCE = 'a'.repeat(40);
const TAG_SHA = 'c'.repeat(40);
const REPOSITORY = 'kubernetes-sigs/headlamp';

function createLauncherFixture(pkgKey = 'headlamp-plugin', version = '0.15.0-alpha.3') {
  const spec = PACKAGES[pkgKey];
  const tag = `${spec.tagPrefix}-${version}`;
  const manifest = {
    name: spec.packageName,
    version,
    repository: {
      type: 'git',
      url: 'https://github.com/kubernetes-sigs/headlamp.git',
      directory: spec.directory,
    },
  };
  const lock = {
    packages: {
      '': { name: manifest.name, version: manifest.version },
    },
  };
  const signedTagObject = [
    `object ${SOURCE}`,
    'type commit',
    `tag ${tag}`,
    'tagger Maintainer <maintainer@example.com> 1765980000 +0000',
    '',
    `${pkgKey} ${version}`,
    '-----BEGIN PGP SIGNATURE-----',
    'fake-signature',
    '-----END PGP SIGNATURE-----',
  ].join('\n');

  const state = {
    fetchUrl: `https://github.com/${REPOSITORY}.git`,
    pushUrls: [`https://github.com/${REPOSITORY}.git`],
    source: SOURCE,
    githubMainSha: SOURCE,
    viewer: 'maintainer',
    trees: {
      plugins: '040000 tree ' + '1'.repeat(40) + '\tplugins',
      [spec.directory]: '040000 tree ' + '2'.repeat(40) + `\t${spec.directory}`,
    },
    manifestBlobs: [
      `100644 blob ${'3'.repeat(40)}\t${spec.directory}/package.json`,
      `100644 blob ${'4'.repeat(40)}\t${spec.directory}/package-lock.json`,
    ],
    manifest,
    lock,
    releases: [],
    localTag: null,
    remoteRef: null,
    remoteTags: {},
    calls: [],
    intercept: () => undefined,
  };

  const json = data => Buffer.from(JSON.stringify(data));
  const run = (program, args, options = {}) => {
    state.calls.push({ program, args, options });
    const intercepted = state.intercept(program, args, options);
    if (intercepted !== undefined) return intercepted;

    if (program === 'git') {
      if (args[0] === 'remote' && args[1] === 'get-url') {
        if (args.includes('--push')) {
          return Buffer.from(state.pushUrls.join('\n') + '\n');
        }
        return Buffer.from(`${state.fetchUrl}\n`);
      }
      if (args[0] === 'fetch') return Buffer.from('');
      if (args[0] === 'rev-parse') return Buffer.from(`${state.source}\n`);
      if (args[0] === 'ls-tree') {
        const target = args.at(-1);
        if (args.includes(`${spec.directory}/package-lock.json`)) {
          return Buffer.from(state.manifestBlobs.join('\n') + '\n');
        }
        return Buffer.from((state.trees[target] ?? '') + '\n');
      }
      if (args[0] === 'show') {
        if (args[1].endsWith('/package.json')) return json(state.manifest);
        if (args[1].endsWith('/package-lock.json')) return json(state.lock);
      }
      if (args[0] === 'for-each-ref') {
        if (!state.localTag) return Buffer.from('');
        return Buffer.from(
          `${state.localTag.objectType}\t${state.localTag.tagSha}\t${state.localTag.targetType}\t${state.localTag.targetSha}\n`
        );
      }
      if (args[0] === 'cat-file') {
        return Buffer.from(state.localTag.raw);
      }
      if (args[0] === 'tag') {
        assert.equal(args[1], '-s');
        assert.deepEqual(options.stdio, ['inherit', 'pipe', 'inherit']);
        state.localTag = {
          objectType: 'tag',
          tagSha: TAG_SHA,
          targetType: 'commit',
          targetSha: SOURCE,
          raw: signedTagObject,
        };
        return Buffer.from('');
      }
      if (args[0] === 'push') {
        state.remoteRef = { ref: `refs/tags/${tag}`, object: { type: 'tag', sha: TAG_SHA } };
        state.remoteTags[TAG_SHA] = {
          tag,
          object: { type: 'commit', sha: SOURCE },
          verification: { verified: true, reason: 'valid' },
        };
        return Buffer.from('');
      }
      throw new Error(`Unexpected git command: ${JSON.stringify(args)}`);
    }

    assert.equal(program, 'gh');
    if (args[0] === 'workflow') {
      assert.equal(args[1], 'run');
      assert.equal(args[2], WORKFLOW_FILE);
      return Buffer.from('');
    }
    assert.equal(args[0], 'api');
    if (args[1] === 'user') return json({ login: state.viewer });
    const endpoint = args.find(arg => arg.startsWith('repos/'));
    if (endpoint === `repos/${REPOSITORY}/git/ref/heads/main`) {
      return json({ object: { sha: state.githubMainSha } });
    }
    if (endpoint === `repos/${REPOSITORY}/releases?per_page=100`) {
      return json([state.releases]);
    }
    if (endpoint === `repos/${REPOSITORY}/releases` && args.includes('POST')) {
      const payload = JSON.parse(options.input);
      const created = {
        id: 555,
        tag_name: payload.tag_name,
        name: payload.name,
        draft: payload.draft,
        prerelease: payload.prerelease,
        author: { login: state.viewer },
        html_url: `https://github.com/${REPOSITORY}/releases/tag/${payload.tag_name}`,
      };
      state.releases.push(created);
      return json(created);
    }
    if (endpoint === `repos/${REPOSITORY}/git/matching-refs/tags/${tag}`) {
      return json(state.remoteRef ? [state.remoteRef] : []);
    }
    if (endpoint?.startsWith(`repos/${REPOSITORY}/git/tags/`)) {
      const sha = endpoint.split('/').at(-1);
      return json(state.remoteTags[sha]);
    }
    throw new Error(`Unexpected gh command: ${JSON.stringify(args)}`);
  };

  const launch = (options = {}) => startPackageRelease({ pkgKey, ...options }, run);
  return { state, tag, signedTagObject, run, launch };
}

test('parseGitHubRepository parses HTTPS, SSH, and scp-style GitHub remote URLs', () => {
  assert.equal(
    parseGitHubRepository('https://github.com/kubernetes-sigs/headlamp.git'),
    'kubernetes-sigs/headlamp'
  );
  assert.equal(
    parseGitHubRepository('https://user@github.com/kubernetes-sigs/headlamp/'),
    'kubernetes-sigs/headlamp'
  );
  assert.equal(
    parseGitHubRepository('git@github.com:kubernetes-sigs/headlamp.git'),
    'kubernetes-sigs/headlamp'
  );
  assert.equal(
    parseGitHubRepository('ssh://git@github.com/kubernetes-sigs/headlamp.git'),
    'kubernetes-sigs/headlamp'
  );
  assert.throws(() => parseGitHubRepository('https://gitlab.com/a/b.git'), /Could not infer/);
  assert.throws(() => parseGitHubRepository('https://github.com/../repo.git'), /Could not infer/);
  assert.throws(
    () => parseGitHubRepository('http://github.com/kubernetes-sigs/headlamp.git'),
    /Could not infer/
  );
  assert.throws(
    () => parseGitHubRepository('https://evil.example?@github.com/kubernetes-sigs/headlamp.git'),
    /Could not infer/
  );
  assert.throws(
    () => parseGitHubRepository('https://evil.example#@github.com/kubernetes-sigs/headlamp.git'),
    /Could not infer/
  );
  assert.throws(
    () => parseGitHubRepository('https://github.com:8443/kubernetes-sigs/headlamp.git'),
    /Could not infer/
  );
});

test('startPackageRelease validates package name, remote name, and canonical repository URLs', async () => {
  const f = createLauncherFixture('headlamp-plugin');
  await assert.rejects(startPackageRelease({ pkgKey: 'unknown' }, f.run), /Unsupported package/);
  await assert.rejects(f.launch({ remote: '-origin' }), /Invalid git remote/);
  await assert.rejects(f.launch({ remote: 'bad/remote' }), /Invalid git remote/);

  f.state.fetchUrl = 'https://github.com/skoeva/headlamp-sandbox.git';
  await assert.rejects(
    f.launch(),
    /points to skoeva\/headlamp-sandbox, not kubernetes-sigs\/headlamp/
  );

  f.state.fetchUrl = `https://github.com/${REPOSITORY}.git`;
  f.state.pushUrls = ['https://github.com/skoeva/headlamp-sandbox.git'];
  await assert.rejects(f.launch(), /push URL .* does not match fetch repository/);
});

test('startPackageRelease signs tag, verifies on GitHub, creates user draft, and dispatches workflow', async () => {
  const f = createLauncherFixture('headlamp-plugin', '0.15.0-alpha.3');
  const result = await f.launch({ remote: 'upstream' });
  assert.equal(result.tag, 'headlamp-plugin-0.15.0-alpha.3');
  assert.equal(result.prerelease, true);
  assert.equal(result.reusedTag, false);
  assert.equal(result.reusedDraft, false);
  assert.equal(f.state.releases[0].prerelease, true);
  assert.equal(f.state.releases[0].author.login, 'maintainer');
  const dispatch = f.state.calls.find(c => c.program === 'gh' && c.args[0] === 'workflow');
  assert.ok(dispatch);
  assert.ok(dispatch.args.includes('package=headlamp-plugin'));
  assert.ok(dispatch.args.includes(`expected_source=${SOURCE}`));
});

test('startPackageRelease sets prerelease=false for stable pluginctl release', async () => {
  const f = createLauncherFixture('pluginctl', '0.3.0');
  const result = await f.launch();
  assert.equal(result.tag, 'pluginctl-0.3.0');
  assert.equal(f.state.releases[0].name, 'headlamp-pluginctl 0.3.0');
  assert.equal(result.prerelease, false);
  assert.equal(f.state.releases[0].prerelease, false);
  const dispatch = f.state.calls.find(c => c.program === 'gh' && c.args[0] === 'workflow');
  assert.ok(dispatch.args.includes('package=pluginctl'));
});

test('startPackageRelease reuses verified signed tag and user-owned draft on retry', async () => {
  const f = createLauncherFixture('pluginctl', '0.3.0');
  f.state.remoteRef = { ref: `refs/tags/${f.tag}`, object: { type: 'tag', sha: TAG_SHA } };
  f.state.remoteTags[TAG_SHA] = {
    tag: f.tag,
    object: { type: 'commit', sha: SOURCE },
    verification: { verified: true, reason: 'valid' },
  };
  f.state.releases.push({
    id: 777,
    tag_name: f.tag,
    name: 'pluginctl 0.3.0',
    draft: true,
    prerelease: false,
    author: { login: 'maintainer' },
  });
  const result = await f.launch();
  assert.equal(result.reusedTag, true);
  assert.equal(result.reusedDraft, true);
  assert.ok(
    !f.state.calls.some(c => c.program === 'git' && (c.args[0] === 'tag' || c.args[0] === 'push'))
  );
  assert.ok(!f.state.calls.some(c => c.program === 'gh' && c.args.includes('POST')));
});

test('startPackageRelease rejects published releases, bot-authored drafts, and main drift races', async () => {
  const f1 = createLauncherFixture('pluginctl', '0.3.0');
  f1.state.releases.push({
    id: 1,
    tag_name: f1.tag,
    draft: false,
    author: { login: 'maintainer' },
  });
  await assert.rejects(f1.launch(), /published release/);

  const f2 = createLauncherFixture('pluginctl', '0.3.0');
  f2.state.releases.push({
    id: 2,
    tag_name: f2.tag,
    draft: true,
    prerelease: false,
    author: { login: 'github-actions[bot]' },
  });
  await assert.rejects(f2.launch(), /authored by github-actions\[bot\]/);

  const f2b = createLauncherFixture('headlamp-plugin', '0.15.0-alpha.3');
  f2b.state.releases.push({
    id: 3,
    tag_name: f2b.tag,
    draft: true,
    prerelease: false,
    author: { login: 'maintainer' },
  });
  await assert.rejects(f2b.launch(), /has prerelease=false, expected true/);
  assert.ok(!f2b.state.calls.some(c => c.program === 'git' && c.args[0] === 'tag'));

  const f3 = createLauncherFixture('pluginctl', '0.3.0');
  let mainChecks = 0;
  f3.state.intercept = (program, args) => {
    if (program === 'gh' && args.includes(`repos/${REPOSITORY}/git/ref/heads/main`)) {
      mainChecks += 1;
      if (mainChecks === 2) {
        return Buffer.from(JSON.stringify({ object: { sha: 'b'.repeat(40) } }));
      }
    }
  };
  await assert.rejects(f3.launch(), /main advanced .* before pushing tag/);
  assert.ok(!f3.state.calls.some(c => c.program === 'git' && c.args[0] === 'push'));

  const f4 = createLauncherFixture('pluginctl', '0.3.0');
  let mainChecks4 = 0;
  f4.state.intercept = (program, args) => {
    if (program === 'gh' && args.includes(`repos/${REPOSITORY}/git/ref/heads/main`)) {
      mainChecks4 += 1;
      if (mainChecks4 === 3) {
        return Buffer.from(JSON.stringify({ object: { sha: 'b'.repeat(40) } }));
      }
    }
  };
  await assert.rejects(f4.launch(), /main advanced .* before workflow dispatch/);
  assert.ok(!f4.state.calls.some(c => c.program === 'gh' && c.args[0] === 'workflow'));
});

test('startPackageRelease rejects unsigned local tags, unverified remote tags, and symlinked directories', async () => {
  const f1 = createLauncherFixture('pluginctl', '0.3.0');
  f1.state.localTag = {
    objectType: 'tag',
    tagSha: TAG_SHA,
    targetType: 'commit',
    targetSha: SOURCE,
    raw: `object ${SOURCE}\ntype commit\ntag ${f1.tag}\n\nunsigned body`,
  };
  await assert.rejects(f1.launch(), /not signed/);

  const f2 = createLauncherFixture('pluginctl', '0.3.0');
  f2.state.remoteRef = { ref: `refs/tags/${f2.tag}`, object: { type: 'tag', sha: TAG_SHA } };
  f2.state.remoteTags[TAG_SHA] = {
    tag: f2.tag,
    object: { type: 'commit', sha: SOURCE },
    verification: { verified: false, reason: 'unknown_key' },
  };
  await assert.rejects(f2.launch(), /not verified by GitHub.*unknown_key/);

  const f3 = createLauncherFixture('pluginctl', '0.3.0');
  f3.state.trees['plugins/pluginctl'] = `120000 blob ${'9'.repeat(40)}\tplugins/pluginctl`;
  await assert.rejects(f3.launch(), /must be a real directory/);

  const f4 = createLauncherFixture('pluginctl', '0.3.0');
  f4.state.manifestBlobs = [
    `120000 blob ${'3'.repeat(40)}\tplugins/pluginctl/package.json`,
    `100644 blob ${'4'.repeat(40)}\tplugins/pluginctl/package-lock.json`,
  ];
  await assert.rejects(f4.launch(), /regular package\.json and package-lock\.json/);
});
