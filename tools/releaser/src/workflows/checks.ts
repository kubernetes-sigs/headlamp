// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

/** Require successful notarization for each architecture, not just two successful jobs. */
export function checkNotarization(runId: string, successfulJobs: string[]): void {
  if (!['x86', 'arm64'].every(arch => successfulJobs.includes(`verify-notarization (${arch})`))) {
    throw new Error(`Mac run ${runId} did not pass both notarization checks.`);
  }
}

/** Select exactly one Windows x64 installer for this release, not a similarly named payload. */
export function windowsInstallerHash(version: string, checksums: string): string {
  const name = `Headlamp-${version}-win-x64.exe`;
  const matches = checksums.split(/\r?\n/).filter(line => line.slice(64) === `  ${name}`);
  if (matches.length !== 1 || !/^[a-f0-9]{64}  /.test(matches[0])) {
    throw new Error(`Expected one valid checksum for ${name}.`);
  }
  return matches[0].slice(0, 64);
}

/** A matching chart archive alone is insufficient: the original provenance must also match. */
export function checkChartLayers(
  ref: string,
  layers: { mediaType: string; digest: string }[],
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
