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
import { BASE_PVC, BASE_SC, BASE_SC_EXPLICIT_EXPANDABLE } from './storyHelper';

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

const storageClassUrl = `${API_BASE}/apis/storage.k8s.io/v1/storageclasses/${
  BASE_PVC.spec!.storageClassName
}`;

const handlers = (storageClass: object, claim: object = BASE_PVC) => [
  http.get(`${API_BASE}/api/v1/persistentvolumeclaims/my-pvc`, () => HttpResponse.json(claim)),
  http.get(storageClassUrl, () => HttpResponse.json(storageClass)),
  http.get(`${API_BASE}/apis/storage.k8s.io/v1/storageclasses`, () =>
    HttpResponse.json({
      kind: 'StorageClassList',
      items: [storageClass],
      metadata: {},
    })
  ),
  http.get(`${API_BASE}/api/v1/namespaces/default/events`, () =>
    HttpResponse.json({
      kind: 'EventList',
      items: [],
      metadata: {},
    })
  ),
  http.get(`${API_BASE}/api/v1/persistentvolumeclaims`, () => HttpResponse.error()),
];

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
      story: handlers(BASE_SC, PVC_CHANGING_VOLUME_ATTRIBUTES_CLASS),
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
      story: handlers(BASE_SC),
    },
  },
};

export const Expandable = Template.bind({});
Expandable.args = {
  json: BASE_PVC,
};
Expandable.parameters = {
  msw: {
    handlers: {
      story: handlers(BASE_SC_EXPLICIT_EXPANDABLE),
    },
  },
};

const EXPANSION_FAILED_PVC = {
  ...BASE_PVC,
  spec: { ...BASE_PVC.spec, resources: { requests: { storage: '100Gi' } } },
  status: {
    ...BASE_PVC.status,
    conditions: [
      {
        type: 'ControllerResizeError',
        status: 'True',
        lastProbeTime: null,
        message: 'The storage backend has not enough space left to expand the volume.',
      },
    ],
  },
};

export const ExpansionFailed = Template.bind({});
ExpansionFailed.args = {
  json: EXPANSION_FAILED_PVC,
};
ExpansionFailed.parameters = {
  msw: {
    handlers: {
      story: handlers(BASE_SC_EXPLICIT_EXPANDABLE, EXPANSION_FAILED_PVC),
    },
  },
};

// A cluster can report the resize state without setting any condition.
const EXPANSION_PENDING_PVC = {
  ...BASE_PVC,
  spec: { ...BASE_PVC.spec, resources: { requests: { storage: '100Gi' } } },
  status: {
    ...BASE_PVC.status,
    allocatedResourceStatuses: { storage: 'NodeResizePending' },
  },
};

export const ExpansionPending = Template.bind({});
ExpansionPending.args = {
  json: EXPANSION_PENDING_PVC,
};
ExpansionPending.parameters = {
  msw: {
    handlers: {
      story: handlers(BASE_SC_EXPLICIT_EXPANDABLE, EXPANSION_PENDING_PVC),
    },
  },
};
