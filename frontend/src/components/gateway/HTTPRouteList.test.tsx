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

import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import HTTPRoute from '../../lib/k8s/httpRoute';
import HTTPRouteList from './HTTPRouteList';

const { mockResourceListView } = vi.hoisted(() => ({
  mockResourceListView: vi.fn(),
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockResourceListView(props);
    return null;
  },
}));

vi.mock('react-i18next', async importOriginal => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

describe('HTTPRouteList column definitions', () => {
  beforeEach(() => {
    mockResourceListView.mockReset();
  });

  it('joins multiple hostnames with ", " in getValue', () => {
    render(<HTTPRouteList />);

    const props = mockResourceListView.mock.calls[0][0];
    const httpRoute = new HTTPRoute({
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'test-route', namespace: 'default' },
      spec: { hostnames: ['a.example.com', 'b.example.com'], rules: [] },
    } as any);

    const hostnamesCol = props.columns.find((c: any) => c.id === 'hostnames');
    expect(hostnamesCol.getValue(httpRoute)).toBe('a.example.com, b.example.com');
  });
});
