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

import { expect, Page, test } from '@playwright/test';
import { HeadlampPage } from './headlampPage';

const pluginName = '@kinvolk/headlamp-pod-counter';
const pluginDisplayName = 'headlamp-pod-counter';

let headlampPage: HeadlampPage;

async function openPodCounterSettings(page: Page) {
  await headlampPage.navigateTopage('/settings/plugins', /Plugins/);
  const pluginRow = page.getByRole('row').filter({ hasText: pluginDisplayName });
  await expect(pluginRow).toBeVisible();
  await headlampPage.clickOnPlugin(pluginDisplayName);
  await headlampPage.hasTitleContaining(/Plugin Details/);
}

async function setPersistedPluginConfig(
  page: Page,
  value: Record<string, unknown> | null | unknown[]
) {
  await page.evaluate(
    ({ name, pluginValue }) => {
      localStorage.setItem('pluginConfigs', JSON.stringify({ [name]: pluginValue }));
    },
    { name: pluginName, pluginValue: value }
  );
  await page.reload();
}

async function loadAdminPluginSettings(
  page: Page,
  errorMessage: string,
  display: 'disabled' | 'hidden'
) {
  await page.route('**/config', async route => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: {
        ...config,
        adminSettings: {
          defaults: {
            plugins: {
              [pluginName]: {
                errorMessage: { $value: errorMessage, $display: display },
              },
            },
          },
        },
      },
    });
  });
  await page.reload();
}

async function loadRootAdminPluginSettings(page: Page, errorMessage: string) {
  await page.route('**/config', async route => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: {
        ...config,
        adminSettings: {
          defaults: {
            plugins: {
              [pluginName]: {
                $value: { errorMessage },
                $display: 'disabled',
              },
            },
          },
        },
      },
    });
  });
  await page.reload();
}

async function loadAdminClusterSettings(
  page: Page,
  source: { name: string; namespace: string; type: 'ConfigMap' | 'Secret' }
) {
  await page.route('**/config', async route => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: {
        ...config,
        adminSettings: {
          defaults: {
            plugins: {
              [pluginName]: { errorMessage: 'Administrator fallback' },
            },
          },
          clusterDefinedSettings: {
            test: [source],
          },
        },
      },
    });
  });
  await page.reload();
}

test.beforeEach(async ({ page }) => {
  headlampPage = new HeadlampPage(page);

  await headlampPage.navigateToCluster('test', process.env.HEADLAMP_TEST_TOKEN);
});

test('plugin settings page should have a table', async () => {
  const expectedHeaders = ['Name', 'Description', 'Origin', 'Status'];
  // note: Enable column is only there in app mode.

  await headlampPage.navigateTopage('/settings/plugins', /Plugins/);
  await headlampPage.tableHasHeaders('table', expectedHeaders);
  await headlampPage.a11y();
});

test('pod counter plugin should have setting option', async ({ page }) => {
  await headlampPage.navigateTopage('/settings/plugins', /Plugin/);
  const pluginRow = page.getByRole('row').filter({ hasText: 'headlamp-pod-counter' });
  await expect(pluginRow).toBeVisible();
  await headlampPage.clickOnPlugin('headlamp-pod-counter');
  await headlampPage.hasTitleContaining(/Plugin Details/);
  await headlampPage.checkPageContent('Custom Error Message');
  await expect(page).toHaveURL(
    /\/settings\/plugins\/(?:@|%40)kinvolk%2Fheadlamp-pod-counter\/(?:development|shipped)$/
  );
  await page.reload();
  await headlampPage.hasTitleContaining(/Plugin Details/);
  await headlampPage.checkPageContent('Custom Error Message');
  await headlampPage.a11y();
});

test('plugin settings save and persist after reload', async ({ page }) => {
  const errorMessage = `E2E custom message ${Date.now()}`;
  await openPodCounterSettings(page);

  await page.getByRole('textbox', { name: 'Custom Error Message' }).fill(errorMessage);
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page).toHaveURL(/\/settings\/plugins$/);
  await expect
    .poll(() =>
      page.evaluate(
        name => JSON.parse(localStorage.getItem('pluginConfigs') || '{}')[name]?.errorMessage,
        pluginName
      )
    )
    .toBe(errorMessage);

  await page.reload();
  await openPodCounterSettings(page);
  await expect(page.getByRole('textbox', { name: 'Custom Error Message' })).toHaveValue(
    errorMessage
  );
});

test('generated settings drop stale undeclared keys when saved', async ({ page }) => {
  const errorMessage = `E2E clean settings ${Date.now()}`;
  await setPersistedPluginConfig(page, {
    errorMessage: 'Old value',
    staleExtraKey: true,
  });
  await openPodCounterSettings(page);

  await page.getByRole('textbox', { name: 'Custom Error Message' }).fill(errorMessage);
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page).toHaveURL(/\/settings\/plugins$/);
  await expect
    .poll(() =>
      page.evaluate(
        name => JSON.parse(localStorage.getItem('pluginConfigs') || '{}')[name],
        pluginName
      )
    )
    .toEqual({ errorMessage });
});

test('malformed persisted plugin roots fail validation and render safe defaults', async ({
  page,
}) => {
  await setPersistedPluginConfig(page, null);
  await openPodCounterSettings(page);

  await expect
    .poll(() =>
      page.evaluate(name => (window as any).pluginLib.Settings.getValidated(name), pluginName)
    )
    .toMatchObject({
      valid: false,
      errors: [{ keyword: 'type', instancePath: '' }],
    });
  await expect(page.getByRole('textbox', { name: 'Custom Error Message' })).toHaveValue(
    'Uh, pods!?'
  );
});

test('administrator-disabled settings show the policy value read-only', async ({ page }) => {
  const adminValue = `E2E managed message ${Date.now()}`;
  await page.evaluate(
    ({ name, value }) => {
      localStorage.setItem('pluginConfigs', JSON.stringify({ [name]: { errorMessage: value } }));
    },
    { name: pluginName, value: 'User override' }
  );
  await loadAdminPluginSettings(page, adminValue, 'disabled');
  await openPodCounterSettings(page);

  const field = page.getByRole('textbox', { name: 'Custom Error Message' });
  await expect(field).toHaveValue(adminValue);
  await expect(field).toBeDisabled();
});

test('administrator root policy locks all descendant plugin fields', async ({ page }) => {
  const adminValue = `E2E root policy ${Date.now()}`;
  await setPersistedPluginConfig(page, { errorMessage: 'User override' });
  await loadRootAdminPluginSettings(page, adminValue);
  await openPodCounterSettings(page);

  const field = page.getByRole('textbox', { name: 'Custom Error Message' });
  await expect(field).toHaveValue(adminValue);
  await expect(field).toBeDisabled();
});

test('administrator-hidden settings are omitted', async ({ page }) => {
  await loadAdminPluginSettings(page, `E2E hidden message ${Date.now()}`, 'hidden');
  await openPodCounterSettings(page);

  await expect(page.getByRole('textbox', { name: 'Custom Error Message' })).toHaveCount(0);
});

test('cluster settings are loaded and refreshed from their ConfigMap', async ({ page }) => {
  const token = process.env.HEADLAMP_TEST_TOKEN;
  test.skip(!token, 'HEADLAMP_TEST_TOKEN is required to create a settings ConfigMap');

  const configMapName = `settings-e2e-${Date.now().toString(36)}`;
  const configMapURL = `/clusters/test/api/v1/namespaces/default/configmaps/${configMapName}`;
  const headers = { Authorization: 'Bearer ' + (token ?? '') };
  const settingsFor = (errorMessage: string) => ({
    plugins: { [pluginName]: { errorMessage } },
  });
  const createResponse = await page.request.post(
    '/clusters/test/api/v1/namespaces/default/configmaps',
    {
      headers,
      data: {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: { name: configMapName, namespace: 'default' },
        data: { 'settings.json': JSON.stringify(settingsFor('Cluster value one')) },
      },
    }
  );
  expect(createResponse.status(), await createResponse.text()).toBe(201);

  try {
    await loadAdminClusterSettings(page, {
      name: configMapName,
      namespace: 'default',
      type: 'ConfigMap',
    });
    const effectiveValue = () =>
      page.evaluate(
        ({ name, cluster }) =>
          (window as any).pluginLib.Settings.get(name, 'errorMessage', cluster),
        { name: pluginName, cluster: 'test' }
      );
    const effectiveSource = () =>
      page.evaluate(
        ({ name, cluster }) =>
          (window as any).pluginLib.Settings.getSource(name, 'errorMessage', cluster),
        { name: pluginName, cluster: 'test' }
      );
    await expect.poll(effectiveValue, { timeout: 30_000 }).toBe('Cluster value one');
    await expect.poll(effectiveSource, { timeout: 30_000 }).toBe('cluster');

    const configMapResponse = await page.request.get(configMapURL, { headers });
    expect(configMapResponse.status()).toBe(200);
    const configMap = await configMapResponse.json();
    const updateResponse = await page.request.put(configMapURL, {
      headers,
      data: {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: {
          name: configMapName,
          namespace: 'default',
          resourceVersion: configMap.metadata.resourceVersion,
        },
        data: { 'settings.json': JSON.stringify(settingsFor('Cluster value two')) },
      },
    });
    expect(updateResponse.status(), await updateResponse.text()).toBe(200);

    await page.reload();
    await expect.poll(effectiveValue, { timeout: 30_000 }).toBe('Cluster value two');

    const updatedConfigMapResponse = await page.request.get(configMapURL, { headers });
    const updatedConfigMap = await updatedConfigMapResponse.json();
    const malformedResponse = await page.request.put(configMapURL, {
      headers,
      data: {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: {
          name: configMapName,
          namespace: 'default',
          resourceVersion: updatedConfigMap.metadata.resourceVersion,
        },
        data: { 'settings.json': '[]' },
      },
    });
    expect(malformedResponse.status(), await malformedResponse.text()).toBe(200);

    await page.reload();
    await expect.poll(effectiveValue, { timeout: 30_000 }).toBe('Administrator fallback');
    await expect.poll(effectiveSource, { timeout: 30_000 }).toBe('default');
  } finally {
    const deleteResponse = await page.request.delete(configMapURL, { headers });
    expect([200, 202, 404]).toContain(deleteResponse.status());
  }
});

test('cluster Secret settings decode UTF-8 and fall back after the Secret is deleted', async ({
  page,
}) => {
  const token = process.env.HEADLAMP_TEST_TOKEN;
  test.skip(!token, 'HEADLAMP_TEST_TOKEN is required to create a settings Secret');

  const secretName = `settings-secret-e2e-${Date.now().toString(36)}`;
  const secretURL = `/clusters/test/api/v1/namespaces/default/secrets/${secretName}`;
  const headers = { Authorization: 'Bearer ' + (token ?? '') };
  const secretMessage = `E2E Secret 你好 🌍 ${Date.now()}`;
  const secretSettings = {
    plugins: { [pluginName]: { errorMessage: secretMessage } },
  };
  const createResponse = await page.request.post(
    '/clusters/test/api/v1/namespaces/default/secrets',
    {
      headers,
      data: {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name: secretName, namespace: 'default' },
        type: 'Opaque',
        data: {
          'settings.json': Buffer.from(JSON.stringify(secretSettings), 'utf8').toString('base64'),
        },
      },
    }
  );
  expect(createResponse.status(), await createResponse.text()).toBe(201);

  try {
    await loadAdminClusterSettings(page, {
      name: secretName,
      namespace: 'default',
      type: 'Secret',
    });
    const effectiveValue = () =>
      page.evaluate(
        ({ name, cluster }) =>
          (window as any).pluginLib.Settings.get(name, 'errorMessage', cluster),
        { name: pluginName, cluster: 'test' }
      );
    const effectiveSource = () =>
      page.evaluate(
        ({ name, cluster }) =>
          (window as any).pluginLib.Settings.getSource(name, 'errorMessage', cluster),
        { name: pluginName, cluster: 'test' }
      );

    await expect.poll(effectiveValue, { timeout: 30_000 }).toBe(secretMessage);
    await expect.poll(effectiveSource, { timeout: 30_000 }).toBe('cluster');

    const currentSecretResponse = await page.request.get(secretURL, { headers });
    const currentSecret = await currentSecretResponse.json();
    const malformedResponse = await page.request.put(secretURL, {
      headers,
      data: {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: {
          name: secretName,
          namespace: 'default',
          resourceVersion: currentSecret.metadata.resourceVersion,
        },
        type: 'Opaque',
        data: { 'settings.json': Buffer.from([0xc3, 0x28]).toString('base64') },
      },
    });
    expect(malformedResponse.status(), await malformedResponse.text()).toBe(200);

    await page.reload();
    await expect.poll(effectiveValue, { timeout: 30_000 }).toBe('Administrator fallback');
    await expect.poll(effectiveSource, { timeout: 30_000 }).toBe('default');

    const deleteResponse = await page.request.delete(secretURL, { headers });
    expect([200, 202]).toContain(deleteResponse.status());

    await page.reload();
    await expect.poll(effectiveValue, { timeout: 30_000 }).toBe('Administrator fallback');
    await expect.poll(effectiveSource, { timeout: 30_000 }).toBe('default');
  } finally {
    const deleteResponse = await page.request.delete(secretURL, { headers });
    expect([200, 202, 404]).toContain(deleteResponse.status());
  }
});
