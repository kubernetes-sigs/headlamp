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
import CompositePodGroup from '../../lib/k8s/compositePodGroup';
import { TestContext } from '../../test';
import CompositePodGroupDetails from './Details';

const { mockDetailsGrid } = vi.hoisted(() => ({ mockDetailsGrid: vi.fn() }));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
  ConditionsSection: ({ resource }: any) => <div data-resource={resource?.metadata?.name} />,
}));

vi.mock('./ChildGroups', () => ({
  default: ({ parent }: any) => <div data-parent={parent?.metadata?.name} />,
}));

function renderDetails(props: { name?: string; namespace?: string; cluster?: string } = {}) {
  render(
    <TestContext routerMap={{ namespace: 'inference', name: 'llm-serving-root' }}>
      <CompositePodGroupDetails {...props} />
    </TestContext>
  );
  return mockDetailsGrid.mock.calls[0][0];
}

describe('CompositePodGroupDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
  });

  it('forwards route and explicit props to DetailsGrid', () => {
    const props = renderDetails({ cluster: 'prod-cluster' });
    expect(props.resourceType).toBe(CompositePodGroup);
    expect(props.name).toBe('llm-serving-root');
    expect(props.namespace).toBe('inference');
    expect(props.cluster).toBe('prod-cluster');
    expect(props.withEvents).toBe(true);
  });

  it('renders full metadata rows, links, and hides Parent on root composite group', () => {
    const props = renderDetails();
    const item = new CompositePodGroup(
      {
        apiVersion: 'scheduling.k8s.io/v1alpha3',
        kind: 'CompositePodGroup',
        metadata: {
          name: 'llm-serving-root',
          namespace: 'inference',
          creationTimestamp: '2026-01-01T00:00:00Z',
          uid: 'cpg-root-uid',
        },
        spec: {
          schedulingPolicy: { gang: { minGroupCount: 2 } },
          workloadRef: { workloadName: 'llm-serving', templateName: 'serving' },
          schedulingConstraints: {
            topology: [{ key: 'topology.kubernetes.io/zone' }, { key: 'kubernetes.io/hostname' }],
          },
          disruptionMode: { all: {} },
          priorityClassName: 'high-priority',
          priority: 0,
          preemptionPolicy: 'PreemptLowerPriority',
        },
      },
      'prod-cluster'
    );

    const rows = props.extraInfo(item);
    const byName = Object.fromEntries(rows.map((r: any) => [r.name, r]));

    expect(byName.Policy).toMatchObject({ value: 'Gang', hide: false });
    expect(byName['Min Group Count']).toMatchObject({ value: 2, hide: false });
    expect(byName['Composite Pod Group Template Name']).toMatchObject({
      value: 'serving',
      hide: false,
    });
    expect(byName.Parent.hide).toBe(true);
    expect(byName['Disruption Mode']).toMatchObject({ value: 'All', hide: false });
    expect(byName.Priority).toMatchObject({ value: 0, hide: false });
    expect(byName['Preemption Policy']).toMatchObject({
      value: 'PreemptLowerPriority',
      hide: false,
    });
    expect(byName['Topology Keys']).toMatchObject({
      value: 'topology.kubernetes.io/zone, kubernetes.io/hostname',
      hide: false,
    });

    expect(byName.Workload.hide).toBe(false);
    expect(byName.Workload.value.props).toMatchObject({
      routeName: 'Workload',
      params: { namespace: 'inference', name: 'llm-serving' },
      activeCluster: 'prod-cluster',
    });

    expect(byName['Priority Class'].hide).toBe(false);
    expect(byName['Priority Class'].value.props).toMatchObject({
      routeName: 'priorityClass',
      params: { name: 'high-priority' },
      activeCluster: 'prod-cluster',
    });
  });

  it('shows Parent link on nested composite group and preserves numeric zero counts', () => {
    const props = renderDetails();
    const child = new CompositePodGroup(
      {
        apiVersion: 'scheduling.k8s.io/v1alpha3',
        kind: 'CompositePodGroup',
        metadata: {
          name: 'llm-serving-prefill',
          namespace: 'inference',
          creationTimestamp: '2026-01-01T00:00:00Z',
          uid: 'cpg-child-uid',
        },
        spec: {
          schedulingPolicy: { gang: { minGroupCount: 0 } },
          workloadRef: { workloadName: 'llm-serving', templateName: 'prefill' },
          parentCompositePodGroupName: 'llm-serving-root',
          disruptionMode: { single: {} },
        },
      },
      'prod-cluster'
    );

    const byName = Object.fromEntries(props.extraInfo(child).map((r: any) => [r.name, r]));
    expect(byName['Min Group Count']).toMatchObject({ value: 0, hide: false });
    expect(byName['Disruption Mode']).toMatchObject({ value: 'Single', hide: false });
    expect(byName.Parent.hide).toBe(false);
    expect(byName.Parent.value.props).toMatchObject({
      routeName: 'CompositePodGroup',
      params: { namespace: 'inference', name: 'llm-serving-root' },
      activeCluster: 'prod-cluster',
    });
  });

  it('handles undefined item, omitted spec, and builds extra sections cleanly', () => {
    const props = renderDetails();
    expect(props.extraInfo(undefined)).toBeUndefined();
    expect(props.extraSections(undefined)).toBeUndefined();

    const minimal = new CompositePodGroup({
      apiVersion: 'scheduling.k8s.io/v1alpha3',
      kind: 'CompositePodGroup',
      metadata: {
        name: 'empty-cpg',
        namespace: 'default',
        creationTimestamp: '2026-01-01T00:00:00Z',
        uid: 'cpg-empty-uid',
      },
    } as any);

    const rows = props.extraInfo(minimal);
    expect(rows.every((r: any) => r.hide === true)).toBe(true);

    const sections = props.extraSections(minimal);
    expect(sections.map((s: any) => s.id)).toEqual([
      'headlamp.compositepodgroup-children',
      'headlamp.compositepodgroup-conditions',
    ]);
    expect(sections[0].section.props.parent).toBe(minimal);
    expect(sections[1].section.props.resource).toBe(minimal.jsonData);
  });
});
