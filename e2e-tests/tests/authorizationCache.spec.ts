/*
 * Copyright 2026 The Kubernetes Authors.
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

import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configuredBackendExecutable } from "./backendExecutable";

const repositoryRoot = path.resolve(__dirname, "../..");
const backendRoot = path.join(repositoryRoot, "backend");
const fixtureRoot = path.join(
  repositoryRoot,
  "e2e-tests",
  "fixtures",
  "authorization-cache",
);
const temporaryRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "headlamp-cache-playwright-"),
);
const localBackendExecutable = path.join(
  temporaryRoot,
  process.platform === "win32" ? "headlamp-server.exe" : "headlamp-server",
);
const sharedBackendExecutable = configuredBackendExecutable();
const backendExecutable = sharedBackendExecutable || localBackendExecutable;
const fixtureExecutable = path.join(
  temporaryRoot,
  process.platform === "win32"
    ? "authorization-cache.exe"
    : "authorization-cache",
);

test.describe.configure({ mode: "serial" });

test.beforeAll(() => {
  test.setTimeout(240_000);
  if (!sharedBackendExecutable) {
    execFileSync("go", ["build", "-o", localBackendExecutable, "./cmd"], {
      cwd: backendRoot,
      stdio: "inherit",
      timeout: 180_000,
    });
  }
  execFileSync(
    "go",
    ["build", "-o", fixtureExecutable, path.join(fixtureRoot, "main.go")],
    {
      cwd: repositoryRoot,
      stdio: "inherit",
      timeout: 120_000,
    },
  );
});

test.afterAll(() => {
  fs.rmSync(temporaryRoot, {
    force: true,
    maxRetries: 5,
    recursive: true,
    retryDelay: 200,
  });
});

async function runScenario(scenario: string): Promise<string> {
  const output = execFileSync(
    fixtureExecutable,
    [`-backend=${backendExecutable}`, `-scenario=${scenario}`],
    {
      cwd: temporaryRoot,
      encoding: "utf8",
      timeout: 90_000,
    },
  );

  expect(output).toContain(`authorization cache E2E ${scenario} passed`);
  return output;
}

test("rotated Kubernetes client certificates replace the cached transport", async () => {
  await runScenario("credential-rotation");
});

test("logical context and bearer identities remain isolated across config replacement", async () => {
  await runScenario("context-and-user-isolation");
});

test("concurrent capacity pressure evicts without process-wide contamination", async () => {
  await runScenario("capacity-pressure");
});

test("removed-context fence rejects a late client and serves a new cache hit", async () => {
  await runScenario("removal-fence");
});
