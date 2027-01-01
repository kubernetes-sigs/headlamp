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
import { describe, expect, it, vi } from 'vitest';
import Service from '../../lib/k8s/service';
import { TestContext } from '../../test';
import ServiceList from './List';

const { renderList } = vi.hoisted(() => ({ renderList: vi.fn() }));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: unknown) => {
    renderList(props);
    return null;
  },
}));

describe('Service list Cluster IP column', () => {
  const cases: [string[] | undefined, string, string][] = [
    [['10.96.0.20', 'fd00::20'], '10.96.0.20', '10.96.0.20, fd00::20'],
    [['fd00::20', '10.96.0.20'], 'fd00::20', 'fd00::20, 10.96.0.20'],
    [['10.96.0.20'], '10.96.0.20', '10.96.0.20'],
    [undefined, '10.96.0.20', '10.96.0.20'],
    [[], 'None', 'None'],
    [undefined, '', ''],
  ];

  it.each(cases)('displays clusterIPs %j with clusterIP %s', (clusterIPs, clusterIP, expected) => {
    const service = Service.getBaseObject();
    service.spec.clusterIP = clusterIP;
    service.spec.clusterIPs = clusterIPs;

    render(
      <TestContext>
        <ServiceList />
      </TestContext>
    );

    const columns = renderList.mock.lastCall?.[0].columns;
    const column = columns.find(
      (item: { id?: string } | string) => typeof item === 'object' && item.id === 'clusterIP'
    );
    expect(column.getValue(new Service(service))).toBe(expected);
    expect(column.copyable).toBe(true);
  });
});
