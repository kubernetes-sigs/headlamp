// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from 'node:child_process';
import { getOctokit } from './github.js';

/** Sign with Git's normal settings unless an SSH agent identity was selected. */
export interface ReleaseSigning {
  /** OpenSSH public key without the optional comment. The private key stays in the agent. */
  sshKey?: string;
}

/**
 * Ignore comments when matching the agent's public keys to GitHub's signing keys.
 *
 * @param line One OpenSSH public key.
 * @returns The algorithm and base64 key data.
 */
function publicKey(line: string): string {
  return line.trim().split(/\s+/, 2).join(' ');
}

/**
 * Resolve the signer before any Git write, without retrying a failed signing operation.
 * Honor explicit Git settings, then prefer a registered SSH key over implicit GPG.
 *
 * @returns A command-scoped signing selection for a local release commit or tag.
 * @throws If multiple keys match or the signing identity lookup fails.
 */
export async function releaseSigning(): Promise<ReleaseSigning> {
  if (process.env.GITHUB_ACTIONS === 'true' || !process.env.SSH_AUTH_SOCK) return {};
  const config = spawnSync(
    'git',
    [
      'config',
      '--name-only',
      '--get-regexp',
      '^(user\\.signingkey|gpg\\.(format|program|openpgp\\.program|ssh\\.program))$',
    ],
    { encoding: 'utf8' }
  );
  if (config.error) throw config.error;
  if (config.status === 0) return {};
  if (config.status !== 1)
    throw new Error(`Cannot check Git signing configuration: ${config.stderr.trim()}`);

  const agent = spawnSync('ssh-add', ['-L'], { encoding: 'utf8', timeout: 10000 });
  if (
    agent.status === 1 ||
    agent.status === 2 ||
    (agent.error && 'code' in agent.error && agent.error.code === 'ENOENT')
  ) {
    console.log("No SSH agent identities available. Using Git's default GPG signer.");
    return {};
  }
  if (agent.error) throw agent.error;
  if (agent.status !== 0) throw new Error(`Cannot list SSH agent keys: ${agent.stderr.trim()}`);
  const loaded = new Set(agent.stdout.trim().split(/\r?\n/).map(publicKey));
  const octokit = getOctokit();
  const { data: user } = await octokit.users.getAuthenticated();
  const keys = await octokit.paginate(octokit.users.listSshSigningKeysForUser, {
    username: user.login,
    per_page: 100,
  });
  const matches = [
    ...new Set(keys.map(({ key }) => publicKey(key)).filter(key => loaded.has(key))),
  ];
  if (!matches.length) {
    console.log(
      `No SSH signing key matches ${user.login} on GitHub. Using Git's default GPG signer.`
    );
    return {};
  }
  if (matches.length > 1) {
    throw new Error(
      `Found ${matches.length} SSH agent keys registered for signing by ${user.login} on GitHub. ` +
        'Load exactly one matching key or configure gpg.format and user.signingkey in Git.'
    );
  }
  console.log(`Using the SSH agent signing key registered for ${user.login} on GitHub.`);
  return { sshKey: matches[0] };
}
