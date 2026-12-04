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

import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('./AuthVisible', () => ({
  __esModule: true,
  default: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));

import DaemonSet from '../../../lib/k8s/daemonSet';
import Deployment from '../../../lib/k8s/deployment';
import StatefulSet from '../../../lib/k8s/statefulSet';
import { TestContext } from '../../../test';
import { getRestartableResources, isPausedDeployment } from './restartableResources';
import { RestartButton } from './RestartButton';
import RestartMultipleButton from './RestartMultipleButton';

function makeDeployment(name: string, paused = false) {
  return new Deployment({
    kind: 'Deployment',
    metadata: { name, namespace: 'default', uid: name },
    spec: {
      ...(paused ? { paused: true } : {}),
      template: { spec: { containers: [] } },
    },
    status: {},
  } as any);
}

function makeStatefulSet(name: string) {
  return new StatefulSet({
    kind: 'StatefulSet',
    metadata: { name, namespace: 'default', uid: name },
    spec: { template: { spec: { containers: [] } } },
    status: {},
  } as any);
}

function makeDaemonSet(name: string) {
  return new DaemonSet({
    kind: 'DaemonSet',
    metadata: { name, namespace: 'default', uid: name },
    spec: { template: { spec: { containers: [] } } },
    status: {},
  } as any);
}

describe('restart actions', () => {
  it('identifies paused Deployments and excludes them from bulk restart', () => {
    const paused = makeDeployment('paused', true);
    const resources = [
      paused,
      makeDeployment('running'),
      makeStatefulSet('stateful'),
      makeDaemonSet('daemon'),
    ];

    expect(isPausedDeployment(paused)).toBe(true);
    expect(getRestartableResources(resources)).toEqual(resources.slice(1));
  });

  it('disables restart for a paused Deployment with a resume hint', async () => {
    const user = userEvent.setup();
    render(
      <TestContext>
        <RestartButton item={makeDeployment('paused', true)} />
      </TestContext>
    );

    const button = screen.getByRole('button', { name: 'translation|Restart' });
    expect(button).toHaveAttribute('aria-disabled', 'true');

    await user.hover(button);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'translation|Cannot restart a paused deployment. Resume it first.'
    );
  });

  it('does not show paused Deployments in the bulk restart confirmation', () => {
    render(
      <TestContext>
        <RestartMultipleButton
          items={[makeDeployment('paused', true), makeDeployment('running')]}
        />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'translation|Restart items' }));

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('running');
    expect(dialog).not.toHaveTextContent('paused');
  });
});
