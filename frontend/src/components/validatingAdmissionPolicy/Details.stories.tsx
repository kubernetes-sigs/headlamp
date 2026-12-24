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

import { Meta, StoryFn } from '@storybook/react';
import { http, HttpResponse } from 'msw';
import { API_BASE, TestContext } from '../../test';
import ValidatingAdmissionPolicyDetails from './Details';

const VALIDATING_ADMISSION_POLICY = {
  apiVersion: 'admissionregistration.k8s.io/v1',
  kind: 'ValidatingAdmissionPolicy',
  metadata: {
    creationTimestamp: '2025-01-01T00:00:00Z',
    generation: 1,
    name: 'label-pods',
    resourceVersion: '12345',
    uid: '12345',
  },
  spec: {
    failurePolicy: 'Fail',
    matchConditions: [
      {
        name: 'has-label',
        expression: "object.metadata.labels.exists(label, label == 'app')",
      },
    ],
    matchConstraints: {
      excludeResourceRules: [
        {
          apiGroups: [''],
          apiVersions: ['v1'],
          operations: ['DELETE'],
          resources: ['pods/status'],
          scope: 'Namespaced',
        },
      ],
      resourceRules: [
        {
          apiGroups: [''],
          apiVersions: ['v1'],
          operations: ['CREATE', 'UPDATE'],
          resources: ['pods'],
          scope: 'Namespaced',
        },
      ],
    },
    validations: [
      {
        expression: "object.metadata.labels.exists(label, label == 'team')",
        message: 'Pods must have a team label',
        reason: 'Invalid',
      },
      {
        expression: 'object.spec.containers.all(c, c.image.startsWith(params.data.registry))',
        messageExpression: "'Images must come from ' + params.data.registry",
      },
    ],
    auditAnnotations: [
      {
        key: 'image-count',
        valueExpression: "string(size(object.spec.containers)) + ' containers'",
      },
    ],
    paramKind: {
      apiVersion: 'v1',
      kind: 'ConfigMap',
    },
  },
  status: {
    conditions: [
      {
        lastTransitionTime: '2025-01-01T00:00:00Z',
        message: 'Policy is ready',
        reason: 'Ready',
        status: 'True',
        type: 'Ready',
      },
    ],
    observedGeneration: 1,
  },
};

export default {
  title: 'ValidatingAdmissionPolicy/DetailsView',
  component: ValidatingAdmissionPolicyDetails,
  argTypes: {},
  decorators: [
    Story => (
      <TestContext routerMap={{ name: 'label-pods' }}>
        <Story />
      </TestContext>
    ),
  ],
} as Meta;

const Template: StoryFn = () => {
  return <ValidatingAdmissionPolicyDetails />;
};

export const ValidatingAdmissionPolicyDetail = Template.bind({});
ValidatingAdmissionPolicyDetail.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies/label-pods`,
          () => HttpResponse.json(VALIDATING_ADMISSION_POLICY)
        ),
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1beta1/validatingadmissionpolicies/label-pods`,
          () => HttpResponse.json(VALIDATING_ADMISSION_POLICY)
        ),
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies`,
          () => HttpResponse.error()
        ),
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1beta1/validatingadmissionpolicies`,
          () => HttpResponse.error()
        ),
        http.get(`${API_BASE}/api/v1/events`, () =>
          HttpResponse.json({
            kind: 'EventList',
            items: [],
            metadata: {},
          })
        ),
      ],
    },
  },
};

export const Loading = Template.bind({});
Loading.parameters = {
  storyshots: { disable: true },
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies/label-pods`,
          () => new Promise(() => {})
        ),
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1beta1/validatingadmissionpolicies/label-pods`,
          () => new Promise(() => {})
        ),
      ],
    },
  },
};

export const Error = Template.bind({});
Error.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies/label-pods`,
          () => HttpResponse.error()
        ),
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1beta1/validatingadmissionpolicies/label-pods`,
          () => HttpResponse.error()
        ),
      ],
    },
  },
};

// A policy that only validates pods labelled for injection in namespaces that
// opt in, and computes the registry once as a variable.
const POLICY_WITH_VARIABLES_AND_SELECTORS = {
  ...VALIDATING_ADMISSION_POLICY,
  spec: {
    ...VALIDATING_ADMISSION_POLICY.spec,
    matchConstraints: {
      ...VALIDATING_ADMISSION_POLICY.spec.matchConstraints,
      matchPolicy: 'Equivalent',
      namespaceSelector: {
        matchLabels: { 'sidecar-injection': 'enabled' },
      },
      objectSelector: {
        matchExpressions: [
          { key: 'sidecar.example.com/inject', operator: 'NotIn', values: ['false'] },
        ],
      },
    },
    variables: [
      {
        name: 'registry',
        expression: "params.data.?registry.orValue('registry.example.com/')",
      },
      {
        name: 'hasSidecar',
        expression: "object.spec.containers.exists(c, c.name == 'proxy')",
      },
    ],
  },
};

export const WithVariablesAndSelectors = Template.bind({});
WithVariablesAndSelectors.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies/label-pods`,
          () => HttpResponse.json(POLICY_WITH_VARIABLES_AND_SELECTORS)
        ),
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1beta1/validatingadmissionpolicies/label-pods`,
          () => HttpResponse.json(POLICY_WITH_VARIABLES_AND_SELECTORS)
        ),
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies`,
          () => HttpResponse.error()
        ),
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1beta1/validatingadmissionpolicies`,
          () => HttpResponse.error()
        ),
        http.get(`${API_BASE}/api/v1/events`, () =>
          HttpResponse.json({
            kind: 'EventList',
            items: [],
            metadata: {},
          })
        ),
      ],
    },
  },
};
