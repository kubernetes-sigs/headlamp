// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { isValidVersion } from '../utils/version.js';

/**
 * Reject missing or empty Actions inputs before using them in paths or API calls.
 *
 * @param name - Required environment variable.
 * @returns The original, untrimmed value.
 */
export function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

/**
 * Validate `RELEASE_NAME` before constructing release tags and filenames.
 *
 * @returns The stable or prerelease version without a `v` prefix.
 */
export function releaseVersion(): string {
  const version = env('RELEASE_NAME');
  if (!isValidVersion(version)) throw new Error(`Invalid release version: ${version}`);
  return version;
}

/**
 * Append a single-line assignment to an Actions command file.
 *
 * @param key - Output or environment variable name.
 * @param value - Assignment text, which must not contain line breaks.
 * @param target - `GITHUB_OUTPUT` for this step or `GITHUB_ENV` for subsequent steps.
 */
export function output(
  key: string,
  value: string,
  target: 'GITHUB_OUTPUT' | 'GITHUB_ENV' = 'GITHUB_OUTPUT'
) {
  if (/[\r\n]/.test(value)) throw new Error(`Unexpected newline in ${key}`);
  appendFileSync(env(target), `${key}=${value}\n`);
}

/**
 * Retry transient GitHub GET failures up to three times, discarding partial downloads.
 *
 * @param args - Endpoint and flags for `gh api`, including any pagination or filters.
 * @returns Raw stdout from the successful attempt.
 */
export function githubGet(...args: string[]): Buffer {
  for (let attempt = 0; ; attempt++) {
    const result = spawnSync('gh', ['api', '--method', 'GET', ...args], {
      timeout: 60000,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (!result.error && result.status === 0) return result.stdout;
    const failure: NodeJS.ErrnoException | undefined = result.error;
    const reason = failure?.message ?? result.stderr.toString().trim();
    const transient =
      failure?.code === 'ETIMEDOUT' ||
      /HTTP (?:408|500|502|503|504)\b|connection reset by peer|unexpected EOF|i\/o timeout/i.test(
        reason
      );
    if (!transient || attempt >= 3) throw new Error(`GitHub API read failed: ${reason}`);
    const seconds = 2 ** attempt;
    console.warn(`Retrying GitHub API read in ${seconds}s: ${reason}`);
    run('sleep', String(seconds));
  }
}

/**
 * Read textual GitHub API output with the same retry policy as {@link githubGet}.
 *
 * @param args - Endpoint and flags for `gh api`.
 * @returns UTF-8 output with surrounding whitespace removed.
 */
export function githubText(...args: string[]): string {
  return githubGet(...args)
    .toString()
    .trim();
}

/**
 * Capture a command's stdout while leaving diagnostics visible in the job log.
 *
 * @param tool - Executable to invoke without a shell.
 * @param args - Individual arguments passed without shell expansion.
 * @returns Trimmed UTF-8 stdout on success.
 */
export function read(tool: string, ...args: string[]): string {
  return execFileSync(tool, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 32 * 1024 * 1024,
  }).trim();
}

/**
 * Run a command with inherited standard streams and throw on failure.
 *
 * @param tool - Executable name or path.
 * @param args - Arguments passed directly to the executable.
 */
export function run(tool: string, ...args: string[]): void {
  execFileSync(tool, args, { stdio: 'inherit' });
}

/**
 * Run the step named by the first CLI argument. Unknown steps and handler failures
 * emit an Actions error annotation and set the process exit code to 1.
 *
 * @param steps - Allowed step names and their synchronous or asynchronous handlers.
 */
export async function step(steps: Record<string, () => void | Promise<void>>): Promise<void> {
  try {
    const name = process.argv[2];
    if (!Object.prototype.hasOwnProperty.call(steps, name))
      throw new Error(`Unexpected workflow step: ${name}`);
    await steps[name]();
  } catch (error) {
    console.log(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
