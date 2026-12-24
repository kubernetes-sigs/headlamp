// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Workspace } from '../workspace.js';

/** GitHub attachment stored on disk by the upload fixture. */
export interface Asset {
  /** Lookup key for the corresponding file in `remote/`. */
  id: number;
  /** Basename reported by the release API. */
  name: string;
  /** GitHub upload state, omitted on fixtures that only compare names. */
  state?: string;
}

/** Per-scenario overrides for paginated reads, retries and tag collisions. */
interface Failure {
  /** Exact GitHub API route to interrupt. */
  endpoint?: string;
  /** HTTP status included in the command's failure output. */
  status?: number;
  /** Number of failed reads before recovery. */
  failures?: number;
  /** Replacement release listing for ambiguous-tag cases. */
  releases?: {
    /** Numeric release identifier. */
    id: number;
    /** Tag used for exact version matching. */
    tag_name: string;
  }[];
  /** Number of attachment rows written before a partial response fails. */
  asset_count?: number;
}

/** @param w Workspace where the uploader and verifier share fixture state. */
export function installAssetTools(w: Workspace) {
  for (const name of ['gh', 'cosign']) {
    w.tool(name, `import(${JSON.stringify(import.meta.url)}).then(tools => tools.${name}());`);
  }
}

const args = process.argv.slice(2);
/**
 * @param path File relative to the command's working directory.
 * @returns Text supplied by the test or written by a previous step.
 */
const read = (path: string) => readFileSync(path, 'utf8');

/**
 * @param flag Required command-line option.
 * @returns The argument immediately following the flag.
 */
function option(flag: string) {
  const index = args.indexOf(flag);
  assert.notEqual(index, -1, `Missing ${flag}`);
  return args[index + 1];
}

/** Serve run downloads and API pages from the same files used by the uploader's fetch fixture. */
export function gh() {
  if (args[0] === 'run' && args[1] === 'download') {
    assert.equal(option('--repo'), process.env.EXPECTED_REPOSITORY);
    cpSync(`run-${args[2]}`, option('--dir'), { recursive: true });
    return;
  }
  const endpoint = args.find(arg => arg.startsWith('repos/'));
  assert.ok(endpoint && endpoint.startsWith(`repos/${process.env.GITHUB_REPOSITORY}/`));
  let failure: Failure = existsSync('api-failure.json') ? JSON.parse(read('api-failure.json')) : {};
  if (endpoint === failure.endpoint && failure.status !== undefined) {
    assert.deepEqual(args.slice(0, 3), ['api', '--method', 'GET']);
    const attempts = existsSync('reads') ? Number(read('reads')) + 1 : 1;
    writeFileSync('reads', String(attempts));
    if (attempts <= (failure.failures ?? 0)) {
      console.log('incomplete page');
      console.error(`gh: interrupted (HTTP ${failure.status})`);
      process.exitCode = 1;
      return;
    }
    failure = {};
  }
  const id = endpoint.split('/').pop();
  if (endpoint.includes('/actions/runs/')) {
    console.log(read(endpoint.includes('/jobs?') ? 'successful-jobs' : `${id}.json`));
  } else if (endpoint.endsWith('/releases')) {
    console.log(
      JSON.stringify(
        failure.releases ?? [
          { id: 122, name: '1.2.3', tag_name: 'v1.2.2' },
          { id: 123, name: '1.2.3', tag_name: 'v1.2.3' },
        ]
      )
    );
  } else if (endpoint.endsWith('/123/assets')) {
    let assets: Asset[] = JSON.parse(read('assets.json'));
    if (existsSync('delay-manifest')) {
      unlinkSync('delay-manifest');
      assets = assets.filter(asset => asset.name !== 'checksums.txt');
    }
    for (const asset of assets.slice(0, failure.asset_count)) console.log(JSON.stringify(asset));
  } else {
    process.stdout.write(readFileSync(`remote/${id}`));
  }
  if (endpoint === failure.endpoint) {
    console.error('API request failed');
    process.exitCode = 1;
  }
}

/** Check the verifier's policy arguments and simulate trusted and untrusted build statements. */
export function cosign() {
  const path = option('--bundle');
  if (args[0] === 'sign-blob') {
    const bytes = readFileSync(args[args.length - 1]);
    writeFileSync(path, createHash('sha256').update(bytes).digest('hex'));
    return;
  }
  assert.equal(args[0], 'verify-blob-attestation');
  assert.equal(option('--type'), 'https://slsa.dev/provenance/v1');
  assert.equal(
    option('--certificate-identity-regexp'),
    String.raw`^https://github\.com/${process.env.GITHUB_REPOSITORY}/\.github/workflows/app-artifacts-(linux|mac|win)\.yml@`
  );
  assert.equal(option('--certificate-oidc-issuer'), 'https://token.actions.githubusercontent.com');
  assert.equal(option('--digestAlg'), 'sha256');
  if (!JSON.parse(read(path)).trusted) process.exitCode = 1;
}
