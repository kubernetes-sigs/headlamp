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
import HPADetails from './Details';

const mockPDB = {
  kind: 'PodDisruptionBudget',
  metadata: {
    annotations: {
      'kubectl.kubernetes.io/last-applied-configuration':
        '{"apiVersion":"policy/v1beta1","kind":"PodDisruptionBudget","metadata":{"annotations":{},"labels":{"addonmanager.kubernetes.io/mode":"Reconcile"},"name":"coredns-pdb","namespace":"kube-system"},"spec":{"minAvailable":1,"selector":{"matchLabels":{"k8s-app":"kube-dns"}}}}\n',
    },
    selfLink: '',
    creationTimestamp: '2022-10-06T05:17:14Z',
    generation: 1,
    labels: {
      'addonmanager.kubernetes.io/mode': 'Reconcile',
    },
    name: 'coredns-pdb',
    namespace: 'kube-system',
    resourceVersion: '3679611',
    uid: '80728de7-5d4f-42a2-bc4a-a8eb2a0ddabd',
  },
  spec: {
    minAvailable: 1,
    selector: {
      matchLabels: {
        'k8s-app': 'kube-dns',
      },
    },
  },
  status: {
    conditions: [
      {
        lastTransitionTime: '2022-10-17T21:56:52Z',
        message: '',
        observedGeneration: 1,
        reason: 'SufficientPods',
        status: 'True',
        type: 'DisruptionAllowed',
      },
    ],
    currentHealthy: 2,
    desiredHealthy: 1,
    disruptionsAllowed: 1,
    expectedPods: 2,
    observedGeneration: 1,
  },
};

export default {
  title: 'pdb/PDBDetailsView',
  component: HPADetails,
  argTypes: {},
  decorators: [
    Story => {
      return (
        <TestContext routerMap={{ namespace: 'my-namespace', name: 'my-endpoint' }}>
          <Story />
        </TestContext>
      );
    },
  ],
  parameters: {
    msw: {
      handlers: {
        storyBase: [
          http.get(`${API_BASE}/apis/policy/v1/namespaces/my-namespace/poddisruptionbudgets`, () =>
            HttpResponse.error()
          ),
        ],
      },
    },
  },
} as Meta;

const Template: StoryFn = () => {
  return <HPADetails />;
};

export const Default = Template.bind({});
Default.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/policy/v1/namespaces/my-namespace/poddisruptionbudgets/my-endpoint`,
          () => HttpResponse.json(mockPDB)
        ),
      ],
    },
  },
};

export const WithMatchExpressions = Template.bind({});
WithMatchExpressions.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/policy/v1/namespaces/my-namespace/poddisruptionbudgets/my-endpoint`,
          () =>
            HttpResponse.json({
              ...mockPDB,
              spec: {
                minAvailable: 1,
                selector: {
                  matchLabels: { 'k8s-app': 'kube-dns' },
                  matchExpressions: [{ key: 'tier', operator: 'In', values: ['web', 'api'] }],
                },
              },
            })
        ),
      ],
    },
  },
};

export const WithEmptySelector = Template.bind({});
WithEmptySelector.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/policy/v1/namespaces/my-namespace/poddisruptionbudgets/my-endpoint`,
          () => HttpResponse.json({ ...mockPDB, spec: { minAvailable: 1, selector: {} } })
        ),
      ],
    },
  },
};

export const WithUnhealthyPodEvictionPolicy = Template.bind({});
WithUnhealthyPodEvictionPolicy.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/policy/v1/namespaces/my-namespace/poddisruptionbudgets/my-endpoint`,
          () =>
            HttpResponse.json({
              ...mockPDB,
              spec: { ...mockPDB.spec, unhealthyPodEvictionPolicy: 'AlwaysAllow' },
            })
        ),
      ],
    },
  },
};

export const PendingStatus = Template.bind({});
PendingStatus.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/policy/v1/namespaces/my-namespace/poddisruptionbudgets/my-endpoint`,
          () => HttpResponse.json({ ...mockPDB, metadata: { ...mockPDB.metadata, generation: 2 } })
        ),
      ],
    },
  },
};

/**
 * A budget that is blocking evictions: a pod was just evicted and is still shutting
 * down, so it counts as disrupted and no further disruption is allowed.
 */
export const WithDisruptedPods = Template.bind({});
WithDisruptedPods.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/policy/v1/namespaces/my-namespace/poddisruptionbudgets/my-endpoint`,
          () =>
            HttpResponse.json({
              ...mockPDB,
              status: {
                ...mockPDB.status,
                conditions: [
                  {
                    lastTransitionTime: '2022-10-17T21:58:10Z',
                    message: '',
                    observedGeneration: 1,
                    reason: 'InsufficientPods',
                    status: 'False',
                    type: 'DisruptionAllowed',
                  },
                ],
                currentHealthy: 1,
                disruptionsAllowed: 0,
                disruptedPods: {
                  'coredns-76f75df574-8kq2v': '2022-10-17T21:58:05Z',
                },
              },
            })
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
          `${API_BASE}/apis/policy/v1/namespaces/my-namespace/poddisruptionbudgets/my-endpoint`,
          () => HttpResponse.error()
        ),
      ],
    },
  },
};
