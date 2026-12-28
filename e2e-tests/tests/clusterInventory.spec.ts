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

import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';

const backendToken = process.env.HEADLAMP_TEST_BACKEND_TOKEN || 'headlamp';
const shouldRun = process.env.HEADLAMP_CLUSTER_INVENTORY_E2E === 'true';
const requestOptions = { headers: { 'X-HEADLAMP_BACKEND-TOKEN': backendToken } };

const discoverySources = [
  {
    source: 'cluster_inventory',
    apiVersion: 'multicluster.x-k8s.io/v1alpha1',
    plural: 'clusterprofiles',
    name: 'inventory-test2',
    entryKey: 'headlamp-e2e',
  },
  {
    source: 'cluster_api',
    apiVersion: 'cluster.x-k8s.io/v1beta2',
    plural: 'clusters',
    name: 'capi-test2',
    entryKey: 'default',
  },
];

for (const { source, apiVersion, plural, name, entryKey } of discoverySources) {
  test.describe(`Discovery ${source}`, () => {
    test.skip(!shouldRun, 'Set HEADLAMP_CLUSTER_INVENTORY_E2E=true to run Cluster Inventory E2E');

    async function inventoryCluster(request: import('@playwright/test').APIRequestContext) {
      const response = await request.get('/config', requestOptions);
      expect(response.status()).toBe(200);
      const config = await response.json();
      const clusters = config.clusters.filter(
        (cluster: any) => cluster.meta_data?.source === source
      );
      expect(clusters).toHaveLength(1);
      expect(clusters[0].auth_type).toBe('oidc');
      expect(config.clusterSources).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: source, configured: true })])
      );
      expect(clusters[0].meta_data.presentation).toMatchObject({
        displayName: name,
        fields: { namespace: 'kube-system', root: 'in-cluster' },
      });
      const origin =
        source === 'cluster_inventory'
          ? clusters[0].meta_data.clusterInventory.profile
          : clusters[0].meta_data.clusterAPI.cluster;
      expect(origin).toMatchObject({
        namespace: 'kube-system',
        name,
      });
      return encodeURIComponent(clusters[0].name);
    }

    async function signIn(
      page: import('@playwright/test').Page,
      cluster: string,
      email: string,
      landingPath: '/config' | '/'
    ) {
      await page.goto(`/oidc?cluster=${cluster}`);
      await page.locator('input[name="login"]').fill(email);
      await page.locator('input[name="password"]').fill('headlamp-e2e-password');
      await page.getByRole('button', { name: /login/i }).click();
      await page.waitForURL(url => url.pathname === '/auth' || url.pathname.startsWith('/c/'));
      await page.goto(landingPath);
    }

    test('discovers OIDC clusters and rejects requests without a user credential', async ({
      request,
    }) => {
      const cluster = await inventoryCluster(request);
      const response = await request.get(
        `/clusters/${cluster}/api/v1/namespaces/inventory-demo/pods`,
        requestOptions
      );
      expect(response.status()).toBe(401);
    });

    test('uses the signed-in users RBAC for HTTP and WebSocket access', async ({ page }) => {
      const cluster = await inventoryCluster(page.request);
      // Use a same-origin API document for the raw WebSocket, without loading UI plugins.
      await signIn(page, cluster, 'headlamp-e2e@example.com', '/config');
      const path = `/clusters/${cluster}/api/v1/namespaces/inventory-demo/pods`;
      const response = await page.request.get(path, requestOptions);
      expect(response.status()).toBe(200);
      const body = await response.json();
      expect(body.items).toHaveLength(1);
      expect(body.items[0].metadata.name).toMatch(/^inventory-demo-/);
      expect(body.items[0].status.phase).toBe('Running');

      const forbiddenWrite = await page.request.post(path, { ...requestOptions, data: {} });
      expect(forbiddenWrite.status()).toBe(403);

      const event = await page.evaluate(async watchPath => {
        return new Promise<string>((resolve, reject) => {
          const url = new URL(watchPath, window.location.href);
          url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
          const socket = new WebSocket(url);
          const timer = window.setTimeout(() => {
            socket.close();
            reject(new Error('watch timed out'));
          }, 10000);
          socket.onmessage = message => {
            window.clearTimeout(timer);
            socket.close();
            resolve(String(message.data));
          };
          socket.onerror = () => {
            window.clearTimeout(timer);
            socket.close();
            reject(new Error('watch failed'));
          };
        });
      }, `${path}?watch=true`);
      expect(JSON.parse(event).type).toBe('ADDED');
    });

    test('a plugin finds the connection by discovery origin and lists its Pods', async ({
      page,
      request,
    }) => {
      expect(process.env.HEADLAMP_TEST_TOKEN, 'HEADLAMP_TEST_TOKEN must be set').toBeTruthy();

      const namespace = 'kube-system';
      const response = await request.get(
        `/clusters/main/apis/${apiVersion}/namespaces/${namespace}/${plural}/${name}`,
        {
          headers: {
            ...requestOptions.headers,
            Authorization: `Bearer ${process.env.HEADLAMP_TEST_TOKEN}`,
          },
        }
      );
      expect(response.status()).toBe(200);
      const { metadata } = await response.json();
      expect(metadata.uid).toMatch(/\S/);

      const cluster = await inventoryCluster(request);
      const expectedClusterName = decodeURIComponent(cluster);
      const uidSuffix = createHash('sha256').update(metadata.uid).digest('hex').slice(0, 12);
      expect(expectedClusterName).toMatch(new RegExp(`-${uidSuffix}$`));

      await signIn(page, cluster, 'headlamp-e2e@example.com', '/');
      await page.waitForFunction(() => 'pluginLib' in window);
      await page.evaluate(
        ({ discoveryOrigin, expectedName }) => {
          const { K8s, Lodash, React, registerAppBarAction } = (window as any).pluginLib;
          registerAppBarAction(function DiscoveredPods() {
            const connection = Lodash.find(K8s.useClustersConf(), {
              meta_data: { discoveryOrigin },
            });
            const { items, error } = K8s.ResourceClasses.Pod.useList({
              clusters: connection ? [connection.name] : [],
              namespace: 'inventory-demo',
            });
            let output: string | undefined;
            if (!connection) {
              output = `No connection for ${discoveryOrigin.resource.name} (${discoveryOrigin.resource.uid})`;
            } else if (connection.name !== expectedName) {
              output = `Unexpected connection name: ${connection.name}`;
            } else if (error) {
              output = `Error: ${error.message}`;
            } else {
              output = items?.map((pod: { getName(): string }) => pod.getName()).join(', ');
            }
            return React.createElement('output', { 'aria-label': 'Discovered Pods' }, output);
          });
        },
        {
          discoveryOrigin: {
            cluster: 'main',
            resource: { apiVersion, plural, namespace, name, uid: metadata.uid },
            entryKey,
          },
          expectedName: expectedClusterName,
        }
      );

      const output = page.getByRole('status', { name: 'Discovered Pods' });
      await expect(output).toHaveText(/^(?:inventory-demo-|Error:|Unexpected connection name:)/);
      expect(await output.textContent()).toMatch(/^inventory-demo-[^,]+$/);
    });

    test('denies a different OIDC user without the reader role', async ({ page }) => {
      const cluster = await inventoryCluster(page.request);
      await signIn(page, cluster, 'forbidden-e2e@example.com', '/config');
      const response = await page.request.get(
        `/clusters/${cluster}/api/v1/namespaces/inventory-demo/pods`,
        requestOptions
      );
      expect(response.status()).toBe(403);
    });
  });
}
