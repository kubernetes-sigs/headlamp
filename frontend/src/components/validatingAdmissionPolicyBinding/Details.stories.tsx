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
import ValidatingAdmissionPolicyBindingDetails from './Details';

const VALIDATING_ADMISSION_POLICY_BINDING = {
  apiVersion: 'admissionregistration.k8s.io/v1',
  kind: 'ValidatingAdmissionPolicyBinding',
  metadata: {
    creationTimestamp: '2025-01-01T00:00:00Z',
    generation: 1,
    name: 'label-pods-binding',
    resourceVersion: '12345',
    uid: '12345',
  },
  spec: {
    validationActions: ['Deny', 'Audit'],
    matchResources: {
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
    paramRef: {
      name: 'label-config',
      namespace: 'default',
      parameterNotFoundAction: 'Deny',
      selector: {
        matchExpressions: [
          {
            key: 'environment',
            operator: 'In',
            values: ['production', 'staging'],
          },
        ],
        matchLabels: {
          app: 'headlamp',
        },
      },
    },
    policyName: 'label-pods',
  },
};

export default {
  title: 'ValidatingAdmissionPolicyBinding/DetailsView',
  component: ValidatingAdmissionPolicyBindingDetails,
  argTypes: {},
  decorators: [
    Story => {
      return (
        <TestContext routerMap={{ name: 'label-pods-binding' }}>
          <Story />
        </TestContext>
      );
    },
  ],
} as Meta;

const Template: StoryFn = () => {
  return <ValidatingAdmissionPolicyBindingDetails />;
};

export const ValidatingAdmissionPolicyBindingDetail = Template.bind({});
ValidatingAdmissionPolicyBindingDetail.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings/label-pods-binding`,
          () => HttpResponse.json(VALIDATING_ADMISSION_POLICY_BINDING)
        ),
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1beta1/validatingadmissionpolicybindings/label-pods-binding`,
          () => HttpResponse.json(VALIDATING_ADMISSION_POLICY_BINDING)
        ),
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings`,
          () => HttpResponse.error()
        ),
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1beta1/validatingadmissionpolicybindings`,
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
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings/label-pods-binding`,
          () => new Promise(() => {})
        ),
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1beta1/validatingadmissionpolicybindings/label-pods-binding`,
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
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings/label-pods-binding`,
          () => HttpResponse.error()
        ),
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1beta1/validatingadmissionpolicybindings/label-pods-binding`,
          () => HttpResponse.error()
        ),
      ],
    },
  },
};

// A binding that applies its policy only in namespaces that opt in, and skips
// objects labelled to opt out.
const BINDING_WITH_SELECTORS = {
  ...VALIDATING_ADMISSION_POLICY_BINDING,
  spec: {
    ...VALIDATING_ADMISSION_POLICY_BINDING.spec,
    matchResources: {
      ...VALIDATING_ADMISSION_POLICY_BINDING.spec.matchResources,
      matchPolicy: 'Exact',
      namespaceSelector: {
        matchLabels: { 'sidecar-injection': 'enabled' },
      },
      objectSelector: {
        matchExpressions: [
          { key: 'sidecar.example.com/inject', operator: 'NotIn', values: ['false'] },
        ],
      },
    },
  },
};

export const WithSelectors = Template.bind({});
WithSelectors.parameters = {
  msw: {
    handlers: {
      story: [
        ...['v1', 'v1beta1'].map(version =>
          http.get(
            `${API_BASE}/apis/admissionregistration.k8s.io/${version}/validatingadmissionpolicybindings/label-pods-binding`,
            () => HttpResponse.json(BINDING_WITH_SELECTORS)
          )
        ),
        ...['v1', 'v1beta1'].map(version =>
          http.get(
            `${API_BASE}/apis/admissionregistration.k8s.io/${version}/validatingadmissionpolicybindings`,
            () => HttpResponse.error()
          )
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
