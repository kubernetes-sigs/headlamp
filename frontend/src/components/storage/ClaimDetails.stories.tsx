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
import Details from './ClaimDetails';
import { BASE_PVC, MODERN_PVC } from './storyHelper';

export default {
  title: 'PersistentVolumeClaim/DetailsView',
  component: Details,
  argTypes: {},
  decorators: [
    Story => {
      return (
        <TestContext routerMap={{ name: 'my-pvc' }}>
          <Story />
        </TestContext>
      );
    },
  ],
} as Meta;

const Template: StoryFn = () => {
  return <Details />;
};

const PVC_CHANGING_VOLUME_ATTRIBUTES_CLASS = {
  ...BASE_PVC,
  spec: { ...BASE_PVC.spec, volumeAttributesClassName: 'gold' },
  status: {
    ...BASE_PVC.status,
    currentVolumeAttributesClassName: 'silver',
    modifyVolumeStatus: { targetVolumeAttributesClassName: 'gold', status: 'InProgress' },
  },
};

/** The claim asks for a new VolumeAttributesClass that the volume is still switching to. */
export const WithVolumeAttributesClassChange = Template.bind({});
WithVolumeAttributesClassChange.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/persistentvolumeclaims/my-pvc`, () =>
          HttpResponse.json(PVC_CHANGING_VOLUME_ATTRIBUTES_CLASS)
        ),
        http.get(`${API_BASE}/api/v1/namespaces/default/events`, () =>
          HttpResponse.json({ kind: 'EventList', items: [], metadata: {} })
        ),
        http.get(`${API_BASE}/api/v1/persistentvolumeclaims`, () => HttpResponse.error()),
      ],
    },
  },
};

const PVC_WITH_CONDITIONS = {
  ...BASE_PVC,
  status: {
    ...BASE_PVC.status,
    conditions: [
      {
        type: 'FileSystemResizePending',
        status: 'True',
        lastProbeTime: null,
        lastTransitionTime: '2023-04-27T20:31:27Z',
        message:
          'Waiting for user to (re-)start a pod to finish file system resize of volume on node.',
      },
    ],
  },
};

/** The volume has grown, but the file system on it is only resized once a pod uses the claim. */
export const WithConditions = Template.bind({});
WithConditions.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/persistentvolumeclaims/my-pvc`, () =>
          HttpResponse.json(PVC_WITH_CONDITIONS)
        ),
        http.get(`${API_BASE}/api/v1/namespaces/default/events`, () =>
          HttpResponse.json({ kind: 'EventList', items: [], metadata: {} })
        ),
        http.get(`${API_BASE}/api/v1/persistentvolumeclaims`, () => HttpResponse.error()),
      ],
    },
  },
};

export const Base = Template.bind({});
Base.args = {
  json: BASE_PVC,
};
Base.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/persistentvolumeclaims/my-pvc`, () =>
          HttpResponse.json(BASE_PVC)
        ),
        http.get(`${API_BASE}/api/v1/namespaces/default/events`, () =>
          HttpResponse.json({
            kind: 'EventList',
            items: [],
            metadata: {},
          })
        ),
        http.get(`${API_BASE}/api/v1/persistentvolumeclaims`, () => HttpResponse.error()),
      ],
    },
  },
};

export const ModernFields = Template.bind({});
ModernFields.args = {
  json: MODERN_PVC,
};
ModernFields.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/persistentvolumeclaims/my-pvc`, () =>
          HttpResponse.json(MODERN_PVC)
        ),
        http.get(`${API_BASE}/api/v1/namespaces/default/events`, () =>
          HttpResponse.json({
            kind: 'EventList',
            items: [],
            metadata: {},
          })
        ),
        http.get(`${API_BASE}/api/v1/persistentvolumeclaims`, () => HttpResponse.error()),
      ],
    },
  },
};
