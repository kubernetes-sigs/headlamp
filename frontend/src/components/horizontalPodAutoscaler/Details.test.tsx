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
import { TestContext } from '../../test';
import HpaDetails, { scalingPolicyText } from './Details';

const { mockDetailsGrid } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn(),
}));

vi.mock('../../lib/k8s/hpa', () => ({
  default: { kind: 'HorizontalPodAutoscaler' },
}));

vi.mock('../common/Link', () => ({
  default: ({ children }: any) => <a href="/reference">{children}</a>,
}));

vi.mock('../common/SimpleTable', () => ({
  default: () => null,
}));

vi.mock('../common/SectionBox', () => ({
  default: () => null,
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
  ConditionsSection: () => null,
}));

const hpa = {
  referenceObject: { kind: 'Deployment', metadata: { name: 'web' } },
  metrics: () => [{ definition: 'cpu', value: '50%/80%' }],
  spec: { minReplicas: 1, maxReplicas: 5 },
  status: { currentReplicas: 2, desiredReplicas: 3, lastScaleTime: undefined },
  jsonData: {},
} as any;

describe('HpaDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
  });

  it('passes the route params and withEvents to DetailsGrid', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-hpa' }}>
        <HpaDetails />
      </TestContext>
    );

    expect(mockDetailsGrid).toHaveBeenCalled();
    const props = mockDetailsGrid.mock.calls[0][0];
    expect(props.name).toBe('my-hpa');
    expect(props.namespace).toBe('default');
    expect(props.withEvents).toBe(true);
  });

  it('exposes the min/max replicas in extraInfo', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-hpa' }}>
        <HpaDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const byName = Object.fromEntries(
      props.extraInfo(hpa).map((f: any) => [String(f.name).split('|').pop(), f.value])
    );

    expect(byName['MinReplicas']).toBe(1);
    expect(byName['MaxReplicas']).toBe(5);
  });

  it('hides MinReplicas when spec.minReplicas is undefined but shows 0', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-hpa' }}>
        <HpaDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const withoutMin = { ...hpa, spec: { maxReplicas: 5 } };
    const withoutMinByName = Object.fromEntries(
      props.extraInfo(withoutMin).map((f: any) => [String(f.name).split('|').pop(), f])
    );
    expect(withoutMinByName['MinReplicas'].hide).toBe(true);

    const zeroMin = { ...hpa, spec: { minReplicas: 0, maxReplicas: 5 } };
    const zeroMinByName = Object.fromEntries(
      props.extraInfo(zeroMin).map((f: any) => [String(f.name).split('|').pop(), f])
    );
    expect(zeroMinByName['MinReplicas'].hide).toBe(false);
    expect(zeroMinByName['MinReplicas'].value).toBe(0);
  });

  it('renders a raw target reference as plain text after a group mismatch', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-hpa' }}>
        <HpaDetails />
      </TestContext>
    );
    const mismatchedHpa = {
      ...hpa,
      referenceObject: null,
      spec: {
        ...hpa.spec,
        scaleTargetRef: {
          apiVersion: 'example.com/v1',
          kind: 'Deployment',
          name: 'custom-deployment',
        },
      },
    };

    const props = mockDetailsGrid.mock.calls[0][0];
    const reference = props
      .extraInfo(mismatchedHpa)
      .find((field: any) => field.name.includes('Reference'));

    expect(reference.value).toBe('Deployment/custom-deployment');
  });

  it('hides the Last Scale Time row when there is no scale time', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-hpa' }}>
        <HpaDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const lastScale = props.extraInfo(hpa).find((f: any) => f.name.includes('Last Scale Time'));
    expect(lastScale.hide).toBe(true);
  });

  it('safely handles resources with undefined status and spec in extraInfo', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-hpa' }}>
        <HpaDetails />
      </TestContext>
    );

    const emptyHpa = {
      metrics: () => [],
      jsonData: {},
    } as any;

    const props = mockDetailsGrid.mock.calls[0][0];
    const extraRows = props.extraInfo(emptyHpa);
    expect(extraRows).toBeDefined();

    const byName = Object.fromEntries(
      extraRows.map((f: any) => [String(f.name).split('|').pop(), f])
    );

    expect(byName['MinReplicas'].value).toBeUndefined();
    expect(byName['MaxReplicas'].value).toBeUndefined();
    expect(byName['Deployment pods'].value).toBe('0 current / 0 desired');
    expect(byName['Last Scale Time'].hide).toBe(true);
    expect(byName['Reference'].value).toBe('-');
  });

  it('adds the scaling behavior section only when spec.behavior has rules', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'web-hpa' }}>
        <HpaDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const sectionIds = (item: any) => props.extraSections(item).map((s: any) => s.id);

    expect(sectionIds(hpa)).not.toContain('headlamp.hpa-scaling-behavior');
    expect(
      sectionIds({
        ...hpa,
        spec: { ...hpa.spec, behavior: { scaleDown: { stabilizationWindowSeconds: 300 } } },
      })
    ).toContain('headlamp.hpa-scaling-behavior');
  });

  it('describes pod and percent scaling policies', () => {
    const t = (key: string, opts: any) =>
      key
        .split('|')
        .pop()!
        .replace(/{{ (\w+) }}/g, (_m: string, name: string) => String(opts[name]));

    expect(scalingPolicyText({ type: 'Pods', value: 4, periodSeconds: 60 }, t)).toBe(
      '4 pods per 60s'
    );
    expect(scalingPolicyText({ type: 'Percent', value: 100, periodSeconds: 15 }, t)).toBe(
      '100% per 15s'
    );
  });
});
