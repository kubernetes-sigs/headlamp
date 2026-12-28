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

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const CANONICAL_REPOSITORY_URL = 'https://github.com/kubernetes-sigs/headlamp.git';
const WORKFLOW_PATH = '.github/workflows/prepare-package-release.yml';

const PACKAGES = Object.freeze({
  'headlamp-plugin': Object.freeze({
    directory: 'plugins/headlamp-plugin',
    packageName: '@kinvolk/headlamp-plugin',
    archivePrefix: 'kinvolk-headlamp-plugin',
    tagPrefix: 'headlamp-plugin',
    requiredFiles: ['package.json', 'lib/index.js', 'lib/index.d.ts', 'bin/headlamp-plugin.js'],
  }),
  pluginctl: Object.freeze({
    directory: 'plugins/pluginctl',
    packageName: '@headlamp-k8s/pluginctl',
    archivePrefix: 'headlamp-k8s-pluginctl',
    tagPrefix: 'pluginctl',
    requiredFiles: ['package.json', 'dist/index.js', 'dist/index.d.ts', 'dist/bin/pluginctl.js'],
  }),
});

function isValidReleaseVersion(version) {
  if (
    typeof version !== 'string' ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(version)
  ) {
    return false;
  }
  const prerelease = version.split('-').slice(1).join('-');
  if (!prerelease) return true;
  return !prerelease
    .split('.')
    .some(part => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0'));
}

/**
 * Validate the package identity against its lockfile and repository metadata.
 * @param {string} pkgKey - Package key in PACKAGES.
 * @param {object} manifest - Parsed package.json at the release commit.
 * @param {object} lock - Parsed lockfile containing the root package entry.
 * @returns The validated package, canonical tag and archive, required files and
 *   releaseTitle. The title, unlike the Git tag, must be ignored by legacy desktop updaters.
 */
function parseReleaseInfo(pkgKey, manifest, lock) {
  if (!Object.hasOwn(PACKAGES, pkgKey)) {
    throw new Error(
      `Unsupported package "${pkgKey}"; expected one of: ${Object.keys(PACKAGES).join(', ')}`
    );
  }
  const spec = PACKAGES[pkgKey];
  if (manifest?.name !== spec.packageName) {
    throw new Error(`Expected package name ${spec.packageName}, found ${manifest?.name}`);
  }
  if (!isValidReleaseVersion(manifest.version)) {
    throw new Error(`Invalid release version "${manifest.version}" without build metadata`);
  }
  const repo = manifest.repository;
  if (
    !repo ||
    repo.type !== 'git' ||
    repo.url !== CANONICAL_REPOSITORY_URL ||
    repo.directory !== spec.directory
  ) {
    throw new Error(
      `Package repository metadata must identify ${CANONICAL_REPOSITORY_URL} (${spec.directory})`
    );
  }
  if (
    lock?.packages?.['']?.name !== manifest.name ||
    lock?.packages?.['']?.version !== manifest.version
  ) {
    throw new Error('package.json and package-lock.json name/version disagree');
  }
  return {
    pkg: pkgKey,
    /** Older clients ignore the `headlamp-` prefix instead of parsing this as an app version. */
    releaseTitle: `${pkgKey === 'pluginctl' ? 'headlamp-pluginctl' : pkgKey} ${manifest.version}`,
    directory: spec.directory,
    packageName: manifest.name,
    version: manifest.version,
    tag: `${spec.tagPrefix}-${manifest.version}`,
    archive: `${spec.archivePrefix}-${manifest.version}.tgz`,
    requiredFiles: spec.requiredFiles,
  };
}

async function releaseInfo(root, pkgKey) {
  if (!Object.hasOwn(PACKAGES, pkgKey)) {
    throw new Error(
      `Unsupported package "${pkgKey}"; expected one of: ${Object.keys(PACKAGES).join(', ')}`
    );
  }
  const spec = PACKAGES[pkgKey];
  const segments = spec.directory.split('/');
  let cursor = path.resolve(root);
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const stat = await fsp.lstat(cursor);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(
        `Package directory ${spec.directory} must be a real directory, not a symlink`
      );
    }
  }
  const manifest = JSON.parse(await fsp.readFile(path.join(cursor, 'package.json'), 'utf8'));
  const lock = JSON.parse(await fsp.readFile(path.join(cursor, 'package-lock.json'), 'utf8'));
  return parseReleaseInfo(pkgKey, manifest, lock);
}

function assertExpectedSource(source, expectedSource = '') {
  if (!expectedSource) {
    return;
  }
  if (!/^[a-f0-9]{40}$/.test(source)) {
    throw new Error('Expected the 40-character workflow source commit SHA');
  }
  if (!/^[a-f0-9]{40}$/.test(expectedSource)) {
    throw new Error('Expected expected_source to be a 40-character lowercase hex commit SHA');
  }
  if (expectedSource !== source) {
    throw new Error(
      `Workflow source commit ${source} does not match expected_source ${expectedSource}`
    );
  }
}

async function stageRelease(root, pkgKey, source, packJsonPath, outputDir) {
  if (!/^[a-f0-9]{40}$/.test(source)) {
    throw new Error('Expected the 40-character workflow source commit SHA');
  }
  const info = await releaseInfo(root, pkgKey);
  const records = JSON.parse(await fsp.readFile(packJsonPath, 'utf8'));
  if (!Array.isArray(records) || records.length !== 1) {
    throw new Error('Expected npm pack --json to produce exactly one package record');
  }
  const record = records[0];
  if (
    record.name !== info.packageName ||
    record.version !== info.version ||
    record.filename !== info.archive
  ) {
    throw new Error(`Packed archive metadata does not match expected ${info.archive}`);
  }
  for (const required of info.requiredFiles) {
    if (!Array.isArray(record.files) || !record.files.some(file => file.path === required)) {
      throw new Error(`Packed archive ${info.archive} is missing required file ${required}`);
    }
  }
  const files = (await fsp.readdir(outputDir)).sort();
  if (files.length !== 1 || files[0] !== info.archive) {
    throw new Error(`Staging directory must contain only ${info.archive}`);
  }
  const bytes = await fsp.readFile(path.join(outputDir, info.archive));
  if (bytes.length === 0) {
    throw new Error('Packed archive is empty');
  }
  const integrity = 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64');
  if (record.integrity !== integrity) {
    throw new Error('Packed archive integrity does not match npm pack output');
  }
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const metadata = {
    pkg: info.pkg,
    packageName: info.packageName,
    version: info.version,
    tag: info.tag,
    archive: info.archive,
    source,
    sha256,
    integrity,
  };
  await fsp.writeFile(
    path.join(outputDir, 'release.json'),
    JSON.stringify(metadata, null, 2) + '\n'
  );
  console.log(`Staged ${info.tag}: ${info.archive} SHA256:${sha256}`);
  return metadata;
}

function command(program, args) {
  return execFileSync(program, args, { maxBuffer: 128 * 1024 * 1024, timeout: 300_000 });
}

/**
 * Stage or verify the signed archive on a draft without making the release public.
 * @param {object} options - Inputs from the trusted build and publishing job.
 * @param {string} options.root - Workflow checkout used to validate the package.
 * @param {string} options.directory - Downloaded archive, metadata and bundle directory.
 * @param {string} options.pkgKey - Selected package key.
 * @param {string} options.repository - GitHub owner/repository receiving the draft.
 * @param {string} options.source - Full SHA of the workflow checkout.
 * @param {string} [options.expectedSource] - Commit pinned by the release launcher.
 * @param {Function} [run] - Command runner for GitHub and signature verification.
 * @returns A promise resolving to the verified package metadata and integrity hashes.
 */
async function publishRelease(
  { root, directory, pkgKey, repository, source, expectedSource = '' },
  run = command
) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(source)) {
    throw new Error('Expected GITHUB_REPOSITORY and the workflow source SHA');
  }
  assertExpectedSource(source, expectedSource);
  const info = await releaseInfo(root, pkgKey);
  const recorded = JSON.parse(await fsp.readFile(path.join(directory, 'release.json'), 'utf8'));
  const archivePath = path.join(directory, info.archive);
  const bytes = await fsp.readFile(archivePath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const integrity = 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64');
  const expectedMetadata = {
    pkg: info.pkg,
    packageName: info.packageName,
    version: info.version,
    tag: info.tag,
    archive: info.archive,
    source,
    sha256,
    integrity,
  };
  if (JSON.stringify(recorded) !== JSON.stringify(expectedMetadata)) {
    throw new Error(
      'Build artifact metadata does not match the workflow source, package, or archive'
    );
  }
  const bundlePath = path.join(directory, `${info.archive}.intoto.jsonl`);
  const signaturePath = path.join(directory, `${info.archive}.sigstore.json`);
  const identity = `https://github.com/${repository}/${WORKFLOW_PATH}@refs/heads/main`;
  const verifySignature = (archive, signature) =>
    run('cosign', [
      'verify-blob',
      archive,
      '--bundle',
      signature,
      '--certificate-identity',
      identity,
      '--certificate-oidc-issuer',
      'https://token.actions.githubusercontent.com',
    ]);
  const verifyProvenance = (archive, bundle) =>
    run('gh', [
      'attestation',
      'verify',
      archive,
      '--repo',
      repository,
      '--bundle',
      bundle,
      '--cert-identity',
      identity,
      '--source-digest',
      source,
      '--source-ref',
      'refs/heads/main',
    ]);
  verifyProvenance(archivePath, bundlePath);

  const endpoint = `repos/${repository}`;
  const api = (...args) => JSON.parse(run('gh', ['api', ...args]).toString());

  const verifySignedTag = (expectedTagSha = null) => {
    const refs = api(`${endpoint}/git/matching-refs/tags/${info.tag}`);
    const tagRef = refs.find(ref => ref.ref === `refs/tags/${info.tag}`);
    if (!tagRef) {
      throw new Error(
        `Release tag ${info.tag} does not exist; create and push a signed tag ` +
          `(git tag -s ${info.tag} ${source} -m "${info.pkg} ${info.version}" ` +
          `&& git push origin refs/tags/${info.tag}) before running this workflow`
      );
    }
    if (tagRef.object?.type !== 'tag' || !/^[a-f0-9]{40}$/.test(tagRef.object?.sha ?? '')) {
      throw new Error(
        `Release tag ${info.tag} must be a signed annotated tag (found ${
          tagRef.object?.type ?? 'unknown'
        })`
      );
    }
    if (expectedTagSha && tagRef.object.sha !== expectedTagSha) {
      throw new Error('Release tag changed during preparation');
    }
    const tagObject = api(`${endpoint}/git/tags/${tagRef.object.sha}`);
    if (tagObject.tag !== info.tag) {
      throw new Error(`Release tag object name ${tagObject.tag} does not match ${info.tag}`);
    }
    if (tagObject.object?.type !== 'commit' || tagObject.object?.sha !== source) {
      throw new Error('Existing release tag points to a different source commit');
    }
    if (tagObject.verification?.verified !== true) {
      throw new Error(
        `Release tag ${info.tag} signature is not verified by GitHub (reason: ${
          tagObject.verification?.reason ?? 'unknown'
        })`
      );
    }
    return tagRef.object.sha;
  };

  const releases = api('--paginate', '--slurp', `${endpoint}/releases?per_page=100`).flat();
  const matches = releases.filter(release => release.tag_name === info.tag);
  if (matches.length > 1) throw new Error('Multiple releases have the requested tag');
  let release = matches[0];
  if (release && !release.draft) throw new Error('Refusing to modify a published release');

  const tagSha = verifySignedTag();

  const isPrerelease = info.version.includes('-');
  if (!release) {
    if (expectedSource) {
      throw new Error(
        `Expected pre-existing draft release ${info.tag} for expected_source ${expectedSource}`
      );
    }
    release = api(
      '--method',
      'POST',
      `${endpoint}/releases`,
      '-f',
      `tag_name=${info.tag}`,
      '-f',
      `target_commitish=${source}`,
      '-f',
      `name=${info.releaseTitle}`,
      '-F',
      'draft=true',
      '-F',
      `prerelease=${isPrerelease}`,
      '-f',
      'make_latest=false',
      '-f',
      `body=Prepared from ${source}.\n\nPackage: ${info.packageName}@${info.version}\nArchive: ${info.archive}\nSHA256: ${sha256}\nIntegrity: ${integrity}\n\nReview release notes before publishing.`
    );
  }
  if (
    !Number.isSafeInteger(release.id) ||
    !release.draft ||
    release.tag_name !== info.tag ||
    release.prerelease !== isPrerelease
  ) {
    throw new Error('Unexpected release response');
  }

  const listAssets = () =>
    api('--paginate', '--slurp', `${endpoint}/releases/${release.id}/assets?per_page=100`).flat();
  const getRelease = () => api(`${endpoint}/releases/${release.id}`);
  const expectedNames = [
    info.archive,
    `${info.archive}.sigstore.json`,
    `${info.archive}.intoto.jsonl`,
  ];
  let assets = listAssets();
  if (
    assets.some(asset => !expectedNames.includes(asset.name)) ||
    new Set(assets.map(asset => asset.name)).size !== assets.length
  ) {
    throw new Error('Draft has unexpected or duplicate assets; inspect it before rerunning');
  }

  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'package-release-'));
  const download = async asset => {
    if (asset.state !== 'uploaded') throw new Error(`Incomplete upload: ${asset.name}`);
    const outPath = path.join(temp, asset.name);
    await fsp.writeFile(
      outPath,
      run('gh', [
        'api',
        '-H',
        'Accept: application/octet-stream',
        `${endpoint}/releases/assets/${asset.id}`,
      ])
    );
    return outPath;
  };

  try {
    for (const asset of assets) {
      if (asset.state === 'starter' && asset.size === 0) continue;
      const downloaded = await download(asset);
      if (asset.name === info.archive) {
        if (!(await fsp.readFile(downloaded)).equals(bytes)) {
          throw new Error(
            'Draft archive differs from this build; rerun only failed jobs to reuse the original build artifact'
          );
        }
      } else if (asset.name.endsWith('.sigstore.json')) {
        verifySignature(archivePath, downloaded);
      } else {
        verifyProvenance(archivePath, downloaded);
      }
    }

    for (const starter of assets.filter(asset => asset.state === 'starter' && asset.size === 0)) {
      const current = getRelease();
      const attached = listAssets().find(asset => asset.id === starter.id);
      if (
        !current.draft ||
        current.tag_name !== info.tag ||
        !attached ||
        attached.name !== starter.name ||
        attached.state !== 'starter' ||
        attached.size !== 0
      ) {
        throw new Error(
          'Release or incomplete asset changed during recovery; inspect the draft before rerunning'
        );
      }
      verifySignedTag(tagSha);
      run('gh', ['api', '--method', 'DELETE', `${endpoint}/releases/assets/${starter.id}`]);
    }

    const snapshot = entries =>
      JSON.stringify(
        entries.map(({ download_count, ...attachment }) => attachment).sort((a, b) => a.id - b.id)
      );
    const completed = assets.filter(asset => asset.state === 'uploaded');
    assets = listAssets();
    if (snapshot(assets) !== snapshot(completed)) {
      throw new Error('Draft assets changed during recovery; inspect the draft before rerunning');
    }

    if (!assets.some(asset => asset.name.endsWith('.sigstore.json'))) {
      run('cosign', ['sign-blob', '--yes', '--bundle', signaturePath, archivePath]);
      verifySignature(archivePath, signaturePath);
    }

    for (const name of expectedNames) {
      if (assets.some(asset => asset.name === name)) continue;
      const current = getRelease();
      if (!current.draft || current.tag_name !== info.tag) {
        throw new Error('Release changed during preparation');
      }
      run('gh', ['release', 'upload', info.tag, path.join(directory, name), '--repo', repository]);
    }

    const finalRelease = getRelease();
    const finalAssets = listAssets();
    if (
      !finalRelease.draft ||
      finalRelease.tag_name !== info.tag ||
      finalAssets.length !== expectedNames.length ||
      expectedNames.some(name => finalAssets.filter(asset => asset.name === name).length !== 1) ||
      snapshot(
        finalAssets.filter(asset => assets.some(previous => previous.name === asset.name))
      ) !== snapshot(assets)
    ) {
      throw new Error('Release changed during preparation or an attachment is missing');
    }
    verifySignedTag(tagSha);

    for (const asset of finalAssets) await download(asset);
    if (!(await fsp.readFile(path.join(temp, info.archive))).equals(bytes)) {
      throw new Error('Uploaded archive differs from the build');
    }
    verifySignature(
      path.join(temp, info.archive),
      path.join(temp, `${info.archive}.sigstore.json`)
    );
    verifyProvenance(
      path.join(temp, info.archive),
      path.join(temp, `${info.archive}.intoto.jsonl`)
    );

    console.log(
      `Verified draft ${info.tag}\nPackage: ${info.packageName}@${info.version}\nArchive: ${info.archive}\nSHA256: ${sha256}\nIntegrity: ${integrity}`
    );
    return expectedMetadata;
  } finally {
    await fsp.rm(temp, { recursive: true, force: true });
  }
}

async function main() {
  const mode = process.argv[2];
  if (mode === 'validate') {
    const [, , , pkgKey, outputDir, source] = process.argv;
    assertExpectedSource(source ?? process.env.GITHUB_SHA, process.env.EXPECTED_SOURCE);
    const info = await releaseInfo(process.cwd(), pkgKey);
    await fsp.mkdir(outputDir, { recursive: false });
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(
        process.env.GITHUB_OUTPUT,
        `directory=${info.directory}\narchive=${info.archive}\ntag=${info.tag}\nversion=${info.version}\n`
      );
    }
    console.log(JSON.stringify(info));
  } else if (mode === 'stage') {
    const [, , , pkgKey, source, packJsonPath, outputDir] = process.argv;
    assertExpectedSource(source, process.env.EXPECTED_SOURCE);
    const metadata = await stageRelease(process.cwd(), pkgKey, source, packJsonPath, outputDir);
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(
        process.env.GITHUB_OUTPUT,
        `archive=${metadata.archive}\ntag=${metadata.tag}\nsha256=${metadata.sha256}\nintegrity=${metadata.integrity}\n`
      );
    }
  } else if (mode === 'publish') {
    const [, , , directory] = process.argv;
    await publishRelease({
      root: process.cwd(),
      directory,
      pkgKey: process.env.PACKAGE,
      repository: process.env.GITHUB_REPOSITORY,
      source: process.env.GITHUB_SHA,
      expectedSource: process.env.EXPECTED_SOURCE ?? '',
    });
  } else {
    throw new Error(
      'Usage: package-release.js validate <package> <outputDir> [sourceSha] | stage <package> <sourceSha> <packJson> <outputDir> | publish <artifactDir>'
    );
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  PACKAGES,
  WORKFLOW_PATH,
  isValidReleaseVersion,
  parseReleaseInfo,
  assertExpectedSource,
  releaseInfo,
  stageRelease,
  publishRelease,
};
