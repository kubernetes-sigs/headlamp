// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Require successful notarization for both x86 and arm64, not just two successful jobs.
 *
 * @param runId - macOS workflow run identifier for failure diagnostics.
 * @param successfulJobs - Names of jobs that succeeded in that run.
 */
export function checkNotarization(runId: string, successfulJobs: string[]): void {
  if (!['x86', 'arm64'].every(arch => successfulJobs.includes(`verify-notarization (${arch})`))) {
    throw new Error(`Mac run ${runId} did not pass both notarization checks.`);
  }
}

/**
 * Require exactly one valid checksum for the release's Windows x64 installer.
 *
 * @param version - Headlamp version without the tag's `v` prefix.
 * @param checksums - Contents of the release's `checksums.txt`.
 * @returns The installer's lowercase hexadecimal SHA-256 hash.
 */
export function windowsInstallerHash(version: string, checksums: string): string {
  const name = `Headlamp-${version}-win-x64.exe`;
  const matches = checksums.split(/\r?\n/).filter(line => line.slice(64) === `  ${name}`);
  if (matches.length !== 1 || !/^[a-f0-9]{64}  /.test(matches[0])) {
    throw new Error(`Expected one valid checksum for ${name}.`);
  }
  return matches[0].slice(0, 64);
}

/**
 * Reject an existing OCI manifest unless it contains exactly one matching layer
 * for each of the published chart and its original Helm provenance.
 *
 * @param ref - Registry reference to identify in a conflict.
 * @param layers - Layer descriptors from the registry manifest.
 * @param archiveDigest - Hexadecimal SHA-256 of the published chart archive.
 * @param provenanceDigest - Hexadecimal SHA-256 of the accompanying `.prov` file.
 */
export function checkChartLayers(
  ref: string,
  layers: {
    /** Helm content type distinguishing the archive from its provenance. */
    mediaType: string;
    /** Registry digest including the `sha256:` prefix. */
    digest: string;
  }[],
  archiveDigest: string,
  provenanceDigest: string
): void {
  for (const [mediaType, hash] of [
    ['application/vnd.cncf.helm.chart.content.v1.tar+gzip', archiveDigest],
    ['application/vnd.cncf.helm.chart.provenance.v1.prov', provenanceDigest],
  ]) {
    const matching = layers.filter(layer => layer.mediaType === mediaType);
    if (matching.length !== 1 || matching[0].digest !== `sha256:${hash}`) {
      throw new Error(
        `Refusing to overwrite ${ref}: ${mediaType} differs from the published release.`
      );
    }
  }
}
