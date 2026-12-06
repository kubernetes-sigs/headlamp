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

import { expect, test } from '@playwright/test';
import { execFile } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { HeadlampPage } from './headlampPage';

const execFileAsync = promisify(execFile);

type DrainRequest = {
  method: string;
  path: string;
  cookieNames: string[];
};

const cluster = process.env.HEADLAMP_TEST_CLUSTER || 'test';
const rbacCluster = process.env.HEADLAMP_DRAIN_TEST_CLUSTER || 'test2';
const kubeContext = `kind-${rbacCluster}`;

function clusterBasePath(clusterName = cluster) {
  const testURL = new URL(process.env.HEADLAMP_TEST_URL || 'http://localhost:3000');
  const basePath = testURL.pathname.replace(/\/+$/, '');

  return `${basePath}/clusters/${clusterName}`;
}

async function dismissAssistantPrompt(page: import('@playwright/test').Page) {
  const assistantDialog = page.getByRole('dialog').filter({
    has: page.getByRole('heading', { name: 'Configure AI Assistant' }),
  });

  if (await assistantDialog.isVisible()) {
    await assistantDialog.getByRole('button', { name: 'Dismiss configuration prompt' }).click();
    await expect(assistantDialog).toBeHidden();
  }
}

async function submitDrain(
  page: import('@playwright/test').Page,
  nodeName: string,
  clusterName = cluster
) {
  return page.evaluate(
    async ({ endpoint, clusterName, node }) => {
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cluster: clusterName, nodeName: node }),
      });

      return {
        status: response.status,
        body: await response.text(),
      };
    },
    {
      endpoint: `${clusterBasePath(clusterName)}/drain-node`,
      clusterName,
      node: nodeName,
    }
  );
}

async function getDrainStatus(
  page: import('@playwright/test').Page,
  nodeName: string,
  clusterName = cluster
) {
  return page.evaluate(
    async ({ endpoint }) => {
      const response = await fetch(endpoint, { credentials: 'same-origin' });
      if (!response.ok) {
        return `http:${response.status}`;
      }

      const result = (await response.json()) as { id?: string };
      return result.id ?? '';
    },
    { endpoint: `${clusterBasePath(clusterName)}/drain-node-status?nodeName=${nodeName}` }
  );
}

async function waitForDrainError(
  page: import('@playwright/test').Page,
  nodeName: string,
  clusterName = cluster
) {
  await expect
    .poll(() => getDrainStatus(page, nodeName, clusterName), {
      timeout: 20_000,
      intervals: [250, 500, 1000],
    })
    .toMatch(/^error:/);
}

test('node drain uses cluster-scoped routes with the cluster auth cookie', async ({ page }) => {
  const token = process.env.HEADLAMP_TEST_TOKEN;
  if (!token) {
    throw new Error('HEADLAMP_TEST_TOKEN is required for the node drain e2e test');
  }
  const testURL = new URL(process.env.HEADLAMP_TEST_URL || 'http://localhost:3000');
  const basePath =
    testURL.pathname === '/' ? '' : `/${testURL.pathname.split('/').filter(Boolean).join('/')}`;
  const clusterPath = `${basePath}/clusters/${cluster}`;
  await page.context().addCookies([
    {
      name: `headlamp-auth-${cluster}.0`,
      value: token,
      domain: testURL.hostname,
      path: clusterPath,
      httpOnly: true,
      secure: testURL.protocol === 'https:',
      sameSite: 'Strict',
    },
  ]);

  const headlampPage = new HeadlampPage(page);
  await headlampPage.navigateTopage(`/c/${cluster}/nodes`);
  await expect(page).toHaveTitle(/Nodes/);

  const nodesTable = page.getByRole('table');
  await expect(nodesTable).toBeVisible();
  const nodeRows = nodesTable.locator('tbody > tr');
  expect(await nodeRows.count(), 'expected at least one node in the test cluster').toBeGreaterThan(
    0
  );
  const nodeLink = nodeRows.first().getByRole('link').first();
  await expect(nodeLink).toBeVisible();
  const nodeName = (await nodeLink.textContent())?.trim();
  expect(nodeName).toBeTruthy();

  const authCookie = (await page.context().cookies()).find(
    cookie => cookie.name === `headlamp-auth-${cluster}.0`
  );
  expect(authCookie, 'expected cluster authentication to set its scoped cookie').toMatchObject({
    httpOnly: true,
    path: clusterPath,
    sameSite: 'Strict',
  });

  const drainRequests: DrainRequest[] = [];
  // Match both forms so the assertions below expose a regression to the old unscoped URLs.
  await page.route('**/*drain-node*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    drainRequests.push({
      method: request.method(),
      path: `${url.pathname}${url.search}`,
      cookieNames: (request.headers().cookie ?? '')
        .split(';')
        .map(cookie => cookie.trim().split('=', 1)[0])
        .filter(Boolean),
    });

    if (url.pathname.endsWith('/drain-node-status')) {
      await route.fulfill({ json: { id: 'success', cluster } });
      return;
    }

    await route.fulfill({ json: { message: 'Drain node request submitted successfully' } });
  });

  await nodeLink.click();
  await dismissAssistantPrompt(page);

  const drainButton = page.getByRole('button', { name: 'Drain' });
  await expect(drainButton).toBeVisible();
  await drainButton.click();
  await expect(page.getByRole('dialog', { name: 'Drain Node' })).toBeVisible();
  await page.getByTestId('confirm-button').click();

  await expect.poll(() => drainRequests.length, { timeout: 10_000 }).toBe(2);
  expect(drainRequests).toEqual([
    {
      method: 'POST',
      path: `${clusterPath}/drain-node`,
      cookieNames: expect.arrayContaining([authCookie!.name]),
    },
    {
      method: 'GET',
      path: `${clusterPath}/drain-node-status?nodeName=${nodeName}`,
      cookieNames: expect.arrayContaining([authCookie!.name]),
    },
  ]);
});

test.describe.serial('node drain RBAC authorization', () => {
  const suffix = `${process.pid}-${Date.now().toString(36)}`.toLowerCase();
  const names = {
    updateServiceAccount: `drain-update-${suffix}`,
    deleteServiceAccount: `drain-delete-${suffix}`,
    updateRole: `drain-node-update-${suffix}`,
    deleteRole: `drain-node-delete-${suffix}`,
    podsReadRole: `drain-pods-read-${suffix}`,
    podsEvictRole: `drain-pods-evict-${suffix}`,
    workloadOwner: `drain-rbac-workload-${suffix}`,
    workloadPod: '',
    unsafePod: `drain-rbac-emptydir-${suffix}`,
  };
  const kubeconfig = `.node-drain-rbac-${suffix}.kubeconfig`;
  const deniedNodeName = `drain-rbac-denied-${suffix}`;
  const deniedNodeManifest = `.node-drain-rbac-${suffix}.json`;
  let nodeName = '';
  let updateToken = '';
  let deleteToken = '';

  async function kubectl(...args: string[]) {
    const { stdout } = await execFileAsync('kubectl', [
      '--kubeconfig',
      kubeconfig,
      `--context=${kubeContext}`,
      ...args,
    ]);

    return stdout.trim();
  }

  async function bindRole(serviceAccount: string, bindingName: string, roleName: string) {
    await kubectl(
      'create',
      'clusterrolebinding',
      bindingName,
      `--clusterrole=${roleName}`,
      `--serviceaccount=kube-system:${serviceAccount}`
    );
  }

  async function nodeIsUnschedulable(target = nodeName) {
    const result = await kubectl('get', 'node', target, '-o', 'jsonpath={.spec.unschedulable}');

    return result === 'true';
  }

  test.beforeAll(async () => {
    test.setTimeout(120_000);

    const { stdout: kindConfig } = await execFileAsync('kind', [
      'get',
      'kubeconfig',
      '--name',
      rbacCluster,
    ]);
    await writeFile(kubeconfig, kindConfig, { mode: 0o600 });

    nodeName = await kubectl('get', 'nodes', '-o', 'jsonpath={.items[0].metadata.name}');
    expect(nodeName).not.toBe('');

    await kubectl(
      'create',
      'serviceaccount',
      names.updateServiceAccount,
      '--namespace=kube-system'
    );
    await kubectl(
      'create',
      'serviceaccount',
      names.deleteServiceAccount,
      '--namespace=kube-system'
    );
    await kubectl(
      'create',
      'clusterrole',
      names.updateRole,
      '--verb=get,list,watch,update',
      '--resource=nodes'
    );
    await kubectl(
      'create',
      'clusterrole',
      names.deleteRole,
      '--verb=get,list,watch,delete',
      '--resource=nodes'
    );
    await kubectl(
      'create',
      'clusterrole',
      names.podsReadRole,
      '--verb=get,list,watch',
      '--resource=pods'
    );
    await kubectl(
      'create',
      'clusterrole',
      names.podsEvictRole,
      '--verb=create',
      '--resource=pods/eviction'
    );

    await bindRole(
      names.updateServiceAccount,
      `${names.updateServiceAccount}-${names.updateRole}`,
      names.updateRole
    );
    await bindRole(
      names.updateServiceAccount,
      `${names.updateServiceAccount}-${names.podsReadRole}`,
      names.podsReadRole
    );
    await bindRole(
      names.updateServiceAccount,
      `${names.updateServiceAccount}-${names.podsEvictRole}`,
      names.podsEvictRole
    );
    await bindRole(
      names.deleteServiceAccount,
      `${names.deleteServiceAccount}-${names.deleteRole}`,
      names.deleteRole
    );
    await bindRole(
      names.deleteServiceAccount,
      `${names.deleteServiceAccount}-${names.podsReadRole}`,
      names.podsReadRole
    );
    await bindRole(
      names.deleteServiceAccount,
      `${names.deleteServiceAccount}-${names.podsEvictRole}`,
      names.podsEvictRole
    );

    updateToken = await kubectl(
      'create',
      'token',
      names.updateServiceAccount,
      '--namespace=kube-system',
      '--duration=1h'
    );
    deleteToken = await kubectl(
      'create',
      'token',
      names.deleteServiceAccount,
      '--namespace=kube-system',
      '--duration=1h'
    );

    await kubectl(
      'create',
      'deployment',
      names.workloadOwner,
      '--namespace=default',
      '--image=registry.k8s.io/pause:3.9',
      '--replicas=1'
    );
    await kubectl(
      'patch',
      'deployment',
      names.workloadOwner,
      '--namespace=default',
      '--type=merge',
      `--patch=${JSON.stringify({ spec: { template: { spec: { nodeName } } } })}`
    );
    await kubectl(
      'rollout',
      'status',
      `deployment/${names.workloadOwner}`,
      '--namespace=default',
      '--timeout=60s'
    );
    names.workloadPod = await kubectl(
      'get',
      'pods',
      '--namespace=default',
      `--selector=app=${names.workloadOwner}`,
      `--field-selector=spec.nodeName=${nodeName}`,
      '-o',
      'jsonpath={.items[0].metadata.name}'
    );
    await kubectl('get', 'pod', names.workloadPod, '--namespace=default', '--output=name');
  });

  test.afterAll(async () => {
    await Promise.all([
      kubectl('delete', 'node', deniedNodeName, '--ignore-not-found=true', '--wait=false').catch(
        () => undefined
      ),
      kubectl(
        'delete',
        'deployment',
        names.workloadOwner,
        '--namespace=default',
        '--ignore-not-found=true',
        '--wait=false'
      ).catch(() => undefined),
      kubectl(
        'delete',
        'pod',
        names.unsafePod,
        '--namespace=default',
        '--ignore-not-found=true',
        '--wait=false'
      ).catch(() => undefined),
      kubectl(
        'delete',
        'serviceaccount',
        names.updateServiceAccount,
        names.deleteServiceAccount,
        '--namespace=kube-system',
        '--ignore-not-found=true',
        '--wait=false'
      ).catch(() => undefined),
      kubectl(
        'delete',
        'clusterrolebinding',
        `${names.updateServiceAccount}-${names.updateRole}`,
        `${names.updateServiceAccount}-${names.podsReadRole}`,
        `${names.updateServiceAccount}-${names.podsEvictRole}`,
        `${names.deleteServiceAccount}-${names.deleteRole}`,
        `${names.deleteServiceAccount}-${names.podsReadRole}`,
        `${names.deleteServiceAccount}-${names.podsEvictRole}`,
        '--ignore-not-found=true',
        '--wait=false'
      ).catch(() => undefined),
      kubectl(
        'delete',
        'clusterrole',
        names.updateRole,
        names.deleteRole,
        names.podsReadRole,
        names.podsEvictRole,
        '--ignore-not-found=true',
        '--wait=false'
      ).catch(() => undefined),
    ]);

    await Promise.all([
      rm(kubeconfig, { force: true }).catch(() => undefined),
      rm(deniedNodeManifest, { force: true }).catch(() => undefined),
    ]);
  });

  test('allows update plus pods/eviction and reaches the Drain confirmation flow', async ({
    page,
  }) => {
    const headlampPage = new HeadlampPage(page);
    await headlampPage.navigateToCluster(rbacCluster, updateToken);
    await headlampPage.navigateTopage(`/c/${rbacCluster}/nodes/${nodeName}`);
    await dismissAssistantPrompt(page);

    const drainButton = page.getByRole('button', { name: 'Drain', exact: true });
    await expect(drainButton).toBeVisible();
    await expect(drainButton).toBeEnabled();
    await drainButton.click();

    const dialog = page.getByRole('dialog', { name: 'Drain Node' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('confirm-button')).toBeEnabled();
    await dialog.getByTestId('cancel-button').click();
    expect(await nodeIsUnschedulable()).toBe(false);
  });

  test('hides Drain for delete-without-update and rejects the direct drain request', async ({
    page,
  }) => {
    const headlampPage = new HeadlampPage(page);
    await headlampPage.navigateToCluster(rbacCluster, deleteToken);
    await headlampPage.navigateTopage(`/c/${rbacCluster}/nodes/${nodeName}`);
    await dismissAssistantPrompt(page);

    await expect(page.getByRole('button', { name: 'Drain', exact: true })).toHaveCount(0);

    // Use an API-only node so unrelated workloads on the kind node cannot fail
    // drain safety checks before the backend reaches the node update.
    await writeFile(
      deniedNodeManifest,
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Node',
        metadata: { name: deniedNodeName },
        spec: { taints: [{ key: 'headlamp-e2e/drain-rbac', effect: 'NoSchedule' }] },
      })
    );
    await kubectl('create', '-f', deniedNodeManifest);

    expect(await nodeIsUnschedulable(deniedNodeName)).toBe(false);
    const request = await submitDrain(page, deniedNodeName, rbacCluster);
    expect(request.status).toBe(200);
    expect(request.body).toContain('Drain node request submitted successfully');
    await waitForDrainError(page, deniedNodeName, rbacCluster);
    expect(await getDrainStatus(page, deniedNodeName, rbacCluster)).toMatch(
      /forbidden:.*cannot update resource "nodes"/i
    );
    expect(await nodeIsUnschedulable(deniedNodeName)).toBe(false);
  });

  test('preserves backend unmanaged pod safety before cordoning', async ({ page }) => {
    await kubectl('uncordon', nodeName);
    await kubectl(
      'run',
      names.unsafePod,
      '--namespace=default',
      '--image=registry.k8s.io/pause:3.9',
      '--restart=Never',
      `--overrides=${JSON.stringify({
        spec: {
          nodeName,
          containers: [
            {
              name: 'unsafe',
              image: 'registry.k8s.io/pause:3.9',
              volumeMounts: [{ name: 'scratch', mountPath: '/scratch' }],
            },
          ],
          volumes: [{ name: 'scratch', emptyDir: {} }],
        },
      })}`
    );

    const headlampPage = new HeadlampPage(page);
    await headlampPage.navigateToCluster(rbacCluster, updateToken);
    await headlampPage.navigateTopage(`/c/${rbacCluster}/nodes/${nodeName}`);
    await dismissAssistantPrompt(page);

    const drainResponse = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        response.url().endsWith(`${clusterBasePath(rbacCluster)}/drain-node`)
    );
    await page.getByRole('button', { name: 'Drain', exact: true }).click();
    await page.getByRole('dialog', { name: 'Drain Node' }).getByTestId('confirm-button').click();
    expect((await drainResponse).ok()).toBe(true);
    await waitForDrainError(page, nodeName, rbacCluster);
    expect(await getDrainStatus(page, nodeName, rbacCluster)).toMatch(
      /uses emptyDir volume|local storage/i
    );

    expect(await nodeIsUnschedulable()).toBe(false);
    await kubectl('delete', 'pod', names.unsafePod, '--namespace=default', '--wait=false');
  });
});
