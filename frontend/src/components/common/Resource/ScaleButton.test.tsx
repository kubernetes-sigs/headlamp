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

import { fireEvent, render, screen, waitForElementToBeRemoved } from '@testing-library/react';
import Deployment from '../../../lib/k8s/deployment';
import { TestContext } from '../../../test';
import ScaleButton from './ScaleButton';

vi.mock('./AuthVisible', () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

function scaleButton(replicas: number) {
  const deployment = new Deployment({
    kind: 'Deployment',
    apiVersion: 'apps/v1',
    metadata: { name: 'demo', namespace: 'default', uid: 'demo-uid', creationTimestamp: '' },
    spec: { replicas, selector: {}, template: { spec: { nodeName: '', containers: [] } } },
    status: {},
  });
  return (
    <TestContext>
      <ScaleButton item={deployment} />
    </TestContext>
  );
}

const openDialog = () => fireEvent.click(screen.getByRole('button', { name: 'Scale' }));
const increment = () => fireEvent.click(screen.getByRole('button', { name: 'Increment' }));
const desiredReplicas = () => screen.getByRole('spinbutton');

describe('ScaleButton', () => {
  it('starts from the current replica count when it changed before the dialog opened', () => {
    const { rerender } = render(scaleButton(1));
    rerender(scaleButton(3));

    openDialog();

    expect(screen.getByText('Current number of replicas: 3')).toBeInTheDocument();
    expect(desiredReplicas()).toHaveValue(3);
  });

  it('forgets the cancelled replica count when the dialog opens again', async () => {
    render(scaleButton(1));
    openDialog();
    increment();
    expect(desiredReplicas()).toHaveValue(2);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitForElementToBeRemoved(() => screen.queryByRole('dialog'));
    openDialog();

    expect(desiredReplicas()).toHaveValue(1);
  });

  it('follows the current replica count while the dialog is open until a count is entered', () => {
    const { rerender } = render(scaleButton(1));
    openDialog();

    rerender(scaleButton(5));
    expect(desiredReplicas()).toHaveValue(5);

    increment();
    expect(desiredReplicas()).toHaveValue(6);

    rerender(scaleButton(3));
    expect(desiredReplicas()).toHaveValue(6);
  });

  it('keeps the entered replica count when the resource updates while the dialog is open', () => {
    const { rerender } = render(scaleButton(1));
    openDialog();
    increment();

    rerender(scaleButton(5));

    expect(screen.getByText('Current number of replicas: 5')).toBeInTheDocument();
    expect(desiredReplicas()).toHaveValue(2);
  });
});

function makeItem(kind: string, ownerReferences?: Record<string, unknown>[]) {
  return {
    kind,
    isScalable: true,
    metadata: { name: 'web-6bd469df5c', namespace: 'hunt', ownerReferences },
    spec: { replicas: 2 },
    scale: vi.fn(),
  } as any;
}

function renderAndOpen(item: any) {
  render(
    <TestContext>
      <ScaleButton item={item} />
    </TestContext>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Scale' }));
}

describe('ScaleButton controller warning', () => {
  it('warns that the controller resets the replicas of a ReplicaSet owned by a Deployment', () => {
    renderAndOpen(
      makeItem('ReplicaSet', [
        { apiVersion: 'apps/v1', kind: 'Deployment', name: 'web', uid: 'u1', controller: true },
      ])
    );

    expect(screen.getByRole('alert')).toHaveTextContent(
      'This ReplicaSet is managed by Deployment web, which may reset its number of replicas. ' +
        'To change it, update the Deployment instead.'
    );
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();
  });

  it('does not warn for an owner that is not the controller', () => {
    renderAndOpen(
      makeItem('ReplicaSet', [
        { apiVersion: 'v1', kind: 'ConfigMap', name: 'holder', uid: 'u2', controller: false },
      ])
    );

    expect(screen.getByText('Current number of replicas: 2')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not warn for a Deployment without owners', () => {
    renderAndOpen(makeItem('Deployment'));

    expect(screen.getByText('Current number of replicas: 2')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
