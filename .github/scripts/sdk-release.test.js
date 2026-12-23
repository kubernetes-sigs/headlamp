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
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawnSync } = require('node:child_process');
const http = require('node:http');
const { promisify } = require('node:util');
const { test } = require('node:test');
const semver = require('../../tools/releaser/node_modules/semver');
const {
  validate,
  validateAvailability,
  inspectPackage,
  prepareVerification,
  verifyProvenance,
} = require('./sdk-release');

const execFileAsync = promisify(execFile);

const manifest = {
  name: '@kinvolk/headlamp-plugin',
  version: '0.15.0-alpha.0',
  repository: {
    type: 'git',
    url: 'https://github.com/kubernetes-sigs/headlamp.git',
    directory: 'plugins/headlamp-plugin',
  },
};

test('release selection prevents version mismatches and prerelease promotion to latest', () => {
  validate(manifest, manifest.version, 'alpha');
  validate({ ...manifest, version: '0.15.0' }, '0.15.0', 'latest');
  assert.throws(() => validate(manifest, '0.14.0', 'alpha'), /match committed/);
  assert.throws(() => validate(manifest, manifest.version, 'latest'), /Prereleases/);
  assert.throws(
    () => validate({ ...manifest, version: '0.15.0' }, '0.15.0', 'alpha'),
    /stable releases/
  );
  assert.throws(() => validate(manifest, manifest.version, 'beta'), /Unsupported/);
});

test('release selection requires the correct package and public source repository', () => {
  assert.throws(
    () => validate({ ...manifest, name: 'other' }, manifest.version, 'alpha'),
    /package name/
  );
  assert.throws(
    () => validate({ ...manifest, repository: undefined }, manifest.version, 'alpha'),
    /repository metadata/
  );
  assert.throws(
    () =>
      validate(
        {
          ...manifest,
          repository: { ...manifest.repository, url: 'https://github.com/unrelated/repo.git' },
        },
        manifest.version,
        'alpha'
      ),
    /repository metadata/
  );
});

test('canonical registry preflight rejects existing versions and backward tag movement', () => {
  const metadata = {
    name: manifest.name,
    versions: { '0.14.0': {}, '0.15.0-alpha.1': {} },
    'dist-tags': { latest: '0.14.0', alpha: '0.15.0-alpha.1' },
  };
  validateAvailability(metadata, '0.15.0-alpha.2', 'alpha', semver);
  validateAvailability(metadata, '0.15.0', 'latest', semver);
  assert.throws(
    () => validateAvailability(metadata, '0.14.0', 'latest', semver),
    /already published/
  );
  assert.throws(
    () => validateAvailability(metadata, '0.15.0-alpha.0', 'alpha', semver),
    /move its npm tag backward/
  );
  assert.throws(
    () => validateAvailability(metadata, 'not-a-version', 'alpha', semver),
    /valid semver/
  );
  assert.throws(
    () => validateAvailability({ name: manifest.name }, '0.15.0', 'latest', semver),
    /Incomplete/
  );
});

test('packed release validation checks the actual tarball bytes and metadata', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-sdk-release-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filename = 'kinvolk-headlamp-plugin-0.15.0-alpha.0.tgz';
  const contents = Buffer.from('release-fixture');
  fs.writeFileSync(path.join(directory, filename), contents);
  const integrity = 'sha512-' + crypto.createHash('sha512').update(contents).digest('base64');
  const record = {
    name: manifest.name,
    version: manifest.version,
    filename,
    integrity,
    files: ['package.json', 'lib/index.js', 'lib/index.d.ts', 'bin/headlamp-plugin.js'].map(
      file => ({ path: file })
    ),
  };
  assert.deepEqual(inspectPackage(manifest, manifest.version, 'alpha', [record], directory), {
    version: manifest.version,
    filename,
    integrity,
  });
  assert.throws(
    () => inspectPackage(manifest, manifest.version, 'alpha', [], directory),
    /exactly one/
  );
  assert.throws(() =>
    inspectPackage(
      manifest,
      manifest.version,
      'alpha',
      [{ ...record, filename: '../foreign.tgz' }],
      directory
    )
  );
  assert.throws(() =>
    inspectPackage(
      manifest,
      manifest.version,
      'alpha',
      [{ ...record, version: '0.14.0' }],
      directory
    )
  );
  assert.throws(
    () =>
      inspectPackage(manifest, manifest.version, 'alpha', [{ ...record, files: [] }], directory),
    /missing package.json/
  );
  fs.appendFileSync(path.join(directory, filename), 'modified');
  assert.throws(
    () => inspectPackage(manifest, manifest.version, 'alpha', [record], directory),
    /integrity mismatch/
  );
});

test('packed release validation accepts a real npm-generated fixture tarball', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-sdk-pack-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const name of ['lib', 'bin']) fs.mkdirSync(path.join(directory, name));
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(directory, 'lib/index.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(directory, 'lib/index.d.ts'), 'export {};\n');
  fs.writeFileSync(path.join(directory, 'bin/headlamp-plugin.js'), 'console.log("fixture");\n');
  const result = spawnSync('npm', ['pack', '--json', '--ignore-scripts', '--offline'], {
    cwd: directory,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const records = JSON.parse(result.stdout);
  const inspected = inspectPackage(manifest, manifest.version, 'alpha', records, directory);
  assert.equal(inspected.filename, records[0].filename);
  assert.equal(inspected.integrity, records[0].integrity);
});

test('publish step rejects modified artifacts before invoking npm publish', t => {
  const workflow = fs.readFileSync(
    path.join(__dirname, '../workflows/publish-headlamp-plugin.yml'),
    'utf8'
  );
  const step = workflow
    .split('      - name: Verify artifact and publish through npm trusted publishing\n')[1]
    .split('\n  verify:')[0];
  const script = step.split('        run: |\n')[1].replace(/^          /gm, '');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-publish-fixture-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'sdk-release'));
  fs.mkdirSync(path.join(directory, 'bin'));
  const filename = 'fixture.tgz';
  fs.writeFileSync(path.join(directory, 'sdk-release', filename), 'modified');
  fs.writeFileSync(
    path.join(directory, 'bin/npm'),
    '#!/bin/sh\nprintf published > published-marker\n',
    { mode: 0o755 }
  );
  const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
    cwd: directory,
    env: {
      ...process.env,
      PATH: path.join(directory, 'bin') + path.delimiter + process.env.PATH,
      SDK_TARBALL: filename,
      SDK_INTEGRITY: 'sha512-wrong',
      SDK_NPM_TAG: 'alpha',
    },
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /integrity mismatch/);
  assert.equal(fs.existsSync(path.join(directory, 'published-marker')), false);
});

test('bundled npm must support trusted publishing and attestation output', t => {
  const workflow = fs.readFileSync(
    path.join(__dirname, '../workflows/publish-headlamp-plugin.yml'),
    'utf8'
  );
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-npm-version-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  function check(name, version) {
    const script = workflow
      .split(`      - name: ${name}\n`)[1]
      .split('\n      - ')[0]
      .split('        run: |\n')[1]
      .replace(/^          /gm, '');
    fs.writeFileSync(path.join(directory, 'npm'), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
      env: { ...process.env, PATH: directory + path.delimiter + process.env.PATH },
      encoding: 'utf8',
    });
    if (result.error) throw result.error;
    return result.status;
  }
  // Each check must compare versions numerically: 11.19.1 sorts before 11.5.1 as text.
  for (const [name, older, minimum, newer] of [
    ['Check npm supports trusted publishing', '11.4.2', '11.5.1', '11.19.1'],
    ['Check npm supports attestation output', '11.11.1', '11.12.0', '12.2.3'],
  ]) {
    assert.notEqual(check(name, older), 0, `${name} accepted npm ${older}`);
    assert.equal(check(name, minimum), 0, `${name} rejected npm ${minimum}`);
    assert.equal(check(name, newer), 0, `${name} rejected npm ${newer}`);
  }
});

test('verified provenance must identify the exact SDK source and authorized workflow', () => {
  const repository = 'https://github.com/kubernetes-sigs/headlamp';
  const statement = {
    predicate: {
      buildDefinition: {
        externalParameters: {
          workflow: {
            repository,
            ref: 'refs/heads/main',
            path: '.github/workflows/publish-headlamp-plugin.yml',
          },
        },
        resolvedDependencies: [
          { uri: `git+${repository}@refs/heads/main`, digest: { gitCommit: 'expected-commit' } },
        ],
      },
    },
  };
  function report(value) {
    return {
      invalid: [],
      missing: [],
      verified: [
        {
          name: manifest.name,
          version: manifest.version,
          attestationBundles: [
            {
              predicateType: 'https://slsa.dev/provenance/v1',
              bundle: {
                dsseEnvelope: { payload: Buffer.from(JSON.stringify(value)).toString('base64') },
              },
            },
          ],
        },
      ],
    };
  }
  verifyProvenance(report(statement), manifest.version, 'expected-commit');
  assert.throws(
    () => verifyProvenance(report(statement), manifest.version, 'different-commit'),
    /does not identify/
  );
  for (const field of ['repository', 'ref', 'path']) {
    const changed = structuredClone(statement);
    changed.predicate.buildDefinition.externalParameters.workflow[field] = 'unrelated';
    assert.throws(
      () => verifyProvenance(report(changed), manifest.version, 'expected-commit'),
      /does not identify/
    );
  }
  assert.throws(
    () =>
      verifyProvenance({ ...report(statement), verified: [] }, manifest.version, 'expected-commit'),
    /did not report/
  );
  assert.throws(
    () =>
      verifyProvenance(
        { ...report(statement), invalid: [{}] },
        manifest.version,
        'expected-commit'
      ),
    /invalid signatures/
  );
});

test('verification lockfile pins only the published SDK tarball and rejects bad metadata', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-sdk-verify-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const integrity = 'sha512-' + crypto.createHash('sha512').update('sdk-tarball').digest('base64');
  const tarball = `https://registry.npmjs.org/@kinvolk/headlamp-plugin/-/headlamp-plugin-${manifest.version}.tgz`;
  const metadata = { dist: { integrity, tarball } };

  prepareVerification(metadata, manifest.version, integrity, directory);

  const pkg = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(directory, 'package-lock.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, { '@kinvolk/headlamp-plugin': manifest.version });
  assert.equal(lock.lockfileVersion, 3);
  assert.deepEqual(Object.keys(lock.packages), ['', 'node_modules/@kinvolk/headlamp-plugin']);
  assert.deepEqual(lock.packages['node_modules/@kinvolk/headlamp-plugin'], {
    version: manifest.version,
    resolved: tarball,
    integrity,
  });

  // CLI mode matches prepareVerification
  const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-sdk-verify-cli-'));
  t.after(() => fs.rmSync(cliDir, { recursive: true, force: true }));
  const distFile = path.join(cliDir, 'published-dist.json');
  const outDir = path.join(cliDir, 'out');
  fs.mkdirSync(outDir);
  fs.writeFileSync(distFile, JSON.stringify(metadata));
  const cliResult = spawnSync(
    process.execPath,
    [path.join(__dirname, 'sdk-release.js'), 'prepare-verify', distFile, outDir],
    {
      env: { ...process.env, SDK_VERSION: manifest.version, SDK_INTEGRITY: integrity },
      encoding: 'utf8',
    }
  );
  if (cliResult.error) throw cliResult.error;
  assert.equal(cliResult.status, 0, cliResult.stderr);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(outDir, 'package-lock.json'), 'utf8')),
    lock
  );

  assert.throws(
    () => prepareVerification(metadata, '../0.15.0', integrity, directory),
    /exact SDK version/
  );
  assert.throws(
    () => prepareVerification(metadata, manifest.version, 'sha256-weak', directory),
    /SHA-512/
  );
  assert.throws(
    () =>
      prepareVerification(
        { dist: { integrity: 'sha512-' + 'A'.repeat(86) + '==', tarball } },
        manifest.version,
        integrity,
        directory
      ),
    /integrity mismatch/
  );
  for (const [badTarball, pattern] of [
    [`https://evil.example/@kinvolk/headlamp-plugin/-/headlamp-plugin-${manifest.version}.tgz`, /canonical npm registry/],
    [`http://registry.npmjs.org/@kinvolk/headlamp-plugin/-/headlamp-plugin-${manifest.version}.tgz`, /canonical npm registry/],
    [`https://user:pass@registry.npmjs.org/@kinvolk/headlamp-plugin/-/headlamp-plugin-${manifest.version}.tgz`, /credentials/],
    [`https://registry.npmjs.org/@kinvolk/headlamp-plugin/-/headlamp-plugin-0.14.0.tgz`, /does not match/],
    [`https://registry.npmjs.org/@kinvolk/headlamp-plugin/-/../headlamp-plugin-${manifest.version}.tgz`, /does not match/],
    [`${tarball}?extra=1`, /query parameters/],
    [`${tarball}#frag`, /fragment/],
  ]) {
    assert.throws(
      () => prepareVerification({ dist: { integrity, tarball: badTarball } }, manifest.version, integrity, directory),
      pattern
    );
  }
});

test('single-package verification lockfile installs via npm ci and rejects tampered tarballs', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-sdk-ci-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cacheDir = path.join(directory, 'cache');
  const pkgDir = path.join(directory, 'src');
  fs.mkdirSync(pkgDir);
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      ...manifest,
      dependencies: { 'uninstalled-transitive-dep': '^1.0.0' },
    })
  );
  const packResult = await execFileAsync(
    'npm',
    ['pack', '--json', '--ignore-scripts', '--offline', '--cache', cacheDir],
    { cwd: pkgDir }
  );
  const [{ filename }] = JSON.parse(packResult.stdout);
  const tarballBytes = fs.readFileSync(path.join(pkgDir, filename));
  const integrity = 'sha512-' + crypto.createHash('sha512').update(tarballBytes).digest('base64');

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(tarballBytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const { port } = server.address();
  const canonicalTarball = `https://registry.npmjs.org/@kinvolk/headlamp-plugin/-/headlamp-plugin-${manifest.version}.tgz`;
  const verifyDir = path.join(directory, 'verify');
  fs.mkdirSync(verifyDir);
  prepareVerification(
    { dist: { integrity, tarball: canonicalTarball } },
    manifest.version,
    integrity,
    verifyDir
  );
  const lockPath = path.join(verifyDir, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  lock.packages['node_modules/@kinvolk/headlamp-plugin'].resolved = `http://127.0.0.1:${port}/${filename}`;
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');

  await execFileAsync(
    'npm',
    [
      `--userconfig=${os.devNull}`,
      '--cache',
      cacheDir,
      'ci',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--fetch-retries=0',
    ],
    { cwd: verifyDir }
  );
  assert.equal(
    fs.existsSync(path.join(verifyDir, 'node_modules/@kinvolk/headlamp-plugin/package.json')),
    true
  );
  assert.equal(
    fs.existsSync(path.join(verifyDir, 'node_modules/uninstalled-transitive-dep')),
    false
  );

  // Tampered integrity must fail npm ci
  const tamperDir = path.join(directory, 'tamper');
  fs.mkdirSync(tamperDir);
  fs.copyFileSync(path.join(verifyDir, 'package.json'), path.join(tamperDir, 'package.json'));
  lock.packages['node_modules/@kinvolk/headlamp-plugin'].integrity =
    'sha512-' + 'A'.repeat(86) + '==';
  fs.writeFileSync(path.join(tamperDir, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
  await assert.rejects(
    execFileAsync(
      'npm',
      [
        `--userconfig=${os.devNull}`,
        '--cache',
        cacheDir,
        'ci',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--fetch-retries=0',
      ],
      { cwd: tamperDir }
    ),
    /EINTEGRITY/
  );
});
