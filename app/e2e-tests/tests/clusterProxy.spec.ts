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
import fs from 'fs';
import { createServer, Server } from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { _electron, ElectronApplication, Page } from 'playwright';

const electronPath = require('electron') as string;
const appPath = path.resolve(__dirname, '../../');
const target = {
  cluster: 'proxy-e2e',
  subscriptionId: '12345678-1234-1234-1234-123456789abc',
  resourceGroup: 'proxy-e2e-group',
};

let electronApp: ElectronApplication;
let electronPage: Page;
let backend: Server;
let userDataDirectory: string;
let commandDirectory: string;
let processLog: string;
let documentCapability: string | undefined;

function proxyStarts() {
  if (!fs.existsSync(processLog)) return [];
  return fs
    .readFileSync(processLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .filter((event: { event: string }) => event.event === 'start');
}

async function requestCapability(): Promise<string> {
  if (documentCapability) return documentCapability;
  await electronPage.evaluate(() => {
    const desktopApi = (window as any).desktopApi;
    delete (window as any).proxyCapability;
    const unsubscribe = desktopApi.receive(
      'plugin-permission-secrets',
      (secrets: Record<string, unknown>) => {
        (window as any).proxyCapability = secrets.startClusterProxy;
        unsubscribe?.();
      }
    );
    desktopApi.send('request-plugin-permission-secrets');
  });
  await expect
    .poll(() =>
      electronPage.evaluate(() =>
        typeof (window as any).proxyCapability === 'string' ? (window as any).proxyCapability : null
      )
    )
    .not.toBeNull();
  documentCapability = await electronPage.evaluate(() => (window as any).proxyCapability);
  return documentCapability;
}

test.describe('desktop cluster proxy lifecycle', () => {
  test.beforeAll(async () => {
    userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-proxy-e2e-'));
    commandDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-proxy-command-'));
    processLog = path.join(userDataDirectory, 'proxy-processes.jsonl');
    const fixture = path.join(commandDirectory, 'az-proxy.js');
    fs.writeFileSync(
      fixture,
      `const fs = require('fs');
const net = require('net');
const portIndex = process.argv.indexOf('--port');
if (portIndex < 0) process.exit(2);
const port = Number(process.argv[portIndex + 1]);
const log = event => fs.appendFileSync(process.env.HEADLAMP_PROXY_E2E_LOG, JSON.stringify({ event, pid: process.pid, args: process.argv.slice(2) }) + '\\n');
const server = net.createServer(socket => socket.end('ready'));
server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
  log('start');
  process.stdout.write('Start sending kubectl requests\\n');
});
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  server.close(() => {
    log('stop');
    process.exit(0);
  });
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
`
    );
    if (process.platform === 'win32') {
      fs.writeFileSync(
        path.join(commandDirectory, 'az.cmd'),
        `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`
      );
    } else {
      const az = path.join(commandDirectory, 'az');
      fs.writeFileSync(
        az,
        `#!/usr/bin/env node\n${fs
          .readFileSync(fixture, 'utf8')
          .replace(/^const fs = require/, 'const fs = require')}\n`,
        { mode: 0o755 }
      );
    }

    backend = createServer((request, response) => {
      response
        .writeHead(request.url === '/config' ? 200 : 404, {
          'Content-Type': 'application/json',
        })
        .end(request.url === '/config' ? '{}' : '');
    });
    await new Promise<void>(resolve => backend.listen(0, resolve));
    const port = (backend.address() as AddressInfo).port;
    electronApp = await _electron.launch({
      cwd: appPath,
      executablePath: electronPath,
      args: ['.', `--port=${port}`, `--user-data-dir=${userDataDirectory}`],
      env: {
        ...process.env,
        HOME: userDataDirectory,
        APPDATA: userDataDirectory,
        LOCALAPPDATA: userDataDirectory,
        XDG_CONFIG_HOME: userDataDirectory,
        XDG_DATA_HOME: userDataDirectory,
        PATH: `${commandDirectory}${path.delimiter}${process.env.PATH || ''}`,
        HEADLAMP_PROXY_E2E_LOG: processLog,
        NODE_ENV: 'development',
        ELECTRON_DEV: 'true',
        ELECTRON_START_URL: 'data:text/html,<html></html>',
        EXTERNAL_SERVER: 'true',
        HEADLAMP_CHECK_FOR_UPDATES: 'false',
        HEADLAMP_MCP_ENABLE: 'false',
      },
    });
    electronPage = await electronApp.firstWindow();
    await electronPage.waitForLoadState('load');
  });

  test.afterAll(async () => {
    await electronApp?.close();
    if (backend) {
      await new Promise<void>((resolve, reject) =>
        backend.close(error => (error ? reject(error) : resolve()))
      );
    }
    fs.rmSync(userDataDirectory, { force: true, recursive: true });
    fs.rmSync(commandDirectory, { force: true, recursive: true });
  });

  test('rejects invalid capabilities without launching a process', async () => {
    const result = await electronPage.evaluate(
      async proxyTarget =>
        (window as any).desktopApi.startClusterProxy(proxyTarget, 'invalid-capability'),
      target
    );

    expect(result).toEqual({
      success: false,
      error: 'Cluster proxy capability is invalid.',
    });
    expect(proxyStarts()).toHaveLength(0);
  });

  test('deduplicates starts and replaces the same cluster', async () => {
    test.skip(
      process.platform === 'win32',
      'The synthetic cmd fixture cannot impersonate a native Windows listener process identity.'
    );
    const capability = await requestCapability();
    const results = await electronPage.evaluate(
      async ({ proxyTarget, capabilitySecret }) =>
        Promise.all([
          (window as any).desktopApi.startClusterProxy(proxyTarget, capabilitySecret),
          (window as any).desktopApi.startClusterProxy(proxyTarget, capabilitySecret),
        ]),
      { proxyTarget: target, capabilitySecret: capability }
    );

    expect(results).toEqual([{ success: true }, { success: true }]);
    await expect.poll(() => proxyStarts()).toHaveLength(1);

    expect(
      await electronPage.evaluate(
        async ({ proxyTarget, capabilitySecret }) =>
          (window as any).desktopApi.startClusterProxy(proxyTarget, capabilitySecret),
        { proxyTarget: target, capabilitySecret: capability }
      )
    ).toEqual({ success: true });
    expect(proxyStarts()).toHaveLength(1);

    expect(
      await electronPage.evaluate(
        async ({ proxyTarget, capabilitySecret }) =>
          (window as any).desktopApi.startClusterProxy(
            { ...proxyTarget, resourceGroup: 'proxy-e2e-replacement' },
            capabilitySecret
          ),
        { proxyTarget: target, capabilitySecret: capability }
      )
    ).toEqual({ success: true });
    await expect.poll(() => proxyStarts()).toHaveLength(2);
  });

  test('rotates the renderer capability after navigation', async () => {
    const capability = await requestCapability();
    await electronPage.reload({ waitUntil: 'load' });
    documentCapability = undefined;
    const rejected = await electronPage.evaluate(
      async ({ proxyTarget, capabilitySecret }) =>
        (window as any).desktopApi.startClusterProxy(proxyTarget, capabilitySecret),
      { proxyTarget: target, capabilitySecret: capability }
    );
    expect(rejected).toEqual({
      success: false,
      error: 'Cluster proxy capability is invalid.',
    });

    const replacementCapability = await requestCapability();
    expect(replacementCapability).not.toBe(capability);
    expect(
      await electronPage.evaluate(
        async capabilitySecret =>
          (window as any).desktopApi.startClusterProxy(
            { cluster: '', subscriptionId: '', resourceGroup: '' },
            capabilitySecret
          ),
        replacementCapability
      )
    ).toEqual({
      success: false,
      error: 'Cluster proxy target is incomplete.',
    });
  });
});
