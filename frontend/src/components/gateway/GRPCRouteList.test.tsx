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
import GRPCRoute from '../../lib/k8s/grpcRoute';
import { TestContext } from '../../test';
import GRPCRouteList from './GRPCRouteList';
import { DEFAULT_GRPC_ROUTE } from './storyHelper';

const mockListView = vi.hoisted(() => vi.fn());

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

function hostnamesColumn() {
  render(
    <TestContext>
      <GRPCRouteList />
    </TestContext>
  );
  return mockListView.mock.calls[0][0].columns.find((column: any) => column.id === 'hostnames');
}

describe('GRPCRouteList', () => {
  beforeEach(() => {
    mockListView.mockReset();
  });

  it('shows all hostnames of a route', () => {
    const column = hostnamesColumn();
    const route = new GRPCRoute(DEFAULT_GRPC_ROUTE);

    expect(column.getValue(route)).toBe('grpc.example.com, api.example.com');
    const { container } = render(column.render(route));
    expect(container).toHaveTextContent('grpc.example.com, api.example.com');
  });

  it.each([
    ['hostnames', { ...DEFAULT_GRPC_ROUTE, spec: {} }],
    ['a spec', { ...DEFAULT_GRPC_ROUTE, spec: undefined }],
  ])('leaves the cell empty for a route without %s', (_missing, json) => {
    const column = hostnamesColumn();
    const route = new GRPCRoute(json as any);

    expect(column.getValue(route)).toBe('');
    const { container } = render(column.render(route));
    expect(container).toBeEmptyDOMElement();
  });
});
