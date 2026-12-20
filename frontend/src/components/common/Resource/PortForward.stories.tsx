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
import { useEffect } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { PortForward as PortForwardState } from '../../../lib/k8s/api/v1/portForward';
import Pod from '../../../lib/k8s/pod';
import { TestContext } from '../../../test';
import PortForward, { PORT_FORWARDS_STORAGE_KEY } from './PortForward';

const cluster = 'test';

// Captured once so decorator rerenders never mistake the mock for the real process.
const realProcess = window.process;

export default {
  title: 'Resource/PortForward',
  component: PortForward,
  decorators: [
    Story => {
      // PortForward only renders in Electron, so fake the renderer process.
      (window as any).process = { ...realProcess, type: 'renderer' };
      localStorage.removeItem(PORT_FORWARDS_STORAGE_KEY);
      useEffect(
        () => () => {
          (window as any).process = realProcess;
        },
        []
      );
      return (
        <TestContext>
          <Story />
        </TestContext>
      );
    },
  ],
} as Meta;

const podJSON = {
  kind: 'Pod',
  apiVersion: 'v1',
  metadata: {
    name: 'nginx',
    namespace: 'default',
    uid: 'pod-uid',
    creationTimestamp: '2024-01-01T00:00:00Z',
  },
  spec: { containers: [{ name: 'nginx', image: 'nginx', ports: [{ containerPort: 80 }] }] },
  status: { phase: 'Running' },
};

const runningForward: PortForwardState = {
  id: 'pf-1',
  pod: 'nginx',
  service: '',
  serviceNamespace: 'default',
  namespace: 'default',
  cluster,
  port: '8080',
  targetPort: '80',
  status: 'Running',
};

const podList = http.get('*/api/v1/namespaces/:namespace/pods', () =>
  HttpResponse.json({ kind: 'PodList', apiVersion: 'v1', metadata: {}, items: [podJSON] })
);
const listForwards = (items: PortForwardState[]) =>
  http.get('*/portforward/list', () => HttpResponse.json(items));

const Template: StoryFn = () => (
  <PortForward containerPort={80} resource={new Pod(podJSON as any, cluster)} />
);

/** Opens the start dialog and confirms it with an auto-assigned port. */
async function startForward({ canvasElement }: { canvasElement: HTMLElement }) {
  const body = within(canvasElement.ownerDocument.body);
  await userEvent.click(await body.findByRole('button', { name: 'Start port forward' }));
  await userEvent.click(await body.findByRole('button', { name: 'Start' }));
}

/** The idle state, offering to start a port forward. */
export const Default = Template.bind({});
Default.parameters = { msw: { handlers: [podList, listForwards([])] } };

/** The form asking for the local port. */
export const Form = Template.bind({});
Form.parameters = { msw: { handlers: [podList, listForwards([])] }, storyshots: { disable: true } };
Form.play = async ({ canvasElement }) => {
  const body = within(canvasElement.ownerDocument.body);
  await userEvent.click(await body.findByRole('button', { name: 'Start port forward' }));
  await body.findByRole('dialog');
};

/** The request to start the forward never completes, so a spinner shows. */
export const ConnectionPending = Template.bind({});
ConnectionPending.parameters = {
  msw: {
    handlers: [podList, listForwards([]), http.post('*/portforward', () => new Promise(() => {}))],
  },
  storyshots: { disable: true },
};
ConnectionPending.play = async ctx => {
  await startForward(ctx);
  await waitFor(() => expect(within(ctx.canvasElement).getByRole('progressbar')).toBeVisible());
};

/** A running forward, shown as a link with a stop button. */
export const ConnectionEstablished = Template.bind({});
ConnectionEstablished.parameters = {
  msw: { handlers: [podList, listForwards([runningForward])] },
  storyshots: { disable: true },
};
ConnectionEstablished.play = async ({ canvasElement }) => {
  await within(canvasElement).findByRole('link', { name: 'http://127.0.0.1:8080' });
};

/** The backend fails to start the forward. */
export const ConnectionFailed = Template.bind({});
ConnectionFailed.parameters = {
  msw: {
    handlers: [
      podList,
      listForwards([]),
      http.post('*/portforward', () =>
        HttpResponse.text('unable to forward port: pod is not running', { status: 500 })
      ),
    ],
  },
  storyshots: { disable: true },
};
ConnectionFailed.play = async ctx => {
  await startForward(ctx);
  await within(ctx.canvasElement).findByText(/pod is not running/);
};

/** The chosen local port is already taken by another process. */
export const PortAlreadyInUse = Template.bind({});
PortAlreadyInUse.parameters = {
  msw: {
    handlers: [
      podList,
      listForwards([]),
      http.post('*/portforward', () =>
        HttpResponse.text('listen tcp 127.0.0.1:8080: bind: address already in use', {
          status: 500,
        })
      ),
    ],
  },
  storyshots: { disable: true },
};
PortAlreadyInUse.play = async ctx => {
  await startForward(ctx);
  await within(ctx.canvasElement).findByText(/address already in use/);
};
