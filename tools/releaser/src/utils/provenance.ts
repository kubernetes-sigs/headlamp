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

import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseChecksums } from './checksums.js';
import {
  downloadReleaseAsset,
  GitHubRelease,
  releaseAssetIsReady,
  releaseVersionFromRelease,
} from './github.js';

import { repository } from './repository.js';

const issuer = 'https://token.actions.githubusercontent.com';

/** Fields authenticated by the app build workflow's SLSA v1 statement. */
interface BuildStatement {
  /** Build outputs covered by the same signed statement. */
  subject: {
    /** Content hashes for this output. */
    digest: {
      /** Hex digest to match against the signed checksum manifest. */
      sha256: string;
    };
  }[];
  /** SLSA provenance describing how these outputs were built. */
  predicate: {
    /** Build inputs used to establish the source revision. */
    buildDefinition: {
      /** Resolved inputs, including the Git source for the desktop build. */
      resolvedDependencies: {
        /** Source URI identifying the repository and ref. */
        uri: string;
        /** Immutable revision corresponding to the dependency URI. */
        digest: {
          /** Full Git commit ID to compare with the release tag's commit. */
          gitCommit: string;
        };
      }[];
    };
  };
}

export { parseChecksums };

/**
 * Refuse to sign if the uploaded manifest adds, drops or changes any verified entry.
 *
 * @param manifest Checksum file bytes produced by the uploader.
 * @param verified Expected filenames and SHA-256 hex digests from preflight.
 */
export function checkUploadedManifest(manifest: Buffer, verified: Map<string, string>): void {
  const actual = parseChecksums(manifest);
  if (
    actual.size !== verified.size ||
    [...verified].some(([name, hash]) => actual.get(name) !== hash)
  ) {
    throw new Error('Uploaded checksums differ from the verified payloads. Refusing to sign.');
  }
}

/**
 * Match every attached payload to exactly one entry in the signed checksum file.
 *
 * @param release Asset metadata containing GitHub's independently computed digests.
 * @param manifest Authenticated `checksums.txt` bytes.
 * @param provenanceName Provenance attachment to exclude alongside the manifest and its signature.
 * @returns Distinct SHA-256 hex digests requiring build attestations.
 */
function payloadDigests(
  release: GitHubRelease,
  manifest: Buffer,
  provenanceName: string
): Set<string> {
  const checksums = parseChecksums(manifest);
  const digests = new Set<string>();
  for (const asset of release.assets) {
    if (['checksums.txt', 'checksums.txt.sigstore.json', provenanceName].includes(asset.name)) {
      continue;
    }
    // GitHub computes the digest from the uploaded bytes, not from the manifest.
    const checksum = checksums.get(asset.name);
    if (!releaseAssetIsReady(asset) || !checksum || asset.digest !== `sha256:${checksum}`) {
      throw new Error(
        `${asset.name} is missing, incomplete or does not match signed checksums.txt.`
      );
    }
    checksums.delete(asset.name);
    digests.add(checksum);
  }
  if (checksums.size > 0) {
    throw new Error(`Missing release assets: ${[...checksums.keys()].join(', ')}`);
  }
  return digests;
}

/**
 * Use Cosign to authenticate the checksum manifest and the build statements
 * covering every attached payload. Compare the manifest with GitHub's asset
 * digests and require the signed source dependency to match the tag commit.
 *
 * @param release Release snapshot whose assets and signed metadata must agree.
 * @param commit Source commit ID resolved from the release tag.
 * @throws If any required evidence is missing or a payload cannot be verified.
 */
export async function verifyReleaseIntegrity(
  release: GitHubRelease,
  commit: string
): Promise<void> {
  const provenanceName = `headlamp-${releaseVersionFromRelease(release)}.intoto.jsonl`;
  const [manifest, signature, provenance] = await Promise.all([
    downloadReleaseAsset(release, 'checksums.txt'),
    downloadReleaseAsset(release, 'checksums.txt.sigstore.json'),
    downloadReleaseAsset(release, provenanceName),
  ]);
  if (!manifest || !signature || !provenance) {
    throw new Error('Missing checksums, signature or build provenance.');
  }

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-release-'));
  try {
    const checksums = path.join(directory, 'checksums.txt');
    const bundle = path.join(directory, 'bundle.json');
    fs.writeFileSync(checksums, manifest);
    fs.writeFileSync(bundle, signature);
    childProcess.execFileSync('cosign', [
      'verify-blob',
      checksums,
      '--bundle',
      bundle,
      '--certificate-identity',
      `https://github.com/${repository()}/.github/workflows/push-release-assets.yml@refs/heads/main`,
      '--certificate-oidc-issuer',
      issuer,
    ]);

    verifyBuildProvenance(
      payloadDigests(release, manifest, provenanceName),
      provenance,
      commit,
      bundle
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * Authenticate every distinct payload digest against the same signed source dependency.
 * Unrelated bundles left by earlier partial uploads do not count toward coverage.
 *
 * @param digests SHA-256 hex digests of the current release payloads.
 * @param provenance JSON Lines bytes containing Sigstore bundles for desktop builds.
 * @param commit Required source commit ID in the selected repository.
 * @param bundle Scratch file path overwritten with each candidate bundle for Cosign.
 * @throws If a candidate fails verification or any digest lacks verified provenance.
 */
export function verifyBuildProvenance(
  digests: Iterable<string>,
  provenance: Buffer,
  commit: string,
  bundle: string
): void {
  const remaining = new Set(digests);
  for (const line of provenance.toString('utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const envelope = JSON.parse(line).dsseEnvelope;
    const statement: BuildStatement = JSON.parse(
      Buffer.from(envelope.payload, 'base64').toString('utf8')
    );
    const covered = statement.subject
      .map(s => s.digest.sha256)
      .filter(digest => remaining.has(digest));
    if (!covered.length) continue;
    // Partial replacements can leave older, unrelated bundles in the JSONL file.
    const matchesSource = statement.predicate.buildDefinition.resolvedDependencies.some(
      dep =>
        dep.uri.startsWith(`git+https://github.com/${repository()}@`) &&
        dep.digest.gitCommit === commit
    );
    if (!matchesSource) {
      console.warn(`Build statement does not identify source ${commit}; skipping.`);
      continue;
    }
    // Cosign authenticates the entire statement, including all subjects and the source dependency.
    fs.writeFileSync(bundle, line);
    childProcess.execFileSync('cosign', [
      'verify-blob-attestation',
      '--bundle',
      bundle,
      '--type',
      'https://slsa.dev/provenance/v1',
      '--certificate-identity-regexp',
      `^https://github\\.com/${repository().replace(
        /\./g,
        '\\.'
      )}/\\.github/workflows/app-artifacts-(linux|mac|win)\\.yml@`,
      '--certificate-oidc-issuer',
      issuer,
      '--digest',
      covered[0],
      '--digestAlg',
      'sha256',
    ]);
    for (const digest of covered) remaining.delete(digest);
  }
  if (remaining.size > 0) {
    throw new Error(
      `Missing verified provenance for ${remaining.size} payload(s) at commit ${commit}.`
    );
  }
}
