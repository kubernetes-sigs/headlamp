// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0
// @ts-check

/**
 * Parse a release manifest before replacement, signing or publication. Keep
 * this module usable by the standalone Node uploader without building the CLI.
 *
 * @param {Buffer} manifest UTF-8 checksum entries with LF or CRLF endings.
 * @returns {Map<string, string>} Exact filenames mapped to lowercase SHA-256 hex digests.
 * @throws If a line is malformed or a filename appears more than once.
 */
export function parseChecksums(manifest) {
  const checksums = new Map();
  if (!manifest.length) return checksums;
  for (const line of manifest.toString('utf8').trimEnd().split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!match || checksums.has(match[2])) {
      throw new Error(`Invalid or duplicate entry in checksums.txt: ${line}`);
    }
    checksums.set(match[2], match[1]);
  }
  return checksums;
}
