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

import { Box } from '@mui/material';
import { Meta, StoryFn } from '@storybook/react';
import ConfigMap from '../../../lib/k8s/configMap';
import Ingress from '../../../lib/k8s/ingress';
import Node from '../../../lib/k8s/node';
import Secret from '../../../lib/k8s/secret';
import { TestContext } from '../../../test';
import { ClusterNodeGlance } from './ClusterNodeGlance';
import { ConfigMapGlance } from './ConfigMapGlance';
import { IngressGlance } from './IngressGlance';
import { SecretGlance } from './SecretGlance';

const creationTimestamp = '2026-01-01T00:00:00Z';

const ingress = new Ingress({
  apiVersion: 'networking.k8s.io/v1',
  kind: 'Ingress',
  metadata: { name: 'web', namespace: 'default', uid: 'ingress-1', creationTimestamp },
  spec: {
    ingressClassName: 'nginx',
    rules: [{ host: 'app.example.com' }, { host: 'api.example.com' }],
    tls: [{ hosts: ['app.example.com'] }],
  },
  status: { loadBalancer: { ingress: [{ ip: '203.0.113.10' }] } },
} as any);

const configMap = new ConfigMap({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { name: 'app-config', namespace: 'default', uid: 'configmap-1', creationTimestamp },
  data: { LOG_LEVEL: 'info', CACHE_TTL: '300' },
  binaryData: { 'logo.bin': 'QQ==' },
} as any);

const secret = new Secret({
  apiVersion: 'v1',
  kind: 'Secret',
  metadata: { name: 'app-tls', namespace: 'default', uid: 'secret-1', creationTimestamp },
  type: 'kubernetes.io/tls',
  data: { 'tls.crt': 'QQ==', 'tls.key': 'QQ==' },
} as any);

const node = new Node({
  apiVersion: 'v1',
  kind: 'Node',
  metadata: {
    name: 'worker-1',
    uid: 'node-1',
    creationTimestamp,
    labels: { 'node-role.kubernetes.io/worker': '' },
  },
  spec: { unschedulable: true },
  status: {
    conditions: [{ type: 'Ready', status: 'True' }],
    nodeInfo: { kubeletVersion: 'v1.31.1' },
  },
} as any);

export default {
  title: 'ResourceMap/ConfigGlances',
  decorators: [
    Story => (
      <TestContext>
        <Box width={340}>
          <Story />
        </Box>
      </TestContext>
    ),
  ],
} as Meta;

export const IngressPreview: StoryFn = () => <IngressGlance ingress={ingress} />;
export const ConfigMapPreview: StoryFn = () => <ConfigMapGlance configMap={configMap} />;
export const SecretPreview: StoryFn = () => <SecretGlance secret={secret} />;
export const NodePreview: StoryFn = () => <ClusterNodeGlance node={node} />;
