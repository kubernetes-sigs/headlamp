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
import { delay, http, HttpResponse } from 'msw';
import { API_BASE, TestContext } from '../../test';
import Details from './Details';
import {
  BASE_BINARY_DATA_AND_DATA_CONFIG_MAP,
  BASE_BINARY_DATA_CONFIG_MAP,
  BASE_DATA_CONFIG_MAP,
  BASE_EMPTY_CONFIG_MAP,
  IMMUTABLE_CONFIG_MAP,
} from './storyHelper';

export default {
  title: 'ConfigMap/DetailsView',
  component: Details,
  argTypes: {},
  decorators: [
    Story => {
      return (
        <TestContext routerMap={{ name: 'my-cm' }}>
          <Story />
        </TestContext>
      );
    },
  ],
  parameters: {
    msw: {
      handlers: {
        storyBase: [
          http.get(`${API_BASE}/api/v1/configmaps`, () => HttpResponse.error()),
          http.get(`${API_BASE}/api/v1/namespaces/default/events`, () =>
            HttpResponse.json({
              kind: 'EventList',
              items: [],
              metadata: {},
            })
          ),
        ],
      },
    },
  },
} as Meta;

const Template: StoryFn = () => {
  return <Details />;
};

export const Empty = Template.bind({});
Empty.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/configmaps/my-cm`, () =>
          HttpResponse.json(BASE_EMPTY_CONFIG_MAP)
        ),
      ],
    },
  },
};

export const WithBinaryData = Template.bind({});
WithBinaryData.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/configmaps/my-cm`, () =>
          HttpResponse.json(BASE_BINARY_DATA_CONFIG_MAP)
        ),
      ],
    },
  },
};

export const WithBinaryDataAndData = Template.bind({});
WithBinaryDataAndData.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/configmaps/my-cm`, () =>
          HttpResponse.json(BASE_BINARY_DATA_AND_DATA_CONFIG_MAP)
        ),
      ],
    },
  },
};

export const WithData = Template.bind({});
WithData.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/configmaps/my-cm`, () =>
          HttpResponse.json(BASE_DATA_CONFIG_MAP)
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
        http.get(`${API_BASE}/api/v1/configmaps/my-cm`, async () => {
          await delay('infinite');
          return HttpResponse.json(BASE_DATA_CONFIG_MAP);
        }),
      ],
    },
  },
};

export const Error = Template.bind({});
Error.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/configmaps/my-cm`, () =>
          HttpResponse.json({ message: 'User cannot get configmaps' }, { status: 403 })
        ),
      ],
    },
  },
};

export const Immutable = Template.bind({});
Immutable.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/configmaps/my-cm`, () =>
          HttpResponse.json(IMMUTABLE_CONFIG_MAP)
        ),
      ],
    },
  },
};
