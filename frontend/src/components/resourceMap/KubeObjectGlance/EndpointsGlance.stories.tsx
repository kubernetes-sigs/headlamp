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
import Endpoints, { type KubeEndpointSubset } from '../../../lib/k8s/endpoints';
import { TestContext } from '../../../test';
import { EndpointsGlance } from './EndpointsGlance';

export default {
  title: 'resourceMap/KubeObjectGlance/EndpointsGlance',
  component: EndpointsGlance,
  decorators: [
    Story => (
      <TestContext>
        <Story />
      </TestContext>
    ),
  ],
} as Meta<typeof EndpointsGlance>;

const Template: StoryFn<typeof EndpointsGlance> = args => <EndpointsGlance {...args} />;

function createEndpoints(subsets: KubeEndpointSubset[]): Endpoints {
  return new Endpoints({
    apiVersion: 'v1',
    kind: 'Endpoints',
    metadata: {
      name: 'my-service',
      namespace: 'default',
      uid: 'endpoints-uid',
      creationTimestamp: '2026-01-01T00:00:00Z',
      resourceVersion: '1',
    },
    subsets,
  });
}

function address(ip: string) {
  return { hostname: '', ip };
}

const httpPort = { name: 'http', appProtocol: 'http', port: 8080, protocol: 'TCP' };

export const SingleSubset = Template.bind({});
SingleSubset.args = {
  endpoints: createEndpoints([
    { addresses: [address('10.244.0.5'), address('10.244.1.7')], ports: [httpPort] },
  ]),
};

export const MultipleSubsets = Template.bind({});
MultipleSubsets.args = {
  endpoints: createEndpoints([
    { addresses: [address('10.244.0.5')], ports: [httpPort] },
    {
      addresses: [address('10.244.2.3')],
      ports: [{ name: 'metrics', appProtocol: '', port: 9090, protocol: 'TCP' }],
    },
  ]),
};

export const NoReadyAddresses = Template.bind({});
NoReadyAddresses.args = {
  endpoints: createEndpoints([{ notReadyAddresses: [address('10.244.0.5')], ports: [httpPort] }]),
};

export const NoSubsets = Template.bind({});
NoSubsets.args = {
  endpoints: createEndpoints([]),
};
