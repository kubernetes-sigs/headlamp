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

import { spawnSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { getRepoRoot } from './git.js';

export const DEFAULT_GOVULNCHECK_MODULE = 'golang.org/x/vuln/cmd/govulncheck@v1.10.0';
export const DEFAULT_HADOLINT_IMAGE =
  'hadolint/hadolint:v2.16.1@sha256:e34c5043282e5d76212d5aff8e0cf002fb9348d6ccf19bd487b4a4675a16ff6d';

export interface SecurityCheckResult {
  name: string;
  passed: boolean;
  skipped: boolean;
  message: string;
  output?: string;
}

function isCommandAvailable(
  command: string,
  versionArgs: string[] = ['--version'],
  run: typeof spawnSync = spawnSync
): boolean {
  const result = run(command, versionArgs, { encoding: 'utf-8' });
  return !result.error && result.status === 0;
}

/**
 * Runs govulncheck against the Go backend module to catch known vulnerabilities
 * in the backend and its dependencies before a release.
 */
export function checkBackendVulnerabilities(
  run: typeof spawnSync = spawnSync
): SecurityCheckResult {
  const name = 'Backend vulnerabilities (govulncheck)';
  const repoRoot = getRepoRoot();
  const backendDir = path.join(repoRoot, 'backend');

  if (!existsSync(path.join(backendDir, 'go.mod'))) {
    return {
      name,
      passed: false,
      skipped: true,
      message: 'Skipped: backend/go.mod not found',
    };
  }

  if (!isCommandAvailable('go', ['version'], run)) {
    return {
      name,
      passed: false,
      skipped: true,
      message: 'Skipped: Go toolchain not found on PATH',
    };
  }

  const govulncheckModule = process.env.GOVULNCHECK_MODULE || DEFAULT_GOVULNCHECK_MODULE;

  const result = run('go', ['run', govulncheckModule, './...'], {
    cwd: backendDir,
    encoding: 'utf-8',
  });

  if (result.error) {
    return {
      name,
      passed: false,
      skipped: true,
      message: `Skipped: failed to run govulncheck (${result.error.message})`,
    };
  }

  const output = `${result.stdout || ''}${result.stderr || ''}`;

  // govulncheck exits 3 when vulnerabilities are found, but go run returns 1
  // and prints the program's exit status on the final stderr line. Only that
  // exact diagnostic indicates findings; build and scan errors remain skipped.
  const foundVulnerabilities =
    result.status === 3 ||
    (result.status === 1 && /(?:^|\r?\n)exit status 3\r?\n?$/.test(result.stderr || ''));
  if (result.status !== 0 && !foundVulnerabilities) {
    return {
      name,
      passed: false,
      skipped: true,
      message: `Skipped: govulncheck failed to complete (exit code ${result.status})`,
      output,
    };
  }

  return {
    name,
    passed: result.status === 0,
    skipped: false,
    message:
      result.status === 0
        ? 'No known vulnerabilities found in the backend module'
        : 'govulncheck reported known vulnerabilities in the backend module',
    output,
  };
}

/**
 * Runs hadolint against a Dockerfile to catch common security misconfigurations
 * (running as root, unpinned base images, use of ADD over COPY, etc).
 */
export function checkDockerfileSecurity(
  dockerfileRelativePath = 'Dockerfile',
  run: typeof spawnSync = spawnSync
): SecurityCheckResult {
  const name = `Dockerfile security (hadolint: ${dockerfileRelativePath})`;
  const repoRoot = getRepoRoot();
  const dockerfilePath = path.join(repoRoot, dockerfileRelativePath);

  if (!existsSync(dockerfilePath)) {
    return {
      name,
      passed: false,
      skipped: true,
      message: `Skipped: ${dockerfileRelativePath} not found`,
    };
  }

  if (!isCommandAvailable('docker', ['--version'], run)) {
    return {
      name,
      passed: false,
      skipped: true,
      message: 'Skipped: Docker not found on PATH (required to run hadolint)',
    };
  }

  const dockerfileContents = readFileSync(dockerfilePath, 'utf-8');
  const hadolintImage = process.env.HADOLINT_IMAGE || DEFAULT_HADOLINT_IMAGE;

  const result = run(
    'docker',
    ['run', '--rm', '-i', hadolintImage, 'hadolint', '--failure-threshold', 'error', '-'],
    { input: dockerfileContents, encoding: 'utf-8' }
  );

  if (result.error) {
    return {
      name,
      passed: false,
      skipped: true,
      message: `Skipped: failed to run hadolint (${result.error.message})`,
    };
  }

  const output = `${result.stdout || ''}${result.stderr || ''}`;

  // Docker itself can fail (e.g. daemon not running, image pull failure,
  // invalid CLI usage) using exit codes such as 125, 126 or 127. Those are
  // not Dockerfile findings from hadolint and shouldn't be reported as such.
  const dockerExecutionFailureCodes = [125, 126, 127];
  if (result.status === null || dockerExecutionFailureCodes.includes(result.status)) {
    return {
      name,
      passed: false,
      skipped: true,
      message: `Skipped: docker failed to run hadolint (exit code ${result.status})`,
      output,
    };
  }

  return {
    name,
    passed: result.status === 0,
    skipped: false,
    message:
      result.status === 0
        ? `No issues found in ${dockerfileRelativePath}`
        : `hadolint reported issues in ${dockerfileRelativePath}`,
    output,
  };
}
