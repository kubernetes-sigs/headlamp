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

/// <reference types="@testing-library/jest-dom" />
import * as jestDomMatchers from '@testing-library/jest-dom/matchers';
import indexeddb from 'fake-indexeddb';
import { initTestI18n } from './test/i18n';
import { expect } from './test/testRunner';

expect.extend(jestDomMatchers);
(globalThis as any).jest = testRunner;
Object.defineProperty(process, 'type', { configurable: true, value: 'worker' });
await import('jest-canvas-mock');
await initTestI18n();

// xterm initializes canvas APIs during module setup, so install the canvas mock
// here once for the entire Rstest environment instead of per test file.

// nock v14 uses @mswjs/interceptors, which calls `new Request(url, init)` internally when
// intercepting a fetch. In jsdom v24+, globalThis.Request wraps undici's native Request,
// whose WebIDL validator requires init.signal to be an instance of undici's own AbortSignal.
// jsdom installs its own AbortController, so signals created
// with `new AbortController()` in test code are jsdom AbortSignals that fail that check.
// This Proxy wraps Request construction: if the call fails with an AbortSignal type error,
// it retries without the signal so nock can normalise the request. All other behaviour is
// unchanged. setupFiles run before test-file imports, so this patch is in place before nock
// patches globalThis.fetch.
if (typeof Request !== 'undefined') {
  const OriginalRequest = globalThis.Request;
  globalThis.Request = new Proxy(OriginalRequest, {
    construct(target, args, newTarget) {
      const [input, init] = args as [RequestInfo | URL, RequestInit | undefined];
      if (init?.signal) {
        try {
          return Reflect.construct(target, args, newTarget);
        } catch (e: unknown) {
          if (e instanceof TypeError && (e as TypeError).message.includes('AbortSignal')) {
            return Reflect.construct(
              target,
              [input, { ...init, signal: undefined }, ...args.slice(2)],
              newTarget
            );
          }
          throw e;
        }
      }
      return Reflect.construct(target, args, newTarget);
    },
  });
}

globalThis.indexedDB = indexeddb;

if (typeof TextDecoder === 'undefined' && typeof require !== 'undefined') {
  (global as any).TextDecoder = require('util').TextDecoder;
}
if (typeof TextEncoder === 'undefined' && typeof require !== 'undefined') {
  (global as any).TextEncoder = require('util').TextEncoder;
}
if (typeof ResizeObserver === 'undefined' && typeof require !== 'undefined') {
  (global as any).ResizeObserver = require('resize-observer-polyfill');
}

globalThis.Worker = class {
  postMessage() {}
} as any;

if (globalThis.window) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: testRunner.fn().mockImplementation(query => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: testRunner.fn(), // Deprecated
      removeListener: testRunner.fn(), // Deprecated
      addEventListener: testRunner.fn(),
      removeEventListener: testRunner.fn(),
      dispatchEvent: testRunner.fn(),
    })),
  });
}

const localStorageMock = (() => {
  let store: Record<string, string> = {};
  const api = {
    getItem: (key: string) => store[key] || null,
    setItem: (key: string, value: string) => {
      store[key] = value.toString();
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      store = {};
    },
  };
  // Like a real Storage, property access (e.g. `localStorage.foo = 'bar'`) reads and writes the
  // same items as getItem/setItem, so clear() also removes values written as properties.
  return new Proxy(api, {
    get(target, prop, receiver) {
      if (typeof prop !== 'string' || prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      return store[prop];
    },
    set(target, prop, value, receiver) {
      if (typeof prop !== 'string' || prop in target) {
        return Reflect.set(target, prop, value, receiver);
      }
      store[prop] = String(value);
      return true;
    },
    deleteProperty(target, prop) {
      if (typeof prop !== 'string' || prop in target) {
        return Reflect.deleteProperty(target, prop);
      }
      delete store[prop];
      return true;
    },
  });
})();

if (globalThis.window) {
  Object.defineProperty(window, 'localStorage', {
    value: localStorageMock,
    writable: true,
    configurable: true,
  });
}

beforeEach(() => {
  // Clears the database and adds some testing data.
  // Jest will wait for this promise to resolve before running tests.
  localStorage.clear();
});
