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

import type { BrowserWindow } from 'electron';

import { AppMenu, menusToTemplate } from './menu';

/** The URL the app window is started with in these tests. */
const START_URL = 'file:///opt/Headlamp/resources/frontend/index.html';

function setup(mainWindow: BrowserWindow | null = null) {
  const actions = {
    startUrl: START_URL,
    openExternal: testRunner.fn().mockResolvedValue(undefined),
    openAboutDialog: testRunner.fn(),
    adjustZoom: testRunner.fn(),
    setZoom: testRunner.fn(),
  };

  return {
    actions,
    convert: (menus: AppMenu[], loadFullMenu = true) =>
      menusToTemplate(mainWindow, menus, loadFullMenu, actions),
  };
}

describe('menusToTemplate', () => {
  it('keeps regular menu properties and recursively converts submenus', () => {
    const { convert } = setup();

    expect(
      convert([{ id: 'parent', label: 'Parent', submenu: [{ id: 'child', label: 'Child' }] }])
    ).toEqual([{ id: 'parent', label: 'Parent', submenu: [{ id: 'child', label: 'Child' }] }]);
  });

  it('omits afterPlugins items until the full menu is enabled', () => {
    const { convert } = setup();
    const menus = [{ id: 'deferred', afterPlugins: true }];

    expect(convert(menus, false)).toEqual([]);
    expect(convert(menus, true)).toEqual([{ id: 'deferred' }]);
  });

  it('restores the About dialog action', () => {
    const { actions, convert } = setup();
    const [about] = convert([{ id: 'original-about-help' }]);

    about.click?.({} as never, {} as never, {} as never);

    expect(actions.openAboutDialog).toHaveBeenCalledOnce();
  });

  it.each([
    ['original-zoom-in', 0.1],
    ['original-zoom-out', -0.1],
  ])('restores the %s adjustment action', (id, delta) => {
    const { actions, convert } = setup();
    const [zoom] = convert([{ id }]);

    zoom.click?.({} as never, {} as never, {} as never);

    expect(actions.adjustZoom).toHaveBeenCalledWith(delta);
  });

  it('restores the reset zoom action', () => {
    const { actions, convert } = setup();
    const [reset] = convert([{ id: 'original-reset-zoom' }]);

    reset.click?.({} as never, {} as never, {} as never);

    expect(actions.setZoom).toHaveBeenCalledWith(1);
  });

  it('loads app URLs in the app window', async () => {
    const loadURL = testRunner.fn().mockResolvedValue(undefined);
    const mainWindow = { webContents: { loadURL } } as unknown as BrowserWindow;
    const { actions, convert } = setup(mainWindow);
    const route = `${START_URL}#/settings`;
    const [internal] = convert([{ id: 'internal', url: route }]);

    await internal.click?.({} as never, {} as never, {} as never);

    expect(loadURL).toHaveBeenCalledWith(route);
    expect(actions.openExternal).not.toHaveBeenCalled();
  });

  it('opens HTTP URLs externally even when an app window exists', async () => {
    const loadURL = testRunner.fn();
    const mainWindow = { webContents: { loadURL } } as unknown as BrowserWindow;
    const { actions, convert } = setup(mainWindow);
    const [external] = convert([{ id: 'external', url: 'https://headlamp.dev' }]);

    await external.click?.({} as never, {} as never, {} as never);

    expect(actions.openExternal).toHaveBeenCalledWith('https://headlamp.dev');
    expect(loadURL).not.toHaveBeenCalled();
  });

  it('opens URLs externally when there is no app window', async () => {
    const { actions, convert } = setup();
    const [external] = convert([{ id: 'external', url: 'http://example.com' }]);

    await external.click?.({} as never, {} as never, {} as never);

    expect(actions.openExternal).toHaveBeenCalledWith('http://example.com');
  });

  it.each(['file:///etc/passwd', 'data:text/html,<h1>x', 'headlamp://cluster', 'smb://host/share'])(
    'ignores the menu URL %s, which reaches neither sink',
    async url => {
      const loadURL = testRunner.fn();
      const mainWindow = { webContents: { loadURL } } as unknown as BrowserWindow;
      const consoleWarn = testRunner.spyOn(console, 'warn').mockImplementation(() => {});
      const { actions, convert } = setup(mainWindow);
      const [unsafe] = convert([{ id: 'unsafe', url }]);

      await unsafe.click?.({} as never, {} as never, {} as never);

      expect(loadURL).not.toHaveBeenCalled();
      expect(actions.openExternal).not.toHaveBeenCalled();
      expect(consoleWarn).toHaveBeenCalledWith(
        `Ignoring menu URL ${url}: not an app URL nor an http(s) URL.`
      );
      consoleWarn.mockRestore();
    }
  );

  it('logs rejected URL actions', async () => {
    const error = new Error('open failed');
    const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const { actions, convert } = setup();
    actions.openExternal.mockRejectedValue(error);
    const [external] = convert([{ id: 'external', url: 'https://headlamp.dev' }]);

    external.click?.({} as never, {} as never, {} as never);

    await testRunner.waitFor(() => {
      expect(consoleError).toHaveBeenCalledWith(
        'Failed to open menu URL https://headlamp.dev:',
        error
      );
    });
    consoleError.mockRestore();
  });
});
