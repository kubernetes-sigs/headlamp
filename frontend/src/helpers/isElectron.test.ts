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
import { isElectron } from './isElectron';

describe('isElectron', () => {
  const originalWindowProcess = Object.getOwnPropertyDescriptor(window, 'process');
  const originalProcess = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');

  afterEach(() => {
    vi.restoreAllMocks();

    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      delete (globalThis as any).navigator;
    }

    if (originalWindowProcess) {
      Object.defineProperty(window, 'process', originalWindowProcess);
    } else {
      delete (window as any).process;
    }

    if (originalProcess) {
      Object.defineProperty(globalThis, 'process', originalProcess);
    } else {
      delete (globalThis as any).process;
    }

    if (originalUserAgent) {
      Object.defineProperty(navigator, 'userAgent', originalUserAgent);
    } else {
      delete (navigator as any).userAgent;
    }
  });

  function clearElectronSignals() {
    Object.defineProperty(window, 'process', { value: undefined, configurable: true });
    Object.defineProperty(globalThis, 'process', { value: undefined, configurable: true });
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 Chrome/120.0.0.0',
      configurable: true,
    });
  }

  it('returns false when no Electron indicators are present', () => {
    clearElectronSignals();
    expect(isElectron()).toBe(false);
  });

  it('returns true in an Electron renderer process', () => {
    clearElectronSignals();
    Object.defineProperty(window, 'process', {
      value: { type: 'renderer' },
      configurable: true,
    });
    expect(isElectron()).toBe(true);
  });

  it('returns true when process.versions.electron is set', () => {
    clearElectronSignals();
    Object.defineProperty(globalThis, 'process', {
      value: { versions: { electron: '31.0.0' } },
      configurable: true,
    });
    expect(isElectron()).toBe(true);
  });

  it('returns true when navigator.userAgent contains Electron', () => {
    clearElectronSignals();
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 Headlamp/1.0 Electron/31.0.0',
      configurable: true,
    });
    expect(isElectron()).toBe(true);
  });

  it('returns false without throwing when window.process is null', () => {
    clearElectronSignals();
    Object.defineProperty(window, 'process', { value: null, configurable: true });
    expect(isElectron()).toBe(false);
  });

  it('returns false without throwing when globalThis.process is null', () => {
    clearElectronSignals();
    Object.defineProperty(globalThis, 'process', { value: null, configurable: true });
    expect(isElectron()).toBe(false);
  });

  it('returns false without throwing when process.versions is null', () => {
    clearElectronSignals();
    Object.defineProperty(globalThis, 'process', {
      value: { versions: null },
      configurable: true,
    });
    expect(isElectron()).toBe(false);
  });

  it('falls through to userAgent check when window.process is null', () => {
    clearElectronSignals();
    Object.defineProperty(window, 'process', { value: null, configurable: true });
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 Electron/31.0.0',
      configurable: true,
    });
    expect(isElectron()).toBe(true);
  });

  it('returns false when process.versions has no electron field', () => {
    clearElectronSignals();
    Object.defineProperty(globalThis, 'process', {
      value: { type: 'browser', versions: { node: '22.0.0' } },
      configurable: true,
    });
    expect(isElectron()).toBe(false);
  });

  it('returns false without throwing when navigator is null', () => {
    clearElectronSignals();
    Object.defineProperty(globalThis, 'navigator', { value: null, configurable: true });
    expect(isElectron()).toBe(false);
  });
});
