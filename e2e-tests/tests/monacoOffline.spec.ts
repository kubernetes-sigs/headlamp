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

test.use({ serviceWorkers: 'block' });

test('built-in and plugin editors both work without network access to a CDN', async ({
  baseURL,
  context,
  page,
}) => {
  if (!baseURL) throw new Error('A Headlamp base URL is required for this smoke test');
  const origin = new URL(baseURL).origin;
  const externalMonacoRequests: string[] = [];
  await context.route(
    url => /^https?:$/.test(url.protocol) && url.origin !== origin,
    route => {
      const { pathname } = new URL(route.request().url());
      if (/monaco-editor|\/vs\//i.test(pathname)) {
        externalMonacoRequests.push(route.request().url());
      }
      return route.abort();
    }
  );

  await page.route('**/config', route =>
    route.fulfill({ json: { clusters: [{ name: 'test', auth_type: '' }], clusterSources: [] } })
  );
  await page.route('**/clusters/**', route =>
    route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } })
  );

  const pluginName = 'e2e-offline-monaco';
  const pluginPath = `plugins/${pluginName}`;
  let pluginInstalled = false;
  await page.route('**/plugins', route =>
    route.fulfill({
      json: pluginInstalled
        ? [{ name: pluginName, path: pluginPath, type: 'user', source: 'user' }]
        : [],
    })
  );
  await page.route(`**/${pluginPath}/package.json`, route =>
    route.fulfill({
      json: {
        name: pluginName,
        version: '1.0.0',
        devDependencies: { '@kinvolk/headlamp-plugin': '^0.10.0' },
      },
    })
  );
  await page.route(`**/${pluginPath}/main.js`, route =>
    route.fulfill({
      contentType: 'application/javascript',
      // headlamp-plugin builds UMD bundles. They prefer an AMD loader over pluginLib, and Monaco
      // installs one.
      body: `
        (function (global, factory) {
          typeof define === 'function' && define.amd
            ? define(['react', 'monaco-editor'], factory)
            : factory(global.pluginLib.React, global.pluginLib.MonacoEditor);
        })(this, function (React, monaco) {
          window.pluginLib.registerRoute({
            path: '/${pluginName}',
            name: 'Offline Monaco plugin',
            exact: true,
            noAuthRequired: true,
            useClusterURL: false,
            component: function OfflineMonaco() {
              const ref = React.useRef(null);
              React.useEffect(() => {
                const model = monaco.editor.createModel('offlinePluginEditor', 'plaintext');
                const editor = monaco.editor.create(ref.current, { model });
                return () => {
                  editor.dispose();
                  model.dispose();
                };
              }, []);
              return React.createElement('div', { ref, style: { height: 200 } });
            },
          });
        });
      `,
    })
  );

  async function openWithLocalMonaco(open: () => Promise<unknown>) {
    await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return (
          response.ok() &&
          url.origin === origin &&
          url.pathname.endsWith('/assets/vs/editor/editor.main.js')
        );
      }),
      open(),
    ]);
  }

  await page.goto('/');
  await openWithLocalMonaco(() =>
    page.getByRole('button', { name: 'Advanced Search (Beta)' }).click({ timeout: 10000 })
  );
  await expect(page.getByRole('heading', { name: 'Advanced Search (Beta)' })).toBeVisible();
  await expect(page.locator('.monaco-editor')).toBeVisible();

  // Start a new document so the built-in editor cannot initialize Monaco for the plugin.
  pluginInstalled = true;
  await openWithLocalMonaco(() => page.goto(`/${pluginName}`, { waitUntil: 'domcontentloaded' }));
  await expect(page.locator('.monaco-editor')).toContainText('offlinePluginEditor');
  expect(externalMonacoRequests).toEqual([]);
});
