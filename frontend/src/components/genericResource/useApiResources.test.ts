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

import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ResourceClasses } from '../../lib/k8s';
import type { ApiResource } from '../../lib/k8s/api/v2/ApiResource';
import ValidatingWebhookConfiguration from '../../lib/k8s/validatingWebhookConfiguration';
import { useResourceClass } from './useApiResources';

const resource = (overrides: Partial<ApiResource>): ApiResource => ({
  apiVersion: 'v1',
  version: 'v1',
  pluralName: 'nodes',
  singularName: 'node',
  kind: 'Node',
  isNamespaced: false,
  ...overrides,
});

describe('useResourceClass', () => {
  it('uses the dedicated class for a built-in kind', () => {
    const { result } = renderHook(() => useResourceClass(resource({})));
    expect(result.current).toBe(ResourceClasses.Node);
  });

  it('builds a generic class for a kind without a dedicated class', () => {
    const { result } = renderHook(() =>
      useResourceClass(
        resource({
          apiVersion: 'example.com/v1',
          groupName: 'example.com',
          pluralName: 'widgets',
          kind: 'Widget',
          isNamespaced: true,
        })
      )
    );
    expect(result.current?.kind).toBe('Widget');
    expect(Object.values(ResourceClasses)).not.toContain(result.current);
  });

  it('does not reuse a dedicated class for a same named kind in another group', () => {
    const { result } = renderHook(() =>
      useResourceClass(resource({ apiVersion: 'example.com/v1', groupName: 'example.com' }))
    );
    expect(result.current).not.toBe(ResourceClasses.Node);
  });

  it('uses a dedicated class that ResourceClasses does not list', () => {
    const { result } = renderHook(() =>
      useResourceClass(
        resource({
          apiVersion: 'admissionregistration.k8s.io/v1',
          groupName: 'admissionregistration.k8s.io',
          pluralName: 'validatingwebhookconfigurations',
          kind: 'ValidatingWebhookConfiguration',
        })
      )
    );
    expect(result.current).toBe(ValidatingWebhookConfiguration);
  });
});
