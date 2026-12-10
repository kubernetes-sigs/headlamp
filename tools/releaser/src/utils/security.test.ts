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

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  checkBackendVulnerabilities,
  checkDockerfileSecurity,
  DEFAULT_GOVULNCHECK_MODULE,
  DEFAULT_HADOLINT_IMAGE,
} from './security.js';

describe('releaser security tool pinning', () => {
  const originalCwd = process.cwd();
  const originalGovulncheck = process.env.GOVULNCHECK_MODULE;
  const originalHadolint = process.env.HADOLINT_IMAGE;
  let tmp: string;
  let repo: string;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'releaser-security-test-'));
    repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'backend'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'backend', 'go.mod'), 'module example.com/test\n\ngo 1.25\n');
    fs.writeFileSync(path.join(repo, 'Dockerfile'), 'FROM alpine:3.24.4\n');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    process.chdir(repo);
  });

  beforeEach(() => {
    delete process.env.GOVULNCHECK_MODULE;
    delete process.env.HADOLINT_IMAGE;
  });

  after(() => {
    process.chdir(originalCwd);
    if (originalGovulncheck === undefined) {
      delete process.env.GOVULNCHECK_MODULE;
    } else {
      process.env.GOVULNCHECK_MODULE = originalGovulncheck;
    }
    if (originalHadolint === undefined) {
      delete process.env.HADOLINT_IMAGE;
    } else {
      process.env.HADOLINT_IMAGE = originalHadolint;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function makeRunner(exitCode = 0) {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const runner = ((command: string, args: readonly string[] = []) => {
      calls.push({ command, args });
      const isVersionCheck = args[0] === 'version' || args[0] === '--version';
      return {
        status: isVersionCheck ? 0 : exitCode,
        stdout: '',
        stderr: '',
        output: [null, '', ''],
        pid: 1,
        signal: null,
      };
    }) as typeof spawnSync;
    return { runner, calls };
  }

  it('pins default govulncheck module and hadolint image digest', () => {
    assert.match(DEFAULT_GOVULNCHECK_MODULE, /^golang\.org\/x\/vuln\/cmd\/govulncheck@v\d+\.\d+\.\d+$/);
    assert.match(DEFAULT_HADOLINT_IMAGE, /^hadolint\/hadolint:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  });

  it('uses pinned default govulncheck module and honors env override', () => {
    const { runner, calls } = makeRunner(0);
    const res = checkBackendVulnerabilities(runner);
    assert.equal(res.passed, true);
    assert.equal(res.skipped, false);
    assert.deepEqual(calls[1], {
      command: 'go',
      args: ['run', DEFAULT_GOVULNCHECK_MODULE, './...'],
    });

    process.env.GOVULNCHECK_MODULE = 'golang.org/x/vuln/cmd/govulncheck@v1.9.0';
    const override = makeRunner(0);
    checkBackendVulnerabilities(override.runner);
    assert.deepEqual(override.calls[1], {
      command: 'go',
      args: ['run', 'golang.org/x/vuln/cmd/govulncheck@v1.9.0', './...'],
    });
  });

  it('uses pinned default hadolint image and honors env override', () => {
    const { runner, calls } = makeRunner(0);
    const res = checkDockerfileSecurity('Dockerfile', runner);
    assert.equal(res.passed, true);
    assert.equal(res.skipped, false);
    assert.deepEqual(calls[1], {
      command: 'docker',
      args: [
        'run',
        '--rm',
        '-i',
        DEFAULT_HADOLINT_IMAGE,
        'hadolint',
        '--failure-threshold',
        'error',
        '-',
      ],
    });

    process.env.HADOLINT_IMAGE = 'hadolint/hadolint:v2.12.0';
    const override = makeRunner(0);
    checkDockerfileSecurity('Dockerfile', override.runner);
    assert.equal(override.calls[1].args[3], 'hadolint/hadolint:v2.12.0');
  });

  it('distinguishes tool failures from tool findings', () => {
    const vulnFail = checkBackendVulnerabilities(makeRunner(3).runner);
    assert.equal(vulnFail.passed, false);
    assert.equal(vulnFail.skipped, false);

    const dockerSkip = checkDockerfileSecurity('Dockerfile', makeRunner(125).runner);
    assert.equal(dockerSkip.passed, false);
    assert.equal(dockerSkip.skipped, true);
  });
});
