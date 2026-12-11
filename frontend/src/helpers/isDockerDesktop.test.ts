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

import { afterEach, describe, expect, it } from 'vitest';
import { isDockerDesktop } from './isDockerDesktop';

describe('isDockerDesktop', () => {
  const originalDdClient = window.ddClient;

  afterEach(() => {
    if (originalDdClient === undefined) {
      delete (window as { ddClient?: unknown }).ddClient;
    } else {
      window.ddClient = originalDdClient;
    }
  });

  it('returns false when window.ddClient is undefined', () => {
    delete (window as { ddClient?: unknown }).ddClient;

    expect(isDockerDesktop()).toBe(false);
  });

  it('returns true when window.ddClient is defined', () => {
    window.ddClient = { desktopUI: {} };

    expect(isDockerDesktop()).toBe(true);
  });

  it('returns true when window.ddClient is explicitly null', () => {
    window.ddClient = null;

    expect(isDockerDesktop()).toBe(true);
  });
});
