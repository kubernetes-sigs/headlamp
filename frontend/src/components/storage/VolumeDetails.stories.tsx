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
import { KubePersistentVolume } from '../../lib/k8s/persistentVolume';
import { API_BASE, TestContext } from '../../test';
import { BASE_PV } from './storyHelper';
import Details from './VolumeDetails';

export default {
  title: 'PersistentVolume/DetailsView',
  component: Details,
  argTypes: {},
  decorators: [
    Story => {
      return (
        <TestContext routerMap={{ name: 'my-pv' }}>
          <Story />
        </TestContext>
      );
    },
  ],
} as Meta;

const Template: StoryFn = () => {
  return <Details />;
};

export const Base = Template.bind({});
Base.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/persistentvolumes/my-pv`, () => HttpResponse.json(BASE_PV)),
        http.get(`${API_BASE}/api/v1/persistentvolumes`, () => HttpResponse.error()),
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
};

export const WithCsiSource = Template.bind({});
WithCsiSource.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/persistentvolumes/my-pv`, () =>
          HttpResponse.json({
            ...BASE_PV,
            spec: {
              ...BASE_PV.spec,
              csi: {
                driver: 'ebs.csi.aws.com',
                volumeHandle: 'vol-0abc123def4567890',
                fsType: 'ext4',
                volumeAttributes: {
                  'storage.kubernetes.io/csiProvisionerIdentity':
                    '1700000000000-8081-ebs.csi.aws.com',
                },
              },
            },
          })
        ),
        http.get(`${API_BASE}/api/v1/persistentvolumes`, () => HttpResponse.error()),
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
};

// A CSI volume that can only be used from the nodes its node affinity selects,
// and was provisioned with a VolumeAttributesClass (which needs a CSI volume).
const TOPOLOGY_PV: KubePersistentVolume = {
  ...BASE_PV,
  spec: {
    ...BASE_PV.spec,
    csi: { driver: 'hostpath.csi.k8s.io', volumeHandle: 'vol-1234' },
    mountOptions: ['noatime', 'nodiratime'],
    volumeAttributesClassName: 'gold',
    nodeAffinity: {
      required: {
        nodeSelectorTerms: [
          {
            matchExpressions: [
              { key: 'kubernetes.io/hostname', operator: 'In', values: ['node-1', 'node-2'] },
              { key: 'disk-count', operator: 'Gt', values: ['3'] },
            ],
          },
          {
            matchFields: [{ key: 'metadata.name', operator: 'In', values: ['node-3'] }],
          },
        ],
      },
    },
  },
};

export const WithNodeAffinityAndMountOptions = Template.bind({});
WithNodeAffinityAndMountOptions.parameters = {
  msw: {
    handlers: {
      story: [
        http.get(`${API_BASE}/api/v1/persistentvolumes/my-pv`, () =>
          HttpResponse.json(TOPOLOGY_PV)
        ),
        http.get(`${API_BASE}/api/v1/persistentvolumes`, () => HttpResponse.error()),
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
};
