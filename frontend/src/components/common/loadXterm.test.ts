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

const mockTerminal = testRunner.fn();
const mockFitAddon = testRunner.fn();
const mockSearchAddon = testRunner.fn();

rstest.mock('@xterm/xterm', () => ({ Terminal: mockTerminal }));
rstest.mock('@xterm/addon-fit', () => ({ FitAddon: mockFitAddon }));
rstest.mock('@xterm/addon-search', () => ({ SearchAddon: mockSearchAddon }));
rstest.mock('@xterm/xterm/css/xterm.css', () => ({}));

describe('loadXterm', () => {
  beforeEach(() => {
    rstest.resetModules();
  });

  it('loads and caches xterm core modules synchronously after first load', async () => {
    const mod = await import('./loadXterm');

    expect(mod.getLoadedXtermCore()).toBeNull();
    const first = await mod.loadXtermCore();
    expect(first).toEqual({ Terminal: mockTerminal, FitAddon: mockFitAddon });
    expect(mod.getLoadedXtermCore()).toBe(first);
    expect(await mod.loadXtermCore()).toBe(first);
  });

  it('loads and caches xterm with SearchAddon', async () => {
    const mod = await import('./loadXterm');

    expect(mod.getLoadedXtermWithSearch()).toBeNull();
    const first = await mod.loadXtermWithSearch();
    expect(first).toEqual({
      Terminal: mockTerminal,
      FitAddon: mockFitAddon,
      SearchAddon: mockSearchAddon,
    });
    expect(mod.getLoadedXtermWithSearch()).toEqual(first);
    expect(await mod.loadXtermWithSearch()).toEqual(first);
  });

  it('tries again after a failed load', async () => {
    rstest.doMock('@xterm/xterm', () => {
      throw new Error('chunk failed');
    });
    const mod = await import('./loadXterm');
    await expect(mod.loadXtermCore()).rejects.toThrow();

    rstest.doMock('@xterm/xterm', () => ({ Terminal: mockTerminal }));

    expect(await mod.loadXtermCore()).toEqual({ Terminal: mockTerminal, FitAddon: mockFitAddon });
  });
});
