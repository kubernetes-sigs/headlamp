// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import * as semver from 'semver';
import { imageVerificationArgs } from '../utils/github.js';
import { upstream } from '../utils/repository.js';
import { isPrereleaseVersion, isValidVersion } from '../utils/version.js';
import { checkChartLayers } from './checks.js';
import { env, githubText, output, read, run, step } from './common.js';
import { openUpdatePR } from './update-pr.js';
import { publishChart } from './chart-release.js';

const packages = '.cr-release-packages';
const attestations = '.cr-release-attest';

/** Helm chart metadata shared by the packaging and distribution steps. */
interface Chart {
  /** Repository-relative directory containing `Chart.yaml`. */
  directory: string;
  /** Chart name, which must match the directory basename. */
  name: string;
  /** Package version used in chart tags, archive names and OCI references. */
  version: string;
  /** Headlamp version whose release and image must be verified. */
  appVersion: string;
  /** GitHub release notes, defaulting to the chart name. */
  description: string;
}

/**
 * Parse the `Chart.yaml` files under `charts` with the runner's YAML parser
 * to preserve quoted versions. Reject mismatched chart and directory names.
 *
 * @returns Metadata for each chart in the checkout.
 */
function charts(): Chart[] {
  return readdirSync('charts')
    .filter(name => existsSync(`charts/${name}/Chart.yaml`))
    .map(directory => {
      const file = `charts/${directory}/Chart.yaml`;
      const data = JSON.parse(
        read(
          'ruby',
          '-ryaml',
          '-rjson',
          '-e',
          'puts JSON.generate(YAML.safe_load_file(ARGV[0]).slice("name", "version", "appVersion", "description"))',
          file
        )
      );
      if (data.name !== directory) throw new Error(`Unexpected chart name in ${file}`);
      return {
        directory: `charts/${directory}`,
        name: directory,
        version: data.version,
        appVersion: data.appVersion,
        description: data.description ?? directory,
      };
    });
}

/**
 * Check whether a chart or app version is eligible for stable delivery.
 *
 * @param value - Version scalar from chart metadata or an unprefixed release tag.
 * @returns Whether the value is a valid version without a prerelease component.
 */
function stable(value: string): boolean {
  return typeof value === 'string' && isValidVersion(value) && !isPrereleaseVersion(value);
}

/**
 * Set the chart and app versions from `LATEST_HEADLAMP_TAG`, regenerate template
 * versions and propose a PR. Skip the update if either version is already ahead.
 */
function updateChart(): void {
  const tag = env('LATEST_HEADLAMP_TAG');
  const version = tag.slice(1);
  const chart = charts().find(item => item.name === 'headlamp');
  if (!chart || !tag.startsWith('v') || !stable(version))
    throw new Error(`Invalid chart update for ${tag}`);
  if ([chart.version, chart.appVersion].some(current => semver.gt(current, version))) {
    console.log(`Skipping ${tag}; main already has a newer chart or app.`);
    return;
  }
  if (isPrereleaseVersion(chart.version) && chart.version.split('-')[0] !== version) {
    throw new Error(`Prerelease chart ${chart.version} does not match ${tag}`);
  }
  const file = `${chart.directory}/Chart.yaml`;
  const yaml = readFileSync(file, 'utf8').replace(
    /^(version|appVersion):[^\n]*$/gm,
    `$1: ${version}`
  );
  writeFileSync(file, yaml);
  run('make', 'helm-update-template-version');
  openUpdatePR('chart', tag, [chart.directory]);
}

/**
 * Read every page of `GITHUB_REPOSITORY` releases, excluding drafts and unpublished tags.
 *
 * @returns Published releases keyed by exact tag, retaining their prerelease status.
 */
function publishedReleases() {
  const rows = githubText(
    '--paginate',
    `repos/${env('GITHUB_REPOSITORY')}/releases`,
    '--jq',
    '.[] | {tag_name, draft, prerelease, published_at}'
  );
  const published = new Map<
    string,
    {
      /** Only an explicit `false` qualifies the app as stable. */
      prerelease: boolean;
    }
  >();
  for (const row of rows.split('\n')) {
    if (!row) continue;
    const release: {
      /** App or chart tag as recorded on GitHub. */
      tag_name: string;
      /** Whether the release is still being staged. */
      draft: boolean;
      /** GitHub's prerelease flag, independent of the tag spelling. */
      prerelease: boolean;
      /** Publication timestamp, absent until the release is published. */
      published_at: string | null;
    } = JSON.parse(row);
    if (release.draft === false && release.published_at) published.set(release.tag_name, release);
  }
  return published;
}

/**
 * Emit `ready=true` once each chart targets a published stable app with a completed
 * image build. A `workflow_run` event supplies `TRIGGERED_TAG` as build evidence;
 * other triggers may omit it and check the run history instead.
 */
function checkBuild(): void {
  const published = publishedReleases();
  for (const { appVersion } of charts()) {
    const tag = `v${appVersion}`;
    const imageCompleted = env('GITHUB_EVENT_NAME') === 'workflow_run';
    const requested = imageCompleted ? env('TRIGGERED_TAG') : process.env.TRIGGERED_TAG;
    if (requested && requested !== tag) return;
    if (published.get(tag)?.prerelease !== false) {
      console.log(`Waiting for the published stable ${tag} app release.`);
      return;
    }
    if (!imageCompleted) {
      const count = githubText(
        `repos/${env('GITHUB_REPOSITORY')}/actions/workflows/container-publish.yml/runs`,
        '-f',
        'event=push',
        '-f',
        `branch=${tag}`,
        '-f',
        'status=success',
        '--jq',
        '.total_count'
      );
      if (count === '0') {
        console.log(`Waiting for the ${tag} image build.`);
        return;
      }
      if (!/^[1-9]\d*$/.test(count)) throw new Error(`Invalid run count for ${tag}`);
    }
  }
  output('ready', 'true');
}

/** Verify each chart's app image against its release tag and the commit that tag resolves to locally. */
function verifyImages(): void {
  for (const { appVersion } of charts()) {
    const tag = `v${appVersion}`;
    const commit = read('git', 'rev-parse', '--verify', `refs/tags/${tag}^{commit}`);
    run('cosign', ...imageVerificationArgs(tag, commit));
  }
}

/**
 * Configure Git as `GITHUB_ACTOR`. Store the decoded `GPG_KEYRING_BASE64` and
 * `GPG_PASSPHRASE` under `RUNNER_TEMP` and export only their paths as `CR_KEYRING`
 * and `CR_PASSPHRASE_FILE`.
 */
function configure(): void {
  const actor = env('GITHUB_ACTOR');
  run('git', 'config', 'user.name', actor);
  run('git', 'config', 'user.email', `${actor}@users.noreply.github.com`);
  const directory = mkdtempSync(join(env('RUNNER_TEMP'), 'chart-signing-'));
  const keyring = join(directory, 'secring.gpg');
  const passphrase = join(directory, 'passphrase');
  writeFileSync(keyring, Buffer.from(env('GPG_KEYRING_BASE64'), 'base64'), { mode: 0o600 });
  writeFileSync(passphrase, `${env('GPG_PASSPHRASE')}\n`, { mode: 0o600 });
  output('CR_KEYRING', keyring, 'GITHUB_ENV');
  output('CR_PASSPHRASE_FILE', passphrase, 'GITHUB_ENV');
}

/**
 * Package unpublished charts with Helm using `CR_KEY`, `CR_KEYRING` and
 * `CR_PASSPHRASE_FILE`. Emit comma-separated directory lists: `pending` for new
 * uploads and `verify` for those plus published charts tagged at `GITHUB_SHA`.
 */
function packageCharts(): void {
  const published = publishedReleases();
  const pending: string[] = [];
  const verify: string[] = [];
  mkdirSync(packages, { recursive: true });
  const tags = new Set(read('git', 'tag', '--list', '*-helm-*').split('\n'));
  for (const { name, version, directory, appVersion } of charts()) {
    const tag = `${name}-helm-${version}`;
    const current =
      tags.has(tag) &&
      read('git', 'rev-parse', '--verify', `refs/tags/${tag}^{commit}`) === env('GITHUB_SHA');
    if (published.has(tag)) {
      if (current) verify.push(directory);
      continue;
    }
    if (published.get(`v${appVersion}`)?.prerelease !== false) {
      throw new Error(
        `Cannot package ${tag}: v${appVersion} is not a published stable app release.`
      );
    }
    if (tags.has(tag) && !current) throw new Error(`Unpublished ${tag} points to another commit.`);
    run(
      'helm',
      'package',
      directory,
      '--destination',
      packages,
      '--sign',
      '--key',
      env('CR_KEY'),
      '--keyring',
      env('CR_KEYRING'),
      '--passphrase-file',
      env('CR_PASSPHRASE_FILE')
    );
    for (const suffix of ['.tgz', '.tgz.prov']) {
      const file = join(packages, `${name}-${version}${suffix}`);
      if (!statSync(file).size) throw new Error(`Empty chart artifact: ${file}`);
    }
    pending.push(directory);
    verify.push(directory);
  }
  output('pending', pending.join(','));
  output('verify', verify.join(','));
}

/**
 * Verify existing tags for `PENDING` charts and sign and push new ones using
 * `GPG_SIGNING_KEY_NAME`, `CR_KEYRING` and `CR_PASSPHRASE_FILE`. Report successful
 * pushes in the space-separated `created_tags` output even on partial failure.
 */
function signTags(): void {
  const pending = env('PENDING').split(',');
  const home = mkdtempSync(join(tmpdir(), 'hl-gpg-'));
  const wrapper = join(home, 'sign');
  const created: string[] = [];
  const previous = process.env.GNUPGHOME;
  try {
    process.env.GNUPGHOME = home;
    run('gpg', '--batch', '--import', env('CR_KEYRING'));
    const keys = read(
      'gpg',
      '--batch',
      '--list-secret-keys',
      '--with-colons',
      env('GPG_SIGNING_KEY_NAME')
    );
    const fingerprint = keys
      .split('\n')
      .find(line => line.startsWith('fpr:'))
      ?.split(':')[9];
    if (!fingerprint) throw new Error('Failed to resolve GPG signing key.');
    writeFileSync(
      wrapper,
      '#!/bin/sh\nexec gpg --batch --yes --pinentry-mode loopback --passphrase-file "$CR_PASSPHRASE_FILE" "$@"\n',
      { mode: 0o700 }
    );
    for (const { directory, name, version } of charts()) {
      if (!pending.includes(directory)) continue;
      const tag = `${name}-helm-${version}`;
      if (read('git', 'tag', '--list', tag)) {
        run('git', 'tag', '-v', tag);
        continue;
      }
      run(
        'git',
        '-c',
        `user.signingkey=${fingerprint}`,
        '-c',
        `gpg.program=${wrapper}`,
        'tag',
        '-s',
        tag,
        '-m',
        `Release ${tag}`
      );
      run('git', 'tag', '-v', tag);
      run('git', 'push', 'origin', `refs/tags/${tag}`);
      created.push(tag);
    }
  } finally {
    if (previous === undefined) delete process.env.GNUPGHOME;
    else process.env.GNUPGHOME = previous;
    rmSync(home, { recursive: true, force: true });
    output('created_tags', created.join(' '));
  }
}

/**
 * Delete remote `CREATED_CHART_TAGS` only when no release or draft in
 * `GITHUB_REPOSITORY` claims them and the remote still points to the pushed object.
 */
function cleanupTags(): void {
  const names = githubText(
    '--paginate',
    `repos/${env('GITHUB_REPOSITORY')}/releases`,
    '--jq',
    '.[].tag_name'
  );
  const releases = new Set(names.split('\n'));
  for (const tag of env('CREATED_CHART_TAGS').split(' ')) {
    if (releases.has(tag)) continue;
    const ref = `refs/tags/${tag}`;
    const object = read('git', 'rev-parse', '--verify', ref);
    run('git', 'push', `--force-with-lease=${ref}:${object}`, 'origin', `:${ref}`);
  }
}

/**
 * Resolve the comma-separated `CHANGED_CHARTS` directories against the checkout.
 *
 * @returns Each selected chart with its release tag, archive basename and a `fresh`
 * flag distinguishing `PENDING` uploads from repairs.
 */
function selectedCharts() {
  const changed = env('CHANGED_CHARTS').split(',');
  const pending = process.env.PENDING?.split(',') ?? [];
  return charts()
    .filter(chart => changed.includes(chart.directory))
    .map(chart => ({
      chart,
      tag: `${chart.name}-helm-${chart.version}`,
      pkg: `${chart.name}-${chart.version}.tgz`,
      fresh: pending.includes(chart.directory),
    }));
}

/**
 * Resolve a chart tag on GitHub rather than relying on the local checkout.
 *
 * @param tag - Chart release tag in `GITHUB_REPOSITORY`.
 * @returns The commit SHA currently referenced by the remote tag.
 */
function releaseCommit(tag: string): string {
  return githubText(`repos/${env('GITHUB_REPOSITORY')}/commits/refs/tags/${tag}`, '--jq', '.sha');
}

/**
 * Require tags at `GITHUB_SHA` and verify archives with `CR_KEYRING` before
 * signing or staging them for attestation. Reuse published bytes on retries.
 * Emit `releases` as comma-separated archive names needing attestations.
 */
function signPackages(): void {
  mkdirSync(packages, { recursive: true });
  mkdirSync(attestations, { recursive: true });
  const needed: string[] = [];
  for (const { tag, pkg, fresh } of selectedCharts()) {
    if (releaseCommit(tag) !== env('GITHUB_SHA'))
      throw new Error(`Chart tag ${tag} changed before signing.`);
    const assets = new Set<string>();
    if (!fresh) {
      const names = read(
        'gh',
        'release',
        'view',
        tag,
        '--json',
        'assets',
        '--jq',
        '.assets[].name'
      );
      for (const name of names.split('\n')) assets.add(name);
      if (assets.has(`${pkg}.sigstore.json`) && assets.has(`${pkg}.intoto.jsonl`)) continue;
      run(
        'gh',
        'release',
        'download',
        tag,
        '--pattern',
        pkg,
        '--pattern',
        `${pkg}.prov`,
        '--dir',
        packages
      );
    }
    const archive = join(packages, pkg);
    run('helm', 'verify', archive, '--keyring', env('CR_KEYRING'));
    if (!assets.has(`${pkg}.sigstore.json`)) {
      run('cosign', 'sign-blob', '--yes', '--bundle', `${archive}.sigstore.json`, archive);
    }
    if (!assets.has(`${pkg}.intoto.jsonl`)) {
      copyFileSync(archive, join(attestations, pkg));
      needed.push(pkg);
    }
  }
  output('releases', needed.join(','));
}

/**
 * Check both the Sigstore signature and SLSA provenance against the upstream
 * Helm release workflow identity on main.
 *
 * @param archive - Local chart path beside its `.sigstore.json` and `.intoto.jsonl` bundles.
 */
function verifyBundles(archive: string): void {
  const identity = `https://github.com/${upstream}/.github/workflows/helm-chart-release.yml@refs/heads/main`;
  const policy = [
    '--certificate-identity',
    identity,
    '--certificate-oidc-issuer',
    'https://token.actions.githubusercontent.com',
  ];
  run('cosign', 'verify-blob', archive, '--bundle', `${archive}.sigstore.json`, ...policy);
  run(
    'cosign',
    'verify-blob-attestation',
    archive,
    '--bundle',
    `${archive}.intoto.jsonl`,
    '--type',
    'https://slsa.dev/provenance/v1',
    ...policy
  );
}

/**
 * Attach `BUNDLE_PATH` to archives staged for attestation. Verify and publish
 * complete new releases; for existing releases at `GITHUB_SHA`, upload only
 * the missing metadata prepared by the signing step.
 */
async function uploadCharts(): Promise<void> {
  for (const { tag, pkg, chart, fresh } of selectedCharts()) {
    const archive = join(packages, pkg);
    if (existsSync(join(attestations, pkg)))
      copyFileSync(env('BUNDLE_PATH'), `${archive}.intoto.jsonl`);
    if (fresh) {
      verifyBundles(archive);
      await publishChart(tag, chart.description, packages, pkg);
    } else {
      const missing = [`${archive}.sigstore.json`, `${archive}.intoto.jsonl`].filter(file =>
        existsSync(file)
      );
      if (missing.length) {
        if (releaseCommit(tag) !== env('GITHUB_SHA'))
          throw new Error(`Chart tag ${tag} moved during repair.`);
        run('gh', 'release', 'upload', tag, ...missing);
      }
    }
  }
}

/**
 * Verify both bundles in a clean directory. Historical releases were excluded
 * during selection, so a mismatched tag now means the selection is stale.
 * Export archive digests only after the whole selection has passed.
 */
function verifyPublished(): void {
  const directory = mkdtempSync(join(tmpdir(), 'chart-verification-'));
  const verified: Record<string, string> = {};
  try {
    for (const { tag, pkg } of selectedCharts()) {
      if (releaseCommit(tag) !== env('GITHUB_SHA')) {
        throw new Error(`Chart tag ${tag} moved before verification.`);
      }
      for (const name of [pkg, `${pkg}.sigstore.json`, `${pkg}.intoto.jsonl`]) {
        run(
          'gh',
          'release',
          'download',
          tag,
          '--repo',
          upstream,
          '--pattern',
          name,
          '--dir',
          directory
        );
      }
      const archive = join(directory, pkg);
      verifyBundles(archive);
      verified[pkg] = digest(archive);
    }
    output('VERIFIED_CHART_DIGESTS', JSON.stringify(verified), 'GITHUB_ENV');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * @returns Chart Releaser arguments targeting `GITHUB_REPOSITORY` with `.github/cr.yaml`.
 */
function crArgs(): string[] {
  const [owner, repository] = env('GITHUB_REPOSITORY').split('/');
  return ['-o', owner, '-r', repository, '--config', '.github/cr.yaml'];
}

/**
 * Compute the content hash used to compare published files with distribution metadata.
 *
 * @param file - Path to the downloaded chart archive or provenance file.
 * @returns Lowercase hexadecimal SHA-256 without an algorithm prefix.
 */
function digest(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/**
 * Inspect the OCI manifest without treating registry failures or conflicting
 * chart layers as permission to push.
 *
 * @param ref - Versioned OCI chart reference.
 * @param archive - Published archive path with its original `.prov` alongside.
 * @returns True if both layers match, false only for a missing manifest.
 */
function alreadyPushed(ref: string, archive: string): boolean {
  const result = spawnSync('docker', ['buildx', 'imagetools', 'inspect', '--raw', ref], {
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (/manifest unknown|manifest_unknown|: not found\b/i.test(result.stderr)) return false;
    throw new Error(`Could not inspect ${ref}: ${result.stderr}`);
  }
  const {
    layers,
  }: {
    /** OCI descriptors checked against the original Helm release files. */
    layers: {
      /** Identifies chart content or provenance in the manifest. */
      mediaType: string;
      /** Algorithm-prefixed content hash reported by the registry. */
      digest: string;
    }[];
  } = JSON.parse(result.stdout);
  checkChartLayers(ref, layers, digest(archive), digest(`${archive}.prov`));
  return true;
}

/**
 * Read the live `gh-pages` index in `GITHUB_REPOSITORY` and reject a conflicting digest.
 *
 * @param chart - Chart name and version to look up.
 * @param archive - Downloaded package to compare with the recorded digest.
 * @returns True for a matching entry, false if no digest is recorded.
 */
function indexed(chart: Chart, archive: string): boolean {
  const index = githubText(
    `repos/${env('GITHUB_REPOSITORY')}/contents/index.yaml?ref=gh-pages`,
    '-H',
    'Accept: application/vnd.github.raw+json'
  );
  const recorded = execFileSync(
    'ruby',
    [
      '-ryaml',
      '-rdate',
      '-e',
      `
    entries = YAML.safe_load(STDIN.read, permitted_classes: [Time, Date]).fetch("entries")
    entry = entries.fetch(ARGV[0], []).find { |item| item["version"] == ARGV[1] }
    puts entry.fetch("digest") if entry
  `,
      chart.name,
      chart.version,
    ],
    { input: index, encoding: 'utf8' }
  ).trim();
  if (recorded && recorded !== digest(archive))
    throw new Error(`Index digest mismatch for ${archive}`);
  return Boolean(recorded);
}

/**
 * Match the release downloads to `VERIFIED_CHART_DIGESTS` and verify their GPG
 * provenance before either destination is updated. Once verified, repair Pages
 * and OCI independently so one failed destination does not block the other.
 */
function deliver(): void {
  const registry = `ghcr.io/${env('GITHUB_REPOSITORY')}/charts`;
  const verified: Record<string, string> = JSON.parse(env('VERIFIED_CHART_DIGESTS'));
  const selected = selectedCharts();
  const directory = '.cr-delivery';
  mkdirSync(directory, { recursive: true });
  mkdirSync('.cr-index', { recursive: true });
  // cr index scans every archive in its package directory.
  for (const { tag, pkg } of selected) {
    if (releaseCommit(tag) !== env('GITHUB_SHA')) {
      throw new Error(`Chart tag ${tag} moved before delivery.`);
    }
    const archive = `${directory}/${pkg}`;
    run(
      'gh',
      'release',
      'download',
      tag,
      '--pattern',
      pkg,
      '--pattern',
      `${pkg}.prov`,
      '--dir',
      directory
    );
    if (verified[pkg] !== digest(archive)) {
      throw new Error(`Chart ${pkg} changed after verification.`);
    }
    run('helm', 'verify', archive, '--keyring', env('CR_KEYRING'));
  }
  const failures: string[] = [];
  for (const { chart, tag, pkg } of selected) {
    const archive = `${directory}/${pkg}`;
    try {
      if (!indexed(chart, archive)) {
        run('cr', 'index', ...crArgs(), '--package-path', directory, '--push');
      }
    } catch (error) {
      failures.push(`Pages index for ${tag}: ${error}`);
    }
    try {
      const ref = `${registry}/${chart.name}:${chart.version}`;
      if (!alreadyPushed(ref, archive)) {
        run(
          'helm',
          'push',
          archive,
          `oci://${registry}`,
          '--registry-config',
          `${homedir()}/.docker/config.json`
        );
      }
    } catch (error) {
      failures.push(`OCI publication for ${tag}: ${error}`);
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
}

await step({
  update: updateChart,
  /** Emit `has-unstable-version` if any chart or app version fails the stable version check. */
  validate: () =>
    output(
      'has-unstable-version',
      String(charts().some(c => !stable(c.version) || !stable(c.appVersion)))
    ),
  build: checkBuild,
  'verify-image': verifyImages,
  configure,
  package: packageCharts,
  'sign-tags': signTags,
  'cleanup-tags': cleanupTags,
  sign: signPackages,
  upload: uploadCharts,
  verify: verifyPublished,
  deliver,
});
