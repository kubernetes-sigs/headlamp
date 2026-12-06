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

import { expect, it, vi } from 'vitest';

it('invalidates two tabs without broadcasting received notifications', async () => {
  const channels: any[] = [];
  class Channel {
    onmessage?: (event: { data: unknown }) => void;
    constructor(public name: string) {
      channels.push(this);
    }
    postMessage = vi.fn((data: unknown) => {
      channels
        .filter(other => other !== this && other.name === this.name)
        .forEach(other => other.onmessage?.({ data }));
    });
  }
  const original = window.BroadcastChannel;
  Object.defineProperty(window, 'BroadcastChannel', { configurable: true, value: Channel });
  try {
    vi.resetModules();
    const tabA = await import('./schemaCacheInvalidation');
    vi.resetModules();
    const tabB = await import('./schemaCacheInvalidation');
    const a = vi.fn();
    const b = vi.fn();
    const removeA = tabA.onSchemaCacheInvalidation(a);
    const removeB = tabB.onSchemaCacheInvalidation(b);
    tabA.broadcastSchemaInvalidation('same-metadata');
    expect(a).toHaveBeenCalledWith('same-metadata');
    expect(b).toHaveBeenCalledWith('same-metadata');
    expect(channels[0].postMessage).toHaveBeenCalledTimes(1);
    expect(channels[1].postMessage).not.toHaveBeenCalled();
    tabB.broadcastSchemaInvalidation();
    expect(a).toHaveBeenLastCalledWith(undefined);
    removeA();
    removeB();
  } finally {
    Object.defineProperty(window, 'BroadcastChannel', { configurable: true, value: original });
    vi.resetModules();
  }
});
