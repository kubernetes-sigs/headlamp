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
import { createVWC } from './storyHelper';
import ValidatingWebhookConfigDetails from './ValidatingWebhookConfigDetails';

export default {
  title: 'WebhookConfiguration/ValidatingWebhookConfig/Details',
  component: ValidatingWebhookConfigDetails,
  argTypes: {},
  decorators: [
    Story => {
      return <Story />;
    },
  ],
  parameters: {
    msw: {
      handlers: {
        storyBase: [
          http.get(
            `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingwebhookconfigurations`,
            () => HttpResponse.error()
          ),
        ],
      },
    },
  },
} as Meta;

const Template: StoryFn = () => {
  return (
    <TestContext routerMap={{ name: 'my-vwc' }}>
      <ValidatingWebhookConfigDetails />;
    </TestContext>
  );
};

export const WithService = Template.bind({});
WithService.args = {
  withService: true,
};
WithService.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingwebhookconfigurations/my-vwc`,
          () => HttpResponse.json(createVWC(true))
        ),
      ],
    },
  },
};

export const WithURL = Template.bind({});
WithURL.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingwebhookconfigurations/my-vwc`,
          () => HttpResponse.json(createVWC(false))
        ),
      ],
    },
  },
};

const withExcludedVirtualResources = {
  ...createVWC(true),
  webhooks: [
    // An unaffected webhook first, so the snapshot shows the warning beside the affected one.
    createVWC(true).webhooks[0],
    {
      ...createVWC(true).webhooks[0],
      name: 'token-review-webhook.example.com',
      rules: [
        {
          apiGroups: ['authentication.k8s.io'],
          apiVersions: ['v1', 'v1beta1'],
          operations: ['CREATE'],
          resources: ['tokenreviews', 'selfsubjectreviews'],
          scope: 'Cluster',
        },
      ],
    },
  ],
};

export const WithExcludedVirtualResources = Template.bind({});
WithExcludedVirtualResources.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingwebhookconfigurations/my-vwc`,
          () => HttpResponse.json(withExcludedVirtualResources)
        ),
      ],
    },
  },
};

/** A webhook that is only called for requests matching its CEL match conditions. */
export const WithMatchConditions = Template.bind({});
WithMatchConditions.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/admissionregistration.k8s.io/v1/validatingwebhookconfigurations/my-vwc`,
          () => {
            const vwc = createVWC(true);
            return HttpResponse.json({
              ...vwc,
              webhooks: vwc.webhooks.map(webhook => ({
                ...webhook,
                matchConditions: [
                  {
                    name: 'exclude-leases',
                    expression:
                      '!(request.resource.group == "coordination.k8s.io" && request.resource.resource == "leases")',
                  },
                  {
                    name: 'exclude-kubelet-requests',
                    expression: '!("system:nodes" in request.userInfo.groups)',
                  },
                ],
              })),
            });
          }
        ),
      ],
    },
  },
};
