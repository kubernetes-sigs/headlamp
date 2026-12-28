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

import { expect, Page, test } from '@playwright/test';
import { ChildProcess, execFile, spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import {
  createServer as createHttpServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { configuredBackendExecutable } from './backendExecutable';

const execFileAsync = promisify(execFile);
const e2eRoot = resolve(__dirname, '..');
const repositoryRoot = resolve(e2eRoot, '..');
const artifactRoot = join(e2eRoot, 'test-results', 'helm-repository-auth-e2e');
const backendBinary = join(
  artifactRoot,
  process.platform === 'win32' ? 'headlamp-server.exe' : 'headlamp-server'
);

let backend: ChildProcess | undefined;
let backendURL = '';
let kubernetesServer: Server | undefined;
let aliceChartServer: Server | undefined;
let bobChartServer: Server | undefined;
let aliceChartURL = '';
let bobChartURL = '';
let backendLogs = '';

/**
 * Options for a browser-context fetch. Authorization is forwarded verbatim for
 * rejection tests; body is JSON text and may be omitted for bodyless requests.
 */
type BrowserFetchOptions = {
  method?: string;
  authorization?: string;
  body?: string;
};

/**
 * Captures the final response status and text from a browser-context request,
 * including non-2xx responses whose error details are assertion inputs.
 */
type BrowserFetchResult = {
  status: number;
  body: string;
};

test.describe('Helm repository authentication and isolation', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    await rm(artifactRoot, { recursive: true, force: true });
    await mkdir(artifactRoot, { recursive: true });

    const tlsFixtureRoot = join(repositoryRoot, 'backend', 'cmd', 'headlamp_testdata');
    const tlsCertificate = await readFile(join(tlsFixtureRoot, 'headlamp.crt'));
    const tlsKey = await readFile(join(tlsFixtureRoot, 'headlamp.key'));
    kubernetesServer = await listen(httpMockKubernetesAPI, {
      cert: tlsCertificate,
      key: tlsKey,
    });
    const kubernetesURL = serverURL(kubernetesServer, 'https');
    aliceChartServer = await listen(httpChartRepository('alice-chart'));
    bobChartServer = await listen(httpChartRepository('bob-chart'));
    aliceChartURL = serverURL(aliceChartServer);
    bobChartURL = serverURL(bobChartServer);

    const kubeconfigPath = join(artifactRoot, 'kubeconfig');
    await writeFile(
      kubeconfigPath,
      [
        'apiVersion: v1',
        'kind: Config',
        'clusters:',
        '  - name: oidc',
        '    cluster:',
        `      server: ${kubernetesURL}`,
        `      certificate-authority-data: ${tlsCertificate.toString('base64')}`,
        'contexts:',
        '  - name: oidc',
        '    context:',
        '      cluster: oidc',
        '      user: oidc',
        'users:',
        '  - name: oidc',
        '    user:',
        '      auth-provider:',
        '        name: oidc',
        '        config:',
        '          client-id: headlamp-e2e',
        '          idp-issuer-url: https://issuer.invalid',
        'current-context: oidc',
        '',
      ].join('\n')
    );

    const configuredBinary = configuredBackendExecutable();
    if (configuredBinary) {
      backendURL = await startBackend(configuredBinary, kubeconfigPath);
      return;
    }

    await buildBackendFromCheckout();
    backendURL = await startBackend(backendBinary, kubeconfigPath);
  });

  test.afterAll(async () => {
    await stopBackend();
    await Promise.all([
      closeServer(kubernetesServer),
      closeServer(aliceChartServer),
      closeServer(bobChartServer),
    ]);
    await rm(artifactRoot, { recursive: true, force: true });
  });

  test('accepts a valid token and completes repository, chart, and UI-facing API flows', async ({
    page,
  }) => {
    await openBackendOrigin(page);
    const repositoryName = 'accepted-e2e';
    const signedIn = await browserFetch(page, '/clusters/oidc/set-token', {
      method: 'POST',
      body: JSON.stringify({ token: 'alice-token' }),
    });
    expect(signedIn.status).toBe(200);

    const initial = await browserFetch(page, '/clusters/oidc/helm/repositories', {});
    expect(initial.status, initial.body).toBe(200);
    expect(JSON.parse(initial.body)).toMatchObject({ repositories: [] });

    const added = await browserFetch(page, '/clusters/oidc/helm/repositories', {
      method: 'POST',
      body: JSON.stringify({ name: repositoryName, url: aliceChartURL }),
    });
    expect(added.status, added.body).toBe(200);
    expect(added.body).toContain('success');

    const repositories = await browserFetch(page, '/clusters/oidc/helm/repositories', {});
    expect(repositories.status).toBe(200);
    expect(JSON.parse(repositories.body).repositories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: repositoryName, url: aliceChartURL }),
      ])
    );

    const charts = await browserFetch(page, '/clusters/oidc/helm/charts', {});
    expect(charts.status, charts.body).toBe(200);
    expect(JSON.parse(charts.body).charts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: `${repositoryName}/alice-chart`,
          repository: repositoryName,
        }),
      ])
    );
  });

  test('rejects missing, malformed, and invalid credentials without leaking secrets', async ({
    page,
  }) => {
    await openBackendOrigin(page);
    const secretTokens = ['raw-token-must-not-leak', 'invalid-token-must-not-leak'];
    const rejected = [
      'Basic raw-token-must-not-leak',
      'raw-token-must-not-leak',
      'Bearer raw-token-must-not-leak extra',
      'Bearer invalid-token-must-not-leak',
    ];
    const routes = [
      { method: 'GET', path: '/clusters/oidc/helm/repositories' },
      { method: 'POST', path: '/clusters/oidc/helm/repositories', body: '{}' },
      {
        method: 'PUT',
        path: '/clusters/oidc/helm/repositories/update',
        body: '{}',
      },
      {
        method: 'DELETE',
        path: '/clusters/oidc/helm/repositories/remove?name=missing',
      },
      { method: 'GET', path: '/clusters/oidc/helm/charts' },
      { method: 'GET', path: '/clusters/oidc/helm/releases/list' },
      {
        method: 'GET',
        path: '/clusters/oidc/helm/releases?name=missing&namespace=default',
      },
      {
        method: 'GET',
        path: '/clusters/oidc/helm/release/history?name=missing&namespace=default',
      },
      { method: 'POST', path: '/clusters/oidc/helm/release/install', body: '{}' },
      { method: 'PUT', path: '/clusters/oidc/helm/releases/upgrade', body: '{}' },
      {
        method: 'DELETE',
        path: '/clusters/oidc/helm/releases/uninstall?name=missing&namespace=default',
      },
      { method: 'PUT', path: '/clusters/oidc/helm/releases/rollback', body: '{}' },
      {
        method: 'GET',
        path: '/clusters/oidc/helm/action/status?action=install&name=missing&namespace=default',
      },
    ];

    for (const route of routes) {
      const missing = await browserFetch(page, route.path, {
        method: route.method,
        body: route.body,
      });
      expect(
        missing.status,
        `${route.method} ${route.path} with missing authorization: ${missing.body}`
      ).toBe(401);
    }

    // Without a session, as in #8150, a forged Bearer must not authenticate.
    for (const route of routes) {
      for (const authorization of rejected) {
        const response = await browserFetch(page, route.path, {
          method: route.method,
          authorization,
          body: route.body,
        });
        expect(
          response.status,
          `${route.method} ${route.path} with ${authorization} and no session: ${response.body}`
        ).toBe(401);
        for (const secret of secretTokens) {
          expect(response.body).not.toContain(secret);
        }
      }
    }

    const signedIn = await browserFetch(page, '/clusters/oidc/set-token', {
      method: 'POST',
      body: JSON.stringify({ token: 'alice-token' }),
    });
    expect(signedIn.status).toBe(200);

    for (const route of routes) {
      for (const authorization of rejected) {
        const response = await browserFetch(page, route.path, {
          method: route.method,
          authorization,
          body: route.body,
        });
        expect(
          response.status,
          `${route.method} ${route.path} with ${authorization}: ${response.body}`
        ).toBe(401);
        for (const secret of secretTokens) {
          expect(response.body).not.toContain(secret);
        }
      }
    }
  });

  test('isolates another browser session from seeing or mutating repository state', async ({
    browser,
  }) => {
    const aliceContext = await browser.newContext();
    const bobContext = await browser.newContext();
    const alicePage = await aliceContext.newPage();
    const bobPage = await bobContext.newPage();
    await openBackendOrigin(alicePage);
    await openBackendOrigin(bobPage);

    const repositoryName = 'isolated-e2e';
    const signIns = await Promise.all([
      browserFetch(alicePage, '/clusters/oidc/set-token', {
        method: 'POST',
        body: JSON.stringify({ token: 'alice-token' }),
      }),
      browserFetch(bobPage, '/clusters/oidc/set-token', {
        method: 'POST',
        body: JSON.stringify({ token: 'bob-token' }),
      }),
    ]);
    expect(signIns.map(response => response.status)).toEqual([200, 200]);

    try {
      const aliceAdd = await browserFetch(alicePage, '/clusters/oidc/helm/repositories', {
        method: 'POST',
        body: JSON.stringify({ name: repositoryName, url: aliceChartURL }),
      });
      expect(aliceAdd.status, aliceAdd.body).toBe(200);

      const bobBefore = await browserFetch(bobPage, '/clusters/oidc/helm/repositories', {});
      expect(bobBefore.status).toBe(200);
      expect(JSON.parse(bobBefore.body).repositories).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: repositoryName })])
      );

      const bobRemove = await browserFetch(
        bobPage,
        `/clusters/oidc/helm/repositories/remove?name=${repositoryName}`,
        { method: 'DELETE' }
      );
      expect(bobRemove.status).toBe(404);

      const bobUpdate = await browserFetch(bobPage, '/clusters/oidc/helm/repositories/update', {
        method: 'PUT',
        body: JSON.stringify({ name: repositoryName, url: bobChartURL }),
      });
      expect(bobUpdate.status).toBe(404);

      const bobInstall = await browserFetch(bobPage, '/clusters/oidc/helm/release/install', {
        method: 'POST',
        body: JSON.stringify({
          name: 'bob-cannot-use-alice-chart',
          namespace: 'default',
          description: 'isolation regression',
          chart: `${repositoryName}/alice-chart`,
          version: '1.0.0',
          values: '',
        }),
      });
      expect(bobInstall.status, bobInstall.body).toBe(400);

      const bobUpgrade = await browserFetch(bobPage, '/clusters/oidc/helm/releases/upgrade', {
        method: 'PUT',
        body: JSON.stringify({
          name: 'bob-cannot-use-alice-chart',
          namespace: 'default',
          description: 'isolation regression',
          chart: `${repositoryName}/alice-chart`,
          version: '1.0.0',
          values: '',
        }),
      });
      expect(bobUpgrade.status, bobUpgrade.body).toBe(400);

      const aliceStillOwns = await browserFetch(alicePage, '/clusters/oidc/helm/repositories', {});
      expect(JSON.parse(aliceStillOwns.body).repositories).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: repositoryName, url: aliceChartURL }),
        ])
      );

      const bobAdd = await browserFetch(bobPage, '/clusters/oidc/helm/repositories', {
        method: 'POST',
        body: JSON.stringify({ name: repositoryName, url: bobChartURL }),
      });
      expect(bobAdd.status, bobAdd.body).toBe(200);

      const aliceCharts = await browserFetch(alicePage, '/clusters/oidc/helm/charts', {});
      const bobCharts = await browserFetch(bobPage, '/clusters/oidc/helm/charts', {});
      expect(JSON.parse(aliceCharts.body).charts).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: `${repositoryName}/alice-chart` })])
      );
      expect(JSON.parse(bobCharts.body).charts).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: `${repositoryName}/bob-chart` })])
      );
      expect(JSON.parse(aliceCharts.body).charts).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: `${repositoryName}/bob-chart` })])
      );

      const aliceUpdate = await browserFetch(alicePage, '/clusters/oidc/helm/repositories/update', {
        method: 'PUT',
        body: JSON.stringify({ name: repositoryName, url: aliceChartURL }),
      });
      expect(aliceUpdate.status, aliceUpdate.body).toBe(200);

      const aliceDelete = await browserFetch(
        alicePage,
        `/clusters/oidc/helm/repositories/remove?name=${repositoryName}`,
        { method: 'DELETE' }
      );
      expect(aliceDelete.status, aliceDelete.body).toBe(200);

      const bobStillOwns = await browserFetch(bobPage, '/clusters/oidc/helm/repositories', {});
      expect(JSON.parse(bobStillOwns.body).repositories).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: repositoryName, url: bobChartURL }),
        ])
      );
    } finally {
      await aliceContext.close();
      await bobContext.close();
    }
  });
});

/** Initializes same-origin browser cookies before issuing backend fetches. */
async function openBackendOrigin(page: Page): Promise<void> {
  const response = await page.goto(`${backendURL}/config`);
  expect(response?.status()).toBe(200);
}

/**
 * Fetches in the page so HttpOnly cookies are included. An explicit
 * authorization value is sent verbatim for rejection tests. The result always
 * contains the final status and response text, including for non-2xx responses.
 */
async function browserFetch(
  page: Page,
  path: string,
  options: BrowserFetchOptions
): Promise<BrowserFetchResult> {
  return page.evaluate(
    async ({ path, options }) => {
      const headers: Record<string, string> = {};
      if (options.authorization !== undefined) {
        headers.Authorization = options.authorization;
      }
      if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }

      const response = await fetch(path, {
        method: options.method ?? 'GET',
        headers,
        body: options.body,
      });

      return { status: response.status, body: await response.text() };
    },
    { path, options }
  );
}

/**
 * Implements the authoritative SelfSubjectReview boundary used by the
 * backend. Only exact Alice/Bob bearer values resolve to an identity.
 */
function httpMockKubernetesAPI(request: IncomingMessage, response: ServerResponse): void {
  if (
    request.method !== 'POST' ||
    request.url !== '/apis/authentication.k8s.io/v1/selfsubjectreviews'
  ) {
    response.writeHead(404);
    response.end();
    return;
  }

  const users = new Map([
    ['Bearer alice-token', 'alice'],
    ['Bearer bob-token', 'bob'],
  ]);
  const username = users.get(request.headers.authorization ?? '');
  if (!username) {
    response.writeHead(401, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ kind: 'Status', apiVersion: 'v1', code: 401 }));
    return;
  }

  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(
    JSON.stringify({
      kind: 'SelfSubjectReview',
      apiVersion: 'authentication.k8s.io/v1',
      status: { userInfo: { username } },
    })
  );
}

/**
 * Creates a loopback-only Helm index handler owned by one fixture server.
 * It never reads or downloads from an external repository.
 */
function httpChartRepository(
  chartName: string
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request: IncomingMessage, response: ServerResponse): void => {
    if (request.url !== '/index.yaml') {
      response.writeHead(404);
      response.end();
      return;
    }

    response.writeHead(200, { 'Content-Type': 'application/x-yaml' });
    response.end(
      [
        'apiVersion: v1',
        'generated: 2026-01-01T00:00:00Z',
        'entries:',
        `  ${chartName}:`,
        `    - name: ${chartName}`,
        '      version: 1.0.0',
        `      urls: [${chartName}-1.0.0.tgz]`,
        '',
      ].join('\n')
    );
  };
}

/**
 * Binds an HTTP or TLS fixture to loopback; the caller owns and closes it.
 *
 * @throws If the listener cannot bind.
 */
async function listen(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  tls?: { cert: Buffer; key: Buffer }
): Promise<Server> {
  const server = tls ? createHttpsServer(tls, handler) : createHttpServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  return server;
}

/**
 * Returns the loopback URL of a bound TCP server.
 *
 * @throws If the server is not listening on a TCP port.
 */
function serverURL(server: Server, scheme = 'http'): string {
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('test server did not bind to a TCP port');
  }

  return `${scheme}://127.0.0.1:${address.port}`;
}

/**
 * Temporarily binds a loopback port, then returns it for the backend.
 *
 * @throws If the probe cannot bind or expose a TCP port.
 */
async function reservePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  await new Promise<void>((resolve, reject) => {
    server.close(error => (error ? reject(error) : resolve()));
  });
  if (!address || typeof address === 'string') {
    throw new Error('could not reserve backend port');
  }

  return address.port;
}

/**
 * Builds the backend from this checkout so the suite cannot silently test a
 * published binary.
 *
 * @throws If the Go build exits nonzero.
 */
async function buildBackendFromCheckout(): Promise<void> {
  await execFileAsync('go', ['build', '-o', backendBinary, './cmd'], {
    cwd: join(repositoryRoot, 'backend'),
    env: process.env,
  });
}

/**
 * Starts the real backend with isolated Helm homes and returns its ready
 * loopback origin. The suite owns the child process and must stop it in teardown.
 *
 * @throws If the child exits or readiness times out.
 */
async function startBackend(executable: string, kubeconfigPath: string): Promise<string> {
  const port = await reservePort();
  const helmHome = join(artifactRoot, 'helm');
  const env = {
    ...process.env,
    HEADLAMP_BACKEND_TOKEN: '',
    HELM_CONFIG_HOME: join(helmHome, 'config'),
    HELM_CACHE_HOME: join(helmHome, 'cache'),
    HELM_DATA_HOME: join(helmHome, 'data'),
    HELM_REPOSITORY_CONFIG: join(helmHome, 'config', 'repositories.yaml'),
    HELM_REPOSITORY_CACHE: join(helmHome, 'cache'),
    HEADLAMP_HELM_REPOSITORY_TEMPLATE_CONFIG: '',
    HEADLAMP_HELM_REPOSITORY_TEMPLATE_CACHE: '',
  };
  backend = spawn(
    executable,
    [
      `-kubeconfig=${kubeconfigPath}`,
      `-kubeconfig-dir=${join(artifactRoot, 'kubeconfigs')}`,
      '-enable-helm',
      '-listen-addr=127.0.0.1',
      `-port=${port}`,
    ],
    {
      cwd: repositoryRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  backend.stdout?.on('data', chunk => {
    backendLogs += chunk.toString();
  });
  backend.stderr?.on('data', chunk => {
    backendLogs += chunk.toString();
  });

  const baseURL = `http://127.0.0.1:${port}`;
  await waitForBackend(baseURL);

  return baseURL;
}

/**
 * Polls `/config` while allowing transient listener failures until 30 seconds.
 *
 * @throws If the child exits or readiness times out, including captured logs.
 */
async function waitForBackend(baseURL: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (backend?.exitCode !== null) {
      throw new Error(`Headlamp backend exited before becoming ready\n${backendLogs}`);
    }

    try {
      const response = await fetch(`${baseURL}/config`);
      if (response.ok) {
        return;
      }
    } catch {
      // The listener is not ready yet.
    }

    await new Promise(resolve => setTimeout(resolve, 100));
  }

  throw new Error(`Headlamp backend did not become ready\n${backendLogs}`);
}

/**
 * Stops and reaps the suite-owned backend, escalating from SIGTERM to SIGKILL
 * after a bounded delay. Already-exited children are a no-op.
 */
async function stopBackend(): Promise<void> {
  if (!backend || backend.exitCode !== null) {
    return;
  }

  backend.kill('SIGTERM');
  await Promise.race([
    new Promise<void>(resolve => backend?.once('exit', () => resolve())),
    new Promise<void>(resolve =>
      setTimeout(() => {
        if (backend && backend.exitCode === null) {
          backend.kill('SIGKILL');
        }
        resolve();
      }, 3_000)
    ),
  ]);
}

/**
 * Closes an owned fixture server. `undefined` supports partially completed
 * setup/teardown; close errors are propagated to the test.
 */
async function closeServer(server: Server | undefined): Promise<void> {
  if (!server) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    server.close(error => (error ? reject(error) : resolve()));
  });
}
