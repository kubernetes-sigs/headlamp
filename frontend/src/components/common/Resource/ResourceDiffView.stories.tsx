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

import { ThemeProvider } from '@mui/material/styles';
import { Meta, StoryFn } from '@storybook/react';
import { createMuiTheme } from '../../../lib/themes';
import { TestContext } from '../../../test';
import ResourceDiffView from './ResourceDiffView';

export default {
  title: 'Resource/ResourceDiffView',
  component: ResourceDiffView,
  decorators: [
    Story => (
      <TestContext>
        <Story />
      </TestContext>
    ),
  ],
} as Meta;

const stagingYaml = `apiVersion: apps/v1
kind: Deployment
metadata:
  labels:
    app: web-frontend
    env: staging
    team: platform
  name: web-frontend
  namespace: default
spec:
  progressDeadlineSeconds: 600
  replicas: 2
  revisionHistoryLimit: 10
  selector:
    matchLabels:
      app: web-frontend
  strategy:
    rollingUpdate:
      maxSurge: 25%
      maxUnavailable: 25%
    type: RollingUpdate
  template:
    metadata:
      labels:
        app: web-frontend
    spec:
      containers:
        - env:
            - name: LOG_LEVEL
              value: debug
            - name: FEATURE_COMPARE
              value: "false"
          image: ghcr.io/example/web-frontend:1.24.0
          imagePullPolicy: IfNotPresent
          name: web
          ports:
            - containerPort: 8080
              protocol: TCP
          resources:
            limits:
              cpu: 500m
              memory: 256Mi
            requests:
              cpu: 100m
              memory: 128Mi
      restartPolicy: Always`;

const prodYaml = `apiVersion: apps/v1
kind: Deployment
metadata:
  labels:
    app: web-frontend
    env: production
    team: platform
  name: web-frontend
  namespace: default
spec:
  progressDeadlineSeconds: 600
  replicas: 6
  revisionHistoryLimit: 10
  selector:
    matchLabels:
      app: web-frontend
  strategy:
    rollingUpdate:
      maxSurge: 25%
      maxUnavailable: 0
    type: RollingUpdate
  template:
    metadata:
      labels:
        app: web-frontend
    spec:
      containers:
        - env:
            - name: LOG_LEVEL
              value: info
            - name: FEATURE_COMPARE
              value: "true"
          image: ghcr.io/example/web-frontend:1.25.2
          imagePullPolicy: IfNotPresent
          name: web
          ports:
            - containerPort: 8080
              protocol: TCP
          resources:
            limits:
              cpu: 1000m
              memory: 512Mi
            requests:
              cpu: 250m
              memory: 256Mi
      restartPolicy: Always`;

const Template: StoryFn<typeof ResourceDiffView> = args => <ResourceDiffView {...args} />;

export const SplitView = Template.bind({});
SplitView.args = {
  original: stagingYaml,
  modified: prodYaml,
  originalLabel: 'staging / default / web-frontend',
  modifiedLabel: 'production / default / web-frontend',
  defaultViewMode: 'split',
};

export const UnifiedView = Template.bind({});
UnifiedView.args = {
  original: stagingYaml,
  modified: prodYaml,
  originalLabel: 'staging / default / web-frontend',
  modifiedLabel: 'production / default / web-frontend',
  defaultViewMode: 'unified',
};

export const Identical = Template.bind({});
Identical.args = {
  original: stagingYaml,
  modified: stagingYaml,
  originalLabel: 'staging / default / web-frontend',
  modifiedLabel: 'production / default / web-frontend',
  emptyMessage: 'The objects are identical (excluding server-populated fields)',
};

const darkTheme = createMuiTheme({ name: 'dark', base: 'dark' });

export const DarkTheme = Template.bind({});
DarkTheme.args = {
  original: stagingYaml,
  modified: prodYaml,
  originalLabel: 'staging / default / web-frontend',
  modifiedLabel: 'production / default / web-frontend',
  defaultViewMode: 'split',
};
DarkTheme.decorators = [
  Story => (
    <ThemeProvider theme={darkTheme}>
      <Story />
    </ThemeProvider>
  ),
];
