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
import { KubeHTTPRoute } from '../../lib/k8s/httpRoute';
import { API_BASE, TestContext } from '../../test';
import HTTPRouteDetails from './HTTPRouteDetails';
import { DEFAULT_HTTP_ROUTE, EMPTY_HTTP_ROUTE } from './storyHelper';

export default {
  title: 'HTTPRoute/DetailsView',
  component: HTTPRouteDetails,
  argTypes: {},
  decorators: [
    Story => {
      return (
        <TestContext routerMap={{ name: 'default-httproute' }}>
          <Story />
        </TestContext>
      );
    },
  ],
  parameters: {
    msw: {
      handlers: {
        story: [],
        storyBase: [
          http.get(`${API_BASE}/apis/gateway.networking.k8s.io/v1/httproutes`, () =>
            HttpResponse.json({})
          ),
          http.get(`${API_BASE}/apis/gateway.networking.k8s.io/v1beta1/httproutes`, () =>
            HttpResponse.error()
          ),
          http.get(
            `${API_BASE}/apis/gateway.networking.k8s.io/v1beta1/httproutes/default-httproute`,
            () => HttpResponse.error()
          ),
          http.get(`${API_BASE}/api/v1/namespaces/default/events`, () =>
            HttpResponse.json({
              kind: 'EventList',
              items: [],
              metadata: {},
            })
          ),
          http.post(`${API_BASE}/apis/authorization.k8s.io/v1/selfsubjectaccessreviews`, () =>
            HttpResponse.json({ status: { allowed: true, reason: '', code: 200 } })
          ),
        ],
      },
    },
  },
} as Meta;

const Template: StoryFn = () => {
  return <HTTPRouteDetails />;
};

export const Basic = Template.bind({});
Basic.args = {
  httpRouteJson: DEFAULT_HTTP_ROUTE,
};
Basic.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/apis/gateway.networking.k8s.io/v1/httproutes/default-httproute`, () =>
          HttpResponse.json(DEFAULT_HTTP_ROUTE)
        ),
      ],
    },
  },
};

export const Empty = Template.bind({});
Empty.args = {
  httpRouteJson: EMPTY_HTTP_ROUTE,
};
Empty.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/apis/gateway.networking.k8s.io/v1/httproutes/default-httproute`, () =>
          HttpResponse.json(EMPTY_HTTP_ROUTE)
        ),
      ],
    },
  },
};

// The first rule sets both timeouts, the second only the request timeout, and
// the third none, so its row is hidden.
const HTTP_ROUTE_WITH_TIMEOUTS: KubeHTTPRoute = {
  ...DEFAULT_HTTP_ROUTE,
  spec: {
    ...DEFAULT_HTTP_ROUTE.spec,
    rules: [
      {
        name: 'api',
        matches: [{ path: { type: 'PathPrefix', value: '/api' } }],
        backendRefs: [{ group: '', kind: 'Service', name: 'api', port: 8080, weight: 1 }],
        timeouts: { request: '10s', backendRequest: '2s' },
      },
      {
        name: 'uploads',
        matches: [{ path: { type: 'PathPrefix', value: '/uploads' } }],
        backendRefs: [{ group: '', kind: 'Service', name: 'uploads', port: 8080, weight: 1 }],
        timeouts: { request: '5m' },
      },
      {
        name: 'web',
        backendRefs: [{ group: '', kind: 'Service', name: 'web', port: 80, weight: 1 }],
      },
    ],
  },
};

export const WithTimeouts = Template.bind({});
WithTimeouts.args = {
  httpRouteJson: HTTP_ROUTE_WITH_TIMEOUTS,
};
WithTimeouts.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/apis/gateway.networking.k8s.io/v1/httproutes/default-httproute`, () =>
          HttpResponse.json(HTTP_ROUTE_WITH_TIMEOUTS)
        ),
      ],
    },
  },
};
