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

/** GitHub Actions run fields needed to trust a desktop artifact source. */
interface BuildRun {
  /** Workflow path identifying the producing platform. */
  path: string;
  /** Trigger event; only explicit workflow dispatches are eligible. */
  event: string;
  /** Final result, or `null` while the run is still in progress. */
  conclusion: string | null;
  /** Release branch or tag name used for the dispatch. */
  head_branch: string;
  /** Exact commit built by the run. */
  head_sha: string;
}

/** A release attachment that can be downloaded by ID and matched to a manifest entry. */
interface Asset {
  /** GitHub asset ID, distinct from the parent release ID. */
  id: number;
  /** Uploaded basename, including any extension. */
  name: string;
}

const staging = 'flattened-artifacts';
const work = 'temp-checksums';
/**
 * @returns The combined provenance filename for `RELEASE_NAME`.
 */
const provenanceName = () => `headlamp-${releaseVersion()}.intoto.jsonl`;
/**
 * @returns The GitHub REST API path prefix for `GITHUB_REPOSITORY`.
 */
const endpoint = () => `repos/${env('GITHUB_REPOSITORY')}`;

/**
 * Resolve a release ref on origin, peeling annotated tags when possible.
 *
 * @param ref - Fully qualified branch or tag ref.
 * @returns The remote commit SHA, or `undefined` if the ref is absent.
 */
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

/**
 * Check comma-separated `RUN_IDS` for one successful dispatch per selected platform
 * on a common `RELEASE_NAME` ref and commit. `FORCE` repairs require an existing tag.
 * Export `EXPECTED_SOURCE_SHA` and the platform-to-run JSON map `VALIDATED_RUNS`.
 */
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

/**
 * Split downloaded `artifacts` into build provenance and flat desktop payloads
 * for `RELEASE_NAME`. Reject duplicate basenames and unexpected platform files;
 * omit blockmaps and prerelease MSIs.
 */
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

/**
 * Read all asset pages before making any changes to the release.
 *
 * @param id - GitHub release ID in the workflow repository.
 * @returns All attachments, or an empty list for a release with no uploads.
 */
function listAssets(id: number): Asset[] {
  const result = githubText('--paginate', `${endpoint()}/releases/${id}/assets`, '--jq', '.[]');
  return result ? result.split('\n').map(line => JSON.parse(line)) : [];
}

/**
 * Request asset contents rather than the GitHub JSON descriptor.
 *
 * @param asset - Attachment selected from the release listing.
 * @returns Header and endpoint arguments for `gh api`.
 */
function downloadArgs(asset: Asset): string[] {
  return ['-H', 'Accept: application/octet-stream', `${endpoint()}/releases/assets/${asset.id}`];
}

/**
 * Buffer a small release file using the retryable GitHub reader.
 *
 * @param asset - Checksum manifest or provenance bundle.
 * @returns The downloaded bytes without text conversion.
 */
function metadata(asset: Asset): Buffer {
  return githubGet(...downloadArgs(asset));
}

/**
 * Pin the unique release matching `RELEASE_NAME` as `RELEASE_ID`. Save its asset
 * list and current checksums alongside deduplicated old and incoming provenance
 * in `temp-checksums` for verification.
 */
function collect(): void {
  const version = releaseVersion();
  const releases: {
    /** Stable API identifier used for subsequent reads and uploads. */
    id: number;
    /** Release tag matched against the requested version, including `v`. */
    tag_name: string;
  }[] = JSON.parse(githubText('--paginate', '--slurp', `${endpoint()}/releases`)).flat();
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

/**
 * Hash large installers incrementally rather than buffering them.
 *
 * @param stream - Local file contents or a download's stdout.
 * @returns The lowercase hexadecimal SHA-256 of the consumed bytes.
 */
async function digest(stream: NodeJS.ReadableStream): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Wait for both the hash and a successful download so a partial file cannot count.
 *
 * @param asset - Existing payload not replaced by the selected builds.
 * @returns The downloaded payload's hexadecimal SHA-256.
 */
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

/**
 * Reconcile staged and retained payloads with the manifest, checking for missing
 * or extra files. Write `verified.json` only after verifying build provenance
 * for the proposed digests against `EXPECTED_SOURCE_SHA`.
 */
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

/**
 * Upload to the pinned `RELEASE_ID` for `RELEASE_NAME`, allowing changes to a
 * published release only with `FORCE`. Payload updates invalidate the old signature.
 *
 * @param final - Upload provenance then the new signature instead of payloads and checksums.
 */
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

/**
 * Wait for the checksum manifest on `RELEASE_ID`. Save its exact bytes for signing
 * only if every entry matches `verified.json` and none are missing.
 */
async function checksums(): Promise<void> {
  const id = Number(env('RELEASE_ID'));
  /**
   * @returns All `checksums.txt` matches from a fresh listing, including duplicates.
   */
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
  /** Download `VALIDATED_RUNS` from `GITHUB_REPOSITORY` into per-platform artifact directories. */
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
  /** Replace staged payloads and regenerate the release manifest. */
  upload: () => upload(false),
  /** Attach provenance and the signature without regenerating the signed manifest. */
  metadata: () => upload(true),
});
