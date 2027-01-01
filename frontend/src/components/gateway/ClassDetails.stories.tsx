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
import Details from './ClassDetails';
import { DEFAULT_GATEWAY_CLASS } from './storyHelper';

export default {
  title: 'GatewayClass/DetailsView',
  component: Details,
  argTypes: {},
  decorators: [
    Story => {
      return (
        <TestContext routerMap={{ name: 'default-gateway-class' }}>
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
          http.get(`${API_BASE}/apis/gateway.networking.k8s.io/v1/gatewayclasses`, () =>
            HttpResponse.json({})
          ),
          http.get(`${API_BASE}/apis/gateway.networking.k8s.io/v1beta1/gatewayclasses`, () =>
            HttpResponse.error()
          ),
          http.get(
            `${API_BASE}/apis/gateway.networking.k8s.io/v1beta1/gatewayclasses/default-gateway-class`,
            () => HttpResponse.error()
          ),
          http.get(`${API_BASE}/api/v1/namespaces/default/events`, () =>
            HttpResponse.json({
              kind: 'EventList',
              items: [],
              metadata: {},
            })
          ),
          http.get(
            `${API_BASE}/apis/gateway.networking.k8s.io/v1/gatewayclasses/default-gateway-class`,
            () => HttpResponse.json(DEFAULT_GATEWAY_CLASS)
          ),
        ],
      },
    },
  },
} as Meta;

const Template: StoryFn = () => {
  return <Details />;
};

export const Basic = Template.bind({});
Basic.args = {
  gatewayJson: DEFAULT_GATEWAY_CLASS,
};

export const WithDescriptionAndParameters = Template.bind({});
WithDescriptionAndParameters.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(
          `${API_BASE}/apis/gateway.networking.k8s.io/v1/gatewayclasses/default-gateway-class`,
          () =>
            HttpResponse.json({
              ...DEFAULT_GATEWAY_CLASS,
              spec: {
                ...DEFAULT_GATEWAY_CLASS.spec,
                description: 'Internet-facing load balancers',
                parametersRef: {
                  group: 'gateway.example.com',
                  kind: 'GatewayConfig',
                  name: 'internet-facing',
                  namespace: 'gateway-system',
                },
              },
            })
        ),
      ],
    },
  },
};

/** A class whose controller reports the features it supports. */
export const WithSupportedFeatures = Template.bind({});
WithSupportedFeatures.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/events`, () =>
          HttpResponse.json({ kind: 'EventList', items: [], metadata: {} })
        ),
        http.get(
          `${API_BASE}/apis/gateway.networking.k8s.io/v1/gatewayclasses/default-gateway-class`,
          () =>
            HttpResponse.json({
              ...DEFAULT_GATEWAY_CLASS,
              metadata: { ...DEFAULT_GATEWAY_CLASS.metadata, namespace: undefined },
              status: {
                supportedFeatures: [
                  { name: 'Gateway' },
                  { name: 'GRPCRoute' },
                  { name: 'HTTPRoute' },
                  { name: 'HTTPRouteQueryParamMatching' },
                  { name: 'ReferenceGrant' },
                ],
              },
            })
        ),
      ],
    },
  },
};
