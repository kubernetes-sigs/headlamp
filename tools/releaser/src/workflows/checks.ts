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
