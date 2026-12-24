// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

/** Compiled CLI and workflow modules, independent of the fixture's working directory. */
export const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Repository root containing the real workflows and uploader. */
export const root = resolve(dist, '../../..');
const workflows = join(root, '.github/workflows');
/**
 * @param name Workflow basename without the YAML extension.
 * @returns The committed workflow source for configuration checks.
 */
export const workflow = (name: string) => readFileSync(join(workflows, `${name}.yml`), 'utf8');
/**
 * @param data Payload bytes or UTF-8 text.
 * @returns Hex SHA-256 as used by the checksum manifest.
 */
export const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
/**
 * @param tag Exact release tag.
 * @param draft Whether to omit the publication date.
 * @param prerelease Whether this release is excluded from stable channels.
 * @returns One JSON line in the format emitted by the chart readiness query.
 */
export const releaseRow = (tag: string, draft = false, prerelease = false) =>
  JSON.stringify({
    tag_name: tag,
    draft,
    prerelease,
    published_at: draft ? null : '2026-01-01T00:00:00Z',
  });

/** Executable fields read from an Actions step. */
interface Step {
  /** Human-readable workflow step selector. */
  name: string;
  /** Script absent on action-only steps. */
  run?: string;
  /** Explicit bash selects Actions' pipefail behavior. */
  shell?: string;
}
const steps = new Map<string, Step[]>();

/**
 * Read the actual YAML once per workflow; a missing or renamed step must fail the test.
 * @param name Workflow basename without `.yml`.
 * @param title Exact step name from the workflow.
 * @returns Bash arguments with paths redirected to the compiled releaser.
 */
function command(name: string, title: string): string[] {
  let actions = steps.get(name);
  if (!actions) {
    const parsed: Step[] = JSON.parse(
      execFileSync(
        'ruby',
        [
          '-ryaml',
          '-rjson',
          '-e',
          'puts JSON.generate(YAML.safe_load_file(ARGV[0]).fetch("jobs").values.flat_map { |job| job.fetch("steps", []) })',
          join(workflows, `${name}.yml`),
        ],
        { encoding: 'utf8' }
      )
    );
    steps.set(name, parsed);
    actions = parsed;
  }
  const action = actions.find(item => item.name === title);
  assert.ok(action?.run, `Missing run step "${title}" in ${name}`);
  const script = action.run.replace(
    /node (?:\.\/)?tools\/releaser\/dist\//g,
    'node "$RELEASER_DIST"/'
  );
  return action.shell === 'bash'
    ? ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script]
    : ['-e', '-c', script];
}

/** Each scenario gets its own checkout, command fixtures and local-only Git transport. */
export class Workspace {
  /** Per-test working directory removed after the test. */
  readonly dir = mkdtempSync(join(tmpdir(), 'headlamp-workflow-'));
  /** Directory of command fixtures prepended to PATH. */
  readonly bin = this.path('bin');

  /** @param t Test context that owns cleanup of all local files. */
  constructor(t: TestContext) {
    t.after(() => rmSync(this.dir, { recursive: true, force: true }));
    mkdirSync(this.bin);
    this.write('bin/package.json', '{"type":"commonjs"}');
  }

  /**
   * @param parts Workspace-relative path components.
   * @returns Absolute path used by child processes.
   */
  path(...parts: string[]): string {
    return join(this.dir, ...parts);
  }

  /**
   * @param path Workspace-relative output path; missing parents are created.
   * @param data File contents to stage for the workflow.
   */
  write(path: string, data: string | Buffer): void {
    const file = this.path(path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }

  /**
   * @param path Workspace-relative fixture or command output.
   * @returns UTF-8 contents including any final newline.
   */
  read(path: string): string {
    return readFileSync(this.path(path), 'utf8');
  }

  /**
   * @param name Executable name intercepted for this workspace only.
   * @param source CommonJS script body run by the current Node executable.
   */
  tool(name: string, source: string): void {
    const file = join(this.bin, name);
    writeFileSync(file, `#!${process.execPath}\n${source}\n`);
    chmodSync(file, 0o755);
  }

  /**
   * @param command Executable to run in the fixture directory.
   * @param args Arguments passed without an implicit shell.
   * @param env Scenario overrides; undefined removes an inherited variable.
   * @param success Expected zero versus nonzero exit. Signals always fail the test.
   * @param input Optional text supplied to stdin.
   * @returns Captured stdout, stderr and exit status after checking the expected outcome.
   */
  run(
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv = {},
    success = true,
    input?: string
  ) {
    const result = spawnSync(command, args, {
      cwd: this.dir,
      encoding: 'utf8',
      input,
      timeout: 60000,
      env: {
        ...process.env,
        PATH: `${this.bin}${delimiter}${process.env.PATH}`,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_ALLOW_PROTOCOL: 'file',
        GITHUB_ACTIONS: undefined,
        GITHUB_REPOSITORY: undefined,
        GITHUB_TOKEN: undefined,
        GH_TOKEN: undefined,
        GITHUB_ACTOR: 'fixture',
        ...env,
      },
    });
    if (result.error) throw result.error;
    assert.equal(result.signal, null, `${command} terminated by ${result.signal}`);
    assert.equal(
      result.status === 0,
      success,
      `${command} exited ${result.status}\n${result.stdout}\n${result.stderr}`
    );
    return { stdout: result.stdout, stderr: result.stderr, status: result.status };
  }

  /**
   * @param args Git arguments using a fixture author and local-only remotes.
   * @returns Trimmed standard output, suitable for comparing refs.
   */
  git(...args: string[]): string {
    return this.run('git', [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.org',
      ...args,
    ]).stdout.trim();
  }

  /**
   * @param name Workflow basename without `.yml`.
   * @param title Step selected by its exact display name.
   * @param env Workflow inputs and environment files for this scenario.
   * @param success Whether the selected step should succeed.
   * @returns The checked process result from the real workflow command.
   */
  step(name: string, title: string, env: NodeJS.ProcessEnv = {}, success = true) {
    return this.run('/bin/bash', command(name, title), { RELEASER_DIST: dist, ...env }, success);
  }
}
