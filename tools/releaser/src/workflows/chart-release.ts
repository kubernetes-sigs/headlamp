// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getOctokit, GitHubRelease } from '../utils/github.js';
import { upstream } from '../utils/repository.js';
import { env, githubText } from './common.js';

const [owner, repo] = upstream.split('/');

/**
 * Stage four chart assets on an upstream draft pinned to `GITHUB_SHA`. Resume
 * only a matching draft and verify every upload and the tag before publishing
 * without changing GitHub Latest. Reject forks via `GITHUB_REPOSITORY`.
 *
 * @param tag - Chart tag used as the GitHub release name.
 * @param description - Release notes to which the source commit marker is appended.
 * @param directory - Folder containing the archive, provenance, signature and attestation.
 * @param pkg - Archive basename, including `.tgz`, from which companion filenames are derived.
 */
export async function publishChart(
  tag: string,
  description: string,
  directory: string,
  pkg: string
): Promise<void> {
  if (env('GITHUB_REPOSITORY') !== upstream) throw new Error('Cannot publish charts from a fork.');
  const source = env('GITHUB_SHA');
  const body = `${description}\n\n<!-- headlamp-chart:${source} -->`;
  const client = getOctokit();
  const { repos } = client;
  const files = [pkg, `${pkg}.prov`, `${pkg}.sigstore.json`, `${pkg}.intoto.jsonl`].map(name => {
    const data = readFileSync(join(directory, name));
    return { name, data, digest: `sha256:${createHash('sha256').update(data).digest('hex')}` };
  });
  const releases = await client.paginate(repos.listReleases, { owner, repo, per_page: 100 });
  const matches = releases.filter(release => release.tag_name === tag);
  if (matches.length > 1) throw new Error(`Multiple releases for ${tag}.`);
  const draft =
    matches[0] ??
    (
      await repos.createRelease({
        owner,
        repo,
        name: tag,
        tag_name: tag,
        target_commitish: source,
        body,
        draft: true,
        make_latest: 'false',
      })
    ).data;
  const pinned = { owner, repo, release_id: draft.id };
  /**
   * Recheck the pinned draft's identity and reject unexpected files before mutation.
   *
   * @returns The current asset list for this workflow's draft.
   */
  const readDraft = async (): Promise<GitHubRelease['assets']> => {
    const { data } = await repos.getRelease(pinned);
    if (
      !data.draft ||
      data.prerelease ||
      data.tag_name !== tag ||
      data.target_commitish !== source ||
      data.name !== tag ||
      data.body !== body ||
      data.assets.some(asset => !files.some(file => file.name === asset.name))
    ) {
      throw new Error(`Refusing to modify an unrelated or published release for ${tag}.`);
    }
    return data.assets;
  };

  for (const file of files) {
    const existing = (await readDraft()).find(asset => asset.name === file.name);
    if (existing) {
      if (
        existing.state === 'uploaded' &&
        existing.digest === file.digest &&
        existing.size === file.data.length
      )
        continue;
      await repos.deleteReleaseAsset({ owner, repo, asset_id: existing.id });
    }
    await client.request(
      'POST https://uploads.github.com/repos/{owner}/{repo}/releases/{release_id}/assets{?name}',
      {
        ...pinned,
        name: file.name,
        data: file.data,
        headers: { 'content-type': 'application/octet-stream' },
        request: { signal: AbortSignal.timeout(120000) },
      }
    );
  }

  // A successful POST is not proof that GitHub has all four original files.
  const uploaded = await readDraft();
  if (
    uploaded.length !== files.length ||
    !files.every(file =>
      uploaded.some(
        asset =>
          asset.name === file.name &&
          asset.state === 'uploaded' &&
          asset.size === file.data.length &&
          asset.digest === file.digest
      )
    )
  ) {
    throw new Error(
      `Incomplete or changed chart draft for ${tag}. Rerun this workflow on the same commit.`
    );
  }
  if (githubText(`repos/${upstream}/commits/refs/tags/${tag}`, '--jq', '.sha') !== source) {
    throw new Error(`Chart tag ${tag} moved before publication.`);
  }
  await repos.updateRelease({
    ...pinned,
    draft: false,
    make_latest: 'false',
    request: { signal: AbortSignal.timeout(30000) },
  });
}
