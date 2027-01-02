/*
 * Copyright 2027 The Kubernetes Authors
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
import { createServer, Server } from 'node:http';
import os from 'os';
import path from 'path';
import { _electron, ElectronApplication, Page } from 'playwright';

const electronPath = require('electron') as string;
const appPath = path.resolve(__dirname, '../../');
const userDataDir = path.join(os.tmpdir(), `headlamp-e2e-navigation-${process.pid}`);

let electronApp: ElectronApplication;
let electronPage: Page;
let backend: Server;

test.beforeAll(async () => {
  backend = createServer((request, response) => {
    if (request.url === '/config') {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    if (request.url === '/') {
      response
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end('<title>Headlamp navigation test</title>');
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>(resolve => backend.listen(0, '127.0.0.1', resolve));
  const address = backend.address();
  if (!address || typeof address === 'string') throw new Error('Backend did not acquire a port');
  electronApp = await _electron.launch({
    cwd: appPath,
    executablePath: electronPath,
    args: ['.', `--port=${address.port}`, `--user-data-dir=${userDataDir}`],
    env: {
      ...process.env,
      HOME: userDataDir,
      APPDATA: userDataDir,
      LOCALAPPDATA: userDataDir,
      XDG_CONFIG_HOME: userDataDir,
      XDG_DATA_HOME: userDataDir,
      ELECTRON_DEV: 'true',
      ELECTRON_START_URL: `http://127.0.0.1:${address.port}/`,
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
  if (backend?.listening) {
    await new Promise<void>((resolve, reject) =>
      backend.close(error => (error ? reject(error) : resolve()))
    );
  }
  fs.rmSync(userDataDir, { force: true, recursive: true });
});

test.describe('application menu navigation actions', () => {
  test('navigates from a menu changed by a plugin', async () => {
    await electronPage.evaluate(() => {
      window.desktopApi.send('setMenu', [
        {
          id: 'serialized-navigate',
          label: 'Navigate',
          submenu: [
            { id: 'original-home-screen', label: 'Go to Home' },
            { id: 'original-back', label: 'Go Back', enabled: false },
            { id: 'original-forward', label: 'Go Forward', enabled: false },
          ],
        },
      ]);
    });
    await expect.poll(() => hasMenuItem('serialized-navigate')).toBe(true);
    expect(await isMenuItemEnabled('original-back')).toBe(false);

    await openFirstPage();
    await expect.poll(() => isMenuItemEnabled('original-back')).toBe(true);
    expect(await isMenuItemEnabled('original-forward')).toBe(false);

    await clickMenuItem('original-back');
    await expect.poll(getHash).toBe('');
    await expect.poll(() => isMenuItemEnabled('original-back')).toBe(false);
    await expect.poll(() => isMenuItemEnabled('original-forward')).toBe(true);

    await clickMenuItem('original-forward');
    await expect.poll(getHash).toBe('#/first');

    await clickMenuItem('original-home-screen');
    await expect.poll(getHash).toBe('');
  });
});

async function clickMenuItem(id: string) {
  await electronApp.evaluate(async ({ BrowserWindow, Menu }, menuId) => {
    const window = BrowserWindow.getAllWindows()[0];
    const menuItem = Menu.getApplicationMenu()?.getMenuItemById(menuId);
    if (!window || !menuItem?.click) {
      throw new Error(`Menu item ${menuId} is not clickable`);
    }

    menuItem.click(menuItem, window, {} as Electron.KeyboardEvent);
  }, id);
}

/** Opens a page as a user action, as Chromium's Back skips pages that scripts navigated from. */
async function openFirstPage() {
  await electronApp.evaluate(async ({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows();
    await window.webContents.executeJavaScript("window.location.hash = '#/first'", true);
  });
}

async function getHash() {
  return new URL(electronPage.url()).hash;
}

async function isMenuItemEnabled(id: string) {
  return electronApp.evaluate(({ Menu }, menuId) => {
    return Menu.getApplicationMenu()?.getMenuItemById(menuId)?.enabled;
  }, id);
}

async function hasMenuItem(id: string) {
  return electronApp.evaluate(({ Menu }, menuId) => {
    return Boolean(Menu.getApplicationMenu()?.getMenuItemById(menuId));
  }, id);
}
