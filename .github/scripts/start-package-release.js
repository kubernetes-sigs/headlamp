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
const { PACKAGES, parseReleaseInfo } = require('./package-release');

const WORKFLOW_FILE = 'prepare-package-release.yml';
const CANONICAL_REPOSITORY = 'kubernetes-sigs/headlamp';
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REMOTE_PATTERN = /^[A-Za-z0-9._-]+$/;
const SHA_PATTERN = /^[a-f0-9]{40}$/;
const SIGNATURE_BLOCKS = [
  ['-----BEGIN PGP SIGNATURE-----', '-----END PGP SIGNATURE-----'],
  ['-----BEGIN SSH SIGNATURE-----', '-----END SSH SIGNATURE-----'],
  ['-----BEGIN SIGNED MESSAGE-----', '-----END SIGNED MESSAGE-----'],
];

function command(program, args, options = {}) {
  return execFileSync(program, args, {
    maxBuffer: 128 * 1024 * 1024,
    timeout: 300_000,
    ...options,
  });
}

function parseGitHubRepository(remoteUrl) {
  if (typeof remoteUrl !== 'string') {
    throw new Error('Expected a GitHub remote URL');
  }
  const trimmed = remoteUrl.trim();
  let repoSlug = null;

  const scpMatch = trimmed.match(/^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (scpMatch) {
    repoSlug = scpMatch[1];
  } else {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Could not infer a GitHub owner/repo from remote URL "${trimmed}"`);
    }
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') ||
      parsed.hostname.toLowerCase() !== 'github.com' ||
      parsed.port !== '' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      throw new Error(`Could not infer a GitHub owner/repo from remote URL "${trimmed}"`);
    }
    const pathMatch = parsed.pathname.match(/^\/([^/]+\/[^/]+?)(?:\.git)?\/?$/);
    if (pathMatch) {
      repoSlug = pathMatch[1];
    }
  }

  if (repoSlug && REPO_PATTERN.test(repoSlug)) {
    const [owner, repo] = repoSlug.split('/');
    if (owner !== '.' && owner !== '..' && repo !== '.' && repo !== '..') {
      return repoSlug;
    }
  }
  throw new Error(`Could not infer a GitHub owner/repo from remote URL "${trimmed}"`);
}

function hasSignatureBlock(tagBody) {
  return SIGNATURE_BLOCKS.some(([begin, end]) => {
    const start = tagBody.indexOf(begin);
    return start !== -1 && tagBody.indexOf(end, start + begin.length) !== -1;
  });
}

function verifyLocalSignedTag(run, tag, source) {
  const ref = `refs/tags/${tag}`;
  const summary = run('git', [
    'for-each-ref',
    '--format=%(objecttype)\t%(objectname)\t%(*objecttype)\t%(*objectname)',
    '--',
    ref,
  ])
    .toString('utf8')
    .trim();
  if (!summary) {
    return { exists: false };
  }
  const [objectType, tagSha, targetType, targetSha] = summary.split('\t');
  if (objectType !== 'tag') {
    throw new Error(
      `Local tag ${tag} is a lightweight (${objectType}) tag; delete it (git tag -d ${tag}) so a signed annotated tag can be created`
    );
  }
  if (targetType !== 'commit' || targetSha !== source) {
    throw new Error(
      `Local tag ${tag} points to ${targetType || 'unknown'} ${
        targetSha || 'unknown'
      }, not commit ${source}; inspect or delete it before retrying`
    );
  }
  const tagObject = run('git', ['cat-file', 'tag', ref]).toString('utf8');
  const separatorIndex = tagObject.indexOf('\n\n');
  if (separatorIndex === -1) {
    throw new Error(`Local annotated tag ${tag} has an invalid format`);
  }
  const headerLines = tagObject.slice(0, separatorIndex).split('\n');
  const tagBody = tagObject.slice(separatorIndex + 2);
  if (
    !headerLines.includes(`object ${source}`) ||
    !headerLines.includes('type commit') ||
    !headerLines.includes(`tag ${tag}`)
  ) {
    throw new Error(
      `Local annotated tag ${tag} header does not match commit ${source} and tag name ${tag}; delete it (git tag -d ${tag}) before retrying`
    );
  }
  if (!hasSignatureBlock(tagBody)) {
    throw new Error(
      `Local annotated tag ${tag} is not signed; delete it (git tag -d ${tag}) so a signed tag can be created`
    );
  }
  return { exists: true, tagSha };
}

function verifyRemoteSignedTag(api, endpoint, tag, source, remote) {
  const refs = api(`${endpoint}/git/matching-refs/tags/${tag}`);
  if (!Array.isArray(refs)) {
    throw new Error(`Unexpected response querying remote tag ${tag}`);
  }
  const match = refs.find(ref => ref.ref === `refs/tags/${tag}`);
  if (!match) {
    return { exists: false };
  }
  if (match.object?.type !== 'tag' || !SHA_PATTERN.test(match.object?.sha ?? '')) {
    throw new Error(
      `Remote tag ${tag} is not an annotated tag (type: ${
        match.object?.type ?? 'unknown'
      }); remove it before creating a signed release tag`
    );
  }
  const tagObject = api(`${endpoint}/git/tags/${match.object.sha}`);
  if (tagObject.tag !== tag) {
    throw new Error(
      `Remote tag ref ${tag} points to a signed tag object named "${
        tagObject.tag ?? 'unknown'
      }" instead of "${tag}"`
    );
  }
  if (tagObject.object?.type !== 'commit' || tagObject.object?.sha !== source) {
    throw new Error(
      `Remote tag ${tag} points to ${tagObject.object?.sha ?? 'unknown'}, not ${source}`
    );
  }
  if (tagObject.verification?.verified !== true) {
    const reason = tagObject.verification?.reason ?? 'unknown';
    throw new Error(
      `Remote tag ${tag} signature is not verified by GitHub (reason: ${reason}); ensure your GPG/SSH signing key is added to GitHub (or remove the tag with "git push ${remote} :refs/tags/${tag}") before retrying`
    );
  }
  return { exists: true, tagSha: match.object.sha };
}

/**
 * Start signed package preparation at the selected remote's main commit.
 * @param {object} options - Package and Git destination to validate before writing.
 * @param {string} options.pkgKey - Package key used to derive the tag and protected display title.
 * @param {string} [options.remote] - Git remote for the signed tag, defaulting to origin.
 * @param {string} [options.expectedRepository] - Required GitHub owner/repository.
 * @param {Function} [run] - Runner for Git and GitHub CLI commands.
 * @returns A promise resolving to the pinned source, tag and draft identifiers,
 *   release URL and flags indicating whether an existing tag or draft was reused.
 */
async function startPackageRelease(
  { pkgKey, remote = 'origin', expectedRepository = CANONICAL_REPOSITORY },
  run = command
) {
  if (!Object.hasOwn(PACKAGES, pkgKey)) {
    throw new Error(
      `Unsupported package "${pkgKey}"; expected one of: ${Object.keys(PACKAGES).join(', ')}`
    );
  }
  if (!REMOTE_PATTERN.test(remote) || remote.startsWith('-')) {
    throw new Error(`Invalid git remote name "${remote}"`);
  }

  const fetchedRepository = parseGitHubRepository(
    run('git', ['remote', 'get-url', '--', remote]).toString('utf8')
  );
  if (fetchedRepository.toLowerCase() !== expectedRepository.toLowerCase()) {
    throw new Error(
      `Git remote "${remote}" points to ${fetchedRepository}, not ${expectedRepository}; pass the remote for ${expectedRepository} (for example: node .github/scripts/start-package-release.js ${pkgKey} upstream)`
    );
  }
  const pushUrls = run('git', ['remote', 'get-url', '--all', '--push', '--', remote])
    .toString('utf8')
    .trim()
    .split('\n')
    .filter(Boolean);
  if (pushUrls.length === 0) {
    throw new Error(`Git remote "${remote}" has no push URL`);
  }
  for (const pushUrl of pushUrls) {
    const pushRepository = parseGitHubRepository(pushUrl);
    if (pushRepository.toLowerCase() !== fetchedRepository.toLowerCase()) {
      throw new Error(
        `Git remote "${remote}" push URL (${pushRepository}) does not match fetch repository (${fetchedRepository})`
      );
    }
  }

  const repository = expectedRepository;
  const endpoint = `repos/${repository}`;
  const api = (...args) => JSON.parse(run('gh', ['api', ...args]).toString('utf8'));

  run('git', ['fetch', '--no-tags', '--', remote, 'refs/heads/main']);
  const source = run('git', ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])
    .toString('utf8')
    .trim();
  if (!SHA_PATTERN.test(source)) {
    throw new Error(`Could not resolve commit SHA for ${remote}/main`);
  }

  const githubMainSha = api(`${endpoint}/git/ref/heads/main`)?.object?.sha;
  if (githubMainSha !== source) {
    throw new Error(
      `Remote ${remote}/main (${source}) does not match ${repository} main (${githubMainSha})`
    );
  }

  const spec = PACKAGES[pkgKey];
  const segments = spec.directory.split('/');
  let prefix = '';
  for (const segment of segments) {
    prefix = prefix ? `${prefix}/${segment}` : segment;
    const treeEntry = run('git', ['ls-tree', '--full-tree', source, '--', prefix])
      .toString('utf8')
      .trim();
    if (!treeEntry.startsWith('040000 tree ')) {
      throw new Error(`Path "${prefix}" must be a real directory on ${remote}/main`);
    }
  }

  const manifestEntries = run('git', [
    'ls-tree',
    '--full-tree',
    source,
    '--',
    `${spec.directory}/package.json`,
    `${spec.directory}/package-lock.json`,
  ])
    .toString('utf8')
    .trim()
    .split('\n')
    .filter(Boolean);
  if (
    manifestEntries.length !== 2 ||
    manifestEntries.some(entry => !/^100(?:644|755) blob /.test(entry))
  ) {
    throw new Error(
      `Package "${spec.directory}" must contain regular package.json and package-lock.json files on ${remote}/main`
    );
  }

  const manifest = JSON.parse(
    run('git', ['show', `${source}:${spec.directory}/package.json`]).toString('utf8')
  );
  const lock = JSON.parse(
    run('git', ['show', `${source}:${spec.directory}/package-lock.json`]).toString('utf8')
  );
  const info = parseReleaseInfo(pkgKey, manifest, lock);

  const releaseTitle = `${info.pkg} ${info.version}`;
  const isPrerelease = info.version.includes('-');

  const viewer = api('user')?.login;
  if (typeof viewer !== 'string' || viewer.length === 0) {
    throw new Error('Could not determine the authenticated GitHub user via gh');
  }

  const releases = api('--paginate', '--slurp', `${endpoint}/releases?per_page=100`).flat();
  const matches = releases.filter(release => release.tag_name === info.tag);
  if (matches.length > 1) {
    throw new Error(`Multiple releases already exist for tag ${info.tag}`);
  }
  const existingRelease = matches[0];
  if (existingRelease && !existingRelease.draft) {
    throw new Error(`Refusing to modify published release ${info.tag}`);
  }
  if (existingRelease && existingRelease.author?.login !== viewer) {
    throw new Error(
      `Existing draft release for ${info.tag} is authored by ${
        existingRelease.author?.login ?? 'unknown'
      }, not ${viewer}; delete or inspect it before retrying`
    );
  }
  if (existingRelease && existingRelease.prerelease !== isPrerelease) {
    throw new Error(
      `Existing draft release for ${info.tag} has prerelease=${existingRelease.prerelease}, expected ${isPrerelease}; fix or delete it before retrying`
    );
  }

  const remoteTag = verifyRemoteSignedTag(api, endpoint, info.tag, source, remote);
  const localTag = remoteTag.exists
    ? { exists: true, tagSha: remoteTag.tagSha }
    : verifyLocalSignedTag(run, info.tag, source);

  if (!remoteTag.exists) {
    if (!localTag.exists) {
      run('git', ['tag', '-s', '-m', releaseTitle, '--', info.tag, source], {
        stdio: ['inherit', 'pipe', 'inherit'],
      });
      const createdLocalTag = verifyLocalSignedTag(run, info.tag, source);
      if (!createdLocalTag.exists) {
        throw new Error(`Signed local tag ${info.tag} was not found after creation`);
      }
    }
    const prePushMainSha = api(`${endpoint}/git/ref/heads/main`)?.object?.sha;
    if (prePushMainSha !== source) {
      throw new Error(
        `${repository} main advanced from ${source} to ${prePushMainSha} before pushing tag ${info.tag}; delete the local tag (git tag -d ${info.tag}) and retry`
      );
    }
    run('git', ['push', '--', remote, `refs/tags/${info.tag}:refs/tags/${info.tag}`]);
  }

  const verifiedTag = verifyRemoteSignedTag(api, endpoint, info.tag, source, remote);
  if (!verifiedTag.exists) {
    throw new Error(
      `Remote tag ${info.tag} was not found on ${repository} after push; check git remote "${remote}" push URLs and URL rewrite rules`
    );
  }

  let draftRelease = existingRelease;
  if (!draftRelease) {
    draftRelease = JSON.parse(
      run('gh', ['api', '--method', 'POST', `${endpoint}/releases`, '--input', '-'], {
        input: JSON.stringify({
          tag_name: info.tag,
          target_commitish: source,
          name: info.releaseTitle,
          body: '',
          draft: true,
          prerelease: isPrerelease,
          make_latest: 'false',
        }),
      }).toString('utf8')
    );
  }

  if (
    !Number.isSafeInteger(draftRelease?.id) ||
    !draftRelease.draft ||
    draftRelease.tag_name !== info.tag ||
    draftRelease.prerelease !== isPrerelease ||
    draftRelease.author?.login !== viewer
  ) {
    throw new Error('Unexpected draft release response from GitHub');
  }

  const currentMainSha = api(`${endpoint}/git/ref/heads/main`)?.object?.sha;
  if (currentMainSha !== source) {
    throw new Error(
      `${repository} main advanced from ${source} to ${currentMainSha} before workflow dispatch; signed tag ${info.tag} was left pointing at ${source} without starting the workflow`
    );
  }

  run('gh', [
    'workflow',
    'run',
    WORKFLOW_FILE,
    '--repo',
    repository,
    '--ref',
    'main',
    '-f',
    `package=${info.pkg}`,
    '-f',
    `expected_source=${source}`,
  ]);

  return {
    ...info,
    repository,
    source,
    author: viewer,
    title: draftRelease.name,
    prerelease: isPrerelease,
    tagSha: verifiedTag.tagSha,
    releaseId: draftRelease.id,
    releaseUrl: draftRelease.html_url,
    reusedTag: remoteTag.exists,
    reusedDraft: Boolean(existingRelease),
  };
}

async function main() {
  const [pkgKey, remote = 'origin', ...extra] = process.argv.slice(2);
  if (pkgKey === '-h' || pkgKey === '--help') {
    console.log(
      'Usage: node .github/scripts/start-package-release.js <headlamp-plugin|pluginctl> [remote]'
    );
    return;
  }
  if (!pkgKey || extra.length > 0) {
    throw new Error(
      'Usage: node .github/scripts/start-package-release.js <headlamp-plugin|pluginctl> [remote]'
    );
  }
  const result = await startPackageRelease({ pkgKey, remote });
  console.log(
    [
      `Started signed release preparation for ${result.tag}`,
      `  Package:       ${result.packageName}@${result.version}`,
      `  Source commit: ${result.source}`,
      `  Signed tag:    ${result.tag} (${result.tagSha})`,
      `  Draft release: ${result.releaseUrl ?? `id ${result.releaseId}`}`,
      `  Workflow:      https://github.com/${result.repository}/actions/workflows/${WORKFLOW_FILE}`,
    ].join('\n')
  );
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}

module.exports = {
  CANONICAL_REPOSITORY,
  WORKFLOW_FILE,
  parseGitHubRepository,
  startPackageRelease,
};
