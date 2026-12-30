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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBaseUrl } from './getBaseUrl';
import { isElectron } from './isElectron';

vi.mock('./isElectron', () => ({
  isElectron: vi.fn(() => false),
}));

describe('getBaseUrl', () => {
  afterEach(() => {
    delete window.headlampBaseUrl;
    vi.mocked(isElectron).mockReturnValue(false);
    vi.unstubAllEnvs();
  });

  it('returns an empty string in Electron', () => {
    vi.mocked(isElectron).mockReturnValue(true);
    window.headlampBaseUrl = '/headlamp';
    expect(getBaseUrl()).toBe('');
  });

  it('uses window.headlampBaseUrl when set', () => {
    window.headlampBaseUrl = '/headlamp';
    expect(getBaseUrl()).toBe('/headlamp');
  });

  it.each(['./', '.', '/'])('normalizes %s to an empty string', baseUrl => {
    window.headlampBaseUrl = baseUrl;
    expect(getBaseUrl()).toBe('');
  });

  it('falls back to PUBLIC_URL when headlampBaseUrl is not set', () => {
    vi.stubEnv('PUBLIC_URL', '/from-env');
    expect(getBaseUrl()).toBe('/from-env');
  });

  it('prefers headlampBaseUrl over PUBLIC_URL', () => {
    window.headlampBaseUrl = '/from-window';
    vi.stubEnv('PUBLIC_URL', '/from-env');
    expect(getBaseUrl()).toBe('/from-window');
  });

  it('returns an empty string when nothing is set', () => {
    vi.stubEnv('PUBLIC_URL', '');
    expect(getBaseUrl()).toBe('');
  });
});
