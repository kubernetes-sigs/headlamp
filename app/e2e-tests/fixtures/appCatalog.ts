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

import { expect } from '@playwright/test';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Page, Route } from 'playwright';
import * as tar from 'tar';

/** Serve a real ConfigMap-only chart without installing third-party workloads. */
export async function withCatalogChart(
  page: Page,
  proxyUrl: string,
  directory: string,
  run: (name: string) => Promise<void>
) {
  const name = 'headlamp-e2e-chart';
  const version = '1.0.0';
  const repo = 'headlamp-e2e';
  const chart = { apiVersion: 'v2', name, version };
  const values = 'message: installed-by-app-catalog\n';
  const folder = path.join(directory, name);
  fs.mkdirSync(path.join(folder, 'templates'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'Chart.yaml'), JSON.stringify(chart));
  fs.writeFileSync(path.join(folder, 'values.yaml'), values);
  fs.writeFileSync(
    path.join(folder, 'templates', 'configmap.yaml'),
    `apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .Release.Name }}
  namespace: {{ .Release.Namespace }}
data:
  message: {{ .Values.message | quote }}
`
  );
  const archive = `${name}-${version}.tgz`;
  await tar.create({ cwd: directory, file: path.join(directory, archive), gzip: true }, [name]);
  const server = createServer((req, res) => {
    if (req.url === '/index.yaml') {
      const entries = { [name]: [{ ...chart, urls: [archive] }] };
      res.end(JSON.stringify({ apiVersion: 'v1', entries }));
    } else if (req.url === `/${archive}`) {
      res.end(fs.readFileSync(path.join(directory, archive)));
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Only substitute the fixture's Artifact Hub metadata. The backend still
  // fetches the index and archive, runs Helm, and talks to Kubernetes.
  const metadata = async (route: Route) => {
    const headers = route.request().headers();
    const target = headers['forward-to'];
    if (!target?.startsWith('https://artifacthub.io/api/v1/packages/')) {
      return route.continue();
    }
    expect(headers['x-headlamp_backend-token']).toBeTruthy();
    const { pathname, searchParams } = new URL(target);
    if (pathname === '/api/v1/packages/search' && searchParams.get('ts_query_web') === name) {
      return route.fulfill({
        json: { packages: [{ package_id: name, name, version, repository: { name: repo, url } }] },
      });
    }
    if (pathname === `/api/v1/packages/helm/${repo}/${name}`) {
      return route.fulfill({ json: { available_versions: [{ version }] } });
    }
    if (pathname === `/api/v1/packages/${name}/${version}/values`) {
      return route.fulfill({ body: values });
    }
    return route.continue();
  };

  try {
    await page.route(proxyUrl, metadata);
    await run(name);
  } finally {
    server.close();
    server.closeAllConnections();
    await page.unroute(proxyUrl, metadata);
  }
}
