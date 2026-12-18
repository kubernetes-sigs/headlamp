// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { isValidVersion } from '../utils/version.js';

/** Require the named Actions input rather than propagating empty paths or API arguments. */
export function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export function releaseVersion(): string {
  const version = env('RELEASE_NAME');
  if (!isValidVersion(version)) throw new Error(`Invalid release version: ${version}`);
  return version;
}

/** Write a single-line workflow output or environment variable. */
export function output(key: string, value: string, target: 'GITHUB_OUTPUT' | 'GITHUB_ENV' = 'GITHUB_OUTPUT') {
  if (/[\r\n]/.test(value)) throw new Error(`Unexpected newline in ${key}`);
  appendFileSync(env(target), `${key}=${value}\n`);
}

/** Retry only explicit API reads. Never reuse the partial output of a failed page or download. */
export function githubGet(...args: string[]): Buffer {
  for (let attempt = 0; ; attempt++) {
    const result = spawnSync('gh', ['api', '--method', 'GET', ...args], {
      timeout: 60000, maxBuffer: 32 * 1024 * 1024
    });
    if (!result.error && result.status === 0) return result.stdout;
    const failure: NodeJS.ErrnoException | undefined = result.error;
    const reason = failure?.message ?? result.stderr.toString().trim();
    const transient = failure?.code === 'ETIMEDOUT' ||
      /HTTP (?:408|500|502|503|504)\b|connection reset by peer|unexpected EOF|i\/o timeout/i.test(reason);
    if (!transient || attempt >= 3) throw new Error(`GitHub API read failed: ${reason}`);
    const seconds = 2 ** attempt;
    console.warn(`Retrying GitHub API read in ${seconds}s: ${reason}`);
    run('sleep', String(seconds));
  }
}

export function githubText(...args: string[]): string {
  return githubGet(...args).toString().trim();
}

/** Pass arguments directly to a tool; never interpolate workflow inputs into shell source. */
export function read(tool: string, ...args: string[]): string {
  return execFileSync(tool, args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 32 * 1024 * 1024
  }).trim();
}

export function run(tool: string, ...args: string[]): void {
  execFileSync(tool, args, { stdio: 'inherit' });
}

/** Run a named workflow step and report a failing Actions annotation on errors. */
export async function step(steps: Record<string, () => void | Promise<void>>): Promise<void> {
  try {
    const name = process.argv[2];
    if (!Object.prototype.hasOwnProperty.call(steps, name)) throw new Error(`Unexpected workflow step: ${name}`);
    await steps[name]();
  } catch (error) {
    console.log(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
