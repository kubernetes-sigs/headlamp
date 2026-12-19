// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import * as semver from 'semver';
import { imageVerificationArgs } from '../utils/github.js';
import { isPrereleaseVersion, isValidVersion } from '../utils/version.js';
import { checkChartLayers } from './checks.js';
import { env, githubText, output, read, run, step } from './common.js';

interface Chart {
  directory: string;
  name: string;
  version: string;
  appVersion: string;
}

/** Read complete YAML scalars, including quoted versions, with the runner's YAML parser. */
function charts(): Chart[] {
  return readdirSync('charts').filter(name => existsSync(`charts/${name}/Chart.yaml`)).map(directory => {
    const file = `charts/${directory}/Chart.yaml`;
    const data = JSON.parse(read('ruby', '-ryaml', '-rjson', '-e',
      'puts JSON.generate(YAML.safe_load_file(ARGV[0]).slice("name", "version", "appVersion"))', file));
    if (data.name !== directory) throw new Error(`Unexpected chart name in ${file}`);
    return { directory: `charts/${directory}`, name: directory, version: data.version, appVersion: data.appVersion };
  });
}

function stable(value: string): boolean {
  return typeof value === 'string' && isValidVersion(value) && !isPrereleaseVersion(value);
}

/** Skip the automatic bump if either version on main is already ahead. */
function updateChart(): void {
  const tag = env('LATEST_HEADLAMP_TAG');
  const version = tag.slice(1);
  const chart = charts().find(item => item.name === 'headlamp');
  if (!chart || !tag.startsWith('v') || !stable(version)) throw new Error(`Invalid chart update for ${tag}`);
  if ([chart.version, chart.appVersion].some(current => semver.gt(current, version))) {
    console.log(`Skipping ${tag}; main already has a newer chart or app.`);
    return;
  }
  if (isPrereleaseVersion(chart.version) && chart.version.split('-')[0] !== version) {
    throw new Error(`Prerelease chart ${chart.version} does not match ${tag}`);
  }
  const file = `${chart.directory}/Chart.yaml`;
  const yaml = readFileSync(file, 'utf8').replace(/^(version|appVersion):[^\n]*$/gm, `$1: ${version}`);
  writeFileSync(file, yaml);
  run('make', 'helm-update-template-version');
  run('git', 'add', chart.directory);
  if (!read('git', 'diff', '--cached', '--name-only', '--', chart.directory)) return;
  const branch = `hl-ci-update_chart_headlamp_${tag}`;
  if (read('gh', 'pr', 'list', '--head', branch, '--base', 'main', '--json', 'number', '--jq', '.[].number')) {
    console.log(`The chart update PR for ${tag} is already open.`);
    return;
  }
  const actor = env('GITHUB_ACTOR');
  run('git', 'checkout', '-b', branch);
  run('git', '-c', `user.name=${actor}`, '-c', `user.email=${actor}@users.noreply.github.com`,
    'commit', '--signoff', '-m', `charts: Bump Headlamp version to ${tag}`);
  run('git', 'push', '--force-with-lease', 'origin', branch);
  const result = spawnSync('gh', ['pr', 'create', '--title', `chart: Bump Headlamp version to ${tag}`,
    '--base', 'main', '--head', branch, '--assignee', 'joaquimrocha', '--body', 'Automatically opened by CI.'],
    { encoding: 'utf8', stdio: ['ignore', 'inherit', 'pipe'] });
  if (result.error) throw result.error;
  if (result.status === 0) {
    if (result.stderr) process.stderr.write(result.stderr);
    return;
  }
  if (!result.stderr.includes('GitHub Actions is not permitted to create or approve pull requests')) {
    const reason = result.stderr.trim() || result.signal || `exit code ${result.status}`;
    throw new Error(`Could not create chart PR for ${tag}: ${reason}`);
  }
  const compare = `https://github.com/${env('GITHUB_REPOSITORY')}/compare/main...${branch}`;
  const message = `GitHub Actions cannot open pull requests. Open the chart update PR for ${tag} from ${compare}`;
  console.log(`::warning::${message}`);
  appendFileSync(env('GITHUB_STEP_SUMMARY'), `${message}\n`);
}

/** Keep the exact tag and release state; a pushed tag or a draft is not a published app. */
function publishedReleases() {
  const rows = githubText('--paginate', `repos/${env('GITHUB_REPOSITORY')}/releases`,
    '--jq', '.[] | {tag_name, draft, prerelease, published_at}');
  const published = new Map<string, { prerelease: boolean }>();
  for (const row of rows.split('\n')) {
    if (!row) continue;
    const release: { tag_name: string; draft: boolean; prerelease: boolean; published_at: string | null } = JSON.parse(row);
    if (release.draft === false && release.published_at) published.set(release.tag_name, release);
  }
  return published;
}

/** Either the signed image or app publication can finish first. Both retry this check. */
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
        '-f', 'event=push', '-f', `branch=${tag}`, '-f', 'status=success', '--jq', '.total_count');
      if (count === '0') {
        console.log(`Waiting for the ${tag} image build.`);
        return;
      }
      if (!/^[1-9]\d*$/.test(count)) throw new Error(`Invalid run count for ${tag}`);
    }
  }
  output('ready', 'true');
}

function verifyImages(): void {
  for (const { appVersion } of charts()) {
    const tag = `v${appVersion}`;
    const commit = read('git', 'rev-parse', '--verify', `refs/tags/${tag}^{commit}`);
    run('cosign', ...imageVerificationArgs(tag, commit));
  }
}

/** Separate new GitHub uploads from same-commit index, registry and signing retries. */
function packageCharts(): void {
  const published = publishedReleases();
  const pending: string[] = [];
  const verify: string[] = [];
  mkdirSync('.cr-release-packages', { recursive: true });
  const tags = new Set(read('git', 'tag', '--list', '*-helm-*').split('\n'));
  for (const { name, version, directory, appVersion } of charts()) {
    const tag = `${name}-helm-${version}`;
    const current = tags.has(tag) && read('git', 'rev-parse', '--verify', `refs/tags/${tag}^{commit}`) === env('GITHUB_SHA');
    if (published.has(tag)) {
      if (current) verify.push(directory);
      continue;
    }
    if (published.get(`v${appVersion}`)?.prerelease !== false) {
      throw new Error(`Cannot package ${tag}: v${appVersion} is not a published stable app release.`);
    }
    if (tags.has(tag) && !current) throw new Error(`Unpublished ${tag} points to another commit.`);
    run('cr', 'package', directory, '--package-path', '.cr-release-packages', '--config', '.github/cr.yaml');
    for (const suffix of ['.tgz', '.tgz.prov']) {
      const file = `.cr-release-packages/${name}-${version}${suffix}`;
      if (!statSync(file).size) throw new Error(`Empty chart artifact: ${file}`);
    }
    pending.push(directory);
    verify.push(directory);
  }
  output('pending', pending.join(','));
  output('verify', verify.join(','));
}

/** Sign only new versions and report even a partial set of pushes for the cleanup step. */
function signTags(): void {
  const pending = env('PENDING').split(',');
  const home = mkdtempSync(join(tmpdir(), 'hl-gpg-'));
  const wrapper = join(home, 'sign');
  const created: string[] = [];
  const previous = process.env.GNUPGHOME;
  try {
    process.env.GNUPGHOME = home;
    run('gpg', '--batch', '--import', env('CR_KEYRING'));
    const keys = read('gpg', '--batch', '--list-secret-keys', '--with-colons', env('GPG_SIGNING_KEY_NAME'));
    const fingerprint = keys.split('\n').find(line => line.startsWith('fpr:'))?.split(':')[9];
    if (!fingerprint) throw new Error('Failed to resolve GPG signing key.');
    writeFileSync(wrapper, '#!/bin/sh\nexec gpg --batch --yes --pinentry-mode loopback --passphrase-file "$CR_PASSPHRASE_FILE" "$@"\n', { mode: 0o700 });
    for (const { directory, name, version } of charts()) {
      if (!pending.includes(directory)) continue;
      const tag = `${name}-helm-${version}`;
      if (read('git', 'tag', '--list', tag)) continue;
      run('git', '-c', `user.signingkey=${fingerprint}`, '-c', `gpg.program=${wrapper}`,
        'tag', '-s', tag, '-m', `Release ${tag}`);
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

function crArgs(): string[] {
  const [owner, repository] = env('GITHUB_REPOSITORY').split('/');
  return ['-o', owner, '-r', repository, '--config', '.github/cr.yaml'];
}

function digest(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** Only a missing manifest permits a push. Auth failures and conflicting layers stop delivery. */
function alreadyPushed(ref: string, archive: string): boolean {
  const result = spawnSync('docker', ['buildx', 'imagetools', 'inspect', '--raw', ref], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (/manifest unknown|manifest_unknown|: not found\b/i.test(result.stderr)) return false;
    throw new Error(`Could not inspect ${ref}: ${result.stderr}`);
  }
  const { layers }: { layers: { mediaType: string; digest: string }[] } = JSON.parse(result.stdout);
  checkChartLayers(ref, layers, digest(archive), digest(`${archive}.prov`));
  return true;
}

/** Read the live Pages index, not a potentially stale checkout of gh-pages. */
function indexed(chart: Chart, archive: string): boolean {
  const index = githubText(`repos/${env('GITHUB_REPOSITORY')}/contents/index.yaml?ref=gh-pages`,
    '-H', 'Accept: application/vnd.github.raw+json');
  const recorded = execFileSync('ruby', ['-ryaml', '-rdate', '-e', `
    entries = YAML.safe_load(STDIN.read, permitted_classes: [Time, Date]).fetch("entries")
    entry = entries.fetch(ARGV[0], []).find { |item| item["version"] == ARGV[1] }
    puts entry.fetch("digest") if entry
  `, chart.name, chart.version], { input: index, encoding: 'utf8' }).trim();
  if (recorded && recorded !== digest(archive)) throw new Error(`Index digest mismatch for ${archive}`);
  return Boolean(recorded);
}

/** Repair either destination from the original signed bytes, never a repackaged chart. */
function deliver(): void {
  const selected = env('CHANGED_CHARTS').split(',');
  const registry = `ghcr.io/${env('GITHUB_REPOSITORY')}/charts`;
  const directory = '.cr-delivery';
  mkdirSync(directory, { recursive: true });
  mkdirSync('.cr-index', { recursive: true });
  const failures: string[] = [];
  for (const chart of charts().filter(chart => selected.includes(chart.directory))) {
    const tag = `${chart.name}-helm-${chart.version}`;
    const pkg = `${chart.name}-${chart.version}.tgz`;
    const archive = `${directory}/${pkg}`;
    run('gh', 'release', 'download', tag, '--pattern', pkg, '--pattern', `${pkg}.prov`, '--dir', directory);
    run('helm', 'verify', archive, '--keyring', env('CR_KEYRING'));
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
        run('helm', 'push', archive, `oci://${registry}`, '--registry-config', `${homedir()}/.docker/config.json`);
      }
    } catch (error) {
      failures.push(`OCI publication for ${tag}: ${error}`);
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
}

await step({
  update: updateChart,
  validate: () => output('has-unstable-version', String(charts().some(c => !stable(c.version) || !stable(c.appVersion)))),
  build: checkBuild,
  'verify-image': verifyImages,
  package: packageCharts,
  'sign-tags': signTags,
  upload: () => run('cr', 'upload', ...crArgs(), '-c', env('GITHUB_SHA'), '--make-release-latest=false'),
  deliver
});
