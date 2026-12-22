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

import { getBaseUrl } from './getBaseUrl';
import { isElectron } from './isElectron';

vi.mock('./isElectron', () => ({
  isElectron: vi.fn(),
}));

describe('getBaseUrl', () => {
  beforeEach(() => {
    vi.mocked(isElectron).mockReturnValue(false);
    vi.stubEnv('PUBLIC_URL', '');
    Reflect.deleteProperty(window, 'headlampBaseUrl');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    Reflect.deleteProperty(window, 'headlampBaseUrl');
  });

  it('returns the runtime base URL when it is defined', () => {
    window.headlampBaseUrl = '/runtime-base';
    vi.stubEnv('PUBLIC_URL', '/build-base');

    expect(getBaseUrl()).toBe('/runtime-base');
  });

  it('uses a defined empty runtime base URL instead of the build-time URL', () => {
    window.headlampBaseUrl = '';
    vi.stubEnv('PUBLIC_URL', '/build-base');

    expect(getBaseUrl()).toBe('');
  });

  it('falls back to the build-time public URL when no runtime URL is defined', () => {
    vi.stubEnv('PUBLIC_URL', '/build-base');

    expect(getBaseUrl()).toBe('/build-base');
  });

  it('returns an empty string when no runtime or build-time URL is configured', () => {
    vi.stubEnv('PUBLIC_URL', '');

    expect(window.headlampBaseUrl).toBeUndefined();
    expect(getBaseUrl()).toBe('');
  });

  it.each(['', '.', './', '/'])('normalizes the root base URL %j to an empty string', baseUrl => {
    window.headlampBaseUrl = baseUrl;

    expect(getBaseUrl()).toBe('');
  });

  it('returns an empty base URL in Electron regardless of configured URLs', () => {
    window.headlampBaseUrl = '/runtime-base';
    vi.stubEnv('PUBLIC_URL', '/build-base');
    vi.mocked(isElectron).mockReturnValue(true);

    expect(getBaseUrl()).toBe('');
  });
});
