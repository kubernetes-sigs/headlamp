// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { upstream } from '../utils/repository.js';
import { isPrereleaseVersion, isValidVersion } from '../utils/version.js';
import { env, githubText, read, run, step } from './common.js';
import { openUpdatePR } from './update-pr.js';

const app = 'ghcr.io/headlamp-k8s/headlamp';
const extension = 'docker.io/headlamp/headlamp-docker-extension';
const files = ['docker-extension/Dockerfile', 'docker-extension/docker-compose.yml'];

/**
 * Validate a manifest digest before interpolating it into an image reference.
 *
 * @param value - Untrusted workflow input or Buildx metadata field.
 * @returns The `sha256:` prefix and 64 lowercase hexadecimal digits.
 */
function digest(value: unknown): string {
  if (typeof value !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value)) {
    throw new Error('Missing or invalid image digest.');
  }
  return value;
}

/**
 * Stop a delayed job if GitHub Latest no longer points to the requested release.
 *
 * @param tag - Expected upstream app tag, including `v`.
 */
function requireLatest(tag: string): void {
  if (githubText(`repos/${upstream}/releases/latest`, '--jq', '.tag_name') !== tag) {
    throw new Error(`${tag} is no longer GitHub Latest.`);
  }
}

/**
 * Inspect a registry manifest, propagating errors other than an explicit absence.
 *
 * @param ref - Fully qualified, tagged image reference.
 * @returns The manifest digest or `undefined` if the manifest was not found.
 */
function publishedDigest(ref: string): string | undefined {
  const result = spawnSync(
    'docker',
    ['buildx', 'imagetools', 'inspect', ref, '--format', '{{json .Manifest}}'],
    { encoding: 'utf8' }
  );
  if (result.error) throw result.error;
  if (result.status === 0) return digest(JSON.parse(result.stdout).digest);
  if (/manifest unknown|manifest_unknown|: not found\b/i.test(result.stderr)) return;
  throw new Error(`Could not inspect ${ref}: ${result.stderr}`);
}

/**
 * Move `latest` only if the digest differs and the app release is still GitHub Latest.
 *
 * @param image - App or extension repository without a tag.
 * @param sha - Verified manifest digest to promote.
 * @param tag - App release authorizing the promotion.
 */
function promote(image: string, sha: string, tag: string): void {
  if (publishedDigest(`${image}:latest`) === sha) return;
  requireLatest(tag);
  run('docker', 'buildx', 'imagetools', 'create', '--tag', `${image}:latest`, `${image}@${sha}`);
}

/**
 * Pin the Headlamp image by tag and digest in the extension Dockerfile and Compose file.
 *
 * @param root - Checkout containing the `docker-extension` directory.
 * @param tag - App release tag to retain in both references.
 * @param sha - Verified app image digest that fixes the exact build input.
 */
function pinSource(root: string, tag: string, sha: string): void {
  const reference = `${app}:${tag}@${sha}`;
  for (const file of files) {
    const path = join(root, file);
    const contents = readFileSync(path, 'utf8').replace(
      /ghcr\.io\/headlamp-k8s\/headlamp:v[^\s@]+(?:@sha256:[a-f0-9]{64})?/g,
      reference
    );
    if (!contents.includes(reference))
      throw new Error(`Missing Headlamp image reference in ${file}.`);
    writeFileSync(path, contents);
  }
}

/**
 * Check the source checkout against `SOURCE_COMMIT`, then build, push by digest
 * and sign the multi-platform extension before exposing it under either tag.
 *
 * @param tag - App release tag to pin in the build.
 * @param source - Digest of the Headlamp image the extension uses.
 * @param annotations - Cosign arguments binding the signature to the source release.
 * @returns The signed extension image digest from Buildx metadata.
 */
function build(tag: string, source: string, annotations: string[]): string {
  if (read('git', '-C', 'source', 'rev-parse', 'HEAD') !== env('SOURCE_COMMIT')) {
    throw new Error('Extension checkout does not match the verified release commit.');
  }
  pinSource('source', tag, source);
  run('docker', 'buildx', 'create', '--use');
  run(
    'docker',
    'buildx',
    'build',
    '--platform=linux/amd64,linux/arm64',
    '--output',
    `type=image,name=${extension},push-by-digest=true,push=true`,
    '--metadata-file',
    'extension-build.json',
    'source/docker-extension'
  );
  const sha = digest(
    JSON.parse(readFileSync('extension-build.json', 'utf8'))['containerimage.digest']
  );
  run('cosign', 'sign', '--yes', ...annotations, `${extension}@${sha}`);
  return sha;
}

/**
 * Publish the extension version and promote it to `latest`. On retries, reuse
 * an existing version only after verifying its signature against `SOURCE_COMMIT`
 * and the app release inputs.
 *
 * @param tag - Stable app tag whose version, without `v`, names the extension image.
 * @param source - App image digest required in the extension signature.
 */
function publish(tag: string, source: string): void {
  requireLatest(tag);
  const version = `${extension}:${tag.slice(1)}`;
  const annotations = [
    '-a',
    `headlamp-digest=${source}`,
    '-a',
    `headlamp-tag=${tag}`,
    '-a',
    `headlamp-commit=${env('SOURCE_COMMIT')}`,
  ];
  const existing = publishedDigest(version);
  const sha = existing ?? build(tag, source, annotations);
  const identity = `https://github.com/${upstream}/.github/workflows/docker-extension-release.yml@refs/`;
  run(
    'cosign',
    'verify',
    ...annotations,
    '--certificate-oidc-issuer',
    'https://token.actions.githubusercontent.com',
    '--certificate-identity-regexp',
    `^${identity.replace(/\./g, '\\.')}(heads/main|tags/${tag.replace(/\./g, '\\.')})$`,
    `${extension}@${sha}`
  );
  if (!existing) {
    requireLatest(tag);
    run('docker', 'buildx', 'imagetools', 'create', '--tag', version, `${extension}@${sha}`);
  }
  promote(extension, sha, tag);
}

await step({
  /** Promote the Headlamp `DIGEST` for the upstream stable `TAG`. */
  promote: () => promote(app, digest(env('DIGEST')), stableTag()),
  /** Release the extension built against the app's `TAG` and `DIGEST`. */
  publish: () => publish(stableTag(), digest(env('DIGEST'))),
  /** Propose the latest `TAG` and `DIGEST` pins in a source update PR. */
  update: () => {
    const tag = stableTag();
    requireLatest(tag);
    pinSource('.', tag, digest(env('DIGEST')));
    openUpdatePR('docker-extension', tag, files);
  },
});

/**
 * Restrict extension steps to stable releases in the upstream `GITHUB_REPOSITORY`.
 *
 * @returns The validated `TAG` including its leading `v`.
 */
function stableTag(): string {
  const tag = env('TAG');
  if (
    env('GITHUB_REPOSITORY') !== upstream ||
    !tag.startsWith('v') ||
    !isValidVersion(tag.slice(1)) ||
    isPrereleaseVersion(tag.slice(1))
  ) {
    throw new Error(`Not an upstream stable release: ${tag}`);
  }
  return tag;
}
