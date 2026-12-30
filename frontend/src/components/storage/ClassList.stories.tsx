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
import ListView from './ClassList';
import {
  BASE_SC,
  BASE_SC_EXPLICIT_EXPANDABLE,
  BASE_SC_EXPLICIT_NON_EXPANDABLE,
} from './storyHelper';

export default {
  title: 'StorageClass/ListView',
  component: ListView,
  argTypes: {},
  decorators: [
    Story => {
      return (
        <TestContext>
          <Story />
        </TestContext>
      );
    },
  ],
} as Meta;

const Template: StoryFn = () => {
  return <ListView />;
};

export const Items = Template.bind({});
Items.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/apis/storage.k8s.io/v1/storageclasses`, () =>
          HttpResponse.json({
            kind: 'StorageClassList',
            items: [BASE_SC_EXPLICIT_EXPANDABLE, BASE_SC_EXPLICIT_NON_EXPANDABLE, BASE_SC],
            metadata: {},
          })
        ),
      ],
    },
  },
};

const DEFAULT_ANNOTATION = {
  'storageclass.kubernetes.io/is-default-class': 'true',
};

export const MultipleDefaults = Template.bind({});
MultipleDefaults.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/apis/storage.k8s.io/v1/storageclasses`, () =>
          HttpResponse.json({
            kind: 'StorageClassList',
            items: [
              {
                ...BASE_SC,
                metadata: {
                  ...BASE_SC.metadata,
                  uid: '10',
                  name: 'old-default',
                  creationTimestamp: '2023-01-01T00:00:00Z',
                  annotations: DEFAULT_ANNOTATION,
                },
              },
              {
                ...BASE_SC,
                metadata: {
                  ...BASE_SC.metadata,
                  uid: '11',
                  name: 'newer-default-b',
                  creationTimestamp: '2024-06-15T12:00:00Z',
                  annotations: DEFAULT_ANNOTATION,
                },
              },
              {
                ...BASE_SC,
                metadata: {
                  ...BASE_SC.metadata,
                  uid: '12',
                  name: 'newer-default-a',
                  creationTimestamp: '2024-06-15T12:00:00Z',
                  annotations: DEFAULT_ANNOTATION,
                },
              },
              {
                ...BASE_SC,
                metadata: {
                  ...BASE_SC.metadata,
                  uid: '13',
                  name: 'non-default',
                  creationTimestamp: '2025-01-01T00:00:00Z',
                },
              },
            ],
            metadata: {},
          })
        ),
      ],
    },
  },
};
