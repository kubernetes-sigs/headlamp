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
import { ApiResourceList } from './ApiResourceList';

export default {
  title: 'GenericResource/ApiResourceList',
  component: ApiResourceList,
  decorators: [
    Story => (
      <TestContext urlPrefix="/c/test">
        <Story />
      </TestContext>
    ),
  ],
} as Meta;

const Template: StoryFn = () => <ApiResourceList />;

export const Items = Template.bind({});
Items.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/clusters/test/api`, () =>
          HttpResponse.json({ kind: 'APIGroupDiscoveryList', items: [] })
        ),
        http.get(`${API_BASE}/clusters/test/apis`, () =>
          HttpResponse.json({
            kind: 'APIGroupDiscoveryList',
            items: [
              {
                metadata: { name: 'flowcontrol.apiserver.k8s.io' },
                versions: [
                  {
                    version: 'v1',
                    resources: [
                      {
                        resource: 'flowschemas',
                        singularResource: 'flowschema',
                        scope: 'Cluster',
                        responseKind: { kind: 'FlowSchema' },
                        verbs: ['get', 'list', 'watch'],
                      },
                    ],
                  },
                ],
              },
              {
                metadata: { name: 'resource.k8s.io' },
                versions: [
                  {
                    version: 'v1',
                    resources: [
                      {
                        resource: 'resourceclaims',
                        singularResource: 'resourceclaim',
                        scope: 'Namespaced',
                        responseKind: { kind: 'ResourceClaim' },
                        verbs: ['get', 'list', 'watch'],
                      },
                    ],
                  },
                ],
              },
            ],
          })
        ),
      ],
    },
  },
};
