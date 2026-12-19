/*
 * Copyright 2025 The Kubernetes Authors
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

import { Octokit } from '@octokit/rest';
import childProcess from 'node:child_process';
import timers from 'node:timers/promises';
import chalk from 'chalk';
import * as semver from 'semver';
import { isPractice, OWNER, REPO, repository } from './repository.js';

// Constants
const REQUEST_TIMEOUT_MS = 10000;

/**
 * Fetch with timeout handling
 */
async function fetchWithTimeout(url: string, options: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });
    clearTimeout(timeoutId);
    return response;
  } catch (error) {
    clearTimeout(timeoutId);
    throw error;
  }
}

// Interfaces for GitHub API responses
interface ReleaseAsset {
  id: number;
  name: string;
  digest?: string | null;
  size: number;
  browser_download_url: string;
  state: string;
  content_type: string;
}

/** Release metadata and the attached assets at the time of verification. */
export interface GitHubRelease {
  id: number;
  html_url: string;
  name: string | null;
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  created_at: string;
  published_at: string | null;
  assets: ReleaseAsset[];
}

function transientFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = 'status' in error ? error.status : undefined;
  return error.name === 'TimeoutError' || status === 408 || status === 429 ||
    (typeof status === 'number' && status >= 500 && status < 600);
}

/** Bound the wait, but never retry sooner than the server's rate-limit instructions. */
function retryDelay(error: unknown, attempt: number, runLookup: boolean): number | undefined {
  if (attempt >= 3 || !(error instanceof Error)) return;
  const status = 'status' in error ? error.status : undefined;
  const response = 'response' in error ? error.response : undefined;
  const headers = response && typeof response === 'object' && 'headers' in response ? response.headers : undefined;
  let delay = 1000 * 2 ** attempt;
  let limited = false;
  if (headers && typeof headers === 'object') {
    if ('retry-after' in headers) {
      const value = String(headers['retry-after']);
      const wait = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
      delay = Math.max(delay, wait);
      limited = true;
    }
    if ('x-ratelimit-remaining' in headers && headers['x-ratelimit-remaining'] === '0' &&
        'x-ratelimit-reset' in headers) {
      delay = Math.max(delay, Number(headers['x-ratelimit-reset']) * 1000 - Date.now() + 1000);
      limited = true;
    }
  }
  if (!transientFailure(error) && !(status === 404 && runLookup) && !(status === 403 && limited)) return;
  if (Number.isFinite(delay) && delay <= 60000) return delay;
}

export function getOctokit(): Octokit {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    console.error(chalk.red('Error: GITHUB_TOKEN environment variable is not set'));
    console.error('Please set the GITHUB_TOKEN environment variable with a GitHub personal access token');
    process.exit(1);
  }

  const octokit = new Octokit({ auth: token });
  octokit.hook.wrap('request', async (request, options) => {
    // Octokit's inner hooks are already bound to this options object.
    if (options.method !== 'GET') {
      options.request = { ...options.request, redirect: 'error' };
      return request(options);
    }
    const runLookup = options.url.includes('/actions/runs/');
    for (let attempt = 0; ; attempt++) {
      try {
        options.request = { ...options.request, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) };
        return await request(options);
      } catch (error) {
        const delay = retryDelay(error, attempt, runLookup);
        if (delay === undefined) throw error;
        console.warn(chalk.yellow(`Retrying GitHub GET ${options.url} in ${delay}ms.`));
        await timers.setTimeout(delay);
      }
    }
  });
  return octokit;
}

/** Stop before pushing a branch or tag to a fork that cannot run the queued publisher. */
export async function requirePracticePublisher(): Promise<void> {
  if (!isPractice()) return;
  try {
    const { data } = await getOctokit().actions.getWorkflow({
      owner: OWNER, repo: REPO, workflow_id: 'publish-release.yml',
      request: { redirect: 'error' }
    });
    if (data.state === 'active' && data.path === '.github/workflows/publish-release.yml') return;
  } catch (error) {
    if (!(error instanceof Error && 'status' in error && error.status === 404)) throw error;
  }
  throw new Error(`Install and enable publish-release.yml on ${repository()} main and check token access before practicing.`);
}

/**
 * Fetch a pinned upload target by ID or search all release pages for `v<version>`, preferring an exact tag
 * over a display-name match. Also recognize `headlamp-` prerelease drafts
 * that have not been tagged yet. Return null when no release matches.
 */
export async function getRelease(version: string, releaseId?: string): Promise<GitHubRelease | null> {
  const octokit = getOctokit();
  if (releaseId !== undefined) {
    if (!/^[1-9]\d*$/.test(releaseId) || !Number.isSafeInteger(Number(releaseId))) {
      throw new Error(`Invalid release ID: ${releaseId}`);
    }
    const { data } = await octokit.repos.getRelease({
      owner: OWNER,
      repo: REPO,
      release_id: Number(releaseId)
    });
    return data.tag_name === `v${version}` ? data : null;
  }
  const releases = await octokit.paginate(octokit.repos.listReleases, {
    owner: OWNER,
    repo: REPO,
    per_page: 100
  });

  const tagName = `v${version}`;
  const tagged = releases.filter(rel => rel.tag_name === tagName);
  const matches = tagged.length ? tagged : releases.filter(rel =>
    rel.name === version || (rel.name === `headlamp-${version}` && rel.draft && !rel.tag_name)
  );
  if (matches.length > 1) {
    throw new Error(`Multiple releases on ${repository()} match ${tagName}. Refusing to choose one.`);
  }
  return matches[0] ?? null;
}

/** Canonical desktop filenames shared by incoming build validation and draft readiness. */
export function requiredDesktopAssets(releaseVersion: string): Map<string, 'mac' | 'win' | 'linux'> {
  return new Map([
    [`Headlamp-${releaseVersion}-mac-x64.dmg`, 'mac'],
    [`Headlamp-${releaseVersion}-mac-arm64.dmg`, 'mac'],
    [`Headlamp-${releaseVersion}-linux-arm64.AppImage`, 'linux'],
    [`Headlamp-${releaseVersion}-linux-armv7l.AppImage`, 'linux'],
    [`Headlamp-${releaseVersion}-linux-x64.AppImage`, 'linux'],
    [`Headlamp-${releaseVersion}-linux-arm64.tar.gz`, 'linux'],
    [`Headlamp-${releaseVersion}-linux-armv7l.tar.gz`, 'linux'],
    [`Headlamp-${releaseVersion}-linux-x64.tar.gz`, 'linux'],
    [`Headlamp-${releaseVersion}-win-x64.exe`, 'win'],
    [`Headlamp-${releaseVersion}-win-arm64.exe`, 'win'],
    [`headlamp_${releaseVersion}-1_amd64.deb`, 'linux']
  ]);
}

/** Lists the release assets required before an app release can be published. */
export function requiredReleaseAssetNames(releaseVersion: string): string[] {
  return [
    ...requiredDesktopAssets(releaseVersion).keys(),
    `checksums.txt`,
    `checksums.txt.sigstore.json`,
    `headlamp-${releaseVersion}.intoto.jsonl`
  ];
}

/** Lists known app release assets that are valid but optional. */
export function optionalReleaseAssetNames(releaseVersion: string): string[] {
  if (semver.prerelease(releaseVersion)) return [];
  return [
    `Headlamp-${releaseVersion}-win-x64.msi`,
    `Headlamp-${releaseVersion}-win-arm64.msi`
  ];
}

/** Extracts the semver version from a release tag or protected draft name. */
export function releaseVersionFromRelease(release: GitHubRelease): string | null {
  const version = release.tag_name?.replace(/^v/, '') || release.name?.replace(/^headlamp-/, '');
  return version || null;
}

/** Returns a release name that stable legacy desktop clients ignore for prereleases. */
export function expectedReleaseName(version: string): string {
  return version.includes('-') ? `headlamp-${version}` : version;
}

/** Requires release assets to be completely uploaded and nonempty. */
export function releaseAssetIsReady(asset: ReleaseAsset): boolean {
  return asset.state === 'uploaded' && asset.size > 0;
}

/**
 * Report missing, optional and unexpected release files. Return true only if
 * every required name has a completed, nonempty upload. This checks metadata;
 * publication separately verifies the signed manifest and build provenance.
 */
export async function checkArtifactsForRelease(releaseDraft: GitHubRelease): Promise<boolean> {
  // Check if we have artifacts for all platforms
  const releaseVersion = releaseVersionFromRelease(releaseDraft);
  if (!releaseVersion) {
    console.error(chalk.red('Error: Release draft does not have a version'));
    return false;
  }

  const requiredAssets = requiredReleaseAssetNames(releaseVersion);

  // Optional assets: known/expected but not required for a release to be considered ready.
  // Currently the MSI installer is built alongside the win-x64/arm64 .exe installers, but we
  // don't yet require it for every release, so it's tracked here instead of requiredAssets.
  const optionalAssets = optionalReleaseAssetNames(releaseVersion);

  const assets = releaseDraft.assets || [];
  if (semver.prerelease(releaseVersion) && assets.some(asset => /\.msi$/i.test(asset.name))) {
    console.error(chalk.red('Error: Prereleases must not include MSI installers.'));
    return false;
  }
  const foundAssets: Record<string, boolean> = {};
  requiredAssets.forEach(asset => {
    foundAssets[asset] = false;
  });
  const foundOptionalAssets: Record<string, boolean> = {};
  optionalAssets.forEach(asset => {
    foundOptionalAssets[asset] = false;
  });
  const unknownAssets: string[] = [];

  assets.forEach((asset: ReleaseAsset) => {
    if (!releaseAssetIsReady(asset)) {
      return;
    }
    if (Object.prototype.hasOwnProperty.call(foundAssets, asset.name)) {
      foundAssets[asset.name] = true;
    } else if (Object.prototype.hasOwnProperty.call(foundOptionalAssets, asset.name)) {
      foundOptionalAssets[asset.name] = true;
    } else {
      unknownAssets.push(asset.name);
    }
  });

  let allFound = true;
  Object.entries(foundAssets).forEach(([assetName, found]) => {
    if (found) {
      console.log(chalk.green(`✅ Found asset: ${assetName}`));
    } else {
      console.error(chalk.red(`❌ Missing asset: ${assetName}`));
      allFound = false;
    }
  });

  Object.entries(foundOptionalAssets).forEach(([assetName, found]) => {
    if (found) {
      console.log(chalk.green(`✅ Found optional asset: ${assetName}`));
    } else {
      console.log(chalk.gray(`ℹ️  Optional asset not present: ${assetName}`));
    }
  });

  if (unknownAssets.length > 0) {
    console.log(chalk.yellow('Unknown assets:'));
    unknownAssets.forEach(asset => {
      console.log(`  - ${asset}`);
    });
  }

  return allFound;
}

/** Builds the fields applied when atomically publishing a release draft. */
export function releasePublicationFields(
  version: string,
  releases: Pick<GitHubRelease, 'draft' | 'prerelease' | 'tag_name'>[]
): {
  name: string;
  tag_name: string;
  draft: false;
  prerelease: boolean;
  make_latest: 'true' | 'false';
} {
  const prerelease = Boolean(semver.prerelease(version));
  const newerStable = releases.some(release =>
    !release.draft && !release.prerelease &&
    /^v\d+\.\d+\.\d+$/.test(release.tag_name) &&
    semver.valid(release.tag_name) && semver.gt(release.tag_name, version)
  );
  return {
    name: expectedReleaseName(version),
    tag_name: `v${version}`,
    draft: false,
    prerelease,
    make_latest: prerelease || newerStable ? 'false' : 'true'
  };
}

/**
 * Refuse to publish if the draft tag or verified assets changed. Set the
 * display name, tag, prerelease flag and latest policy in the same request
 * that publishes the draft, so a concurrent rename cannot expose an RC.
 * Called inside the publication queue. Return whether to update stable channels.
 */
export async function publishDraftRelease(release: GitHubRelease, version: string): Promise<boolean> {
  const octokit = getOctokit();
  const { data: current }: { data: GitHubRelease } = await octokit.repos.getRelease({
    owner: OWNER,
    repo: REPO,
    release_id: release.id
  });
  const assetsMatch = (candidate: GitHubRelease) =>
    candidate.assets.length === release.assets.length && release.assets.every(asset => {
      const latest = candidate.assets.find(other => other.id === asset.id);
      return latest && releaseAssetIsReady(latest) &&
        latest.name === asset.name && latest.digest === asset.digest;
    });
  if (!current.draft || current.tag_name !== release.tag_name || !assetsMatch(current)) {
    throw new Error('The draft or its assets changed during verification. Recheck the release.');
  }
  const releases = semver.prerelease(version) ? [] : await octokit.paginate(octokit.repos.listReleases, {
    owner: OWNER, repo: REPO, per_page: 100
  });
  const fields = releasePublicationFields(version, releases);
  try {
    await octokit.repos.updateRelease({
      owner: OWNER, repo: REPO, release_id: release.id, ...fields,
      request: { signal: AbortSignal.timeout(30000) }
    });
  } catch (error) {
    if (!transientFailure(error)) throw error;
    // Reconcile the write under the publication lock. Never issue a second PATCH.
    const published = await getRelease(version, String(release.id));
    if (!published || published.draft || published.name !== fields.name ||
        published.prerelease !== fields.prerelease || !assetsMatch(published)) {
      throw error;
    }
    if (fields.make_latest === 'true') {
      const { data: latest } = await octokit.repos.getLatestRelease({ owner: OWNER, repo: REPO });
      if (latest.id !== release.id) throw error;
    }
    console.warn(`Publication response lost. Confirmed v${version} on GitHub without resubmitting.`);
  }
  return fields.make_latest === 'true';
}

/** The result of comparing a local file with the copy attached to a release. */
export type AssetCheck = 'ok' | 'missing' | 'mismatch';

/**
 * Compares a local file with the copy attached to a release.
 *
 * @param local The contents of the local file
 * @param attached The contents of the release asset, or null if it isn't attached
 */
export function compareAsset(local: Buffer, attached: Buffer | null): AssetCheck {
  if (!attached) {
    return 'missing';
  }
  return local.equals(attached) ? 'ok' : 'mismatch';
}

/**
 * Downloads the release asset with the given name, or returns null if the
 * release has no such asset.
 *
 * @param release The release to download the asset from
 * @param name The name of the asset
 */
export async function downloadReleaseAsset(release: GitHubRelease, name: string): Promise<Buffer | null> {
  const asset = release.assets.find(a => a.name === name);
  if (!asset) {
    return null;
  }

  const octokit = getOctokit();
  const { data } = await octokit.repos.getReleaseAsset({
    owner: OWNER,
    repo: REPO,
    asset_id: asset.id,
    headers: { accept: 'application/octet-stream' }
  });
  return Buffer.from(data as unknown as ArrayBuffer);
}

/** GitHub's signature verification status for a release tag. */
export interface TagVerification {
  /** Whether GitHub matched the tag's signature to a key on the tagger's account. */
  verified: boolean;
  /**
   * Why the tag is or isn't verified, as reported by GitHub (e.g. `valid`,
   * `unsigned`, `unknown_key`), or `lightweight` for tags that have no tag
   * object and so cannot be signed.
   */
  reason: string;
}

/**
 * Returns GitHub's signature verification status for the pushed release tag,
 * or null if the tag does not exist on GitHub. Lightweight tags cannot be
 * signed, so they are reported as unverified.
 *
 * @param version The version of the tag (without 'v' prefix)
 * @param expectedObject When publishing, the exact local tag object pushed to origin.
 * @throws If the remote ref points to a different object or the lookup fails.
 */
export async function getTagVerification(version: string, expectedObject?: string): Promise<TagVerification | null> {
  const octokit = getOctokit();
  let ref;
  try {
    ({ data: ref } = await octokit.git.getRef({
      owner: OWNER,
      repo: REPO,
      ref: `tags/v${version}`
    }));
  } catch (error) {
    if ((error as { status?: number }).status === 404) {
      return null;
    }
    throw error;
  }

  if (expectedObject && ref.object.sha !== expectedObject) {
    throw new Error(`Remote tag v${version} differs from the tag used to verify the release assets.`);
  }
  if (ref.object.type !== 'tag') {
    return { verified: false, reason: 'lightweight' };
  }

  const { data: tag } = await octokit.git.getTag({
    owner: OWNER,
    repo: REPO,
    tag_sha: ref.object.sha
  });

  return {
    verified: Boolean(tag.verification?.verified),
    reason: tag.verification?.reason ?? 'unknown'
  };
}

/** The result of checking whether a release tag is properly signed. */
export interface ReleaseTagCheck {
  /**
   * How serious the result is: `ok` if the tag is verified, `info` if the tag
   * of a draft release hasn't been pushed yet, `warn` if the tag is signed but
   * GitHub can't attribute the signature to the tagger's account or couldn't
   * check it right now, and `error` if the tag is missing, unsigned, or its
   * signature is invalid or can't be parsed.
   */
  level: 'ok' | 'info' | 'warn' | 'error';
  /** A human-readable description of the result. */
  message: string;
}

/**
 * Decides whether a release tag's signature status is acceptable.
 *
 * @param version The version of the tag (without 'v' prefix)
 * @param verification The tag's verification status, or null if it is not on GitHub
 * @param isDraft Whether the release is still a draft
 */
/**
 * Reasons GitHub reports for a signed tag whose signature is fine, but which it
 * can't attribute to the tagger's account. Any other unverified reason,
 * including ones GitHub adds later, is treated as an error.
 * See https://docs.github.com/en/rest/git/tags
 */
const UNATTRIBUTED_SIGNATURE_REASONS = new Set(['unknown_key', 'no_user', 'unverified_email', 'bad_email']);

/**
 * Reasons GitHub reports when it couldn't check the signature, or its
 * certificate's revocation status, at the moment.
 */
const TRANSIENT_VERIFICATION_REASONS = new Set([
  'gpgverify_error',
  'gpgverify_unavailable',
  'ocsp_pending',
  'ocsp_error'
]);

export function evaluateReleaseTag(
  version: string,
  verification: TagVerification | null,
  isDraft: boolean
): ReleaseTagCheck {
  const tag = `v${version}`;
  if (!verification) {
    return isDraft
      ? { level: 'info', message: `Tag ${tag} has not been pushed yet. Run this check again after pushing it.` }
      : { level: 'error', message: `Tag ${tag} was not found on GitHub.` };
  }
  if (verification.verified) {
    return { level: 'ok', message: `Tag ${tag} is signed and GitHub shows it as verified.` };
  }
  if (verification.reason === 'lightweight' || verification.reason === 'unsigned') {
    return {
      level: 'error',
      message: `Tag ${tag} is not signed (${verification.reason}). Release tags must be signed, see the release guide.`
    };
  }
  if (TRANSIENT_VERIFICATION_REASONS.has(verification.reason)) {
    return {
      level: 'warn',
      message:
        `GitHub could not verify the signature of tag ${tag} right now (reason: ${verification.reason}). ` +
        `Run this check again later.`
    };
  }
  if (UNATTRIBUTED_SIGNATURE_REASONS.has(verification.reason)) {
    return {
      level: 'warn',
      message:
        `Tag ${tag} is signed, but GitHub does not show it as verified (reason: ${verification.reason}). ` +
        `Add the signing key to the tagger's GitHub account as a signing key: ` +
        `https://docs.github.com/en/authentication/managing-commit-signature-verification`
    };
  }
  return {
    level: 'error',
    message: `Tag ${tag} has a signature that GitHub could not verify (reason: ${verification.reason}). Re-sign the tag.`
  };
}

/** Bind a canonical container tag to the signing workflow and the exact tagged commit. */
export function imageVerificationArgs(tag: string, commit: string): string[] {
  return [
    'verify', `ghcr.io/headlamp-k8s/headlamp:${tag}`,
    '--certificate-identity', `https://github.com/${repository()}/.github/workflows/container-publish.yml@refs/tags/${tag}`,
    '--certificate-oidc-issuer', 'https://token.actions.githubusercontent.com',
    '--certificate-github-workflow-sha', commit
  ];
}

/** Verify the image currently at the canonical tag against the exact release commit. */
export async function checkContainerImage(version: string): Promise<boolean> {
  const tag = `v${version}`;
  const { data: commit } = await getOctokit().repos.getCommit({
    owner: OWNER, repo: REPO, ref: `refs/tags/${tag}`
  });
  const result = childProcess.spawnSync('cosign', imageVerificationArgs(tag, commit.sha), {
    stdio: ['ignore', 'ignore', 'inherit'], timeout: 60000
  });
  if (result.error) throw result.error;
  return result.status === 0;
}

/**
 * Check if Homebrew formula has been updated for the version
 */
export async function checkHomebrewFormula(version: string): Promise<boolean> {
  const octokit = getOctokit();

  try {
    // Get the actual formula file content
    const { data: formulaFile } = await octokit.repos.getContent({
      owner: 'Homebrew',
      repo: 'homebrew-cask',
      path: 'Casks/h/headlamp.rb'
    });

    if ('content' in formulaFile) {
      const content = Buffer.from(formulaFile.content, 'base64').toString();

      // Extract version from the formula file
      // Look for patterns like: version "0.30.0" or url ending with v0.30.0.tar.gz
      const versionMatch = content.match(/version\s+["']([^"']+)["']/);
      const urlVersionMatch = content.match(/\/v([0-9]+\.[0-9]+\.[0-9]+(?:-[^\/]+)?)\.tar\.gz/);

      let formulaVersion = null;
      if (versionMatch) {
        formulaVersion = versionMatch[1];
      } else if (urlVersionMatch) {
        formulaVersion = urlVersionMatch[1];
      }

      if (formulaVersion) {
        // Clean versions (remove 'v' prefix if present)
        const cleanTargetVersion = version.replace(/^v/, '');
        const cleanFormulaVersion = formulaVersion.replace(/^v/, '');

        // Check if formula version is greater than or equal to target version
        if (semver.eq(cleanFormulaVersion, cleanTargetVersion)) {
          console.log(chalk.blue(`   Homebrew formula version: ${cleanFormulaVersion}`));
          return true;
        } else if (semver.gt(cleanFormulaVersion, cleanTargetVersion)) {
          console.log(chalk.blue(`   Homebrew formula version: ${cleanFormulaVersion} (newer than ${cleanTargetVersion})`));
          return true;
        } else {
          console.log(chalk.yellow(`   Homebrew formula version: ${cleanFormulaVersion} (older than ${cleanTargetVersion})`));
          return false;
        }
      } else {
        console.log(chalk.yellow(`   Unable to parse version from Homebrew formula`));
        return false;
      }
    }

    return false;
  } catch (error) {
    console.log(chalk.yellow(`   Note: Unable to verify Homebrew formula (repository may not be accessible)`));
    return false;
  }
}

/**
 * Check if Winget package has been updated for the version
 */
export async function checkWingetPackage(version: string): Promise<boolean> {
  try {
    // Use the public GitHub API without authentication to check winget-pkgs
    // This approach uses raw HTTP requests instead of the authenticated Octokit client
    const packagePath = 'manifests/h/Headlamp/Headlamp';
    const manifestPath = `${packagePath}/${version}`;

    // Try to fetch the directory contents using the public GitHub API
    const url = `https://api.github.com/repos/microsoft/winget-pkgs/contents/${manifestPath}`;

    try {
      const response = await fetchWithTimeout(url, {
        headers: {
          'Accept': 'application/vnd.github.v3+json',
          'User-Agent': 'headlamp-releaser'
        }
      });

      if (response.ok) {
        const contents = await response.json();
        if (Array.isArray(contents) && contents.length > 0) {
          // Found version directory, check for manifest files
          const hasYamlFiles = contents.some((file: any) =>
            file.name.endsWith('.yaml') || file.name.endsWith('.yml')
          );
          if (hasYamlFiles) {
            console.log(chalk.blue(`   Winget manifest directory found with ${contents.length} files`));
            return true;
          }
        }
      } else if (response.status === 404) {
        // Directory doesn't exist, which is expected for versions not in winget
        console.log(chalk.blue(`   Winget manifest directory not found (404)`));
      } else {
        console.log(chalk.yellow(`   Winget check returned status: ${response.status}`));
      }
    } catch (fetchError: any) {
      console.log(chalk.yellow(`   Note: Unable to fetch winget manifest: ${fetchError?.message || fetchError}`));
    }

    return false;
  } catch (error: any) {
    console.log(chalk.yellow(`   Note: Unable to verify Winget package: ${error?.message || error}`));
    return false;
  }
}

/**
 * Check if Chocolatey package has been updated for the version
 */
export async function checkChocolateyPackage(version: string): Promise<boolean> {
  try {
    // Use the Chocolatey OData API to check for package versions
    const packageName = 'headlamp';
    const targetVersion = version.replace(/^v/, ''); // Remove 'v' prefix if present
    const url = `https://community.chocolatey.org/api/v2/Packages()?$filter=Id eq '${packageName}'`;

    try {
      const response = await fetchWithTimeout(url, {
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'headlamp-releaser'
        }
      });

      if (response.ok) {
        const data = await response.json();
        if (data.d && data.d.results && Array.isArray(data.d.results)) {
          const packages = data.d.results;
          console.log(chalk.blue(`   Found ${packages.length} Chocolatey package versions`));

          // Look for our specific version
          const matchingPackage = packages.find((pkg: any) =>
            pkg.Version === targetVersion || pkg.NormalizedVersion === targetVersion
          );

          if (matchingPackage) {
            console.log(chalk.blue(`   Chocolatey package version found: ${matchingPackage.Version}`));
            return true;
          }

          // Show available versions for debugging (first 5)
          const availableVersions = packages
            .map((pkg: any) => pkg.Version)
            .slice(0, 5);

          if (availableVersions.length > 0) {
            console.log(chalk.blue(`   Available Chocolatey versions: ${availableVersions.join(', ')}${packages.length > 5 ? '...' : ''}`));
          }

          return false;
        }
      } else if (response.status === 404) {
        console.log(chalk.blue(`   Chocolatey package not found (404)`));
      } else {
        console.log(chalk.yellow(`   Chocolatey check returned status: ${response.status}`));
      }
    } catch (fetchError: any) {
      console.log(chalk.yellow(`   Note: Unable to fetch Chocolatey package info: ${fetchError?.message || fetchError}`));
    }

    return false;
  } catch (error: any) {
    console.log(chalk.yellow(`   Note: Unable to verify Chocolatey package: ${error?.message || error}`));
    return false;
  }
}

/**
 * Check if Flatpak package has been updated for the version
 */
export async function checkFlatpakPackage(version: string): Promise<boolean> {
  try {
    // Check the Flathub repository for Headlamp package
    const targetVersion = version.replace(/^v/, ''); // Remove 'v' prefix if present
    const url = 'https://api.github.com/repos/flathub/io.kinvolk.Headlamp/contents/headlamp-source.json';

    try {
      const response = await fetchWithTimeout(url, {
        headers: {
          'Accept': 'application/vnd.github.v3+json',
          'User-Agent': 'headlamp-releaser'
        }
      });

      if (response.ok) {
        const fileInfo = await response.json();
        if (fileInfo.content) {
          // Decode base64 content
          const content = Buffer.from(fileInfo.content, 'base64').toString();
          const sourceConfig = JSON.parse(content);

          if (Array.isArray(sourceConfig)) {
            // Look for version in the download URLs
            for (const source of sourceConfig) {
              if (source.url && typeof source.url === 'string') {
                // Extract version from URL like: /download/v0.33.0/Headlamp-0.33.0-linux-x64.tar.gz
                const versionMatch = source.url.match(/\/download\/v([0-9]+\.[0-9]+\.[0-9]+(?:-[^\/]+)?)\/Headlamp-\1-/);
                if (versionMatch) {
                  const packageVersion = versionMatch[1];
                  console.log(chalk.blue(`   Flatpak package version: ${packageVersion}`));

                  // Check if this matches our target version
                  if (packageVersion === targetVersion) {
                    return true;
                  }

                  // Also check with semantic versioning for comparison
                  try {
                    if (semver.gte(packageVersion, targetVersion)) {
                      if (semver.gt(packageVersion, targetVersion)) {
                        console.log(chalk.blue(`   Flatpak has newer version: ${packageVersion} (target: ${targetVersion})`));
                      }
                      return true;
                    }
                  } catch (semverError) {
                    // If semver comparison fails, continue with other sources
                  }
                }
              }
            }
          }

          console.log(chalk.yellow(`   Flatpak version ${targetVersion} not found in source configuration`));
        }
      } else if (response.status === 404) {
        console.log(chalk.blue(`   Flatpak source configuration not found (404)`));
      } else {
        console.log(chalk.yellow(`   Flatpak check returned status: ${response.status}`));
      }
    } catch (fetchError: any) {
      console.log(chalk.yellow(`   Note: Unable to fetch Flatpak source configuration: ${fetchError?.message || fetchError}`));
    }

    return false;
  } catch (error: any) {
    console.log(chalk.yellow(`   Note: Unable to verify Flatpak package: ${error?.message || error}`));
    return false;
  }
}

/**
 * Check if Helm chart has been updated for the version
 */
export async function checkHelmChart(version: string): Promise<boolean> {
  try {
    // Check the Helm chart in the main repository
    const targetVersion = version.replace(/^v/, ''); // Remove 'v' prefix if present
    const url = 'https://raw.githubusercontent.com/kubernetes-sigs/headlamp/main/charts/headlamp/Chart.yaml';

    try {
      const response = await fetchWithTimeout(url, {
        headers: {
          'User-Agent': 'headlamp-releaser'
        }
      });

      if (response.ok) {
        const chartContent = await response.text();

        // Extract appVersion and version from Chart.yaml
        const appVersionMatch = chartContent.match(/^appVersion:\s*(.+)$/m);
        const chartVersionMatch = chartContent.match(/^version:\s*(.+)$/m);

        if (appVersionMatch) {
          const appVersion = appVersionMatch[1].trim().replace(/['"]/g, ''); // Remove quotes
          console.log(chalk.blue(`   Helm chart appVersion: ${appVersion}`));

          // Check if appVersion matches our target version
          if (appVersion === targetVersion) {
            if (chartVersionMatch) {
              const chartVersion = chartVersionMatch[1].trim().replace(/['"]/g, '');
              console.log(chalk.blue(`   Helm chart version: ${chartVersion}`));
            }
            return true;
          }

          // Also check with semantic versioning for comparison
          try {
            if (semver.gte(appVersion, targetVersion)) {
              if (semver.gt(appVersion, targetVersion)) {
                console.log(chalk.blue(`   Helm chart has newer appVersion: ${appVersion} (target: ${targetVersion})`));
              }
              if (chartVersionMatch) {
                const chartVersion = chartVersionMatch[1].trim().replace(/['"]/g, '');
                console.log(chalk.blue(`   Helm chart version: ${chartVersion}`));
              }
              return true;
            } else {
              console.log(chalk.yellow(`   Helm chart appVersion ${appVersion} is older than target ${targetVersion}`));
              return false;
            }
          } catch (semverError) {
            // If semver comparison fails, do exact string match
            return appVersion === targetVersion;
          }
        } else {
          console.log(chalk.yellow(`   Unable to parse appVersion from Helm Chart.yaml`));
          return false;
        }
      } else if (response.status === 404) {
        console.log(chalk.blue(`   Helm Chart.yaml not found (404)`));
      } else {
        console.log(chalk.yellow(`   Helm chart check returned status: ${response.status}`));
      }
    } catch (fetchError: any) {
      console.log(chalk.yellow(`   Note: Unable to fetch Helm Chart.yaml: ${fetchError?.message || fetchError}`));
    }

    return false;
  } catch (error: any) {
    console.log(chalk.yellow(`   Note: Unable to verify Helm chart: ${error?.message || error}`));
    return false;
  }
}

/**
 * Check if minikube addon has been updated for the version
 */
export async function checkMinikubeAddon(version: string): Promise<boolean> {
  try {
    // Check the minikube addons.go file for Headlamp addon image version
    const targetVersion = version.replace(/^v/, ''); // Remove 'v' prefix if present
    const url = 'https://raw.githubusercontent.com/kubernetes/minikube/master/pkg/minikube/assets/addons.go';

    try {
      const response = await fetchWithTimeout(url, {
        headers: {
          'User-Agent': 'headlamp-releaser'
        }
      });

      if (response.ok) {
        const content = await response.text();

        // Look for the headlamp addon definition and extract the image version
        // Pattern: "headlamp-k8s/headlamp:v0.28.0@sha256:..."
        const headlampAddonMatch = content.match(/"headlamp-k8s\/headlamp:v([0-9]+\.[0-9]+\.[0-9]+(?:-[^"@]+)?)(?:@[^"]+)?"/);

        if (headlampAddonMatch) {
          const addonVersion = headlampAddonMatch[1];
          console.log(chalk.blue(`   Minikube addon version: ${addonVersion}`));

          // Check if addon version matches our target version
          if (addonVersion === targetVersion) {
            return true;
          }

          // Also check with semantic versioning for comparison
          try {
            if (semver.gte(addonVersion, targetVersion)) {
              if (semver.gt(addonVersion, targetVersion)) {
                console.log(chalk.blue(`   Minikube addon has newer version: ${addonVersion} (target: ${targetVersion})`));
              }
              return true;
            } else {
              console.log(chalk.yellow(`   Minikube addon version ${addonVersion} is older than target ${targetVersion}`));
              return false;
            }
          } catch (semverError) {
            // If semver comparison fails, do exact string match
            return addonVersion === targetVersion;
          }
        } else {
          console.log(chalk.yellow(`   Unable to parse version from minikube addons.go`));
          return false;
        }
      } else if (response.status === 404) {
        console.log(chalk.blue(`   Minikube addons.go not found (404)`));
      } else {
        console.log(chalk.yellow(`   Minikube addon check returned status: ${response.status}`));
      }
    } catch (fetchError: any) {
      console.log(chalk.yellow(`   Note: Unable to fetch minikube addons.go: ${fetchError?.message || fetchError}`));
    }

    return false;
  } catch (error: any) {
    console.log(chalk.yellow(`   Note: Unable to verify minikube addon: ${error?.message || error}`));
    return false;
  }
}

/**
 * Check if Docker extension is available on DockerHub
 */
export async function checkDockerExtension(version: string): Promise<boolean> {
  try {
    const targetVersion = version.replace(/^v/, '');

    // DockerHub API endpoint for headlamp/headlamp-docker-extension
    const response = await fetchWithTimeout('https://hub.docker.com/v2/repositories/headlamp/headlamp-docker-extension/tags/?page_size=100');

    if (response.ok) {
      const data = await response.json();
      console.log(chalk.blue(`   Found ${data.results?.length || 0} Docker extension tags`));

      if (data.results && Array.isArray(data.results)) {
        // Look for tags that exactly match our version
        const versionTags = [`v${targetVersion}`, targetVersion];
        const matchingTag = data.results.find((tag: any) =>
          versionTags.includes(tag.name)
        );

        if (matchingTag) {
          console.log(chalk.blue(`   Docker extension tag found: ${matchingTag.name}`));
          return true;
        } else {
          // Check if latest tag exists, but don't assume it's the right version
          const latestTag = data.results.find((tag: any) => tag.name === 'latest');
          if (latestTag) {
            console.log(chalk.blue(`   Docker extension has 'latest' tag but no specific v${targetVersion} tag`));
          } else {
            console.log(chalk.blue(`   No Docker extension tags found for v${targetVersion}`));
          }
          return false;
        }
      }
    } else {
      console.log(chalk.yellow(`   Docker extension check returned status: ${response.status}`));
    }

    return false;
  } catch (error: any) {
    console.log(chalk.yellow(`   Note: Unable to verify Docker extension: ${error?.message || error}`));
    return false;
  }
}

interface ExtendedAssetResult {
  available: boolean;
  displayName: string;
  version?: string;
  isNewer?: boolean;
}

interface ExtendedAssetsStatus {
  containerImage: ExtendedAssetResult;
  homebrew: ExtendedAssetResult;
  winget: ExtendedAssetResult;
  chocolatey: ExtendedAssetResult;
  flatpak: ExtendedAssetResult;
  helm: ExtendedAssetResult;
  minikube: ExtendedAssetResult;
  dockerExtension: ExtendedAssetResult;
}

// Asset configuration
const EXTENDED_ASSETS = [
  { key: 'containerImage', name: 'Container image', description: 'GitHub Container Registry (ghcr.io)', checkFn: checkContainerImage, isCore: true },
  { key: 'homebrew', name: 'Homebrew formula', description: 'Homebrew/homebrew-cask', checkFn: checkHomebrewFormula, isCore: true },
  { key: 'winget', name: 'Winget package', description: 'microsoft/winget-pkgs', checkFn: checkWingetPackage, isCore: true },
  { key: 'chocolatey', name: 'Chocolatey package', description: 'community.chocolatey.org', checkFn: checkChocolateyPackage, isCore: true },
  { key: 'flatpak', name: 'Flatpak package', description: 'flathub/io.kinvolk.Headlamp', checkFn: checkFlatpakPackage, isCore: true },
  { key: 'dockerExtension', name: 'Docker extension', description: 'headlamp/headlamp-docker-extension', checkFn: checkDockerExtension, isCore: true },
  { key: 'helm', name: 'Helm chart', description: 'kubernetes-sigs/headlamp/charts/headlamp', checkFn: checkHelmChart, isCore: false },
  { key: 'minikube', name: 'Minikube addon', description: 'kubernetes/minikube/pkg/minikube/assets', checkFn: checkMinikubeAddon, isCore: false },
] as const;

/**
 * Check extended assets that are published after a release
 */
export async function checkExtendedAssets(version: string): Promise<ExtendedAssetsStatus> {
  console.log(chalk.blue('\nChecking extended release assets...'));

  // Display what we're checking
  EXTENDED_ASSETS.forEach(asset => {
    console.log(chalk.blue(`   ${asset.name}: ${asset.description}`));
  });

  const results = {} as ExtendedAssetsStatus;

  // Check all assets in parallel
  const checks = EXTENDED_ASSETS.map(async (asset) => {
    const available = await asset.checkFn(version);
    results[asset.key as keyof ExtendedAssetsStatus] = {
      available,
      displayName: asset.name
    };
  });

  await Promise.all(checks);

  // Special handling for Homebrew version comparison
  if (results.homebrew.available) {
    try {
      const homebrewVersion = await getHomebrewVersion();
      if (homebrewVersion) {
        const cleanTargetVersion = version.replace(/^v/, '');
        const cleanFormulaVersion = homebrewVersion.replace(/^v/, '');

        results.homebrew.version = homebrewVersion;
        results.homebrew.isNewer = semver.gt(cleanFormulaVersion, cleanTargetVersion);
      }
    } catch (error) {
      // Ignore errors in version comparison
    }
  }

  // Display results
  displayExtendedAssetsResults(results, version);

  return results;
}

/**
 * Get the current Homebrew formula version
 */
async function getHomebrewVersion(): Promise<string | undefined> {
  try {
    const octokit = getOctokit();
    const { data: formulaFile } = await octokit.repos.getContent({
      owner: 'Homebrew',
      repo: 'homebrew-cask',
      path: 'Casks/h/headlamp.rb'
    });

    if ('content' in formulaFile) {
      const content = Buffer.from(formulaFile.content, 'base64').toString();
      const versionMatch = content.match(/version\s+["']([^"']+)["']/);
      const urlVersionMatch = content.match(/\/v([0-9]+\.[0-9]+\.[0-9]+(?:-[^\/]+)?)\.tar\.gz/);

      return versionMatch?.[1] || urlVersionMatch?.[1];
    }
  } catch (error) {
    // Ignore errors
  }
  return undefined;
}

/**
 * Display extended assets results in a clean format
 */
function displayExtendedAssetsResults(results: ExtendedAssetsStatus, version: string): void {
  Object.entries(results).forEach(([key, result]) => {
    if (result.available) {
      if (key === 'homebrew' && result.isNewer) {
        console.log(chalk.green(`↗️  ${result.displayName} updated for v${version} (v${result.version} available)`));
      } else {
        console.log(chalk.green(`✅ ${result.displayName} found for v${version}`));
      }
    } else {
      console.log(chalk.yellow(`⚠️  ${result.displayName} not found for v${version}`));
    }
  });
}

/** Inputs for a release workflow dispatch. */
export interface ReleaseWorkflowConfig {
  name: string;
  workflowId: string;
  inputs: Record<string, string>;
}

export interface ReleaseWorkflowRun {
  name: string;
  runId: number;
  url: string;
  /** Only independent desktop builds may be retried or fail without stopping other platforms. */
  build?: { sha: string; workflowId: string };
}

/** Include the accepted run URL if all status reads fail. */
async function readWorkflowRun(octokit: Octokit, runId: number) {
  const url = `https://github.com/${OWNER}/${REPO}/actions/runs/${runId}`;
  try {
    const { data } = await octokit.actions.getWorkflowRun({ owner: OWNER, repo: REPO, run_id: runId });
    return data;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read ${url}: ${message}. The run may still be active. Check Actions before retrying.`);
  }
}

const MAX_BUILD_ATTEMPTS = 3;

/** A capacity notice alone is not evidence that GitHub failed to start the job. */
async function retryUnassignedBuild(
  octokit: Octokit,
  run: ReleaseWorkflowRun,
  data: Awaited<ReturnType<typeof readWorkflowRun>>
): Promise<number | undefined> {
  const attempt = data.run_attempt;
  if (!run.build || data.conclusion !== 'failure' || data.id !== run.runId ||
      data.event !== 'workflow_dispatch' || data.path !== `.github/workflows/${run.build.workflowId}` ||
      !attempt || !Number.isSafeInteger(attempt) || attempt < 1 || attempt >= MAX_BUILD_ATTEMPTS) return;

  const repo = { owner: OWNER, repo: REPO };
  const jobs = await octokit.paginate(octokit.actions.listJobsForWorkflowRunAttempt, {
    ...repo, run_id: run.runId, attempt_number: attempt, per_page: 100
  });
  const failed = jobs.filter(job => job.conclusion !== 'success' && job.conclusion !== 'skipped');
  if (!failed.length) return;

  for (const job of failed) {
    if (!Number.isSafeInteger(job.id) || job.id <= 0 || job.run_id !== run.runId ||
        job.run_attempt !== attempt || job.head_sha !== run.build.sha ||
        job.status !== 'completed' || (job.conclusion !== 'cancelled' && job.conclusion !== 'failure') ||
        job.runner_id || job.runner_name || job.steps?.length !== 0) return;

    const checkId = Number(job.check_run_url?.match(/\/check-runs\/(\d+)$/)?.[1]);
    if (!Number.isSafeInteger(checkId) || checkId <= 0) return;
    const annotations = await octokit.paginate(octokit.checks.listAnnotations, {
      ...repo, check_run_id: checkId, per_page: 100
    });
    const errors = annotations.filter(annotation => annotation.annotation_level === 'failure');
    if (!errors.length || !errors.every(annotation =>
      /^The job was not acquired by Runner of type hosted even after multiple attempts\.?$/i.test(annotation.message?.trim() ?? '')
    )) return;
  }

  // A maintainer may have started another attempt while we inspected the previous jobs.
  const { data: current } = await octokit.actions.getWorkflowRun({ ...repo, run_id: run.runId });
  if (current.id !== run.runId || current.head_sha !== run.build.sha || !current.run_attempt) return;
  if (current.run_attempt > attempt) {
    console.log(`${run.name} already has a newer attempt. Monitoring ${run.url}`);
    return attempt;
  }
  if (current.run_attempt !== attempt || current.status !== 'completed' || current.conclusion !== 'failure') return;

  // Rerun in place so the commit, run ID and successful matrix siblings are preserved.
  const request = { signal: AbortSignal.timeout(30000) };
  if (failed.length === 1) {
    await octokit.actions.reRunJobForWorkflowRun({ ...repo, job_id: failed[0].id, request });
  } else {
    await octokit.actions.reRunWorkflowFailedJobs({ ...repo, run_id: run.runId, request });
  }
  console.warn(chalk.yellow(
    `${run.name}: GitHub could not allocate a hosted runner. Requested attempt ${attempt + 1}/${MAX_BUILD_ATTEMPTS}: ${run.url}`
  ));
  return attempt;
}

/** After each poll with new successes, optionally dispatch and watch one dependent run. */
export async function waitForWorkflows(
  runs: ReleaseWorkflowRun[],
  nextRun?: (succeeded: ReadonlySet<number>) => Promise<ReleaseWorkflowRun | undefined>
): Promise<void> {
  const octokit = getOctokit();
  const timeout = 6 * 60 * 60 * 1000;
  const pending = new Map(runs.map(run => [run, Date.now() + timeout]));
  const succeeded = new Set<number>();
  const retried = new Map<number, { attempt: number; stalePolls: number }>();
  const failures: string[] = [];
  while (pending.size) {
    const previous = succeeded.size;
    for (const [run, deadline] of pending) {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ${[...pending.keys()].map(item => item.url).join(', ')}`);
      }
      const data = await readWorkflowRun(octokit, run.runId);
      if (run.build && data.head_sha !== run.build.sha) {
        throw new Error(`${run.name} no longer matches commit ${run.build.sha}: ${run.url}`);
      }
      // GitHub can keep returning the previous completed attempt after accepting a rerun.
      const last = retried.get(run.runId);
      if (last && (!data.run_attempt || data.run_attempt <= last.attempt)) {
        if (++last.stalePolls <= 4) continue;
        pending.delete(run);
        const message = `Could not confirm a new ${run.name} attempt. Check Actions before retrying: ${run.url}`;
        console.warn(chalk.yellow(message));
        failures.push(message);
        continue;
      }
      if (data.status !== 'completed') continue;
      if (data.conclusion !== 'success') {
        let failure = `${run.name} finished with ${data.conclusion}: ${run.url}`;
        if (!run.build) throw new Error(failure);
        try {
          const attempt = await retryUnassignedBuild(octokit, run, data);
          if (attempt) {
            retried.set(run.runId, { attempt, stalePolls: 0 });
            continue;
          }
        } catch (error) {
          if (!(error instanceof Error && 'status' in error)) throw error;
          failure += `. Could not confirm a safe retry: ${error.message}. Check Actions before retrying manually`;
        }
        pending.delete(run);
        console.warn(chalk.yellow(`${failure}. Continuing with the other platforms.`));
        failures.push(failure);
        continue;
      }
      pending.delete(run);
      console.log(chalk.green(`${run.name} succeeded: ${run.url}`));
      succeeded.add(run.runId);
    }
    if (nextRun && succeeded.size > previous) {
      const next = await nextRun(succeeded);
      if (next) pending.set(next, Date.now() + timeout);
    }
    if (pending.size) {
      console.log(`Waiting for ${[...pending.keys()].map(run => run.name).join(', ')}...`);
      await timers.setTimeout(30000);
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
}

/**
 * Select platform workflows and build the ref they run from. Request macOS
 * notarization only upstream and keep Windows Authenticode signing disabled.
 */
export function releaseWorkflowConfigs(
  gitRef: string,
  platform: string
): ReleaseWorkflowConfig[] {
  const workflows: ReleaseWorkflowConfig[] = [];

  if (platform === 'all' || platform === 'windows') {
    workflows.push({
      name: 'Windows',
      workflowId: 'app-artifacts-win.yml',
      inputs: { buildBranch: gitRef, signBinaries: 'false' }
    });
  }
  if (platform === 'all' || platform === 'mac') {
    workflows.push({
      name: 'Mac',
      workflowId: 'app-artifacts-mac.yml',
      inputs: { buildBranch: gitRef, signBinaries: String(!isPractice()) }
    });
  }
  if (platform === 'all' || platform === 'linux') {
    workflows.push({
      name: 'Linux',
      workflowId: 'app-artifacts-linux.yml',
      inputs: { buildBranch: gitRef }
    });
  }
  return workflows;
}

/** Return the exact run created by GitHub, never a guess based on recent runs. */
export async function dispatchWorkflow(workflow: ReleaseWorkflowConfig, ref: string): Promise<number> {
  let details: unknown;
  try {
    const response = await getOctokit().request('POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches', {
      owner: OWNER,
      repo: REPO,
      workflow_id: workflow.workflowId,
      ref,
      inputs: workflow.inputs,
      return_run_details: true,
      request: { signal: AbortSignal.timeout(30000) }
    });
    details = response.data;
  } catch (error) {
    if (!transientFailure(error)) throw error;
    throw new Error(`${workflow.name} may already have started: ${String(error)}. Check Actions before retrying.`);
  }
  if (!details || typeof details !== 'object' || !('workflow_run_id' in details) ||
      typeof details.workflow_run_id !== 'number' || !Number.isSafeInteger(details.workflow_run_id) ||
      details.workflow_run_id <= 0) {
    throw new Error(`GitHub did not return the ${workflow.name} run ID. Check Actions before retrying.`);
  }
  return details.workflow_run_id;
}

/**
 * Verify each dispatch's own run against the requested commit. Concurrent
 * builds of the same commit cannot be distinguished by their timestamps.
 *
 * @param gitRef The git ref/branch/tag to build from
 * @param platform The platform to build: 'all', 'windows', 'mac', or 'linux'
 * @param pushedCommit Local commit pinned before an optional release branch push
 * @returns Platform names, run IDs and URLs for the requested builds.
 * @throws If GitHub omits the run ID or the ref changes during dispatch.
 */
export async function triggerBuildWorkflows(
  gitRef: string,
  platform: string,
  pushedCommit?: string
): Promise<ReleaseWorkflowRun[]> {
  const octokit = getOctokit();
  const workflows = releaseWorkflowConfigs(gitRef, platform);

  console.log(chalk.blue(`\nTriggering ${workflows.length} workflow(s)...`));

  const triggeredRuns: ReleaseWorkflowRun[] = [];
  const { data: requestedCommit } = await octokit.repos.getCommit({
    owner: OWNER,
    repo: REPO,
    ref: pushedCommit ? `refs/heads/${gitRef}` : gitRef
  });
  const expected = pushedCommit ?? requestedCommit.sha;
  if (requestedCommit.sha !== expected) {
    throw new Error(`${gitRef} moved after push: GitHub reports ${requestedCommit.sha}, expected ${expected}. No builds dispatched.`);
  }

  for (const workflow of workflows) {
    console.log(chalk.blue(`  Triggering ${workflow.name} build workflow...`));
    const runId = await dispatchWorkflow(workflow, gitRef);
    console.log(chalk.green(`  ${workflow.name} dispatched: https://github.com/${OWNER}/${REPO}/actions/runs/${runId}`));
    const run = await readWorkflowRun(octokit, runId);
    if (run.head_sha !== expected) {
      throw new Error(`Run ${runId} built ${run.head_sha}; expected ${expected} for ${gitRef}.`);
    }
    triggeredRuns.push({
      name: workflow.name, runId, url: run.html_url,
      build: { sha: expected, workflowId: workflow.workflowId }
    });
  }

  return triggeredRuns;
}

/**
 * Get latest app build workflow runs
 *
 * @param limit Number of runs to fetch per workflow
 * @param platform Filter by platform: 'all', 'windows', 'mac', or 'linux'
 * @returns Array of workflow runs with their details and artifacts
 */
export async function getLatestAppRuns(
  limit: number = 5,
  platform: string = 'all'
): Promise<
  Array<{
    workflowName: string;
    runs: Array<{
      id: number;
      status: string;
      conclusion: string | null;
      headBranch: string;
      headSha: string;
      createdAt: string;
      url: string;
      artifacts: Array<{
        name: string;
        size: number;
        downloadUrl: string;
      }>;
    }>;
  }>
> {
  const octokit = getOctokit();

  interface WorkflowConfig {
    name: string;
    workflowId: string;
  }

  const workflows: WorkflowConfig[] = [];

  if (platform === 'all' || platform === 'windows') {
    workflows.push({
      name: 'Windows',
      workflowId: 'app-artifacts-win.yml'
    });
  }

  if (platform === 'all' || platform === 'mac') {
    workflows.push({
      name: 'Mac',
      workflowId: 'app-artifacts-mac.yml'
    });
  }

  if (platform === 'all' || platform === 'linux') {
    workflows.push({
      name: 'Linux',
      workflowId: 'app-artifacts-linux.yml'
    });
  }

  const results = [];

  for (const workflow of workflows) {
    try {
      // Get workflow runs
      const { data: runsData } = await octokit.actions.listWorkflowRuns({
        owner: OWNER,
        repo: REPO,
        workflow_id: workflow.workflowId,
        per_page: limit
      });

      const runs = [];

      for (const run of runsData.workflow_runs) {
        // Get artifacts for this run
        const { data: artifactsData } = await octokit.actions.listWorkflowRunArtifacts({
          owner: OWNER,
          repo: REPO,
          run_id: run.id
        });

        const artifacts = artifactsData.artifacts.map(artifact => ({
          name: artifact.name,
          size: artifact.size_in_bytes,
          downloadUrl: `https://github.com/${OWNER}/${REPO}/actions/runs/${run.id}/artifacts/${artifact.id}`
        }));

        runs.push({
          id: run.id,
          status: run.status || 'unknown',
          conclusion: run.conclusion,
          headBranch: run.head_branch || 'unknown',
          headSha: run.head_sha,
          createdAt: run.created_at,
          url: run.html_url,
          artifacts
        });
      }

      results.push({
        workflowName: workflow.name,
        runs
      });
    } catch (error: any) {
      console.error(chalk.red(`Failed to fetch runs for ${workflow.name}:`));
      console.error(chalk.red(`  ${error?.message || error}`));
    }
  }

  return results;
}
