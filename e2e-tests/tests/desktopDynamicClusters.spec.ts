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

import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configuredBackendExecutable } from './backendExecutable';

const repositoryRoot = path.resolve(__dirname, '../..');
const fixtureRoot = path.join(repositoryRoot, 'e2e-tests', 'fixtures', 'desktop-dynamic-clusters');
const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-desktop-dynamic-'));
const executableSuffix = process.platform === 'win32' ? '.exe' : '';
const localBackendExecutable = path.join(temporaryRoot, `headlamp-server${executableSuffix}`);
const sharedBackendExecutable = configuredBackendExecutable();
const backendExecutable = sharedBackendExecutable || localBackendExecutable;
const fixtureExecutable = path.join(temporaryRoot, `desktop-dynamic-clusters${executableSuffix}`);

test.describe.configure({ mode: 'serial' });

test.beforeAll(() => {
  test.setTimeout(240_000);
  if (!sharedBackendExecutable) {
    execFileSync('go', ['build', '-o', localBackendExecutable, './cmd'], {
      cwd: path.join(repositoryRoot, 'backend'),
      stdio: 'inherit',
      timeout: 180_000,
    });
  }
  execFileSync('go', ['build', '-o', fixtureExecutable, path.join(fixtureRoot, 'main.go')], {
    cwd: repositoryRoot,
    stdio: 'inherit',
    timeout: 120_000,
  });
});

test.afterAll(() => {
  fs.rmSync(temporaryRoot, {
    force: true,
    maxRetries: 5,
    recursive: true,
    retryDelay: 200,
  });
});

/**
 * Runs one fixture scenario against a freshly started desktop backend.
 *
 * @param scenario - Name of the fixture scenario to run.
 */
function runScenario(scenario: string) {
  const output = execFileSync(
    fixtureExecutable,
    [`-backend=${backendExecutable}`, `-scenario=${scenario}`],
    { cwd: temporaryRoot, encoding: 'utf8', timeout: 90_000 }
  );

  expect(output).toContain(`desktop dynamic clusters E2E ${scenario} passed`);
}

test('desktop cluster mutations require the backend token and keep their lifecycle', () => {
  runScenario('lifecycle');
});

test('desktop stateless kubeconfigs keep inline, token-file, and exec plugin credentials', () => {
  runScenario('stateless-credentials');
});

test('registered desktop kubeconfigs rotate file-backed token, CA, certificate, and key', () => {
  runScenario('persisted-file-rotation');
});
