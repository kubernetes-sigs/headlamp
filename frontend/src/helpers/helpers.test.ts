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

import * as getAppUrl from './getAppUrl';
import * as isDevMode from './isDevMode';
import * as isElectron from './isElectron';

describe('getAppUrl', () => {
  afterEach(() => {
    testRunner.clearAllMocks();
  });
  const windowSpy = testRunner.spyOn<any, any>(window, 'window', 'get');

  test('dev mode', () => {
    testRunner.spyOn(isDevMode, 'isDevMode').mockImplementation(() => true);
    testRunner.spyOn(isElectron, 'isElectron').mockImplementation(() => false);
    expect(getAppUrl.getAppUrl()).toBe('http://localhost:4466/');
  });
  test('dev mode and isElectron', () => {
    testRunner.spyOn(isDevMode, 'isDevMode').mockImplementation(() => true);
    testRunner.spyOn(isElectron, 'isElectron').mockImplementation(() => true);
    expect(getAppUrl.getAppUrl()).toBe('/');
  });
  test('isElectron, not dev mode', () => {
    testRunner.spyOn(isDevMode, 'isDevMode').mockImplementation(() => false);
    testRunner.spyOn(isElectron, 'isElectron').mockImplementation(() => true);
    expect(getAppUrl.getAppUrl()).toBe('/');
  });

  test('isElectron uses the confirmed IPv4 backend endpoint', () => {
    testRunner.spyOn(isDevMode, 'isDevMode').mockImplementation(() => false);
    testRunner.spyOn(isElectron, 'isElectron').mockImplementation(() => true);
    windowSpy.mockImplementation(() => ({
      headlampBackendPort: 4467,
    }));

    expect(getAppUrl.getAppUrl()).toBe('http://127.0.0.1:4467/');
  });

  test('base-url is set through headlampBaseUrl variable', () => {
    testRunner.spyOn(isDevMode, 'isDevMode').mockImplementation(() => true);
    testRunner.spyOn(isElectron, 'isElectron').mockImplementation(() => false);

    windowSpy.mockImplementation(() => ({
      headlampBaseUrl: '/headlamp',
    }));
    expect(getAppUrl.getAppUrl()).toBe('http://localhost:4466/headlamp/');
  });

  test('isElectron does not use a base-url set', () => {
    testRunner.spyOn(isDevMode, 'isDevMode').mockImplementation(() => false);
    testRunner.spyOn(isElectron, 'isElectron').mockImplementation(() => true);

    windowSpy.mockImplementation(() => ({
      headlampBaseUrl: '/headlamp',
    }));
    expect(getAppUrl.getAppUrl()).toBe('/');
  });

  test('base-url is used without dev mode and without isElectron, uses window.location.origin', () => {
    testRunner.spyOn(isDevMode, 'isDevMode').mockImplementation(() => false);
    testRunner.spyOn(isElectron, 'isElectron').mockImplementation(() => false);

    windowSpy.mockImplementation(() => ({
      headlampBaseUrl: '/headlamp',
      location: {
        origin: 'http://example.com:4466',
      },
    }));
    expect(getAppUrl.getAppUrl()).toBe('http://example.com:4466/headlamp/');
  });

  test('When headlampBaseUrl is set to "." it uses no base-url', () => {
    // This can happen with the Create React App build process which optimizes the "./" to "."
    testRunner.spyOn(isDevMode, 'isDevMode').mockImplementation(() => false);
    testRunner.spyOn(isElectron, 'isElectron').mockImplementation(() => false);

    windowSpy.mockImplementation(() => ({
      headlampBaseUrl: '.',
      location: {
        origin: 'http://example.com:4466',
      },
    }));
    expect(getAppUrl.getAppUrl()).toBe('http://example.com:4466/');
  });

  describe.each([
    { mode: 'browser', dev: false, docker: false, origin: 'https://headlamp.example.com' },
    { mode: 'development', dev: true, docker: false, origin: 'http://localhost:4466' },
    { mode: 'Docker Desktop', dev: false, docker: true, origin: 'http://localhost:64446' },
  ])('$mode base paths', ({ dev, docker, origin }) => {
    test.each([
      ['', '/'],
      ['/', '/'],
      ['.', '/'],
      ['./', '/'],
      ['/headlamp', '/headlamp/'],
      ['headlamp', '/headlamp/'],
      ['/headlamp/', '/headlamp/'],
      ['headlamp/', '/headlamp/'],
      ['/team/headlamp/', '/team/headlamp/'],
      ['///headlamp///', '/headlamp/'],
    ])('joins base path %j to the backend origin', (baseUrl, path) => {
      testRunner.spyOn(isDevMode, 'isDevMode').mockReturnValue(dev);
      testRunner.spyOn(isElectron, 'isElectron').mockReturnValue(false);
      windowSpy.mockImplementation(() => ({
        headlampBaseUrl: baseUrl,
        location: { origin: 'https://headlamp.example.com' },
        ddClient: docker ? {} : undefined,
      }));

      const appUrl = getAppUrl.getAppUrl();

      expect(appUrl).toBe(`${origin}${path}`);
      expect(new URL(`${appUrl}config`).pathname).toBe(`${path}config`);
    });
  });

  test('Electron ignores the base path when its backend port is confirmed', () => {
    testRunner.spyOn(isDevMode, 'isDevMode').mockReturnValue(false);
    testRunner.spyOn(isElectron, 'isElectron').mockReturnValue(true);
    windowSpy.mockImplementation(() => ({
      headlampBaseUrl: '/headlamp/',
      headlampBackendPort: 4467,
    }));

    expect(getAppUrl.getAppUrl()).toBe('http://127.0.0.1:4467/');
  });
});
