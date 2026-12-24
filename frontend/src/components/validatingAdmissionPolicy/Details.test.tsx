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
import { TestContext } from '../../test';
import ValidatingAdmissionPolicyDetails from './Details';

const { mockDetailsGrid } = vi.hoisted(() => ({ mockDetailsGrid: vi.fn() }));

vi.mock('../../lib/k8s/validatingAdmissionPolicy', () => ({
  default: { kind: 'ValidatingAdmissionPolicy' },
}));
vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => (mockDetailsGrid(props), null),
  ConditionsTable: () => null,
}));

describe('ValidatingAdmissionPolicyDetails', () => {
  it('handles policy with undefined spec safely without throwing', () => {
    render(
      <TestContext routerMap={{ name: 'my-policy' }}>
        <ValidatingAdmissionPolicyDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const minimalPolicy: any = { metadata: { name: 'my-policy' }, jsonData: {} };

    expect(() => props.extraInfo(minimalPolicy)).not.toThrow();
    expect(props.extraInfo(minimalPolicy)).toBeDefined();

    expect(() => props.extraSections(minimalPolicy)).not.toThrow();
    const sections = props.extraSections(minimalPolicy);
    const data = sections.slice(0, 3).map((s: any) => s.section.props.children.props.data);
    expect(data).toEqual([[], [], []]);
  });

  it('handles null resourceRules and excludeResourceRules safely without throwing', () => {
    render(
      <TestContext routerMap={{ name: 'my-policy' }}>
        <ValidatingAdmissionPolicyDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const policyWithNullRules: any = {
      metadata: { name: 'my-policy' },
      spec: {
        matchConstraints: {
          resourceRules: null,
          excludeResourceRules: null,
        },
      },
    };

    expect(() => props.extraSections(policyWithNullRules)).not.toThrow();
    const sections = props.extraSections(policyWithNullRules);
    expect(sections[1].section.props.children.props.data).toEqual([]);
  });

  it('shows only selectors that narrow the match and variables when there are some', () => {
    render(
      <TestContext routerMap={{ name: 'my-policy' }}>
        <ValidatingAdmissionPolicyDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const rowsByName = (policy: any) =>
      Object.fromEntries(props.extraInfo(policy).map((row: any) => [row.name, row]));
    const variablesSection = (policy: any) =>
      props
        .extraSections(policy)
        .find((s: any) => s.id === 'headlamp.validating-admission-policy-variables').section;

    // What the API server stores when the policy leaves the selectors out.
    const defaulted: any = {
      metadata: { name: 'my-policy' },
      spec: {
        matchConstraints: { matchPolicy: 'Equivalent', namespaceSelector: {}, objectSelector: {} },
      },
    };
    let rows = rowsByName(defaulted);
    expect(rows['Match Policy'].hide).toBe(false);
    expect(rows['Namespace Selector'].hide).toBe(true);
    expect(rows['Object Selector'].hide).toBe(true);
    expect(variablesSection(defaulted)).toBe(false);

    const narrowed: any = {
      metadata: { name: 'my-policy' },
      spec: {
        matchConstraints: {
          namespaceSelector: { matchLabels: { team: 'a' } },
          objectSelector: { matchExpressions: [{ key: 'skip', operator: 'DoesNotExist' }] },
        },
        variables: [{ name: 'image', expression: "'proxy:1.0'" }],
      },
    };
    rows = rowsByName(narrowed);
    expect(rows['Namespace Selector'].hide).toBe(false);
    expect(rows['Object Selector'].hide).toBe(false);
    expect(variablesSection(narrowed).props.children.props.data).toEqual(narrowed.spec.variables);
  });
});
