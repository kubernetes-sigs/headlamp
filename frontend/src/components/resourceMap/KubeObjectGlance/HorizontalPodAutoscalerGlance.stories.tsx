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
import HPA, { type KubeHPA } from '../../../lib/k8s/hpa';
import { TestContext } from '../../../test';
import { HorizontalPodAutoscalerGlance } from './HorizontalPodAutoscalerGlance';

export default {
  title: 'resourceMap/KubeObjectGlance/HorizontalPodAutoscalerGlance',
  component: HorizontalPodAutoscalerGlance,
  decorators: [
    Story => (
      <TestContext>
        <Story />
      </TestContext>
    ),
  ],
} as Meta<typeof HorizontalPodAutoscalerGlance>;

const Template: StoryFn<typeof HorizontalPodAutoscalerGlance> = args => (
  <HorizontalPodAutoscalerGlance {...args} />
);

const time = '2026-01-01T00:00:00Z';

function createHPA(status?: Partial<KubeHPA['status']>): HPA {
  return new HPA({
    apiVersion: 'autoscaling/v2',
    kind: 'HorizontalPodAutoscaler',
    metadata: {
      name: 'my-hpa',
      namespace: 'default',
      uid: 'hpa-uid',
      creationTimestamp: time,
      resourceVersion: '1',
    },
    spec: {
      minReplicas: 2,
      maxReplicas: 10,
      scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'my-deployment' },
      metrics: [
        {
          type: 'Resource',
          resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 70 } },
        },
      ],
    },
    status: status as KubeHPA['status'],
  });
}

function condition(type: string, status: string, reason: string, message: string) {
  return { type, status, reason, message, lastTransitionTime: time };
}

export const Stable = Template.bind({});
Stable.args = {
  hpa: createHPA({
    currentReplicas: 3,
    desiredReplicas: 3,
    lastScaleTime: time,
    currentMetrics: null,
    conditions: [
      condition('AbleToScale', 'True', 'ReadyForNewScale', 'recommended size matches current size'),
      condition('ScalingActive', 'True', 'ValidMetricFound', 'the HPA was able to compute a size'),
      condition('ScalingLimited', 'False', 'DesiredWithinRange', 'the desired count is in range'),
    ],
  }),
};

export const ScalingUp = Template.bind({});
ScalingUp.args = {
  hpa: createHPA({
    currentReplicas: 3,
    desiredReplicas: 6,
    lastScaleTime: time,
    currentMetrics: null,
    conditions: [
      condition('AbleToScale', 'True', 'SucceededRescale', 'the HPA set the target size to 6'),
      condition('ScalingActive', 'True', 'ValidMetricFound', 'the HPA was able to compute a size'),
    ],
  }),
};

export const MetricsUnavailable = Template.bind({});
MetricsUnavailable.args = {
  hpa: createHPA({
    currentReplicas: 2,
    desiredReplicas: 0,
    lastScaleTime: time,
    currentMetrics: null,
    conditions: [
      condition(
        'ScalingActive',
        'False',
        'FailedGetResourceMetric',
        'the HPA was unable to compute the replica count: no metrics returned'
      ),
    ],
  }),
};

export const ScaleTargetNotFound = Template.bind({});
ScaleTargetNotFound.args = {
  hpa: createHPA({
    currentReplicas: 0,
    desiredReplicas: 0,
    currentMetrics: null,
    conditions: [
      condition(
        'AbleToScale',
        'False',
        'FailedGetScale',
        'the HPA controller was unable to get the target\'s current scale: deployments/scale.apps "my-deployment" not found'
      ),
    ],
  }),
};

export const NoStatus = Template.bind({});
NoStatus.args = {
  hpa: createHPA(),
};
