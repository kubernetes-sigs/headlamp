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
import type { KubeCondition } from '../../../lib/k8s/cluster';
import Deployment, { type KubeDeployment } from '../../../lib/k8s/deployment';
import { TestContext } from '../../../test';
import { DeploymentGlance } from './DeploymentGlance';

export default {
  title: 'resourceMap/KubeObjectGlance/DeploymentGlance',
  component: DeploymentGlance,
  decorators: [
    Story => (
      <TestContext>
        <Story />
      </TestContext>
    ),
  ],
} as Meta<typeof DeploymentGlance>;

const Template: StoryFn<typeof DeploymentGlance> = args => <DeploymentGlance {...args} />;

const conditionTime = '2026-01-01T00:00:00Z';

function createDeployment(
  readyReplicas: number,
  replicas: number,
  conditions: KubeCondition[]
): Deployment {
  const json: KubeDeployment = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: 'my-deployment',
      namespace: 'default',
      uid: 'deployment-uid',
      creationTimestamp: conditionTime,
      resourceVersion: '1',
    },
    spec: {
      replicas,
      selector: { matchLabels: { app: 'my-app' } },
      template: {
        spec: {
          containers: [{ name: 'app', image: 'nginx', imagePullPolicy: 'Always' }],
          nodeName: '',
        },
      },
    },
    status: {
      replicas,
      readyReplicas,
      availableReplicas: readyReplicas,
      conditions,
    },
  };
  return new Deployment(json);
}

function condition(type: string, status: string, reason: string, message: string): KubeCondition {
  return {
    type,
    status,
    reason,
    message,
    lastProbeTime: conditionTime,
    lastUpdateTime: conditionTime,
  };
}

export const Available = Template.bind({});
Available.args = {
  deployment: createDeployment(3, 3, [
    condition(
      'Available',
      'True',
      'MinimumReplicasAvailable',
      'Deployment has minimum availability.'
    ),
    condition(
      'Progressing',
      'True',
      'NewReplicaSetAvailable',
      'ReplicaSet "my-deployment-5d9f8b7c4" has successfully progressed.'
    ),
  ]),
};

export const Progressing = Template.bind({});
Progressing.args = {
  deployment: createDeployment(1, 3, [
    condition(
      'Available',
      'False',
      'MinimumReplicasUnavailable',
      'Deployment does not have minimum availability.'
    ),
    condition(
      'Progressing',
      'True',
      'ReplicaSetUpdated',
      'ReplicaSet "my-deployment-5d9f8b7c4" is progressing.'
    ),
  ]),
};

export const Unavailable = Template.bind({});
Unavailable.args = {
  deployment: createDeployment(0, 3, [
    condition(
      'Available',
      'False',
      'MinimumReplicasUnavailable',
      'Deployment does not have minimum availability.'
    ),
    condition(
      'Progressing',
      'False',
      'ProgressDeadlineExceeded',
      'ReplicaSet "my-deployment-5d9f8b7c4" has timed out progressing.'
    ),
  ]),
};
