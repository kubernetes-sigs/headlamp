// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import timers from 'node:timers/promises';
import { optionalReleaseAssetNames, requiredDesktopAssets } from '../utils/github.js';
import {
  checkUploadedManifest,
  parseChecksums,
  verifyBuildProvenance,
} from '../utils/provenance.js';
import { isPrereleaseVersion } from '../utils/version.js';
import { isPractice, selectRepository } from '../utils/repository.js';
import { checkNotarization } from './checks.js';
import { env, githubGet, githubText, output, read, releaseVersion, run, step } from './common.js';

interface BuildRun {
  path: string;
  event: string;
  conclusion: string | null;
  head_branch: string;
  head_sha: string;
}

interface Asset {
  id: number;
  name: string;
}

const staging = 'flattened-artifacts';
const work = 'temp-checksums';
const provenanceName = () => `headlamp-${releaseVersion()}.intoto.jsonl`;
const endpoint = () => `repos/${env('GITHUB_REPOSITORY')}`;

/** Resolve annotated and lightweight release tags before considering a moving release branch. */
function remoteCommit(ref: string): string | undefined {
  const refs = new Map(
    read('git', 'ls-remote', 'origin', ref, `${ref}^{}`)
      .split('\n')
      .map(line => {
        const [sha, name] = line.split('\t');
        return [name, sha];
      })
  );
  return refs.get(`${ref}^{}`) || refs.get(ref);
}

/** Accept a single successful dispatch per platform from one immutable source revision. */
function validateRuns(): void {
  const version = releaseVersion();
  const ids = env('RUN_IDS')
    .split(',')
    .map(value => value.trim());
  if (ids.length > 3 || ids.some(id => !/^[1-9]\d*$/.test(id))) {
    throw new Error('Expected one to three numeric workflow run IDs.');
  }
  let commit = remoteCommit(`refs/tags/v${version}`);
  if (env('FORCE') === 'true' && !commit)
    throw new Error(`A repair requires the existing tag v${version}.`);
  const platforms = new Map<string, string>();
  let branch: string | undefined;
  for (const id of ids) {
    const url = `${endpoint()}/actions/runs/${id}`;
    const build: BuildRun = JSON.parse(githubText(url));
    if (build.conclusion !== 'success' || build.event !== 'workflow_dispatch') {
      throw new Error(`Run ${id} was not a successful workflow dispatch.`);
    }
    const platform = /^\.github\/workflows\/app-artifacts-(linux|mac|win)\.yml$/.exec(
      build.path
    )?.[1];
    if (!platform) {
      throw new Error(`Unexpected workflow for run ${id}: ${build.path}`);
    }
    if (platforms.has(platform)) throw new Error(`Duplicate platform for run ${id}: ${build.path}`);
    platforms.set(platform, id);
    if (
      ![`hl-rc-${version}`, `rc-${version}`, `v${version}`].includes(build.head_branch) ||
      (branch && branch !== build.head_branch)
    ) {
      throw new Error(`Run ${id} is not on the same release ref for ${version}.`);
    }
    branch = build.head_branch;
    if (!commit && branch !== `v${version}`) commit = remoteCommit(`refs/heads/${branch}`);
    if (!commit || build.head_sha !== commit) {
      throw new Error(
        `Run ${id} used ${build.head_sha}; expected ${commit || 'a matching remote release ref'}.`
      );
    }
    if (!isPractice() && platform === 'mac') {
      const jobs = githubText(
        '--paginate',
        `${url}/jobs?per_page=100`,
        '--jq',
        '.jobs[] | select(.conclusion == "success") | .name'
      ).split('\n');
      checkNotarization(id, jobs);
    }
  }
  if (!commit) throw new Error('No build source was validated.');
  output('EXPECTED_SOURCE_SHA', commit, 'GITHUB_ENV');
  output('VALIDATED_RUNS', JSON.stringify(Object.fromEntries(platforms)), 'GITHUB_ENV');
}

/** Flatten regular files only. Colliding basenames would hide which build supplied a payload. */
function prepare(): void {
  const version = releaseVersion();
  const prerelease = isPrereleaseVersion(version);
  const allowed = requiredDesktopAssets(version);
  for (const name of optionalReleaseAssetNames(version)) allowed.set(name, 'win');
  const names = new Set<string>();
  mkdirSync(staging, { recursive: true });
  mkdirSync('provenance', { recursive: true });
  for (const entry of readdirSync('artifacts', { recursive: true, withFileTypes: true })) {
    const name = entry.name;
    if (
      !entry.isFile() ||
      name.startsWith('.') ||
      entry.parentPath.split('/').some(part => part.startsWith('.'))
    )
      continue;
    if (names.has(name)) throw new Error(`Duplicate artifact filename: ${name}`);
    names.add(name);
    if (name.endsWith('.blockmap') || (prerelease && /\.msi$/i.test(name))) continue;
    const destination = name.endsWith('.intoto.jsonl') ? 'provenance' : staging;
    if (destination === staging) {
      const platform = relative('artifacts', entry.parentPath).split(sep)[0];
      if (!allowed.has(name))
        throw new Error(`Unexpected desktop artifact for v${version}: ${name}`);
      if (allowed.get(name) !== platform)
        throw new Error(`Unexpected ${platform} build payload: ${name}`);
    }
    copyFileSync(join(entry.parentPath, name), join(destination, name));
  }
  if (!readdirSync(staging).length) throw new Error('No artifacts found to upload.');
}

/** Include every asset page and fail before mutation if the listing is incomplete. */
function listAssets(id: number): Asset[] {
  const result = githubText('--paginate', `${endpoint()}/releases/${id}/assets`, '--jq', '.[]');
  return result ? result.split('\n').map(line => JSON.parse(line)) : [];
}

function downloadArgs(asset: Asset): string[] {
  return ['-H', 'Accept: application/octet-stream', `${endpoint()}/releases/assets/${asset.id}`];
}

function metadata(asset: Asset): Buffer {
  return githubGet(...downloadArgs(asset));
}

/** Pin the unique draft or repair target by tag, and merge retained and incoming build bundles. */
function collect(): void {
  const version = releaseVersion();
  const releases: { id: number; tag_name: string }[] = JSON.parse(
    githubText('--paginate', '--slurp', `${endpoint()}/releases`)
  ).flat();
  const matches = releases.filter(release => release.tag_name === `v${version}`);
  if (matches.length !== 1 || !Number.isSafeInteger(matches[0].id) || matches[0].id <= 0) {
    throw new Error(`Expected exactly one release with tag v${version}.`);
  }
  const id = matches[0].id;
  const assets = listAssets(id);
  const manifest = assets.find(asset => asset.name === 'checksums.txt');
  const old = assets.find(asset => asset.name === provenanceName());
  const incoming = readdirSync('provenance').filter(name => name.endsWith('.intoto.jsonl'));
  if (!incoming.length) throw new Error('Missing build provenance from the selected runs.');
  const bundles = [
    old ? metadata(old).toString('utf8') : '',
    ...incoming.map(file => readFileSync(join('provenance', file), 'utf8')),
  ];
  const lines = new Set(bundles.flatMap(text => text.split(/\r?\n/)).filter(line => line.trim()));
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'release-assets.json'), JSON.stringify(assets));
  writeFileSync(join(work, 'current-checksums.txt'), manifest ? metadata(manifest) : '');
  writeFileSync(join(work, provenanceName()), [...lines].join('\n') + '\n');
  output('RELEASE_ID', String(id), 'GITHUB_ENV');
}

/** Stream large installers instead of buffering them. A partial download must never count. */
async function digest(stream: NodeJS.ReadableStream): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

async function retainedDigest(asset: Asset): Promise<string> {
  const download = spawn('gh', ['api', ...downloadArgs(asset)], {
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 10 * 60 * 1000,
  });
  const success = new Promise<void>((resolve, reject) => {
    download.once('error', reject);
    download.once('close', code =>
      code === 0 ? resolve() : reject(new Error(`Failed to download ${asset.name}`))
    );
  });
  const [hash] = await Promise.all([digest(download.stdout), success]);
  return hash;
}

/** Match the proposed manifest in both directions, then verify the exact digests and commit. */
async function verify(): Promise<void> {
  const expected = parseChecksums(readFileSync(join(work, 'current-checksums.txt')));
  const incoming = new Set(readdirSync(staging));
  const present = new Set(incoming);
  for (const file of incoming)
    expected.set(file, await digest(createReadStream(join(staging, file))));
  const assets: Asset[] = JSON.parse(readFileSync(join(work, 'release-assets.json'), 'utf8'));
  const prerelease = isPrereleaseVersion(releaseVersion());
  for (const asset of assets) {
    const { name } = asset;
    if (prerelease && /\.msi$/i.test(name))
      throw new Error(`Remove prerelease MSI ${name} and its checksum before retrying.`);
    if (
      incoming.has(name) ||
      ['checksums.txt', 'checksums.txt.sigstore.json', provenanceName()].includes(name)
    )
      continue;
    if (expected.get(name) !== (await retainedDigest(asset))) {
      throw new Error(
        `Retained asset ${name} is missing from checksums.txt or has a different digest. Include its build run ID.`
      );
    }
    present.add(name);
  }
  for (const name of expected.keys()) {
    if (!present.has(name))
      throw new Error(
        `Asset ${name} listed in checksums.txt is missing. Include its build run ID.`
      );
  }
  try {
    verifyBuildProvenance(
      expected.values(),
      readFileSync(join(work, provenanceName())),
      env('EXPECTED_SOURCE_SHA'),
      join(work, 'bundle.json')
    );
  } catch (error) {
    throw new Error(
      `No verified build provenance: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  writeFileSync(join(work, 'verified.json'), JSON.stringify([...expected]));
}

/** The uploader invalidates the old signature first; restore it last, after provenance. */
function upload(final: boolean): void {
  const files = final
    ? [join(work, provenanceName()), join(work, 'checksums.txt.sigstore.json')]
    : readdirSync(staging).map(name => join(staging, name));
  run(
    process.execPath,
    'app/scripts/push-release-assets/push-release-assets.js',
    '--release-id',
    env('RELEASE_ID'),
    ...(env('FORCE') === 'true' ? ['--force'] : []),
    ...(final ? ['--skip-checksums'] : []),
    releaseVersion(),
    ...files.map(file => resolve(file))
  );
}

/** Only sign a downloaded manifest that exactly matches the previously verified payloads. */
async function checksums(): Promise<void> {
  const id = Number(env('RELEASE_ID'));
  const manifests = () => listAssets(id).filter(asset => asset.name === 'checksums.txt');
  let matches = manifests();
  for (let attempt = 0; !matches.length && attempt < 3; attempt++) {
    await timers.setTimeout(1000 * 2 ** attempt);
    matches = manifests();
  }
  if (matches.length !== 1) throw new Error('Expected one uploaded checksum manifest.');
  const bytes = metadata(matches[0]);
  const verified: [string, string][] = JSON.parse(
    readFileSync(join(work, 'verified.json'), 'utf8')
  );
  checkUploadedManifest(bytes, new Map(verified));
  writeFileSync(join(work, 'checksums.txt'), bytes);
}

selectRepository();
await step({
  validate: validateRuns,
  download: () => {
    const runs: Record<string, string> = JSON.parse(env('VALIDATED_RUNS'));
    for (const [platform, id] of Object.entries(runs))
      run(
        'gh',
        'run',
        'download',
        id,
        '--repo',
        env('GITHUB_REPOSITORY'),
        '--dir',
        `artifacts/${platform}`
      );
  },
  prepare,
  collect,
  verify,
  checksums,
  upload: () => upload(false),
  metadata: () => upload(true),
});
