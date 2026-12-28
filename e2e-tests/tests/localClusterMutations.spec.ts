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
import { ChildProcess, execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'yaml';

const execFileAsync = promisify(execFile);
const backendToken = 'local-mutation-e2e-token';

/**
 * Builds a kubeconfig whose contexts all use one cluster and user.
 *
 * @param contexts - Context names; the first becomes the current context.
 * @returns The kubeconfig as JSON.
 */
function kubeconfig(contexts: string[]): string {
  return JSON.stringify({
    apiVersion: 'v1',
    kind: 'Config',
    clusters: [{ name: 'cluster', cluster: { server: 'https://127.0.0.1:6443' } }],
    contexts: contexts.map(name => ({ name, context: { cluster: 'cluster', user: 'user' } })),
    users: [{ name: 'user', user: { token: 'cluster-token' } }],
    'current-context': contexts[0],
  });
}

/**
 * Finds a free loopback TCP port.
 *
 * @returns The port number.
 */
async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Could not allocate a local backend port');
  }
  await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  return address.port;
}

/**
 * Waits up to 30 seconds for the backend to serve /config.
 *
 * @param baseURL - The backend's base URL.
 */
async function waitForBackend(baseURL: string): Promise<void> {
  await expect
    .poll(
      async () => {
        try {
          return (
            await fetch(`${baseURL}/config`, {
              headers: { 'X-HEADLAMP_BACKEND-TOKEN': backendToken },
            })
          ).status;
        } catch {
          return 0;
        }
      },
      { timeout: 30_000 }
    )
    .toBe(200);
}

/**
 * Stops a backend process, waiting up to 5 seconds for it to exit.
 *
 * @param process - The backend process.
 */
async function stopBackend(process: ChildProcess): Promise<void> {
  if (process.exitCode !== null) {
    return;
  }
  process.kill('SIGTERM');
  await new Promise<void>(resolveExit => {
    process.once('exit', () => resolveExit());
    setTimeout(resolveExit, 5_000).unref();
  });
}

/**
 * Starts a desktop backend with dynamic clusters enabled on a free port.
 *
 * @param binary - Path of the built backend executable.
 * @param selected - Path of the kubeconfig file the backend loads.
 * @param dynamic - Directory where the backend persists uploaded clusters.
 * @param allowChanges - Whether to allow kubeconfig changes.
 * @returns The process and its base URL, once it serves requests.
 */
async function startBackend(
  binary: string,
  selected: string,
  dynamic: string,
  allowChanges: boolean
): Promise<{ process: ChildProcess; baseURL: string }> {
  const port = await availablePort();
  const backendProcess = spawn(
    binary,
    [
      `-listen-addr=127.0.0.1`,
      `-port=${port}`,
      `-kubeconfig=${selected}`,
      `-kubeconfig-dir=${dynamic}`,
      '-enable-dynamic-clusters',
    ],
    {
      env: {
        ...process.env,
        HEADLAMP_BACKEND_TOKEN: backendToken,
        ...(allowChanges ? { HEADLAMP_CONFIG_ALLOW_KUBECONFIG_CHANGES: 'true' } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const baseURL = `http://127.0.0.1:${port}`;
  let startupError = '';
  backendProcess.stderr?.on('data', chunk => {
    startupError += chunk.toString();
  });
  try {
    await waitForBackend(baseURL);
  } catch (error) {
    await stopBackend(backendProcess);
    throw new Error(`Backend did not start: ${startupError}`, { cause: error });
  }
  return { process: backendProcess, baseURL };
}

test('local mutations use the registered kubeconfig origin', async () => {
  test.setTimeout(120_000);
  const tempDirectory = await mkdtemp(join(tmpdir(), 'headlamp-local-mutations-'));
  const backendDirectory = resolve(process.cwd(), '..', 'backend');
  const binary = join(
    tempDirectory,
    process.platform === 'win32' ? 'headlamp-server.exe' : 'headlamp-server'
  );
  const selected = join(tempDirectory, 'selected.yaml');
  const dynamicDirectory = join(tempDirectory, 'dynamic');
  const dynamic = join(dynamicDirectory, 'config');
  await mkdir(dynamicDirectory, { recursive: true });
  await writeFile(selected, kubeconfig(['selected', 'victim']));
  await writeFile(dynamic, kubeconfig(['attacker']));
  const attackerBefore = await readFile(dynamic, 'utf8');
  const running: ChildProcess[] = [];

  try {
    await execFileAsync('go', ['build', '-o', binary, './cmd'], { cwd: backendDirectory });

    const denied = await startBackend(binary, selected, dynamicDirectory, false);
    running.push(denied.process);
    const deniedConfig = await fetch(`${denied.baseURL}/config`, {
      headers: { 'X-HEADLAMP_BACKEND-TOKEN': backendToken },
    }).then(response => response.json());
    expect(deniedConfig.allowKubeconfigChanges).toBe(false);
    const deniedRename = await fetch(`${denied.baseURL}/cluster/selected`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-HEADLAMP_BACKEND-TOKEN': backendToken,
      },
      body: JSON.stringify({ source: 'dynamic_cluster', newClusterName: 'renamed' }),
    });
    expect(deniedRename.status).toBe(403);
    await stopBackend(denied.process);

    const allowed = await startBackend(binary, selected, dynamicDirectory, true);
    running.push(allowed.process);
    const allowedConfig = await fetch(`${allowed.baseURL}/config`, {
      headers: { 'X-HEADLAMP_BACKEND-TOKEN': backendToken },
    }).then(response => response.json());
    expect(allowedConfig.allowKubeconfigChanges).toBe(true);

    const overwrite = await fetch(`${allowed.baseURL}/cluster`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-HEADLAMP_BACKEND-TOKEN': backendToken,
      },
      body: JSON.stringify({ name: 'victim', server: 'https://attacker.example:6443' }),
    });
    expect(overwrite.status).toBe(409);
    const afterOverwrite = await fetch(`${allowed.baseURL}/config`, {
      headers: { 'X-HEADLAMP_BACKEND-TOKEN': backendToken },
    }).then(response => response.json());
    expect(
      afterOverwrite.clusters.find((cluster: { name: string }) => cluster.name === 'victim')?.server
    ).toBe('https://127.0.0.1:6443');

    const collision = await fetch(`${allowed.baseURL}/cluster/selected`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-HEADLAMP_BACKEND-TOKEN': backendToken,
      },
      body: JSON.stringify({ source: 'dynamic_cluster', newClusterName: 'victim' }),
    });
    expect(collision.status).toBe(400);

    const rename = await fetch(`${allowed.baseURL}/cluster/selected`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-HEADLAMP_BACKEND-TOKEN': backendToken,
      },
      body: JSON.stringify({ source: 'dynamic_cluster', newClusterName: 'renamed' }),
    });
    expect(rename.status).toBe(201);
    expect(await readFile(dynamic, 'utf8')).toBe(attackerBefore);

    const tags = await fetch(`${allowed.baseURL}/cluster/renamed/tags`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-HEADLAMP_BACKEND-TOKEN': backendToken,
      },
      body: JSON.stringify({ tags: { environment: 'e2e' } }),
    });
    expect(tags.status).toBe(200);

    const deletion = await fetch(`${allowed.baseURL}/cluster/renamed?removeKubeConfig=true`, {
      method: 'DELETE',
      headers: { 'X-HEADLAMP_BACKEND-TOKEN': backendToken },
    });
    expect(deletion.status).toBe(200);
    const selectedAfter = parse(await readFile(selected, 'utf8'));
    expect(selectedAfter.contexts.map((context: { name: string }) => context.name)).not.toContain(
      'selected'
    );
    expect(await readFile(dynamic, 'utf8')).toBe(attackerBefore);
  } finally {
    await Promise.all(running.map(stopBackend));
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
