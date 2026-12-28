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
import { isMap, isSeq, parseDocument } from 'yaml';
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
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    return response;
  } catch (error) {
    clearTimeout(timeoutId);
    throw error;
  }
}

/** GitHub's metadata for one file attached to a release. */
interface ReleaseAsset {
  /** Stable asset ID used for API downloads and detecting replacement uploads. */
  id: number;
  /** Attached filename matched against the release manifest. */
  name: string;
  /** GitHub-computed `algorithm:hash`, absent or null when no digest is available. */
  digest?: string | null;
  /** Uploaded file size in bytes. */
  size: number;
  /** Browser-facing download link rather than the API asset endpoint. */
  browser_download_url: string;
  /** GitHub upload state; only `uploaded` indicates completion. */
  state: string;
  /** Media type reported for the uploaded file. */
  content_type: string;
}

/** Release metadata and the attached assets at the time of verification. */
export interface GitHubRelease {
  /** Numeric ID used to target the same release across workflow steps. */
  id: number;
  /** GitHub page URL, including the assigned draft link before publication. */
  html_url: string;
  /** Display name, which may be unset or differ from the tag. */
  name: string | null;
  /** Associated Git tag, normally `v<version>`; may be empty on an untagged draft. */
  tag_name: string;
  /** Whether publication is still pending. */
  draft: boolean;
  /** Whether GitHub classifies the release as a prerelease. */
  prerelease: boolean;
  /** Creation timestamp reported by GitHub. */
  created_at: string;
  /** Publication timestamp, or null for an unpublished draft. */
  published_at: string | null;
  /** All attachments in the snapshot, including incomplete uploads. */
  assets: ReleaseAsset[];
}

/**
 * Identify errors that can leave a write's outcome uncertain.
 *
 * @param error Failure caught from a GitHub request.
 * @returns True for timeouts, HTTP 408 or 429, and server errors.
 */
function transientFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = 'status' in error ? error.status : undefined;
  return (
    error.name === 'TimeoutError' ||
    status === 408 ||
    status === 429 ||
    (typeof status === 'number' && status >= 500 && status < 600)
  );
}

/**
 * Back off for at most three retries without shortening GitHub's rate-limit delays.
 *
 * @param error Failed GET request's error, including any response headers.
 * @param attempt Zero-based index of the failed attempt.
 * @param runLookup Allow a temporary 404 while a newly dispatched run becomes visible.
 * @returns Milliseconds to wait, or undefined to stop, including when the wait exceeds one minute.
 */
function retryDelay(error: unknown, attempt: number, runLookup: boolean): number | undefined {
  if (attempt >= 3 || !(error instanceof Error)) return;
  const status = 'status' in error ? error.status : undefined;
  const response = 'response' in error ? error.response : undefined;
  const headers =
    response && typeof response === 'object' && 'headers' in response
      ? response.headers
      : undefined;
  let delay = 1000 * 2 ** attempt;
  let limited = false;
  if (headers && typeof headers === 'object') {
    if ('retry-after' in headers) {
      const value = String(headers['retry-after']);
      const wait = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
      delay = Math.max(delay, wait);
      limited = true;
    }
    if (
      'x-ratelimit-remaining' in headers &&
      headers['x-ratelimit-remaining'] === '0' &&
      'x-ratelimit-reset' in headers
    ) {
      delay = Math.max(delay, Number(headers['x-ratelimit-reset']) * 1000 - Date.now() + 1000);
      limited = true;
    }
  }
  if (!transientFailure(error) && !(status === 404 && runLookup) && !(status === 403 && limited))
    return;
  if (Number.isFinite(delay) && delay <= 60000) return delay;
}

let cliToken: string | undefined;

/**
 * Resolve GitHub authentication without exporting local `gh` credentials to build tools.
 *
 * @returns `GITHUB_TOKEN`, then `GH_TOKEN`, falling back locally to the cached `gh` token.
 * @throws If Actions lacks an explicit token or no local credential is available.
 */
function githubToken(): string {
  const configured = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  if (configured) return configured;
  if (process.env.GITHUB_ACTIONS === 'true') {
    throw new Error('Set GITHUB_TOKEN or GH_TOKEN for the GitHub Actions job.');
  }
  if (cliToken) return cliToken;
  const result = childProcess.spawnSync('gh', ['auth', 'token', '--hostname', 'github.com'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: REQUEST_TIMEOUT_MS,
  });
  if (result.error || result.status !== 0 || !result.stdout.trim()) {
    throw new Error(
      "GitHub authentication required. Run 'gh auth login --hostname github.com' or set GITHUB_TOKEN."
    );
  }
  cliToken = result.stdout.trim();
  return cliToken;
}

/**
 * Create a GitHub client that never retries writes and rejects redirects on non-GET requests.
 *
 * @returns An authenticated client with bounded GET retries unless the caller supplies its own signal.
 */
export function getOctokit(): Octokit {
  const octokit = new Octokit({ auth: githubToken() });
  octokit.hook.wrap('request', async (request, options) => {
    // Octokit's inner hooks are already bound to this options object.
    if (options.method !== 'GET') {
      options.request = { ...options.request, redirect: 'error' };
      return request(options);
    }
    // Optional reads with their own time budget must not delay monitoring with retries.
    if (options.request?.signal) return request(options);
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

/** Require both an active workflow and a dispatchable definition on the selected repository's main branch. */
export async function requirePublisher(): Promise<void> {
  const path = '.github/workflows/publish-release.yml';
  const octokit = getOctokit();
  try {
    const { data } = await octokit.actions.getWorkflow({
      owner: OWNER,
      repo: REPO,
      workflow_id: 'publish-release.yml',
      request: { redirect: 'error' },
    });
    if (data.state === 'active' && data.path === path) {
      const { data: file } = await octokit.repos.getContent({
        owner: OWNER,
        repo: REPO,
        path,
        ref: 'main',
      });
      if ('content' in file && file.encoding === 'base64') {
        const workflow = parseDocument(Buffer.from(file.content, 'base64').toString('utf8'));
        if (!workflow.errors.length && workflow.hasIn(['on', 'workflow_dispatch'])) return;
      }
    }
  } catch (error) {
    if (!(error instanceof Error && 'status' in error && error.status === 404)) throw error;
  }
  throw new Error(
    `Install and enable publish-release.yml with workflow_dispatch on ${repository()} main and check token access.`
  );
}

/**
 * Fetch a pinned release or search all release pages, preferring an exact tag
 * over a display name, including `headlamp-` names on untagged prerelease drafts.
 *
 * @param version Expected release version without the tag's `v` prefix.
 * @param releaseId Numeric ID to fetch directly, requiring an exact tag match.
 * @returns The matching release, or null for no search match or a mismatched pinned tag.
 * @throws If the ID is invalid, the search is ambiguous or the API request fails.
 */
export async function getRelease(
  version: string,
  releaseId?: string
): Promise<GitHubRelease | null> {
  const octokit = getOctokit();
  if (releaseId !== undefined) {
    if (!/^[1-9]\d*$/.test(releaseId) || !Number.isSafeInteger(Number(releaseId))) {
      throw new Error(`Invalid release ID: ${releaseId}`);
    }
    const { data } = await octokit.repos.getRelease({
      owner: OWNER,
      repo: REPO,
      release_id: Number(releaseId),
    });
    return data.tag_name === `v${version}` ? data : null;
  }
  const releases = await octokit.paginate(octokit.repos.listReleases, {
    owner: OWNER,
    repo: REPO,
    per_page: 100,
  });

  const tagName = `v${version}`;
  const tagged = releases.filter(rel => rel.tag_name === tagName);
  const matches = tagged.length
    ? tagged
    : releases.filter(
        rel =>
          rel.name === version || (rel.name === `headlamp-${version}` && rel.draft && !rel.tag_name)
      );
  if (matches.length > 1) {
    throw new Error(
      `Multiple releases on ${repository()} match ${tagName}. Refusing to choose one.`
    );
  }
  return matches[0] ?? null;
}

/**
 * Define the desktop downloads checked on upload and before publication.
 *
 * @param releaseVersion Unprefixed version embedded in each filename.
 * @returns Required filenames mapped to the platform authorized to supply each file.
 */
export function requiredDesktopAssets(
  releaseVersion: string
): Map<string, 'mac' | 'win' | 'linux'> {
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
    [`headlamp_${releaseVersion}-1_amd64.deb`, 'linux'],
  ]);
}

/**
 * List the files required before an app release can be published.
 *
 * @param releaseVersion Unprefixed version used in payload and provenance filenames.
 * @returns Desktop filenames plus the checksum manifest, its signature and build provenance.
 */
export function requiredReleaseAssetNames(releaseVersion: string): string[] {
  return [
    ...requiredDesktopAssets(releaseVersion).keys(),
    `checksums.txt`,
    `checksums.txt.sigstore.json`,
    `headlamp-${releaseVersion}.intoto.jsonl`,
  ];
}

/**
 * Identify recognized downloads that need not be present for publication.
 *
 * @param releaseVersion Unprefixed version used to determine installer eligibility.
 * @returns Optional Windows MSI filenames for stable releases, or an empty list for prereleases.
 */
export function optionalReleaseAssetNames(releaseVersion: string): string[] {
  if (semver.prerelease(releaseVersion)) return [];
  return [`Headlamp-${releaseVersion}-win-x64.msi`, `Headlamp-${releaseVersion}-win-arm64.msi`];
}

/**
 * Derive a version from the tag, falling back to the display name for untagged drafts.
 *
 * @param release GitHub metadata to inspect.
 * @returns The value stripped of its `v` or `headlamp-` prefix, or null if neither field yields a version.
 */
export function releaseVersionFromRelease(release: GitHubRelease): string | null {
  const version = release.tag_name?.replace(/^v/, '') || release.name?.replace(/^headlamp-/, '');
  return version || null;
}

/**
 * Keep prereleases out of legacy desktop clients' stable update checks.
 *
 * @param version Validated semantic version without the `v` prefix.
 * @returns The bare stable version or a prerelease name prefixed with `headlamp-`.
 */
export function expectedReleaseName(version: string): string {
  return version.includes('-') ? `headlamp-${version}` : version;
}

/**
 * Check upload completeness independently of digest or signature verification.
 *
 * @param asset Attachment metadata returned by GitHub.
 * @returns True only for a completed upload with a positive byte count.
 */
export function releaseAssetIsReady(asset: ReleaseAsset): boolean {
  return asset.state === 'uploaded' && asset.size > 0;
}

/**
 * Report missing, optional and unexpected files. Publication separately verifies
 * the signed manifest and build provenance.
 *
 * @param releaseDraft Draft or published release with its attachment metadata.
 * @returns True if a version was found, all required uploads are ready and no prerelease MSI is present.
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

/**
 * Choose publication metadata without promoting a prerelease or superseding a newer stable version.
 *
 * @param version Unprefixed version being published.
 * @param releases Existing releases to check for newer published stable tags.
 * @returns GitHub update fields to apply in a single publication request.
 */
export function releasePublicationFields(
  version: string,
  releases: Pick<GitHubRelease, 'draft' | 'prerelease' | 'tag_name'>[]
): {
  /** Canonical display name, protected with `headlamp-` for prereleases. */
  name: string;
  /** Version tag, including the leading `v`. */
  tag_name: string;
  /** Clearing the draft flag makes the release public. */
  draft: false;
  /** Prerelease status derived from the semantic version. */
  prerelease: boolean;
  /** GitHub's string flag for promoting this release to Latest. */
  make_latest: 'true' | 'false';
} {
  const prerelease = Boolean(semver.prerelease(version));
  const newerStable = releases.some(
    release =>
      !release.draft &&
      !release.prerelease &&
      /^v\d+\.\d+\.\d+$/.test(release.tag_name) &&
      semver.valid(release.tag_name) &&
      semver.gt(release.tag_name, version)
  );
  return {
    name: expectedReleaseName(version),
    tag_name: `v${version}`,
    draft: false,
    prerelease,
    make_latest: prerelease || newerStable ? 'false' : 'true',
  };
}

/** The immutable Git objects and signing policy selected for one publication. */
interface ReleaseTagPin {
  /** Annotated tag object pushed by the CLI. */
  object: string;
  /** Commit covered by the verified desktop build provenance. */
  commit: string;
  /** Explicit opt-out for a practice fork, never for upstream. */
  allowUnsigned: boolean;
}

/**
 * Refuse to publish if the draft tag or verified assets changed. Set the
 * display name, tag, prerelease flag and latest policy in the same request
 * that publishes the draft, so a concurrent rename cannot expose an RC.
 * Call only while holding the publication queue.
 *
 * @param release Verified draft snapshot to compare with GitHub immediately before publishing.
 * @param version Unprefixed version used to compute publication fields.
 * @param tag Tag and source identities required immediately before and after publication.
 * @returns Whether this release should be Latest and update stable distribution channels.
 */
export async function publishDraftRelease(
  release: GitHubRelease,
  version: string,
  tag: ReleaseTagPin
): Promise<boolean> {
  const octokit = getOctokit();
  const {
    data: current,
  }: {
    /** Fresh snapshot of the pinned release before the publication write. */
    data: GitHubRelease;
  } = await octokit.repos.getRelease({
    owner: OWNER,
    repo: REPO,
    release_id: release.id,
  });
  /**
   * Compare current attachments to the verified snapshot without relying on listing order.
   *
   * @param candidate Release fetched before publication or after an uncertain write.
   * @returns True if the same assets are ready with unchanged IDs, names and digests.
   */
  const assetsMatch = (candidate: GitHubRelease) =>
    candidate.assets.length === release.assets.length &&
    release.assets.every(asset => {
      const latest = candidate.assets.find(other => other.id === asset.id);
      return (
        latest &&
        releaseAssetIsReady(latest) &&
        latest.name === asset.name &&
        latest.digest === asset.digest
      );
    });
  if (!current.draft || current.tag_name !== release.tag_name || !assetsMatch(current)) {
    throw new Error('The draft or its assets changed during verification. Recheck the release.');
  }
  const releases = semver.prerelease(version)
    ? []
    : await octokit.paginate(octokit.repos.listReleases, {
        owner: OWNER,
        repo: REPO,
        per_page: 100,
      });
  const fields = releasePublicationFields(version, releases);
  // The publication queue serializes releases, not Git ref updates.
  await checkPushedTag(version, tag);
  try {
    await octokit.repos.updateRelease({
      owner: OWNER,
      repo: REPO,
      release_id: release.id,
      ...fields,
      // If the ref disappears during the write, never default to the tip of main.
      target_commitish: tag.commit,
      request: { signal: AbortSignal.timeout(30000) },
    });
  } catch (error) {
    if (!transientFailure(error)) throw error;
    // Reconcile the write under the publication lock. Never issue a second PATCH.
    const published = await getRelease(version, String(release.id));
    if (
      !published ||
      published.draft ||
      published.name !== fields.name ||
      published.prerelease !== fields.prerelease ||
      !assetsMatch(published)
    ) {
      throw error;
    }
    if (fields.make_latest === 'true') {
      const { data: latest } = await octokit.repos.getLatestRelease({ owner: OWNER, repo: REPO });
      if (latest.id !== release.id) throw error;
    }
    console.warn(
      `Publication response lost. Confirmed v${version} on GitHub without resubmitting.`
    );
  }
  // GitHub has no conditional release PATCH on a tag object ID. Do not authorize
  // downstream jobs until the tag is confirmed, including after a lost response.
  try {
    await checkPushedTag(version, tag);
  } catch (error) {
    throw new Error(
      `Release v${version} may already be public. Post-publication tag verification failed: ${String(
        error
      )} ` +
        'Distribution updates were not dispatched. Inspect the release and tag before retrying.'
    );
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
export async function downloadReleaseAsset(
  release: GitHubRelease,
  name: string
): Promise<Buffer | null> {
  const asset = release.assets.find(a => a.name === name);
  if (!asset) {
    return null;
  }

  const octokit = getOctokit();
  const { data } = await octokit.repos.getReleaseAsset({
    owner: OWNER,
    repo: REPO,
    asset_id: asset.id,
    headers: { accept: 'application/octet-stream' },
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
 * Look up the pushed tag's signature status, treating lightweight tags as unverified.
 *
 * @param version Version of the tag without the `v` prefix.
 * @param expectedObject When publishing, the exact local object ID pushed to the selected remote.
 * @param expectedCommit Commit verified against the signed desktop build provenance.
 * @returns GitHub's verification status, or null if the tag ref was not found.
 * @throws If the tag name, object or commit differs, or the lookup fails.
 */
export async function getTagVerification(
  version: string,
  expectedObject?: string,
  expectedCommit?: string
): Promise<TagVerification | null> {
  const octokit = getOctokit();
  let ref;
  try {
    ({ data: ref } = await octokit.git.getRef({
      owner: OWNER,
      repo: REPO,
      ref: `tags/v${version}`,
    }));
  } catch (error) {
    if ((error as { status?: number }).status === 404) {
      return null;
    }
    throw error;
  }

  if (expectedObject && ref.object.sha !== expectedObject) {
    throw new Error(
      `Remote tag v${version} differs from the tag used to verify the release assets.`
    );
  }
  if (ref.object.type !== 'tag') {
    return { verified: false, reason: 'lightweight' };
  }

  const { data: tag } = await octokit.git.getTag({
    owner: OWNER,
    repo: REPO,
    tag_sha: ref.object.sha,
  });
  if (
    tag.tag !== `v${version}` ||
    tag.object.type !== 'commit' ||
    (expectedCommit && tag.object.sha !== expectedCommit)
  ) {
    throw new Error(
      `GitHub tag v${version} does not match the expected tag name and release commit.`
    );
  }

  return {
    verified: tag.verification?.verified === true,
    reason: tag.verification?.reason ?? 'unknown',
  };
}

/** The result of checking whether a release tag is properly signed. */
export interface ReleaseTagCheck {
  /** Only a draft with no tag yet is informational rather than verified or failed. */
  level: 'ok' | 'info' | 'error';
  /** A human-readable description of the result. */
  message: string;
}

/** Reasons GitHub could not attribute the signature to the tagger's account. */
const UNATTRIBUTED_SIGNATURE_REASONS = new Set([
  'unknown_key',
  'no_user',
  'unverified_email',
  'bad_email',
]);

/**
 * Reasons GitHub reports when it couldn't check the signature, or its
 * certificate's revocation status, at the moment.
 */
const TRANSIENT_VERIFICATION_REASONS = new Set([
  'gpgverify_error',
  'gpgverify_unavailable',
  'ocsp_pending',
  'ocsp_error',
]);

/**
 * Enforce the same policy locally and in the queued publisher.
 *
 * @param verification Pushed tag verification, or null for an absent ref.
 * @param allowUnsigned Whether the caller requested the practice-only override.
 * @returns True if the tag cannot be used to publish the draft.
 */
export function shouldStopPublishing(
  verification: TagVerification | null,
  allowUnsigned: boolean
): boolean {
  if (!verification || verification.reason === 'lightweight') return true;
  return !verification.verified && !(isPractice() && allowUnsigned);
}

/**
 * Retry only missing refs and temporary verification failures. Check the ref
 * again after reading the immutable annotation so the mutable name is read last.
 *
 * @param version Version without the leading `v`.
 * @param tag Tag object, build commit and practice-only signature policy.
 * @throws If the pinned tag is absent, moved, or fails the signing policy.
 */
export async function checkPushedTag(version: string, tag: ReleaseTagPin): Promise<void> {
  let verification = await getTagVerification(version, tag.object, tag.commit);
  for (let attempt = 1; attempt < 3; attempt++) {
    if (verification && !TRANSIENT_VERIFICATION_REASONS.has(verification.reason)) break;
    await timers.setTimeout(2000);
    verification = await getTagVerification(version, tag.object, tag.commit);
  }
  const result = evaluateReleaseTag(version, verification, false);
  if (shouldStopPublishing(verification, tag.allowUnsigned)) throw new Error(result.message);

  const { data: ref } = await getOctokit().git.getRef({
    owner: OWNER,
    repo: REPO,
    ref: `tags/v${version}`,
  });
  if (ref.object.type !== 'tag' || ref.object.sha !== tag.object) {
    throw new Error(`Remote tag v${version} moved during verification.`);
  }
  if (result.level === 'ok') console.log(chalk.green(`✅ ${result.message}`));
  else console.warn(chalk.yellow(`Warning: ${result.message}`));
}

/**
 * Require a GitHub-verified signature once the tag exists.
 *
 * @param version Version without the `v` prefix.
 * @param verification GitHub's tag status, or null if the ref is absent.
 * @param isDraft Whether the release can still be waiting for its tag.
 * @returns The release check status and operator guidance.
 */
export function evaluateReleaseTag(
  version: string,
  verification: TagVerification | null,
  isDraft: boolean
): ReleaseTagCheck {
  const tag = `v${version}`;
  if (!verification) {
    return isDraft
      ? {
          level: 'info',
          message: `Tag ${tag} has not been pushed yet. Run this check again after pushing it.`,
        }
      : { level: 'error', message: `Tag ${tag} was not found on GitHub.` };
  }
  if (verification.verified) {
    return { level: 'ok', message: `Tag ${tag} is signed and GitHub shows it as verified.` };
  }
  if (verification.reason === 'lightweight' || verification.reason === 'unsigned') {
    return {
      level: 'error',
      message: `Tag ${tag} is not signed (${verification.reason}). Release tags must be signed, see the release guide.`,
    };
  }
  if (TRANSIENT_VERIFICATION_REASONS.has(verification.reason)) {
    return {
      level: 'error',
      message:
        `GitHub could not verify the signature of tag ${tag} right now (reason: ${verification.reason}). ` +
        `Run this check again later.`,
    };
  }
  if (UNATTRIBUTED_SIGNATURE_REASONS.has(verification.reason)) {
    return {
      level: 'error',
      message:
        `Tag ${tag} is signed, but GitHub does not show it as verified (reason: ${verification.reason}). ` +
        `Check the tagger's verified email and register the signing key on GitHub: ` +
        `https://docs.github.com/en/authentication/managing-commit-signature-verification`,
    };
  }
  return {
    level: 'error',
    message: `Tag ${tag} has a signature that GitHub could not verify (reason: ${verification.reason}). Re-sign the tag.`,
  };
}

/**
 * Bind a canonical container tag to the signing workflow and the exact tagged commit.
 *
 * @param tag Full release tag including `v`, used for both the image and workflow ref.
 * @param commit Commit SHA required in the signing workflow's certificate.
 * @returns Cosign arguments for verifying the versioned GHCR image.
 */
export function imageVerificationArgs(tag: string, commit: string): string[] {
  return [
    'verify',
    `ghcr.io/headlamp-k8s/headlamp:${tag}`,
    '--certificate-identity',
    `https://github.com/${repository()}/.github/workflows/container-publish.yml@refs/tags/${tag}`,
    '--certificate-oidc-issuer',
    'https://token.actions.githubusercontent.com',
    '--certificate-github-workflow-sha',
    commit,
  ];
}

/**
 * Verify the image currently at the canonical tag against the exact release commit.
 *
 * @param version Unprefixed version used to resolve the Git tag and image.
 * @returns True when Cosign verifies the image successfully.
 * @throws If GitHub cannot resolve the tag or Cosign cannot run to completion.
 */
export async function checkContainerImage(version: string): Promise<boolean> {
  const tag = `v${version}`;
  const { data: commit } = await getOctokit().repos.getCommit({
    owner: OWNER,
    repo: REPO,
    ref: `refs/tags/${tag}`,
  });
  const result = childProcess.spawnSync('cosign', imageVerificationArgs(tag, commit.sha), {
    stdio: ['ignore', 'ignore', 'inherit'],
    timeout: 60000,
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
      path: 'Casks/h/headlamp.rb',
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
          console.log(
            chalk.blue(
              `   Homebrew formula version: ${cleanFormulaVersion} (newer than ${cleanTargetVersion})`
            )
          );
          return true;
        } else {
          console.log(
            chalk.yellow(
              `   Homebrew formula version: ${cleanFormulaVersion} (older than ${cleanTargetVersion})`
            )
          );
          return false;
        }
      } else {
        console.log(chalk.yellow(`   Unable to parse version from Homebrew formula`));
        return false;
      }
    }

    return false;
  } catch (error) {
    console.log(
      chalk.yellow(`   Note: Unable to verify Homebrew formula (repository may not be accessible)`)
    );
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
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'headlamp-releaser',
        },
      });

      if (response.ok) {
        const contents = await response.json();
        if (Array.isArray(contents) && contents.length > 0) {
          // Found version directory, check for manifest files
          const hasYamlFiles = contents.some(
            (file: any) => file.name.endsWith('.yaml') || file.name.endsWith('.yml')
          );
          if (hasYamlFiles) {
            console.log(
              chalk.blue(`   Winget manifest directory found with ${contents.length} files`)
            );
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
      console.log(
        chalk.yellow(
          `   Note: Unable to fetch winget manifest: ${fetchError?.message || fetchError}`
        )
      );
    }

    return false;
  } catch (error: any) {
    console.log(
      chalk.yellow(`   Note: Unable to verify Winget package: ${error?.message || error}`)
    );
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
          Accept: 'application/json',
          'User-Agent': 'headlamp-releaser',
        },
      });

      if (response.ok) {
        const data = await response.json();
        if (data.d && data.d.results && Array.isArray(data.d.results)) {
          const packages = data.d.results;
          console.log(chalk.blue(`   Found ${packages.length} Chocolatey package versions`));

          // Look for our specific version
          const matchingPackage = packages.find(
            (pkg: any) => pkg.Version === targetVersion || pkg.NormalizedVersion === targetVersion
          );

          if (matchingPackage) {
            console.log(
              chalk.blue(`   Chocolatey package version found: ${matchingPackage.Version}`)
            );
            return true;
          }

          // Show available versions for debugging (first 5)
          const availableVersions = packages.map((pkg: any) => pkg.Version).slice(0, 5);

          if (availableVersions.length > 0) {
            console.log(
              chalk.blue(
                `   Available Chocolatey versions: ${availableVersions.join(', ')}${
                  packages.length > 5 ? '...' : ''
                }`
              )
            );
          }

          return false;
        }
      } else if (response.status === 404) {
        console.log(chalk.blue(`   Chocolatey package not found (404)`));
      } else {
        console.log(chalk.yellow(`   Chocolatey check returned status: ${response.status}`));
      }
    } catch (fetchError: any) {
      console.log(
        chalk.yellow(
          `   Note: Unable to fetch Chocolatey package info: ${fetchError?.message || fetchError}`
        )
      );
    }

    return false;
  } catch (error: any) {
    console.log(
      chalk.yellow(`   Note: Unable to verify Chocolatey package: ${error?.message || error}`)
    );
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
    const url =
      'https://api.github.com/repos/flathub/io.kinvolk.Headlamp/contents/headlamp-source.json';

    try {
      const response = await fetchWithTimeout(url, {
        headers: {
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'headlamp-releaser',
        },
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
                const versionMatch = source.url.match(
                  /\/download\/v([0-9]+\.[0-9]+\.[0-9]+(?:-[^\/]+)?)\/Headlamp-\1-/
                );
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
                        console.log(
                          chalk.blue(
                            `   Flatpak has newer version: ${packageVersion} (target: ${targetVersion})`
                          )
                        );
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

          console.log(
            chalk.yellow(`   Flatpak version ${targetVersion} not found in source configuration`)
          );
        }
      } else if (response.status === 404) {
        console.log(chalk.blue(`   Flatpak source configuration not found (404)`));
      } else {
        console.log(chalk.yellow(`   Flatpak check returned status: ${response.status}`));
      }
    } catch (fetchError: any) {
      console.log(
        chalk.yellow(
          `   Note: Unable to fetch Flatpak source configuration: ${
            fetchError?.message || fetchError
          }`
        )
      );
    }

    return false;
  } catch (error: any) {
    console.log(
      chalk.yellow(`   Note: Unable to verify Flatpak package: ${error?.message || error}`)
    );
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
    const url =
      'https://raw.githubusercontent.com/kubernetes-sigs/headlamp/main/charts/headlamp/Chart.yaml';

    try {
      const response = await fetchWithTimeout(url, {
        headers: {
          'User-Agent': 'headlamp-releaser',
        },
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
                console.log(
                  chalk.blue(
                    `   Helm chart has newer appVersion: ${appVersion} (target: ${targetVersion})`
                  )
                );
              }
              if (chartVersionMatch) {
                const chartVersion = chartVersionMatch[1].trim().replace(/['"]/g, '');
                console.log(chalk.blue(`   Helm chart version: ${chartVersion}`));
              }
              return true;
            } else {
              console.log(
                chalk.yellow(
                  `   Helm chart appVersion ${appVersion} is older than target ${targetVersion}`
                )
              );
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
      console.log(
        chalk.yellow(
          `   Note: Unable to fetch Helm Chart.yaml: ${fetchError?.message || fetchError}`
        )
      );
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
    const url =
      'https://raw.githubusercontent.com/kubernetes/minikube/master/pkg/minikube/assets/addons.go';

    try {
      const response = await fetchWithTimeout(url, {
        headers: {
          'User-Agent': 'headlamp-releaser',
        },
      });

      if (response.ok) {
        const content = await response.text();

        // Look for the headlamp addon definition and extract the image version
        // Pattern: "headlamp-k8s/headlamp:v0.28.0@sha256:..."
        const headlampAddonMatch = content.match(
          /"headlamp-k8s\/headlamp:v([0-9]+\.[0-9]+\.[0-9]+(?:-[^"@]+)?)(?:@[^"]+)?"/
        );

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
                console.log(
                  chalk.blue(
                    `   Minikube addon has newer version: ${addonVersion} (target: ${targetVersion})`
                  )
                );
              }
              return true;
            } else {
              console.log(
                chalk.yellow(
                  `   Minikube addon version ${addonVersion} is older than target ${targetVersion}`
                )
              );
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
      console.log(
        chalk.yellow(
          `   Note: Unable to fetch minikube addons.go: ${fetchError?.message || fetchError}`
        )
      );
    }

    return false;
  } catch (error: any) {
    console.log(
      chalk.yellow(`   Note: Unable to verify minikube addon: ${error?.message || error}`)
    );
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
    const response = await fetchWithTimeout(
      'https://hub.docker.com/v2/repositories/headlamp/headlamp-docker-extension/tags/?page_size=100'
    );

    if (response.ok) {
      const data = await response.json();
      console.log(chalk.blue(`   Found ${data.results?.length || 0} Docker extension tags`));

      if (data.results && Array.isArray(data.results)) {
        // Look for tags that exactly match our version
        const versionTags = [`v${targetVersion}`, targetVersion];
        const matchingTag = data.results.find((tag: any) => versionTags.includes(tag.name));

        if (matchingTag) {
          console.log(chalk.blue(`   Docker extension tag found: ${matchingTag.name}`));
          return true;
        } else {
          // Check if latest tag exists, but don't assume it's the right version
          const latestTag = data.results.find((tag: any) => tag.name === 'latest');
          if (latestTag) {
            console.log(
              chalk.blue(
                `   Docker extension has 'latest' tag but no specific v${targetVersion} tag`
              )
            );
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
    console.log(
      chalk.yellow(`   Note: Unable to verify Docker extension: ${error?.message || error}`)
    );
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
  {
    key: 'containerImage',
    name: 'Container image',
    description: 'GitHub Container Registry (ghcr.io)',
    checkFn: checkContainerImage,
    isCore: true,
  },
  {
    key: 'homebrew',
    name: 'Homebrew formula',
    description: 'Homebrew/homebrew-cask',
    checkFn: checkHomebrewFormula,
    isCore: true,
  },
  {
    key: 'winget',
    name: 'Winget package',
    description: 'microsoft/winget-pkgs',
    checkFn: checkWingetPackage,
    isCore: true,
  },
  {
    key: 'chocolatey',
    name: 'Chocolatey package',
    description: 'community.chocolatey.org',
    checkFn: checkChocolateyPackage,
    isCore: true,
  },
  {
    key: 'flatpak',
    name: 'Flatpak package',
    description: 'flathub/io.kinvolk.Headlamp',
    checkFn: checkFlatpakPackage,
    isCore: true,
  },
  {
    key: 'dockerExtension',
    name: 'Docker extension',
    description: 'headlamp/headlamp-docker-extension',
    checkFn: checkDockerExtension,
    isCore: true,
  },
  {
    key: 'helm',
    name: 'Helm chart',
    description: 'kubernetes-sigs/headlamp/charts/headlamp',
    checkFn: checkHelmChart,
    isCore: false,
  },
  {
    key: 'minikube',
    name: 'Minikube addon',
    description: 'kubernetes/minikube/pkg/minikube/assets',
    checkFn: checkMinikubeAddon,
    isCore: false,
  },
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
  const checks = EXTENDED_ASSETS.map(async asset => {
    const available = await asset.checkFn(version);
    results[asset.key as keyof ExtendedAssetsStatus] = {
      available,
      displayName: asset.name,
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
      path: 'Casks/h/headlamp.rb',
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
        console.log(
          chalk.green(
            `↗️  ${result.displayName} updated for v${version} (v${result.version} available)`
          )
        );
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
  /** Human-readable workflow or platform label used in progress messages. */
  name: string;
  /** Workflow filename relative to `.github/workflows/`. */
  workflowId: string;
  /** Named `workflow_dispatch` inputs serialized as strings. */
  inputs: Record<string, string>;
}

/** A specific accepted workflow run to monitor, independent of concurrent dispatches. */
export interface ReleaseWorkflowRun {
  /** Workflow or upload batch label shown in status messages. */
  name: string;
  /** GitHub Actions run ID shared by all attempts of this run. */
  runId: number;
  /** Actions page to inspect if monitoring stops or the run fails. */
  url: string;
  /** Only independent desktop builds may be retried or fail without stopping other platforms. */
  build?: {
    /** Expected source commit SHA for every attempt and job. */
    sha: string;
    /** Desktop workflow filename to check before requesting a rerun. */
    workflowId: string;
  };
}

/**
 * Read a specific dispatch and include its Actions URL if monitoring fails.
 *
 * @param octokit Authenticated client for the selected repository.
 * @param runId Run ID returned by GitHub at dispatch.
 * @returns GitHub's current run record, including attempt, source SHA and conclusion.
 */
async function readWorkflowRun(octokit: Octokit, runId: number) {
  const url = `https://github.com/${OWNER}/${REPO}/actions/runs/${runId}`;
  try {
    const { data } = await octokit.actions.getWorkflowRun({
      owner: OWNER,
      repo: REPO,
      run_id: runId,
    });
    return data;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Cannot read ${url}: ${message}. The run may still be active. Check Actions before retrying.`
    );
  }
}

const MAX_BUILD_ATTEMPTS = 3;

/**
 * Retry only when every failed job ran no steps and GitHub confirms hosted runner
 * allocation failed. Follow an already-started newer attempt rather than submitting another.
 *
 * @param octokit Client used to inspect job annotations and request an in-place rerun.
 * @param run Tracked desktop build with its expected workflow and commit.
 * @param data Latest run record identifying the failed attempt.
 * @returns The old attempt number to ignore while waiting for a rerun, or undefined if ineligible.
 */
async function retryUnassignedBuild(
  octokit: Octokit,
  run: ReleaseWorkflowRun,
  data: Awaited<ReturnType<typeof readWorkflowRun>>
): Promise<number | undefined> {
  const attempt = data.run_attempt;
  if (
    !run.build ||
    data.conclusion !== 'failure' ||
    data.id !== run.runId ||
    data.event !== 'workflow_dispatch' ||
    data.path !== `.github/workflows/${run.build.workflowId}` ||
    !attempt ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    attempt >= MAX_BUILD_ATTEMPTS
  )
    return;

  const repo = { owner: OWNER, repo: REPO };
  const jobs = await octokit.paginate(octokit.actions.listJobsForWorkflowRunAttempt, {
    ...repo,
    run_id: run.runId,
    attempt_number: attempt,
    per_page: 100,
  });
  const failed = jobs.filter(job => job.conclusion !== 'success' && job.conclusion !== 'skipped');
  if (!failed.length) return;

  for (const job of failed) {
    if (
      !Number.isSafeInteger(job.id) ||
      job.id <= 0 ||
      job.run_id !== run.runId ||
      job.run_attempt !== attempt ||
      job.head_sha !== run.build.sha ||
      job.status !== 'completed' ||
      (job.conclusion !== 'cancelled' && job.conclusion !== 'failure') ||
      job.runner_id ||
      job.runner_name ||
      job.steps?.length !== 0
    )
      return;

    const checkId = Number(job.check_run_url?.match(/\/check-runs\/(\d+)$/)?.[1]);
    if (!Number.isSafeInteger(checkId) || checkId <= 0) return;
    const annotations = await octokit.paginate(octokit.checks.listAnnotations, {
      ...repo,
      check_run_id: checkId,
      per_page: 100,
    });
    const errors = annotations.filter(annotation => annotation.annotation_level === 'failure');
    if (
      !errors.length ||
      !errors.every(annotation =>
        /^The job was not acquired by Runner of type hosted even after multiple attempts\.?$/i.test(
          annotation.message?.trim() ?? ''
        )
      )
    )
      return;
  }

  // A maintainer may have started another attempt while we inspected the previous jobs.
  const { data: current } = await octokit.actions.getWorkflowRun({ ...repo, run_id: run.runId });
  if (current.id !== run.runId || current.head_sha !== run.build.sha || !current.run_attempt)
    return;
  if (current.run_attempt > attempt) {
    console.log(`${run.name} already has a newer attempt. Monitoring ${run.url}`);
    return attempt;
  }
  if (
    current.run_attempt !== attempt ||
    current.status !== 'completed' ||
    current.conclusion !== 'failure'
  )
    return;

  // Rerun in place so the commit, run ID and successful matrix siblings are preserved.
  const request = { signal: AbortSignal.timeout(30000) };
  if (failed.length === 1) {
    await octokit.actions.reRunJobForWorkflowRun({ ...repo, job_id: failed[0].id, request });
  } else {
    await octokit.actions.reRunWorkflowFailedJobs({ ...repo, run_id: run.runId, request });
  }
  console.warn(
    chalk.yellow(
      `${run.name}: GitHub could not allocate a hosted runner. Requested attempt ${
        attempt + 1
      }/${MAX_BUILD_ATTEMPTS}: ${run.url}`
    )
  );
  return attempt;
}

/** Milliseconds between status polls, also used to round historical wait estimates. */
export const WORKFLOW_POLL_MS = 30000;

/**
 * Sample up to five recent successful first attempts per manually dispatched workflow.
 *
 * @param exclude Run IDs from the current release to omit from historical samples.
 * @returns Workflow paths mapped to median queue-to-completion times in milliseconds.
 */
export async function recentWorkflowDurations(
  exclude: ReadonlySet<number>
): Promise<Map<string, number>> {
  const { data } = await getOctokit().actions.listWorkflowRunsForRepo({
    owner: OWNER,
    repo: REPO,
    event: 'workflow_dispatch',
    status: 'success',
    per_page: 100,
    exclude_pull_requests: true,
    request: { signal: AbortSignal.timeout(5000) },
  });
  const samples = new Map<string, number[]>();
  for (const run of data.workflow_runs) {
    if (exclude.has(run.id) || run.conclusion !== 'success' || (run.run_attempt ?? 1) !== 1)
      continue;
    const elapsed = Date.parse(run.updated_at) - Date.parse(run.created_at);
    if (!Number.isFinite(elapsed) || elapsed <= 0) continue;
    const times = samples.get(run.path) ?? [];
    if (times.length < 5) times.push(elapsed);
    samples.set(run.path, times);
  }
  const medians = new Map<string, number>();
  for (const [path, times] of samples) {
    times.sort((a, b) => a - b);
    const middle = Math.floor(times.length / 2);
    medians.set(path, times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2);
  }
  return medians;
}

/**
 * Monitor each run for up to six hours. Independent build failures are reported
 * after other platforms finish; a failed draft, upload or publication stops the wait.
 *
 * @param runs Initial dispatches to monitor in the selected repository.
 * @param nextRun Called on new successes with all successful run IDs; may return one more run to watch.
 * @param firstWait Formats a one-time estimate from the pending runs before the first polling delay.
 */
export async function waitForWorkflows(
  runs: ReleaseWorkflowRun[],
  nextRun?: (succeeded: ReadonlySet<number>) => Promise<ReleaseWorkflowRun | undefined>,
  firstWait?: (pending: ReleaseWorkflowRun[]) => Promise<string>
): Promise<void> {
  const octokit = getOctokit();
  const timeout = 6 * 60 * 60 * 1000;
  const pending = new Map(runs.map(run => [run, Date.now() + timeout]));
  const succeeded = new Set<number>();
  const retried = new Map<
    number,
    {
      /** Last failed attempt, which GitHub may still report after accepting a rerun. */
      attempt: number;
      /** Consecutive polls that have not yet confirmed a newer attempt. */
      stalePolls: number;
    }
  >();
  const failures: string[] = [];
  while (pending.size) {
    const previous = succeeded.size;
    for (const [run, deadline] of pending) {
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for ${[...pending.keys()].map(item => item.url).join(', ')}`
        );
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
      const waiting = [...pending.keys()];
      const estimate = firstWait ? ` ${await firstWait(waiting)}` : '';
      firstWait = undefined;
      console.log(`Waiting for ${waiting.map(run => run.name).join(', ')}...${estimate}`);
      await timers.setTimeout(WORKFLOW_POLL_MS);
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
}

/**
 * Select platform workflows and build the ref they run from. Request macOS
 * notarization only upstream and keep Windows Authenticode signing disabled.
 *
 * @param gitRef Branch or tag passed as the build source to each workflow.
 * @param platform Target `windows`, `mac`, `linux`, or `all`.
 * @returns Matching desktop workflow dispatch configurations in Windows, Mac, Linux order.
 */
export function releaseWorkflowConfigs(gitRef: string, platform: string): ReleaseWorkflowConfig[] {
  const workflows: ReleaseWorkflowConfig[] = [];

  if (platform === 'all' || platform === 'windows') {
    workflows.push({
      name: 'Windows',
      workflowId: 'app-artifacts-win.yml',
      inputs: { buildBranch: gitRef, signBinaries: 'false' },
    });
  }
  if (platform === 'all' || platform === 'mac') {
    workflows.push({
      name: 'Mac',
      workflowId: 'app-artifacts-mac.yml',
      inputs: { buildBranch: gitRef, signBinaries: String(!isPractice()) },
    });
  }
  if (platform === 'all' || platform === 'linux') {
    workflows.push({
      name: 'Linux',
      workflowId: 'app-artifacts-linux.yml',
      inputs: { buildBranch: gitRef },
    });
  }
  return workflows;
}

/**
 * Dispatch once without inferring the run from recent activity or replaying an uncertain write.
 *
 * @param workflow Workflow filename, display label and inputs to submit.
 * @param ref Branch or tag from which GitHub should run the workflow.
 * @returns The exact positive run ID supplied by the dispatch response.
 * @throws If dispatch fails or GitHub does not return a usable run ID.
 */
export async function dispatchWorkflow(
  workflow: ReleaseWorkflowConfig,
  ref: string
): Promise<number> {
  let details: unknown;
  try {
    const response = await getOctokit().request(
      'POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches',
      {
        owner: OWNER,
        repo: REPO,
        workflow_id: workflow.workflowId,
        ref,
        inputs: workflow.inputs,
        headers: { 'X-GitHub-Api-Version': '2026-03-10' },
        request: { signal: AbortSignal.timeout(30000) },
      }
    );
    details = response.data;
  } catch (error) {
    if (!transientFailure(error)) throw error;
    throw new Error(
      `${workflow.name} may already have started: ${String(error)}. Check Actions before retrying.`
    );
  }
  if (
    !details ||
    typeof details !== 'object' ||
    !('workflow_run_id' in details) ||
    typeof details.workflow_run_id !== 'number' ||
    !Number.isSafeInteger(details.workflow_run_id) ||
    details.workflow_run_id <= 0
  ) {
    throw new Error(
      `GitHub did not return the ${workflow.name} run ID. Check Actions before retrying.`
    );
  }
  return details.workflow_run_id;
}

/**
 * Check the attestation, bundle staging and artifact upload in the same build job.
 * This is a compatibility check; the upload workflow still verifies the signed bytes.
 *
 * @param source Desktop workflow YAML from the selected commit.
 * @returns Whether the job exports its build attestation as an intoto JSONL artifact.
 */
function exportsBuildProvenance(source: string): boolean {
  const document = parseDocument(source);
  const jobs = document.get('jobs');
  if (document.errors.length || !isMap(jobs)) return false;
  return jobs.items.some(({ value }) => {
    if (!isMap(value) || value.get('if') === false) return false;
    const steps = value.get('steps');
    if (!isSeq(steps)) return false;
    let bundle: string | undefined;
    let staged: string | undefined;
    for (const step of steps.items) {
      if (!isMap(step) || step.get('if') === false) continue;
      const uses = step.get('uses');
      const id = step.get('id');
      if (
        typeof uses === 'string' &&
        uses.startsWith('actions/attest-build-provenance@') &&
        typeof id === 'string' &&
        step.getIn(['with', 'subject-path'])
      ) {
        bundle = `\${{ steps.${id}.outputs.bundle-path }}`;
        staged = undefined;
      }
      const script = step.get('run');
      if (
        bundle &&
        step.getIn(['env', 'BUNDLE_PATH']) === bundle &&
        typeof script === 'string' &&
        script.includes('BUNDLE_PATH') &&
        script.includes('.intoto.jsonl')
      ) {
        // PowerShell uses the matrix value via an environment variable when copying the bundle.
        const arch = step.getIn(['env', 'ARCH']);
        staged = typeof arch === 'string' ? script.replace('$env:ARCH', arch) : script;
      }
      const path = step.getIn(['with', 'path']);
      if (
        staged &&
        typeof uses === 'string' &&
        uses.startsWith('actions/upload-artifact@') &&
        typeof path === 'string' &&
        path.trim().endsWith('.intoto.jsonl') &&
        staged.includes(path.trim().replace(/^\.\//, ''))
      )
        return true;
    }
    return false;
  });
}

/**
 * Verify each dispatch's own run against the requested commit. Concurrent
 * builds of the same commit cannot be distinguished by their timestamps.
 *
 * @param gitRef The git ref/branch/tag to build from
 * @param platform The platform to build: 'all', 'windows', 'mac', or 'linux'
 * @param pushedCommit Local commit pinned before an optional release branch push
 * @param requireVerifiedCommit Require GitHub verification for upstream release preparation.
 * @returns Platform names, run IDs and URLs for the requested builds.
 * @throws If a selected workflow lacks provenance, GitHub omits the run ID or the ref moves.
 */
export async function triggerBuildWorkflows(
  gitRef: string,
  platform: string,
  pushedCommit?: string,
  requireVerifiedCommit = false
): Promise<ReleaseWorkflowRun[]> {
  const octokit = getOctokit();
  const workflows = releaseWorkflowConfigs(gitRef, platform);

  console.log(chalk.blue(`\nTriggering ${workflows.length} workflow(s)...`));

  const triggeredRuns: ReleaseWorkflowRun[] = [];
  const { data: requestedCommit } = await octokit.repos.getCommit({
    owner: OWNER,
    repo: REPO,
    ref: pushedCommit ? `refs/heads/${gitRef}` : gitRef,
  });
  const expected = pushedCommit ?? requestedCommit.sha;
  if (requestedCommit.sha !== expected) {
    throw new Error(
      `${gitRef} moved after push: GitHub reports ${requestedCommit.sha}, expected ${expected}. No builds dispatched.`
    );
  }
  if (requireVerifiedCommit) {
    const verification = requestedCommit.commit?.verification;
    if (!verification?.verified) {
      throw new Error(
        `GitHub has not verified release commit ${expected} (${
          verification?.reason ?? 'unknown'
        }). ` +
          'Check the signing key and committer email on GitHub before retrying. No builds dispatched.'
      );
    }
    console.log(chalk.green(`GitHub verified release commit ${expected}.`));
  }

  // Finish every read before the first dispatch, even if only the last platform is outdated.
  for (const { workflowId } of workflows) {
    const path = `.github/workflows/${workflowId}`;
    const { data } = await octokit.repos.getContent({
      owner: OWNER,
      repo: REPO,
      path,
      ref: expected,
    });
    if (
      !('content' in data) ||
      data.encoding !== 'base64' ||
      !exportsBuildProvenance(Buffer.from(data.content, 'base64').toString('utf8'))
    ) {
      throw new Error(
        `${path} at ${expected} must generate and upload desktop build provenance. ` +
          'Backport the desktop workflows before retrying. No builds dispatched.'
      );
    }
  }

  for (const workflow of workflows) {
    console.log(chalk.blue(`  Triggering ${workflow.name} build workflow...`));
    const runId = await dispatchWorkflow(workflow, gitRef);
    console.log(
      chalk.green(
        `  ${workflow.name} dispatched: https://github.com/${OWNER}/${REPO}/actions/runs/${runId}`
      )
    );
    const run = await readWorkflowRun(octokit, runId);
    if (run.head_sha !== expected) {
      throw new Error(`Run ${runId} built ${run.head_sha}; expected ${expected} for ${gitRef}.`);
    }
    triggeredRuns.push({
      name: workflow.name,
      runId,
      url: run.html_url,
      build: { sha: expected, workflowId: workflow.workflowId },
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
      workflowId: 'app-artifacts-win.yml',
    });
  }

  if (platform === 'all' || platform === 'mac') {
    workflows.push({
      name: 'Mac',
      workflowId: 'app-artifacts-mac.yml',
    });
  }

  if (platform === 'all' || platform === 'linux') {
    workflows.push({
      name: 'Linux',
      workflowId: 'app-artifacts-linux.yml',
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
        per_page: limit,
      });

      const runs = [];

      for (const run of runsData.workflow_runs) {
        // Get artifacts for this run
        const { data: artifactsData } = await octokit.actions.listWorkflowRunArtifacts({
          owner: OWNER,
          repo: REPO,
          run_id: run.id,
        });

        const artifacts = artifactsData.artifacts.map(artifact => ({
          name: artifact.name,
          size: artifact.size_in_bytes,
          downloadUrl: `https://github.com/${OWNER}/${REPO}/actions/runs/${run.id}/artifacts/${artifact.id}`,
        }));

        runs.push({
          id: run.id,
          status: run.status || 'unknown',
          conclusion: run.conclusion,
          headBranch: run.head_branch || 'unknown',
          headSha: run.head_sha,
          createdAt: run.created_at,
          url: run.html_url,
          artifacts,
        });
      }

      results.push({
        workflowName: workflow.name,
        runs,
      });
    } catch (error: any) {
      console.error(chalk.red(`Failed to fetch runs for ${workflow.name}:`));
      console.error(chalk.red(`  ${error?.message || error}`));
    }
  }

  return results;
}
