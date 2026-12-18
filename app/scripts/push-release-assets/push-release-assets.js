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

// @ts-check

/**
 * This script is used to push assets to a release.
 * It can be used to push a single asset or more, and by default it will also push a checksums.txt file.
 * It can also be used to just push checksums.txt updated with the given files' checksums.
 *
 * Author: Joaquim Rocha <joaquim.rocha@microsoft.com>
 */
import crypto from 'crypto';
import fs from 'fs';
import mime from 'mime-types';
import { Octokit } from 'octokit';
import path from 'path';
import process from 'process';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';

// Never infer the upload destination from a fork's parent or a Git remote.
const repository =
  process.env.GITHUB_REPOSITORY ??
  (process.env.GITHUB_ACTIONS === 'true' ? '' : 'kubernetes-sigs/headlamp');
if (
  !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i.test(repository) ||
  /\/\.{1,2}$|\.git$/i.test(repository)
) {
  throw new Error('Expected GITHUB_REPOSITORY to be owner/name.');
}
const [owner, repo] = repository.split('/');
const retryRateLimitedRead = (seconds, options, _client, count) =>
  options.method === 'GET' && count === 0 && seconds <= 60;
const client = new Octokit({
  auth: process.env.GITHUB_TOKEN,
  // Let the throttle plugin alone handle rate limits and their required wait.
  retry: { doNotRetry: [400, 401, 403, 404, 422, 429, 451] },
  throttle: {
    onRateLimit: retryRateLimitedRead,
    onSecondaryRateLimit: retryRateLimitedRead,
  },
});

// Octokit's default retry plugin also replays POST and DELETE after a 5xx.
// Instead, read back the pinned release to determine whether the write took effect.
client.hook.before('request', options => {
  const read = options.method === 'GET';
  if (!read) {
    options.request.retries = 0;
    options.request.redirect = 'error';
  }
  options.request.signal = AbortSignal.timeout(read ? 120000 : 10 * 60 * 1000);
});

const args = yargs(hideBin(process.argv))
  .command('$0 <release-name> <asset1> [asset2...]', '', yargs => {
    yargs
      .option('release-id', {
        describe: 'GitHub release ID selected during provenance verification',
        type: 'number',
        requiresArg: true,
      })
      .option('force', {
        describe: 'Pushes even if the release is no longer a draft',
        type: 'boolean',
        alias: 'f',
      })
      .option('skip-checksums', {
        describe: 'Skips updating the checksums.txt file',
        type: 'boolean',
      })
      .option('only-checksums', {
        describe: 'Pushes only the checksums.txt file based on the given assets',
        type: 'boolean',
      })
      .positional('asset1', {
        describe:
          'Path to the kube config file (uses the default kube config location if not specified)',
        type: 'string',
      });
  })
  .help().argv;

/**
 * Find the release for a version without a leading `v`. A pinned ID must still
 * have the exact tag; a mismatch throws and never falls back to a name search.
 * Without an ID, paginate all releases and reject duplicate matching tags.
 * @param {string} releaseName
 * @param {number} [releaseId]
 * @returns The matching release, or `undefined` if no tag matches an unpinned lookup.
 */
async function getRelease(releaseName, releaseId) {
  const tag = `v${releaseName}`;
  if (releaseId !== undefined) {
    const { data } = await client.rest.repos.getRelease({ owner, repo, release_id: releaseId });
    if (data.tag_name !== tag) {
      throw new Error(`Release ${releaseId} is tagged ${data.tag_name}; expected ${tag}.`);
    }
    return data;
  }

  const releases = await client.paginate(client.rest.repos.listReleases, {
    owner,
    repo,
    per_page: 100,
  });
  const matches = releases.filter(r => r.tag_name === tag);
  if (matches.length > 1) {
    throw new Error(`Multiple releases found for ${tag}.`);
  }
  return matches[0];
}

async function getChecksums(release) {
  if (!release) {
    console.error(`Release not found`);
    process.exit(1);
  }

  const checksums = release.assets?.find(a => a.name === 'checksums.txt');
  if (!!checksums) {
    const checksumContents = await client.request(
      'GET /repos/{owner}/{repo}/releases/assets/{asset_id}',
      {
        owner,
        repo,
        asset_id: checksums.id,
        headers: {
          // NOTE: because application/octet-stream is given it downloads the file.
          accept: 'application/octet-stream',
        },
      }
    );

    var decoder = new TextDecoder('utf-8');

    const currentChecksums = {};
    const checksumsData = decoder.decode(checksumContents.data);
    checksumsData.split('\n').forEach(line => {
      const [hash, fileName] = line.split('  ');
      if (!!hash && !!fileName) {
        currentChecksums[fileName] = hash;
      }
    });

    return [currentChecksums, checksums];
  } else {
    console.log('No checksums.txt uploaded yet.');
    return [{}, null];
  }
}

/** Reconcile ambiguous writes by asset name only on the same release and draft state. */
async function readAfterWriteFailure(error, release, name) {
  if (
    error.status !== 408 &&
    !(error.status >= 500 && error.status < 600) &&
    error.name !== 'TimeoutError'
  ) {
    throw error;
  }
  const current = await getRelease(args.releaseName, release.id);
  if (current.draft !== release.draft) throw new Error('Release status changed during upload.');
  return current.assets.find(asset => asset.name === name);
}

/** Replace a file only once the previous copy is known to be gone. */
async function deleteFileAsset(release, fileName) {
  const fileAsset = release.assets?.find(a => a.name === fileName);
  if (fileAsset) {
    try {
      await client.request('DELETE /repos/{owner}/{repo}/releases/assets/{asset_id}', {
        owner,
        repo,
        asset_id: fileAsset.id,
      });
    } catch (error) {
      if (await readAfterWriteFailure(error, release, fileName)) throw error;
      console.warn(`Confirmed deletion of ${fileName} after a lost response.`);
    }
  }
}

/** A matching name alone cannot distinguish a complete upload from a partial one. */
async function uploadFileAsset(release, name, data, hash, headers = {}) {
  try {
    await client.rest.repos.uploadReleaseAsset({
      owner,
      repo,
      release_id: release.id,
      name,
      data,
      headers,
    });
  } catch (error) {
    const asset = await readAfterWriteFailure(error, release, name);
    if (
      asset?.state !== 'uploaded' ||
      asset.size !== Buffer.byteLength(data) ||
      asset.digest !== `sha256:${hash}`
    ) {
      throw new Error(
        `Could not confirm upload of ${name} after ${error}. Check the release before retrying.`
      );
    }
    console.warn(`Confirmed upload of ${name} by SHA-256 after a lost response.`);
  }
}

function createChecksumsContents(checksums) {
  let contents = '';
  Object.keys(checksums)
    .sort()
    .forEach(fileName => {
      contents += `${checksums[fileName]}  ${fileName}\n`;
    });

  return contents;
}

/**
 * @param {string} extension - the extension to look up.
 * @returns the mimetype of the given extension
 * @rtype string
 */
function getMimeType(extension) {
  const res = mime.lookup(extension);
  if (typeof res !== 'string') {
    return 'application/octet-stream';
  }
  return res;
}

/**
 * Replace the selected payloads and merge their hashes into checksums.txt.
 * Invalidate its signature first so an interrupted upload cannot appear
 * complete. The final metadata upload skips checksum generation to avoid
 * changing the manifest that was just signed.
 */
async function pushFiles(release, files) {
  const hashes = {};

  const skipUploading = args.onlyChecksums;
  if (!skipUploading) {
    console.log(`Pushing files to release ${release.name}...`);
  }

  // A partial replacement must not leave the previous signed manifest publishable.
  if (!args.skipChecksums) {
    await deleteFileAsset(release, 'checksums.txt.sigstore.json');
  }

  for (const filePath of files) {
    let data;
    try {
      data = fs.readFileSync(filePath);
    } catch (e) {
      throw new Error(`Error reading file ${filePath}: ${e}`);
    }

    const baseFileName = path.basename(filePath);
    const hash = crypto.createHash('sha256').update(data).digest('hex');

    if (!!hashes[baseFileName]) {
      console.log(`A file named ${baseFileName} (from ${filePath}) has already been processed`);
      console.log(`Skipping ${filePath}`);
      continue;
    }

    // Skip uploading if we're only pushing checksums (we're only here for the hash)
    if (skipUploading) {
      hashes[baseFileName] = hash;
      continue;
    }

    await deleteFileAsset(release, baseFileName);

    const headers = {
      'Content-Type': getMimeType(filePath.split('.').pop()),
    };

    console.log(`Uploading ${baseFileName}, type: ${headers['Content-Type']}...`);

    await uploadFileAsset(release, baseFileName, data, hash, headers);

    hashes[baseFileName] = hash;
    console.log(`... done`);
  }

  // Skip checksums.txt if we were given this file to push or if asked not to push it.
  const skipChecksums = !!hashes['checksums.txt'] || args.skipChecksums;
  if (skipChecksums) {
    return;
  }

  const [currentChecksums, checksums] = await getChecksums(release);
  Object.assign(currentChecksums, hashes);

  if (!!checksums) {
    console.log(`Updating checksums.txt file...`);

    await deleteFileAsset(release, 'checksums.txt');
  } else {
    console.log(`Pushing first checksums.txt file...`);
  }

  const checksumsContents = createChecksumsContents(currentChecksums);
  const hash = crypto.createHash('sha256').update(checksumsContents).digest('hex');
  await uploadFileAsset(release, 'checksums.txt', checksumsContents, hash);
}

async function main() {
  if (!process.env.GITHUB_TOKEN) {
    console.error('GITHUB_TOKEN not set! Provide a token with access to this repository.');
    process.exit(1);
  }

  if (args.skipChecksums && args.onlyChecksums) {
    console.error('Cannot skip checksums and only upload checksums at the same time!');
    process.exit(1);
  }

  try {
    await client.request('GET /repos/{owner}/{repo}', { owner, repo });
  } catch (e) {
    console.error(`Error authenticating: ${e}`);
    process.exit(1);
  }

  console.log(
    process.env.GITHUB_ACTOR
      ? `Authenticated to ${owner}/${repo} as ${process.env.GITHUB_ACTOR}`
      : `Authenticated to ${owner}/${repo}`
  );

  const release = await getRelease(args.releaseName, args.releaseId);

  if (!release) {
    if (args.releaseName.startsWith('v')) {
      console.error(
        `Release ${args.releaseName} not found. Did you mean ${args.releaseName.substring(1)}?`
      );
    } else {
      console.error(`Release ${args.releaseName} not found`);
    }
    process.exit(1);
  }

  if (!release.draft && !args.force) {
    console.error(`Release ${release.name} is not a draft. To push to it, use the --force.`);
    process.exit(1);
  }

  await pushFiles(release, [args.asset1].concat(args.asset2));
  console.log('Files pushed successfully.');
}

await main();
